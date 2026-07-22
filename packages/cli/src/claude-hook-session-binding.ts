import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  link,
  lstat,
  open,
  readdir,
  rename,
  rm,
  type FileHandle,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { cliError } from "./errors.js";
import { ensurePrivateStateDirectory } from "./local-runtime-config.js";

const STORE_DIRECTORY = "claude-hook-sessions";
const KEY_FILE = "claude-hook-sessions.key";
const BINDING_FORMAT = "memory-cortex/claude-hook-session-binding";
const BINDING_SUFFIX = ".binding.json";
const DENIAL_SUFFIX = ".deny";
const KEY_BYTES = 32;
const MAX_SESSION_ID_LENGTH = 1_024;
const MAX_BINDING_BYTES = 4 * 1_024;
const MAX_ENTRIES = 4_096;
const MAX_SCAN_ENTRIES = 4 * MAX_ENTRIES;
const BINDING_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const SAFE_INSTALL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;

export type ClaudeHookSessionEvent =
  "PreCompact" | "SessionEnd" | "SessionStart" | "UserPromptSubmit";

export type ClaudeHookSessionDecision =
  | { readonly status: "route"; readonly installId: string }
  | { readonly status: "deny"; readonly reason: string };

/**
 * One persisted session binding.
 *
 * Every member here lands on disk in plaintext inside a state directory that
 * sits next to client-confidential ledgers, so the shape is deliberately
 * content-free: a keyed digest of the session id, the policy revision it was
 * decided under, the realm it belongs to, a terminal-capable status, and
 * timestamps. It NEVER carries a cwd, a transcript path, a prompt, or any
 * transcript content — none of that is needed to keep a session in one realm,
 * and all of it would be a leak.
 */
type ClaudeHookSessionBinding = {
  readonly format: typeof BINDING_FORMAT;
  readonly version: 1;
  readonly session: string;
  readonly policyRevision: number;
  readonly installId: string;
  readonly status: "bound" | "quarantined";
  readonly createdAt: number;
  readonly updatedAt: number;
};

export function claudeHookSessionStorePath(stateDirectory: string): string {
  assertAbsolute(stateDirectory);
  return join(stateDirectory, STORE_DIRECTORY);
}

/**
 * Decide the realm for ONE hook invocation, holding the whole session to the
 * realm it was first bound to.
 *
 * Per-event cwd routing alone guarantees at most one realm PER EVENT. The four
 * Claude hook events can observe different cwds, so a session that moves realms
 * mid-flight would otherwise split one transcript across both ledgers. This
 * binds the session on `SessionStart` and forces every later event to agree
 * with that binding AND with the policy revision it was taken under.
 *
 * A disagreement does not re-route: it QUARANTINES the session permanently.
 * Quarantine is terminal precisely so that returning to the original cwd cannot
 * resurrect the binding and resume writing a transcript whose middle went
 * somewhere else.
 */
export async function decideClaudeHookSession(options: {
  readonly stateDirectory: string;
  readonly sessionId: unknown;
  readonly hookEventName: unknown;
  readonly policyRevision: number;
  readonly resolution: ClaudeHookSessionDecision;
  readonly now?: number | undefined;
}): Promise<ClaudeHookSessionDecision> {
  if (!positiveInteger(options.policyRevision)) return deny("policy-invalid");
  if (!safeSessionId(options.sessionId)) return deny("session-invalid");
  if (!safeEventName(options.hookEventName)) return deny("event-invalid");
  const now = options.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now <= 0) return deny("clock-invalid");

  const store = await ensureStore(options.stateDirectory);
  const session = digestSessionId(store, options.sessionId);
  const bindingPath = join(store.directory, `${session}${BINDING_SUFFIX}`);

  let existing = await readBinding(bindingPath, session);

  if (existing === null && options.hookEventName === "SessionStart") {
    // A denied SessionStart deliberately writes NOTHING. There is no realm to
    // bind, and leaving no record means the session stays unbound, so every
    // later event fails closed instead of latching onto a cwd observed after
    // the session already started somewhere unrouted.
    if (options.resolution.status !== "route") return options.resolution;
    await pruneStore(store.directory, now);
    if ((await countEntries(store.directory)) >= MAX_ENTRIES)
      return deny("session-store-full");
    const created = await publishBinding(
      store.directory,
      bindingPath,
      {
        format: BINDING_FORMAT,
        version: 1,
        session,
        policyRevision: options.policyRevision,
        installId: options.resolution.installId,
        status: "bound",
        createdAt: now,
        updatedAt: now,
      },
      "exclusive",
    );
    // Exclusive publication makes the race decidable: exactly one concurrent
    // hook process establishes the binding and every loser reads the winner's,
    // so one session can never be double-bound to two realms.
    if (created !== null)
      return { status: "route", installId: created.installId };
    existing = await readBinding(bindingPath, session);
  }

  if (existing === null) return deny("session-unbound");
  if (existing.status === "quarantined") return deny("session-quarantined");

  if (
    existing.policyRevision !== options.policyRevision ||
    options.resolution.status !== "route" ||
    options.resolution.installId !== existing.installId
  ) {
    return quarantine(store.directory, bindingPath, existing, now);
  }

  return { status: "route", installId: existing.installId };
}

