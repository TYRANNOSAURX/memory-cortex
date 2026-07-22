import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import {
  chmod,
  lstat,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { createSpaceContext } from "@memory-cortex/contracts";
import {
  LocalHookStateStore,
  MAX_LOCAL_TRANSCRIPT_BYTES,
  readSanitizedClaudeTranscript,
} from "@memory-cortex/local-hooks";
import { LocalHasher } from "@memory-cortex/local-runtime";

import {
  localRuntimeSpace,
  type InstalledLocalRuntimeConfig,
} from "./local-runtime-config.js";

const MAX_SOURCE_DATABASE_BYTES = 512 * 1024 * 1024;
const MAX_SOURCE_ROWS = 100_000;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_ALLOWED_ROOTS = 16;
const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const REQUIRED_SOURCE_COLUMNS = Object.freeze([
  "id",
  "content_key",
  "generation",
  "payload",
  "status",
  "defer_mining",
  "attempts",
  "not_before",
  "claimed_at",
  "lease_until",
  "claimant",
  "last_error",
  "created_at",
  "updated_at",
  "done_at",
] as const);

export type LegacySessionRequeueErrorCode =
  | "session-requeue-command-invalid"
  | "session-requeue-consent-drift"
  | "session-requeue-source-invalid"
  | "session-requeue-target-invalid";

export class LegacySessionRequeueError extends Error {
  constructor(readonly code: LegacySessionRequeueErrorCode) {
    super(code);
    this.name = "LegacySessionRequeueError";
  }
}

export interface LegacySessionRequeueCounts {
  readonly sourceRows: number;
  readonly nonterminalRows: number;
  readonly terminalRows: number;
  readonly eligible: number;
  readonly deferredEligible: number;
  readonly invalidPayload: number;
  readonly duplicateSession: number;
  readonly missing: number;
  readonly oversized: number;
  readonly unsafe: number;
}

export interface LegacySessionRequeuePreflight {
  readonly format: "memory-cortex/legacy-session-requeue-preflight";
  readonly version: 1;
  readonly target: {
    readonly installId: string;
    readonly spaceKey: string;
  };
  readonly counts: LegacySessionRequeueCounts;
  /** Commits to every selected source row, exclusion, file stat, root, and target. */
  readonly approvalDigest: string;
  /** Content-free commitment to missing, oversized, unsafe, and invalid rows. */
  readonly exclusionDigest: string;
  readonly activeDataModified: false;
}

export interface LegacySessionRequeueApplyResult {
  readonly format: "memory-cortex/legacy-session-requeue-result";
  readonly version: 1;
  readonly target: LegacySessionRequeuePreflight["target"];
  readonly counts: LegacySessionRequeueCounts;
  readonly approvalDigest: string;
  readonly exclusionDigest: string;
  readonly created: number;
  readonly duplicate: number;
  readonly empty: number;
  readonly refused: number;
  readonly activeDataModified: boolean;
}

export interface LegacySessionRequeueOptions {
  readonly sourceDatabasePath: string;
  readonly targetConfig: InstalledLocalRuntimeConfig;
  readonly targetInstallId: string;
  readonly targetSpaceKey: string;
  readonly allowedRoots: readonly string[];
  /** Deterministic descriptor-race probes used by the security test suite. */
  readonly sourceReadHooks?:
    | {
        readonly afterDescriptorOpened?:
          (() => void | Promise<void>) | undefined;
        readonly afterSnapshotCopied?: (() => void | Promise<void>) | undefined;
      }
    | undefined;
}

export interface LegacySessionRequeueExecutionResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: "";
}

export interface LegacySessionRequeueCommandDependencies {
  readonly loadTargetConfig: (
    installId: string,
  ) => Promise<InstalledLocalRuntimeConfig | null>;
  readonly verifyTargetInstalled: (
    config: InstalledLocalRuntimeConfig,
  ) => Promise<boolean>;
  readonly withTargetLock: <T>(
    installId: string,
    operation: () => Promise<T>,
  ) => Promise<T>;
}