/**
 * Claim the right to emit the single denial diagnostic for a session.
 *
 * Every Claude-enabled install's hook fires for every event, so an unrouted
 * session would otherwise print one identical line per install. The claim is a
 * content-free O_EXCL marker keyed by the same digest as the binding, pruned on
 * the same TTL and counted against the same cap.
 */
export async function claimClaudeHookDenialDiagnostic(options: {
  readonly stateDirectory: string;
  readonly sessionId: unknown;
  readonly now?: number | undefined;
}): Promise<boolean> {
  if (!safeSessionId(options.sessionId)) return true;
  const now = options.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now <= 0) return true;
  try {
    const store = await ensureStore(options.stateDirectory);
    const session = digestSessionId(store, options.sessionId);
    const claimPath = join(store.directory, `${session}${DENIAL_SUFFIX}`);
    if ((await countEntries(store.directory)) >= MAX_ENTRIES) return false;
    const handle = await open(
      claimPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        noFollowFlag(),
      0o600,
    );
    await handle.close();
    return true;
  } catch {
    return false;
  }
}

async function ensureStore(stateDirectory: string): Promise<{
  readonly directory: string;
  readonly key: Buffer;
}> {
  assertAbsolute(stateDirectory);
  const stateRoot = await ensurePrivateStateDirectory(stateDirectory);
  const directory = await ensurePrivateStateDirectory(
    join(stateRoot, STORE_DIRECTORY),
  );
  return { directory, key: await ensureDigestKey(stateRoot) };
}

/**
 * The digest key exists so the store holds no raw session identifiers. It is
 * created exclusively, and a loser of the creation race simply reads the
 * winner's key, so every process in the install derives identical digests.
 */
async function ensureDigestKey(stateRoot: string): Promise<Buffer> {
  const keyPath = join(stateRoot, KEY_FILE);
  const existing = await readDigestKey(keyPath);
  if (existing !== null) return existing;
  const temporary = join(
    stateRoot,
    `.claude-hook-sessions-${randomUUID()}.tmp`,
  );
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        noFollowFlag(),
      0o600,
    );
    await handle.chmod(0o600);
    await handle.writeFile(randomBytes(KEY_BYTES));
    await handle.sync();
    await handle.close();
    handle = undefined;
    await link(temporary, keyPath).catch((error: unknown) => {
      if (!isFilesystemCode(error, "EEXIST")) throw error;
    });
  } catch (error) {
    if (isCliError(error)) throw error;
    throw cliError("state-write-failed", true);
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  const created = await readDigestKey(keyPath);
  if (created === null) throw cliError("state-write-failed", true);
  return created;
}

async function readDigestKey(path: string): Promise<Buffer | null> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | noFollowFlag());
    const metadata = await handle.stat();
    assertPrivateFile(metadata);
    if (metadata.size !== KEY_BYTES) throw cliError("state-invalid");
    const buffer = Buffer.alloc(KEY_BYTES);
    const read = await handle.read(buffer, 0, KEY_BYTES, 0);
    if (read.bytesRead !== KEY_BYTES) throw cliError("state-invalid");
    return buffer;
  } catch (error) {
    if (isFilesystemCode(error, "ENOENT") && handle === undefined) return null;
    if (isCliError(error)) throw error;
    throw cliError("state-permissions");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function digestSessionId(
  store: { readonly key: Buffer },
  sessionId: string,
): string {
  return createHmac("sha256", store.key)
    .update(Buffer.from(sessionId, "utf8"))
    .digest("hex");
}

async function readBinding(
  path: string,
  session: string,
): Promise<ClaudeHookSessionBinding | null> {
  let handle: FileHandle | undefined;
  let text: string;
  try {
    handle = await open(path, constants.O_RDONLY | noFollowFlag());
    const metadata = await handle.stat();
    assertPrivateFile(metadata);
    if (metadata.size < 1 || metadata.size > MAX_BINDING_BYTES)
      throw cliError("state-invalid");
    const buffer = Buffer.alloc(metadata.size);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const read = await handle.read(
        buffer,
        offset,
        buffer.byteLength - offset,
        offset,
      );
      if (read.bytesRead === 0) throw cliError("state-invalid");
      offset += read.bytesRead;
    }
    text = new TextDecoder("utf8", { fatal: true }).decode(buffer);
  } catch (error) {
    if (isFilesystemCode(error, "ENOENT") && handle === undefined) return null;
    if (isCliError(error)) throw error;
    throw cliError("state-permissions");
  } finally {
    await handle?.close().catch(() => undefined);
  }

  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw cliError("state-invalid");
  }
  if (!validBinding(value) || value.session !== session)
    throw cliError("state-invalid");
  return value;
}

async function quarantine(
  directory: string,
  path: string,
  existing: ClaudeHookSessionBinding,
  now: number,
): Promise<ClaudeHookSessionDecision> {
  // The quarantine record keeps the ORIGINAL realm and revision so the store
  // stays self-describing, and only flips the status. Two racing writers
  // therefore publish semantically identical terminal records.
  await publishBinding(
    directory,
    path,
    { ...existing, status: "quarantined", updatedAt: now },
    "replace",
  );
  return deny("session-quarantined");
}

async function publishBinding(
  directory: string,
  path: string,
  binding: ClaudeHookSessionBinding,
  mode: "exclusive" | "replace",
): Promise<ClaudeHookSessionBinding | null> {
  const bytes = Buffer.from(`${JSON.stringify(binding)}\n`, "utf8");
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_BINDING_BYTES)
    throw cliError("state-invalid");
  const temporary = join(directory, `.binding-${randomUUID()}.tmp`);
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        noFollowFlag(),
      0o600,
    );
    await handle.chmod(0o600);
    assertPrivateFile(await handle.stat());
    await handle.writeFile(bytes);
    await handle.sync();
    const complete = await handle.stat();
    if (complete.size !== bytes.byteLength)
      throw cliError("state-write-failed");
    await handle.close();
    handle = undefined;
    if (mode === "exclusive") {
      try {
        await link(temporary, path);
      } catch (error) {
        if (isFilesystemCode(error, "EEXIST")) return null;
        throw error;
      }
    } else {
      await rename(temporary, path);
    }
    await syncDirectory(directory);
    return binding;
  } catch (error) {
    if (isCliError(error)) throw error;
    throw cliError("state-write-failed", true);
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function pruneStore(directory: string, now: number): Promise<void> {
  let names: readonly string[];
  try {
    names = await readdir(directory);
  } catch {
    throw cliError("state-permissions");
  }
  if (names.length > MAX_SCAN_ENTRIES) throw cliError("state-invalid");
  for (const name of names) {
    if (!storeEntryName(name)) continue;
    const path = join(directory, name);
    let metadata: Stats;
    try {
      metadata = await lstat(path);
    } catch (error) {
      if (isFilesystemCode(error, "ENOENT")) continue;
      throw cliError("state-permissions");
    }
    if (!metadata.isFile()) continue;
    const age = now - metadata.mtimeMs;
    if (age <= BINDING_TTL_MS) continue;
    await rm(path, { force: true }).catch(() => undefined);
  }
}

async function countEntries(directory: string): Promise<number> {
  let names: readonly string[];
  try {
    names = await readdir(directory);
  } catch {
    throw cliError("state-permissions");
  }
  return names.filter((name) => storeEntryName(name)).length;
}

function storeEntryName(name: string): boolean {
  if (name.endsWith(BINDING_SUFFIX))
    return DIGEST.test(name.slice(0, -BINDING_SUFFIX.length));
  if (name.endsWith(DENIAL_SUFFIX))
    return DIGEST.test(name.slice(0, -DENIAL_SUFFIX.length));
  return false;
}

function validBinding(value: unknown): value is ClaudeHookSessionBinding {
  return (
    record(value) &&
    exactKeys(value, [
      "createdAt",
      "format",
      "installId",
      "policyRevision",
      "session",
      "status",
      "updatedAt",
      "version",
    ]) &&
    value["format"] === BINDING_FORMAT &&
    value["version"] === 1 &&
    typeof value["session"] === "string" &&
    DIGEST.test(value["session"]) &&
    positiveInteger(value["policyRevision"]) &&
    typeof value["installId"] === "string" &&
    SAFE_INSTALL_ID.test(value["installId"]) &&
    (value["status"] === "bound" || value["status"] === "quarantined") &&
    positiveInteger(value["createdAt"]) &&
    positiveInteger(value["updatedAt"])
  );
}

function deny(reason: string): ClaudeHookSessionDecision {
  return { status: "deny", reason };
}

function safeSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SESSION_ID_LENGTH &&
    !value.includes("\0")
  );
}

function safeEventName(value: unknown): value is ClaudeHookSessionEvent {
  return (
    value === "PreCompact" ||
    value === "SessionEnd" ||
    value === "SessionStart" ||
    value === "UserPromptSubmit"
  );
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function exactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key))
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAbsolute(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    !isAbsolute(value)
  ) {
    throw cliError("command-invalid");
  }
}

function assertPrivateFile(metadata: Stats): void {
  if (
    !metadata.isFile() ||
    !isOwnedByCurrentUser(metadata.uid) ||
    !isPrivateMode(metadata.mode, 0o600)
  ) {
    throw cliError("state-permissions");
  }
}

function noFollowFlag(): number {
  return process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
}

function isOwnedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== "function" || uid === process.getuid();
}

function isPrivateMode(mode: number, expected: number): boolean {
  return process.platform === "win32" || (mode & 0o777) === expected;
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | noFollowFlag(),
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function isCliError(error: unknown): error is Error {
  return error instanceof Error && error.name === "CliRuntimeError";
}

function isFilesystemCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}