interface LegacySourceRow {
  readonly id: number;
  readonly contentKey: string;
  readonly generation: number;
  readonly payload: string;
  readonly status: "done" | "failed" | "pending" | "processing";
  readonly deferMining: boolean;
  readonly attempts: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface SessionPayload {
  readonly sessionId: string;
  readonly transcriptPath?: string | undefined;
  readonly cwd?: string | undefined;
}

interface EligibleSession {
  readonly rowId: number;
  readonly sessionId: string;
  readonly transcriptPath: string;
  readonly observedAt: string;
  readonly deferred: boolean;
  readonly transcriptBinding: string;
  readonly binding: string;
}

interface RequeuePlan {
  readonly preflight: LegacySessionRequeuePreflight;
  readonly roots: readonly string[];
  readonly sessions: readonly EligibleSession[];
}

interface SourceFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

type ExclusionKind =
  "duplicate-session" | "invalid-payload" | "missing" | "oversized" | "unsafe";

interface Exclusion {
  readonly kind: ExclusionKind;
  readonly binding: string;
}

/** Inspects only metadata and file stats. Transcript bytes are not read. */
export async function preflightLegacySessionRequeue(
  options: LegacySessionRequeueOptions,
): Promise<LegacySessionRequeuePreflight> {
  return (await buildPlan(options)).preflight;
}

/**
 * Re-runs the immutable preflight, requires its exact digest, then sanitizes and
 * enqueues eligible transcripts through the local hook spool identity boundary.
 */
export async function applyLegacySessionRequeue(
  options: LegacySessionRequeueOptions & { readonly approvalDigest: string },
): Promise<LegacySessionRequeueApplyResult> {
  const plan = await buildPlan(options);
  if (plan.preflight.approvalDigest !== options.approvalDigest) {
    throw failure("session-requeue-consent-drift");
  }
  let created = 0;
  let duplicate = 0;
  let empty = 0;
  let refused = 0;
  try {
    const targetSpace = checkedTargetSpace(
      options.targetConfig,
      options.targetSpaceKey,
    );
    const space = createSpaceContext({
      spaceId: targetSpace.spaceId,
      principalId: `local:${options.targetInstallId}:${options.targetSpaceKey}:session-miner`,
      authority: "session-miner",
      capabilities: ["memory:read", "memory:write"],
    });
    const state = new LocalHookStateStore({
      root: options.targetConfig.dataRoot,
      space,
      hasher: new LocalHasher(),
      transcriptRoots: plan.roots,
    });
    try {
      for (const session of plan.sessions) {
        if (!(await matchesPlannedTranscript(session, plan.roots))) {
          refused += 1;
          continue;
        }
        let sourceText: string;
        try {
          sourceText = await readSanitizedClaudeTranscript(
            session.transcriptPath,
            { allowedRoots: plan.roots },
          );
        } catch {
          refused += 1;
          continue;
        }
        if (sourceText.length === 0) {
          empty += 1;
          continue;
        }
        if (!(await matchesPlannedTranscript(session, plan.roots))) {
          refused += 1;
          continue;
        }
        const outcome = await state.enqueueSanitizedSession({
          sessionId: session.sessionId,
          sourceText,
          observedAt: session.observedAt,
        });
        if (outcome === "created") created += 1;
        else duplicate += 1;
      }
    } finally {
      state.close();
    }
    if (
      created + duplicate + empty + refused !==
      plan.preflight.counts.eligible
    ) {
      throw failure("session-requeue-target-invalid");
    }
  } catch {
    throw failure("session-requeue-target-invalid");
  }
  return Object.freeze({
    format: "memory-cortex/legacy-session-requeue-result" as const,
    version: 1 as const,
    target: plan.preflight.target,
    counts: plan.preflight.counts,
    approvalDigest: plan.preflight.approvalDigest,
    exclusionDigest: plan.preflight.exclusionDigest,
    created,
    duplicate,
    empty,
    refused,
    activeDataModified: created > 0,
  });
}

/** Standalone command surface; output contains no source paths or transcript text. */
export async function executeLegacySessionRequeueCommand(
  argv: readonly string[],
  dependencies: LegacySessionRequeueCommandDependencies,
): Promise<LegacySessionRequeueExecutionResult> {
  try {
    const parsed = parseCommand(argv);
    const result =
      parsed.action === "preflight"
        ? await preflightLegacySessionRequeue(
            commandOptions(
              parsed,
              await checkedCommandTarget(
                parsed.installId,
                parsed.spaceKey,
                dependencies,
              ),
            ),
          )
        : await dependencies.withTargetLock(parsed.installId, async () => {
            // Reload only after the lifecycle lease is held. A concurrent
            // update or uninstall can never leave apply using stale binding.
            const targetConfig = await checkedCommandTarget(
              parsed.installId,
              parsed.spaceKey,
              dependencies,
            );
            return applyLegacySessionRequeue({
              ...commandOptions(parsed, targetConfig),
              approvalDigest: parsed.approvalDigest,
            });
          });
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, command: "session-requeue", action: parsed.action, ...result })}\n`,
      stderr: "",
    };
  } catch (error) {
    const code =
      error instanceof LegacySessionRequeueError
        ? error.code
        : "session-requeue-target-invalid";
    return {
      exitCode: 1,
      stdout: `${JSON.stringify({ ok: false, command: "session-requeue", code })}\n`,
      stderr: "",
    };
  }
}

async function checkedCommandTarget(
  installId: string,
  spaceKey: string,
  dependencies: LegacySessionRequeueCommandDependencies,
): Promise<InstalledLocalRuntimeConfig> {
  try {
    const config = await dependencies.loadTargetConfig(installId);
    if (
      config === null ||
      !(await dependencies.verifyTargetInstalled(config))
    ) {
      throw failure("session-requeue-target-invalid");
    }
    assertTargetConfig(config, installId, spaceKey);
    return config;
  } catch {
    throw failure("session-requeue-target-invalid");
  }
}

function commandOptions(
  parsed: ParsedCommand,
  targetConfig: InstalledLocalRuntimeConfig,
): LegacySessionRequeueOptions {
  return {
    sourceDatabasePath: parsed.sourceDatabasePath,
    targetConfig,
    targetInstallId: parsed.installId,
    targetSpaceKey: parsed.spaceKey,
    allowedRoots: parsed.allowedRoots,
  };
}

async function buildPlan(
  options: LegacySessionRequeueOptions,
): Promise<RequeuePlan> {
  assertTarget(options);
  const roots = await canonicalRoots(options.allowedRoots);
  await assertConfiguredRoots(options.targetConfig, roots);
  const source = await readSourceRows(
    options.sourceDatabasePath,
    options.sourceReadHooks,
  );
  await assertDistinctTargetDatabase(
    source.identity,
    options.targetConfig.dataRoot,
  );
  const counts = mutableCounts(source.rows.length);
  const sessions: EligibleSession[] = [];
  const exclusions: Exclusion[] = [];
  const seenSessions = new Set<string>();

  for (const row of source.rows) {
    const rowBinding = digest([
      "memory-cortex:legacy-session-source-row:v1",
      row.id,
      row.contentKey,
      row.generation,
      row.payload,
      row.status,
      row.deferMining,
      row.attempts,
      row.createdAt,
      row.updatedAt,
    ]);
    if (row.status === "done") {
      counts.terminalRows += 1;
      continue;
    }
    counts.nonterminalRows += 1;
    const payload = parsePayload(row);
    if (payload === null) {
      counts.invalidPayload += 1;
      exclusions.push({ kind: "invalid-payload", binding: rowBinding });
      continue;
    }
    const sessionKey = payload.sessionId.toLowerCase();
    if (seenSessions.has(sessionKey)) {
      counts.duplicateSession += 1;
      exclusions.push({ kind: "duplicate-session", binding: rowBinding });
      continue;
    }
    seenSessions.add(sessionKey);
    const located = await locateTranscript(payload, roots);
    if (located.kind !== "eligible") {
      counts[located.kind] += 1;
      exclusions.push({
        kind: located.kind,
        binding: digest([
          "memory-cortex:legacy-session-exclusion:v1",
          rowBinding,
          located.kind,
        ]),
      });
      continue;
    }
    counts.eligible += 1;
    if (row.deferMining) counts.deferredEligible += 1;
    sessions.push({
      rowId: row.id,
      sessionId: payload.sessionId,
      transcriptPath: located.path,
      observedAt: new Date(row.createdAt * 1_000).toISOString(),
      deferred: row.deferMining,
      transcriptBinding: located.binding,
      binding: digest([
        "memory-cortex:legacy-session-eligible:v1",
        rowBinding,
        located.binding,
      ]),
    });
  }
  sessions.sort((left, right) => left.rowId - right.rowId);
  assertCounts(counts);
  const target = Object.freeze({
    installId: options.targetInstallId,
    spaceKey: options.targetSpaceKey,
  });
  const exclusionDigest = digest([
    "memory-cortex:legacy-session-exclusions:v1",
    exclusions
      .map(({ kind, binding }) => [kind, binding] as const)
      .sort((left, right) =>
        left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0,
      ),
  ]);
  const approvalDigest = digest([
    "memory-cortex:legacy-session-requeue-approval:v1",
    source.binding,
    target,
    digest([
      "memory-cortex:legacy-session-target-config:v1",
      options.targetConfig,
    ]),
    roots.map((root) => digest(["allowed-root", root])).sort(),
    counts,
    sessions.map(({ binding }) => binding),
    exclusionDigest,
  ]);
  const preflight = Object.freeze({
    format: "memory-cortex/legacy-session-requeue-preflight" as const,
    version: 1 as const,
    target,
    counts: Object.freeze({ ...counts }),
    approvalDigest,
    exclusionDigest,
    activeDataModified: false as const,
  });
  return Object.freeze({
    preflight,
    roots: Object.freeze([...roots]),
    sessions: Object.freeze(sessions.map((session) => Object.freeze(session))),
  });
}

function assertTarget(options: LegacySessionRequeueOptions): void {
  assertTargetConfig(
    options.targetConfig,
    options.targetInstallId,
    options.targetSpaceKey,
  );
}

function assertTargetConfig(
  config: InstalledLocalRuntimeConfig,
  installId: string,
  spaceKey: string,
): void {
  if (
    !SAFE_ID.test(installId) ||
    !SAFE_ID.test(spaceKey) ||
    config.installId !== installId ||
    config.profile === "exact-only" ||
    !isAbsolute(config.dataRoot)
  ) {
    throw failure("session-requeue-target-invalid");
  }
  checkedTargetSpace(config, spaceKey);
}

function checkedTargetSpace(
  config: InstalledLocalRuntimeConfig,
  spaceKey: string,
): ReturnType<typeof localRuntimeSpace> {
  try {
    return localRuntimeSpace(config, spaceKey);
  } catch {
    throw failure("session-requeue-target-invalid");
  }
}

async function assertConfiguredRoots(
  config: InstalledLocalRuntimeConfig,
  requestedRoots: readonly string[],
): Promise<void> {
  if (config.transcriptRoots.length === 0) return;
  let configured: readonly string[];
  try {
    configured = await canonicalRoots(config.transcriptRoots);
  } catch {
    throw failure("session-requeue-target-invalid");
  }
  const allowed = new Set(configured);
  if (requestedRoots.some((root) => !allowed.has(root))) {
    throw failure("session-requeue-target-invalid");
  }
}

async function canonicalRoots(roots: readonly string[]): Promise<string[]> {
  if (
    roots.length < 1 ||
    roots.length > MAX_ALLOWED_ROOTS ||
    roots.some((root) => !safeAbsolute(root))
  ) {
    throw failure("session-requeue-command-invalid");
  }
  const canonical: string[] = [];
  const owner = typeof process.getuid === "function" ? process.getuid() : null;
  for (const root of roots) {
    try {
      const before = await lstat(root, { bigint: true });
      const resolved = await realpath(root);
      const after = await lstat(resolved, { bigint: true });
      if (
        !before.isDirectory() ||
        before.isSymbolicLink() ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        (owner !== null && before.uid !== BigInt(owner)) ||
        (before.mode & 0o022n) !== 0n
      ) {
        throw failure("session-requeue-source-invalid");
      }
      canonical.push(resolved);
    } catch (error) {
      if (error instanceof LegacySessionRequeueError) throw error;
      throw failure("session-requeue-source-invalid");
    }
  }
  const unique = [...new Set(canonical)].sort();
  if (unique.length !== roots.length)
    throw failure("session-requeue-command-invalid");
  return unique;
}

async function readSourceRows(
  path: string,
  hooks: LegacySessionRequeueOptions["sourceReadHooks"],
): Promise<{
  readonly rows: readonly LegacySourceRow[];
  readonly binding: string;
  readonly identity: SourceFileIdentity;
}> {
  if (!safeAbsolute(path)) throw failure("session-requeue-command-invalid");
  let source: FileHandle | undefined;
  let database: DatabaseSync | undefined;
  let snapshotDirectory: string | undefined;
  try {
    const before = await lstat(path, { bigint: true });
    assertPrivateSource(before);
    await assertNoSourceSidecars(path);
    source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = await source.stat({ bigint: true });
    assertPrivateSource(opened);
    if (!sameFile(before, opened)) {
      throw failure("session-requeue-source-invalid");
    }
    await hooks?.afterDescriptorOpened?.();

    snapshotDirectory = await privateSnapshotDirectory();
    const snapshotPath = join(snapshotDirectory, "source.sqlite");
    await copyDescriptor(source, opened, snapshotPath);
    await hooks?.afterSnapshotCopied?.();

    const stable = await source.stat({ bigint: true });
    assertPrivateSource(stable);
    const named = await lstat(path, { bigint: true });
    assertPrivateSource(named);
    if (!sameFile(opened, stable) || !sameFile(stable, named)) {
      throw failure("session-requeue-source-invalid");
    }
    await assertNoSourceSidecars(path);

    const immutableSource = pathToFileURL(snapshotPath);
    immutableSource.searchParams.set("immutable", "1");
    database = new DatabaseSync(immutableSource, { readOnly: true });
    const rows = readSnapshotRows(database);
    database.close();
    database = undefined;
    const binding = digest([
      "memory-cortex:legacy-session-source-db:v1",
      metadataBinding(stable),
      rows.map((row) => [
        row.id,
        row.contentKey,
        row.generation,
        row.payload,
        row.status,
        row.deferMining,
        row.attempts,
        row.createdAt,
        row.updatedAt,
      ]),
    ]);
    return Object.freeze({
      rows: Object.freeze(rows),
      binding,
      identity: Object.freeze({ dev: stable.dev, ino: stable.ino }),
    });
  } catch (error) {
    if (error instanceof LegacySessionRequeueError) throw error;
    throw failure("session-requeue-source-invalid");
  } finally {
    database?.close();
    await source?.close().catch(() => undefined);
    if (snapshotDirectory !== undefined) {
      await rm(snapshotDirectory, { force: true, recursive: true }).catch(
        () => {
          throw failure("session-requeue-source-invalid");
        },
      );
    }
  }
}

function readSnapshotRows(database: DatabaseSync): LegacySourceRow[] {
  database.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;");
  const check = database.prepare("PRAGMA quick_check;").all();
  if (
    check.length !== 1 ||
    !record(check[0]) ||
    check[0]["quick_check"] !== "ok"
  ) {
    throw failure("session-requeue-source-invalid");
  }
  const columns = new Set(
    database
      .prepare("PRAGMA table_info(session_queue);")
      .all()
      .map((raw) => {
        if (!record(raw) || typeof raw["name"] !== "string") {
          throw failure("session-requeue-source-invalid");
        }
        return raw["name"];
      }),
  );
  if (REQUIRED_SOURCE_COLUMNS.some((column) => !columns.has(column))) {
    throw failure("session-requeue-source-invalid");
  }
  const sourceTable = database
    .prepare(
      `SELECT type FROM sqlite_master
       WHERE name = 'session_queue' LIMIT 1`,
    )
    .get();
  if (!record(sourceTable) || sourceTable["type"] !== "table") {
    throw failure("session-requeue-source-invalid");
  }
  const countRaw = database
    .prepare("SELECT COUNT(*) AS count FROM session_queue;")
    .get();
  if (!record(countRaw) || !nonnegativeInteger(countRaw["count"])) {
    throw failure("session-requeue-source-invalid");
  }
  if ((countRaw["count"] as number) > MAX_SOURCE_ROWS) {
    throw failure("session-requeue-source-invalid");
  }
  database.exec("BEGIN;");
  let rawRows: unknown[];
  try {
    rawRows = database
      .prepare(
        `SELECT id, content_key, generation, payload, status,
                defer_mining, attempts, created_at, updated_at
         FROM session_queue
         ORDER BY updated_at DESC, id DESC`,
      )
      .all();
    database.exec("COMMIT;");
  } catch (error) {
    database.exec("ROLLBACK;");
    throw error;
  }
  if (rawRows.length !== countRaw["count"]) {
    throw failure("session-requeue-source-invalid");
  }
  return rawRows.map(parseSourceRow);
}

function parseSourceRow(raw: unknown): LegacySourceRow {
  if (!record(raw)) throw failure("session-requeue-source-invalid");
  const status = raw["status"];
  if (
    !positiveInteger(raw["id"]) ||
    typeof raw["content_key"] !== "string" ||
    raw["content_key"].length < 1 ||
    raw["content_key"].length > 4_096 ||
    !positiveInteger(raw["generation"]) ||
    typeof raw["payload"] !== "string" ||
    Buffer.byteLength(raw["payload"], "utf8") > MAX_PAYLOAD_BYTES ||
    (status !== "done" &&
      status !== "failed" &&
      status !== "pending" &&
      status !== "processing") ||
    (raw["defer_mining"] !== 0 && raw["defer_mining"] !== 1) ||
    !nonnegativeInteger(raw["attempts"]) ||
    !epochSeconds(raw["created_at"]) ||
    !epochSeconds(raw["updated_at"])
  ) {
    throw failure("session-requeue-source-invalid");
  }
  return Object.freeze({
    id: raw["id"] as number,
    contentKey: raw["content_key"],
    generation: raw["generation"] as number,
    payload: raw["payload"],
    status,
    deferMining: raw["defer_mining"] === 1,
    attempts: raw["attempts"] as number,
    createdAt: raw["created_at"] as number,
    updatedAt: raw["updated_at"] as number,
  });
}

function parsePayload(row: LegacySourceRow): SessionPayload | null {
  let raw: unknown;
  try {
    raw = JSON.parse(row.payload) as unknown;
  } catch {
    return null;
  }
  if (!record(raw)) return null;
  const sessionId = raw["session_id"];
  const transcriptPath = raw["transcript_path"];
  const cwd = raw["cwd"];
  if (
    typeof sessionId !== "string" ||
    !SESSION_ID.test(sessionId) ||
    row.contentKey.toLowerCase() !== `session:${sessionId.toLowerCase()}` ||
    (transcriptPath !== undefined &&
      (typeof transcriptPath !== "string" ||
        transcriptPath.length > 16 * 1024)) ||
    (cwd !== undefined && (typeof cwd !== "string" || cwd.length > 16 * 1024))
  ) {
    return null;
  }
  return {
    sessionId: sessionId.toLowerCase(),
    ...(typeof transcriptPath === "string" ? { transcriptPath } : {}),
    ...(typeof cwd === "string" ? { cwd } : {}),
  };
}

async function locateTranscript(
  payload: SessionPayload,
  roots: readonly string[],
): Promise<
  | {
      readonly kind: "eligible";
      readonly path: string;
      readonly binding: string;
    }
  | { readonly kind: "missing" | "oversized" | "unsafe" }
> {
  if (payload.transcriptPath !== undefined) {
    if (!safeAbsolute(payload.transcriptPath)) return { kind: "unsafe" };
    const explicit = await inspectTranscript(
      payload.transcriptPath,
      payload.sessionId,
      roots,
    );
    if (explicit.kind !== "missing") return explicit;
  }

  const matches: string[] = [];
  const expectedName = `${payload.sessionId}.jsonl`;
  for (const root of roots) {
    const candidates: string[] = [];
    if (payload.cwd !== undefined) {
      const flattened = payload.cwd.replace(/[/.]/gu, "-");
      candidates.push(join(root, flattened, expectedName));
    }
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return { kind: "unsafe" };
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        candidates.push(join(root, entry.name, expectedName));
      }
    }
    for (const candidate of [...new Set(candidates)].sort()) {
      const inspected = await inspectTranscript(
        candidate,
        payload.sessionId,
        roots,
      );
      if (inspected.kind === "eligible") matches.push(inspected.path);
      else if (inspected.kind === "oversized") return inspected;
      else if (inspected.kind === "unsafe") return inspected;
    }
  }
  const unique = [...new Set(matches)];
  if (unique.length !== 1) {
    return { kind: unique.length === 0 ? "missing" : "unsafe" };
  }
  return inspectTranscript(unique[0] as string, payload.sessionId, roots);
}

async function inspectTranscript(
  path: string,
  sessionId: string,
  roots: readonly string[],
): Promise<
  | {
      readonly kind: "eligible";
      readonly path: string;
      readonly binding: string;
    }
  | { readonly kind: "missing" | "oversized" | "unsafe" }
> {
  let before: BigIntStats;
  try {
    before = await lstat(path, { bigint: true });
  } catch (error) {
    return nodeError(error, "ENOENT")
      ? { kind: "missing" }
      : { kind: "unsafe" };
  }
  const owner = typeof process.getuid === "function" ? process.getuid() : null;
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1n ||
    (owner !== null && before.uid !== BigInt(owner)) ||
    basename(path).toLowerCase() !== `${sessionId.toLowerCase()}.jsonl`
  ) {
    return { kind: "unsafe" };
  }
  if (before.size > BigInt(MAX_LOCAL_TRANSCRIPT_BYTES)) {
    return { kind: "oversized" };
  }
  if ((before.mode & 0o077n) !== 0n) return { kind: "unsafe" };
  try {
    const canonical = await realpath(path);
    const root = roots.find((candidate) =>
      mainTranscript(canonical, candidate),
    );
    if (root === undefined) return { kind: "unsafe" };
    const after = await lstat(canonical, { bigint: true });
    if (!sameFile(before, after)) return { kind: "unsafe" };
    return {
      kind: "eligible",
      path: canonical,
      binding: digest([
        "memory-cortex:legacy-session-transcript-stat:v1",
        digest(["path", canonical]),
        metadataBinding(after),
      ]),
    };
  } catch {
    return { kind: "unsafe" };
  }
}

async function matchesPlannedTranscript(
  session: EligibleSession,
  roots: readonly string[],
): Promise<boolean> {
  const current = await inspectTranscript(
    session.transcriptPath,
    session.sessionId,
    roots,
  );
  return (
    current.kind === "eligible" &&
    current.path === session.transcriptPath &&
    current.binding === session.transcriptBinding
  );
}

function mainTranscript(path: string, root: string): boolean {
  const child = relative(root, path);
  if (
    child.length === 0 ||
    child === ".." ||
    child.startsWith(`..${sep}`) ||
    isAbsolute(child)
  ) {
    return false;
  }
  const parts = child.split(sep).filter(Boolean);
  return parts.length === 2 && parts[0] !== "subagents";
}

function mutableCounts(sourceRows: number): {
  -readonly [
    Key in keyof LegacySessionRequeueCounts
  ]: LegacySessionRequeueCounts[Key];
} {
  return {
    sourceRows,
    nonterminalRows: 0,
    terminalRows: 0,
    eligible: 0,
    deferredEligible: 0,
    invalidPayload: 0,
    duplicateSession: 0,
    missing: 0,
    oversized: 0,
    unsafe: 0,
  };
}

function assertCounts(counts: LegacySessionRequeueCounts): void {
  const classified =
    counts.eligible +
    counts.invalidPayload +
    counts.duplicateSession +
    counts.missing +
    counts.oversized +
    counts.unsafe;
  if (
    counts.sourceRows !== counts.nonterminalRows + counts.terminalRows ||
    counts.nonterminalRows !== classified ||
    counts.deferredEligible > counts.eligible
  ) {
    throw failure("session-requeue-source-invalid");
  }
}

async function assertDistinctTargetDatabase(
  source: SourceFileIdentity,
  dataRoot: string,
): Promise<void> {
  try {
    const targetRoot = await realpath(dataRoot);
    const targetPath = join(targetRoot, "cortex.sqlite");
    let named: BigIntStats;
    try {
      named = await lstat(targetPath, { bigint: true });
    } catch (error) {
      if (nodeError(error, "ENOENT")) return;
      throw error;
    }
    const owner =
      typeof process.getuid === "function" ? process.getuid() : null;
    if (
      !named.isFile() ||
      named.isSymbolicLink() ||
      named.nlink !== 1n ||
      (named.mode & 0o077n) !== 0n ||
      (owner !== null && named.uid !== BigInt(owner))
    ) {
      throw failure("session-requeue-target-invalid");
    }
    const canonical = await realpath(targetPath);
    const resolved = await lstat(canonical, { bigint: true });
    if (
      named.dev !== resolved.dev ||
      named.ino !== resolved.ino ||
      (source.dev === resolved.dev && source.ino === resolved.ino)
    ) {
      throw failure("session-requeue-target-invalid");
    }
  } catch (error) {
    if (error instanceof LegacySessionRequeueError) throw error;
    throw failure("session-requeue-target-invalid");
  }
}

async function privateSnapshotDirectory(): Promise<string> {
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "memory-cortex-session-source-"));
    await chmod(directory, 0o700);
    const metadata = await lstat(directory, { bigint: true });
    const owner =
      typeof process.getuid === "function" ? process.getuid() : null;
    if (
      !metadata.isDirectory() ||
      metadata.isSymbolicLink() ||
      (metadata.mode & 0o077n) !== 0n ||
      (owner !== null && metadata.uid !== BigInt(owner))
    ) {
      throw failure("session-requeue-source-invalid");
    }
    return directory;
  } catch {
    if (directory !== undefined) {
      await rm(directory, { force: true, recursive: true }).catch(
        () => undefined,
      );
    }
    throw failure("session-requeue-source-invalid");
  }
}

async function copyDescriptor(
  source: FileHandle,
  expected: BigIntStats,
  destination: string,
): Promise<void> {
  let target: FileHandle | undefined;
  try {
    target = await open(
      destination,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    const created = await target.stat({ bigint: true });
    assertPrivateEmptySnapshot(created);
    const buffer = Buffer.allocUnsafe(
      Math.min(64 * 1024, Number(expected.size)),
    );
    let offset = 0;
    const expectedBytes = Number(expected.size);
    while (offset < expectedBytes) {
      const requested = Math.min(buffer.byteLength, expectedBytes - offset);
      const { bytesRead } = await source.read(buffer, 0, requested, offset);
      if (bytesRead < 1) throw failure("session-requeue-source-invalid");
      let written = 0;
      while (written < bytesRead) {
        const result = await target.write(
          buffer,
          written,
          bytesRead - written,
          offset + written,
        );
        if (result.bytesWritten < 1) {
          throw failure("session-requeue-source-invalid");
        }
        written += result.bytesWritten;
      }
      offset += bytesRead;
    }
    await target.sync();
    const copied = await target.stat({ bigint: true });
    assertPrivateSource(copied);
    if (copied.size !== expected.size) {
      throw failure("session-requeue-source-invalid");
    }
  } finally {
    await target?.close().catch(() => undefined);
  }
}

function assertPrivateEmptySnapshot(metadata: BigIntStats): void {
  const owner = typeof process.getuid === "function" ? process.getuid() : null;
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1n ||
    metadata.size !== 0n ||
    (metadata.mode & 0o077n) !== 0n ||
    (owner !== null && metadata.uid !== BigInt(owner))
  ) {
    throw failure("session-requeue-source-invalid");
  }
}

function assertPrivateSource(metadata: BigIntStats): void {
  const owner = typeof process.getuid === "function" ? process.getuid() : null;
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1n ||
    metadata.size < 1n ||
    metadata.size > BigInt(MAX_SOURCE_DATABASE_BYTES) ||
    (metadata.mode & 0o077n) !== 0n ||
    (owner !== null && metadata.uid !== BigInt(owner))
  ) {
    throw failure("session-requeue-source-invalid");
  }
}

async function assertNoSourceSidecars(path: string): Promise<void> {
  await assertNoSidecar(`${path}-wal`);
  await assertNoSidecar(`${path}-journal`);
}

async function assertNoSidecar(path: string): Promise<void> {
  try {
    await lstat(path);
    throw failure("session-requeue-source-invalid");
  } catch (error) {
    if (error instanceof LegacySessionRequeueError) throw error;
    if (!nodeError(error, "ENOENT"))
      throw failure("session-requeue-source-invalid");
  }
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.nlink === right.nlink &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function metadataBinding(metadata: BigIntStats): readonly string[] {
  return Object.freeze([
    metadata.dev.toString(),
    metadata.ino.toString(),
    metadata.size.toString(),
    metadata.mode.toString(),
    metadata.uid.toString(),
    metadata.nlink.toString(),
    metadata.mtimeNs.toString(),
    metadata.ctimeNs.toString(),
  ]);
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function safeAbsolute(value: string): boolean {
  return (
    typeof value === "string" &&
    isAbsolute(value) &&
    value.length <= 16 * 1024 &&
    !value.includes("\0") &&
    !value.includes("\n") &&
    !value.includes("\r")
  );
}

function epochSeconds(value: unknown): value is number {
  return (
    nonnegativeInteger(value) &&
    (value as number) <= Math.floor(8.64e15 / 1_000)
  );
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function nonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nodeError(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function failure(
  code: LegacySessionRequeueErrorCode,
): LegacySessionRequeueError {
  return new LegacySessionRequeueError(code);
}

type ParsedCommand =
  | {
      readonly action: "preflight";
      readonly sourceDatabasePath: string;
      readonly installId: string;
      readonly spaceKey: string;
      readonly allowedRoots: readonly string[];
    }
  | {
      readonly action: "apply";
      readonly sourceDatabasePath: string;
      readonly installId: string;
      readonly spaceKey: string;
      readonly allowedRoots: readonly string[];
      readonly approvalDigest: string;
    };

function parseCommand(argv: readonly string[]): ParsedCommand {
  if (
    argv[0] !== "session-requeue" ||
    (argv[1] !== "preflight" && argv[1] !== "apply") ||
    argv.some(
      (value) =>
        value.startsWith("--") &&
        /(?:^|-)(?:api-?key|authorization|bearer|credential|password|secret|token)(?:-|$)/iu.test(
          value.slice(2),
        ),
    )
  ) {
    throw failure("session-requeue-command-invalid");
  }
  const options = new Map<string, string[]>();
  for (let index = 2; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (
      key === undefined ||
      value === undefined ||
      !/^--[a-z][a-z-]*$/u.test(key) ||
      value.startsWith("--")
    ) {
      throw failure("session-requeue-command-invalid");
    }
    options.set(key, [...(options.get(key) ?? []), value]);
  }
  const one = (key: string): string => {
    const values = options.get(key);
    options.delete(key);
    if (values?.length !== 1) throw failure("session-requeue-command-invalid");
    return values[0] as string;
  };
  const sourceDatabasePath = one("--from");
  const installId = one("--install-id");
  const spaceKey = one("--space");
  const allowedRoots = options.get("--root") ?? [];
  options.delete("--root");
  const approval = options.get("--approve");
  options.delete("--approve");
  if (
    options.size !== 0 ||
    !safeAbsolute(sourceDatabasePath) ||
    !SAFE_ID.test(installId) ||
    !SAFE_ID.test(spaceKey) ||
    allowedRoots.length < 1 ||
    allowedRoots.length > MAX_ALLOWED_ROOTS ||
    allowedRoots.some((root) => !safeAbsolute(root))
  ) {
    throw failure("session-requeue-command-invalid");
  }
  if (argv[1] === "preflight") {
    if (approval !== undefined)
      throw failure("session-requeue-command-invalid");
    return {
      action: "preflight",
      sourceDatabasePath,
      installId,
      spaceKey,
      allowedRoots,
    };
  }
  if (approval?.length !== 1 || !/^[a-f0-9]{64}$/u.test(approval[0] ?? "")) {
    throw failure("session-requeue-command-invalid");
  }
  return {
    action: "apply",
    sourceDatabasePath,
    installId,
    spaceKey,
    allowedRoots,
    approvalDigest: approval[0] as string,
  };
}
