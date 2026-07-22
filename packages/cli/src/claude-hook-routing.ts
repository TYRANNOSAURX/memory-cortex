import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  lstat,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, parse, relative, sep } from "node:path";

import { cliError } from "./errors.js";
import { withLocalLifecycleLock } from "./local-durable-runtime.js";
import {
  ensurePrivateStateDirectory,
  readLocalRuntimeConfig,
} from "./local-runtime-config.js";

const POLICY_FILE = "claude-hook-routing.json";
const ROUTING_REQUIRED_MARKER = "routing-required";
const POLICY_FORMAT = "memory-cortex/claude-hook-routing";
const MAX_POLICY_BYTES = 64 * 1_024;
const MAX_RULES = 64;
const MAX_PATH_LENGTH = 4_096;
const SAFE_INSTALL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const ROUTING_POLICY_LOCK_INSTALL_ID = "claude-hook-routing-global";
const ROUTING_POLICY_LOCK_TIMEOUT_MS = 5_000;

export type ClaudeHookRoutingPolicy = {
  readonly format: "memory-cortex/claude-hook-routing";
  readonly version: 1;
  readonly revision: number;
  readonly rules: readonly {
    readonly root: string;
    readonly installId: string;
  }[];
};

/**
 * A policy plus the roots that could not be canonicalized when it was read.
 * Unavailability is carried IN THE DATA, never in a side table keyed on object
 * identity: a structurally equal copy must deny exactly like the original.
 */
export type ValidatedClaudeHookRoutingPolicy = {
  readonly policy: ClaudeHookRoutingPolicy;
  readonly unresolvableRoots: readonly string[];
};

type ClaudeHookRealmResolution =
  | { readonly status: "route"; readonly installId: string }
  | { readonly status: "deny"; readonly reason: string };

export function claudeHookRoutingPolicyPath(stateDirectory: string): string {
  assertStateDirectory(stateDirectory);
  return join(stateDirectory, POLICY_FILE);
}

export function routingRequiredMarkerPath(stateDirectory: string): string {
  assertStateDirectory(stateDirectory);
  return join(stateDirectory, ROUTING_REQUIRED_MARKER);
}

export async function isRoutingRequired(
  stateDirectory: string,
): Promise<boolean> {
  const stateRoot = await ensurePrivateStateDirectory(stateDirectory);
  const markerPath = join(stateRoot, ROUTING_REQUIRED_MARKER);
  let handle: FileHandle | undefined;
  try {
    handle = await open(markerPath, constants.O_RDONLY | noFollowFlag());
    const metadata = await handle.stat();
    assertPrivateFile(metadata);
    const current = await lstat(markerPath);
    assertSameFile(metadata, current);
    return true;
  } catch (error) {
    if (
      isFilesystemCode(error, "ENOENT") &&
      handle === undefined &&
      (await pathIsAbsent(markerPath))
    ) {
      return false;
    }
    if (isCliError(error)) throw error;
    throw cliError("state-permissions");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Latch routing enforcement ON, permanently and idempotently.
 *
 * "Missing policy file = legacy behavior" is the footgun this closes: without a
 * sticky marker, deleting one JSON file silently restores the forbidden
 * dual-realm broadcast. The marker is created exclusively BEFORE a second
 * Claude-enabled install registers hook entries, so the window in which two
 * installs are registered but routing is unenforced never exists.
 *
 * An already-present marker is success. Nothing in this module ever removes it.
 */
export async function requireClaudeHookRouting(
  stateDirectory: string,
): Promise<void> {
  const stateRoot = await ensurePrivateStateDirectory(stateDirectory);
  const markerPath = join(stateRoot, ROUTING_REQUIRED_MARKER);
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      markerPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        noFollowFlag(),
      0o600,
    );
    await handle.chmod(0o600);
    await handle.writeFile(
      Buffer.from(`${POLICY_FORMAT}/routing-required\n`, "utf8"),
    );
    await handle.sync();
    await handle.close();
    handle = undefined;
    await syncDirectory(stateRoot);
  } catch (error) {
    if (isFilesystemCode(error, "EEXIST")) return;
    if (isCliError(error)) throw error;
    throw cliError("state-write-failed", true);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function readClaudeHookRoutingPolicy(
  stateDirectory: string,
): Promise<ValidatedClaudeHookRoutingPolicy | null> {
  const stateRoot = await ensurePrivateStateDirectory(stateDirectory);
  const policyPath = join(stateRoot, POLICY_FILE);
  let handle: FileHandle | undefined;
  let bytes: Uint8Array;
  try {
    handle = await open(policyPath, constants.O_RDONLY | noFollowFlag());
    const metadata = await handle.stat();
    assertPrivateFile(metadata);
    if (metadata.size < 1 || metadata.size > MAX_POLICY_BYTES)
      throw cliError("state-invalid");
    const buffer = Buffer.alloc(metadata.size);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const result = await handle.read(
        buffer,
        offset,
        buffer.byteLength - offset,
        offset,
      );
      if (result.bytesRead === 0) throw cliError("state-invalid");
      offset += result.bytesRead;
    }
    const after = await handle.stat();
    assertPrivateFile(after);
    const current = await lstat(policyPath);
    assertSameFile(metadata, after);
    assertSameFile(after, current);
    bytes = Uint8Array.from(buffer);
  } catch (error) {
    if (
      isFilesystemCode(error, "ENOENT") &&
      handle === undefined &&
      (await pathIsAbsent(policyPath))
    ) {
      return null;
    }
    if (isCliError(error)) throw error;
    throw cliError("state-permissions");
  } finally {
    await handle?.close().catch(() => undefined);
  }

  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(bytes),
    ) as unknown;
  } catch {
    throw cliError("state-invalid");
  }
  return validatePolicy(value, "read");
}

export async function writeClaudeHookRoutingPolicy(
  stateDirectory: string,
  policy: ClaudeHookRoutingPolicy,
  knownInstallIds?: ReadonlySet<string>,
): Promise<void> {
  assertStateDirectory(stateDirectory);
  // Canonicalize BEFORE locking. withLocalLifecycleLock derives its lock file
  // from the path it is handed and only resolve()s it, so two callers naming
  // the same directory through different symlinked components would otherwise
  // take different locks and race this compare-and-swap.
  const stateRoot = await ensurePrivateStateDirectory(stateDirectory);
  await withLocalLifecycleLock(
    {
      installId: ROUTING_POLICY_LOCK_INSTALL_ID,
      stateDirectory: stateRoot,
      busyTimeoutMs: ROUTING_POLICY_LOCK_TIMEOUT_MS,
    },
    async () => {
      const installs = await determineKnownInstallIds(
        stateRoot,
        knownInstallIds,
      );
      const validated = await validatePolicy(policy, "write", installs);
      const revisionFloor = await readRevisionFloor(stateRoot);
      if (
        revisionFloor !== undefined &&
        validated.policy.revision <= revisionFloor
      )
        throw cliError("command-invalid");
      await writeValidatedPolicy(stateRoot, validated.policy);
    },
  );
}

/**
 * The compare-and-swap only needs the revision NUMBER, so CONTENT invalidity
 * must not brick the write path — a corrupt or newly-illegal policy has to stay
 * repairable without a manual `rm`. OWNERSHIP invalidity still propagates, so a
 * foreign-owned, wrong-mode, or symlinked policy file is never overwritten.
 */
async function readRevisionFloor(
  stateRoot: string,
): Promise<number | undefined> {
  try {
    const existing = await readClaudeHookRoutingPolicy(stateRoot);
    return existing?.policy.revision;
  } catch (error) {
    if (isCliErrorCode(error, "state-invalid")) return undefined;
    throw error;
  }
}

export async function resolveClaudeHookRealmFromState(
  stateDirectory: string,
  cwd: string,
): Promise<ClaudeHookRealmResolution> {
  const validated = await readClaudeHookRoutingPolicy(stateDirectory);
  if (validated === null) return deny("policy-missing");
  return resolveClaudeHookRealm(validated, cwd);
}

export async function resolveClaudeHookRealm(
  validated: ValidatedClaudeHookRoutingPolicy,
  cwd: string,
): Promise<ClaudeHookRealmResolution> {
  if (!safeAbsolutePath(cwd)) return deny("cwd-invalid");

  let canonicalHome: string;
  try {
    canonicalHome = await canonicalHomeDirectory();
  } catch {
    return deny("policy-invalid");
  }
  if (!runtimeValidatedPolicy(validated, canonicalHome))
    return deny("policy-invalid");

  const policy = validated.policy;
  const unavailableRoots = new Set(validated.unresolvableRoots);

  let canonicalCwd: string;
  try {
    canonicalCwd = await realpath(cwd);
  } catch {
    const storedSelection = selectRule(policy, cwd, unavailableRoots);
    if (storedSelection.status === "invalid") return deny("policy-invalid");
    if (storedSelection.status === "selected" && storedSelection.unavailable) {
      return deny("root-unavailable");
    }
    return deny("cwd-unresolvable");
  }

  const selected = selectRule(policy, canonicalCwd, unavailableRoots);
  if (selected.status === "invalid") return deny("policy-invalid");
  if (selected.status === "none") return deny("no-match");
  if (selected.status === "tied") return deny("ambiguous-match");
  if (selected.unavailable) return deny("root-unavailable");
  return { status: "route", installId: selected.installId };
}

async function validatePolicy(
  value: unknown,
  source: "read" | "write",
  knownInstallIds?: ReadonlySet<string>,
): Promise<ValidatedClaudeHookRoutingPolicy> {
  const invalidCode = source === "read" ? "state-invalid" : "command-invalid";
  if (
    !record(value) ||
    !exactKeys(value, ["format", "revision", "rules", "version"]) ||
    value["format"] !== POLICY_FORMAT ||
    value["version"] !== 1 ||
    !positiveInteger(value["revision"]) ||
    !Array.isArray(value["rules"]) ||
    value["rules"].length > MAX_RULES
  ) {
    throw cliError(invalidCode);
  }

  const rules: { readonly root: string; readonly installId: string }[] = [];
  const canonicalRoots = new Set<string>();
  const unavailableRoots = new Set<string>();
  let canonicalHome: string | undefined;
  for (const candidate of value["rules"]) {
    if (
      !record(candidate) ||
      !exactKeys(candidate, ["installId", "root"]) ||
      !safeAbsolutePath(candidate["root"]) ||
      typeof candidate["installId"] !== "string" ||
      !SAFE_INSTALL_ID.test(candidate["installId"])
    ) {
      throw cliError(invalidCode);
    }
    if (
      source === "write" &&
      (knownInstallIds === undefined ||
        !knownInstallIds.has(candidate["installId"]))
    ) {
      throw cliError(invalidCode);
    }
    let canonicalRoot: string;
    let unavailable = false;
    try {
      canonicalRoot = await realpath(candidate["root"]);
    } catch (error) {
      if (source === "read" && isFilesystemCode(error, "ENOENT")) {
        canonicalRoot = candidate["root"];
        unavailable = true;
      } else {
        throw cliError(invalidCode);
      }
    }
    if (
      source === "read" &&
      !unavailable &&
      canonicalRoot !== candidate["root"]
    )
      throw cliError(invalidCode);
    if (!unavailable) {
      try {
        if (!(await stat(canonicalRoot)).isDirectory())
          throw cliError(invalidCode);
      } catch (error) {
        if (isCliError(error)) throw error;
        throw cliError(invalidCode);
      }
    }
    canonicalHome ??= await canonicalHomeDirectory().catch(() => {
      throw cliError(invalidCode);
    });
    if (
      !safeCanonicalRoot(canonicalRoot, canonicalHome) ||
      canonicalRoots.has(canonicalRoot)
    ) {
      throw cliError(invalidCode);
    }
    canonicalRoots.add(canonicalRoot);
    if (unavailable) unavailableRoots.add(canonicalRoot);
    rules.push({
      root: canonicalRoot,
      installId: candidate["installId"],
    });
  }

  const policy = Object.freeze({
    format: POLICY_FORMAT,
    version: 1,
    revision: value["revision"],
    rules: Object.freeze(
      rules.map((rule) =>
        Object.freeze({ root: rule.root, installId: rule.installId }),
      ),
    ),
  });
  return Object.freeze({
    policy,
    unresolvableRoots: Object.freeze([...unavailableRoots]),
  });
}

async function determineKnownInstallIds(
  stateDirectory: string,
  injected: ReadonlySet<string> | undefined,
): Promise<ReadonlySet<string>> {
  try {
    if (injected !== undefined) {
      const known = new Set(injected);
      if ([...known].some((installId) => !SAFE_INSTALL_ID.test(installId)))
        throw cliError("command-invalid");
      return known;
    }

    const known = new Set<string>();
    const names = await readdir(stateDirectory);
    for (const name of names) {
      if (!name.endsWith(".local.json")) continue;
      const config = await readLocalRuntimeConfig(join(stateDirectory, name));
      known.add(config.installId);
    }
    return known;
  } catch {
    throw cliError("command-invalid");
  }
}

async function writeValidatedPolicy(
  stateRoot: string,
  policy: ClaudeHookRoutingPolicy,
): Promise<void> {
  const policyPath = join(stateRoot, POLICY_FILE);
  const bytes = Buffer.from(`${JSON.stringify(policy, null, 2)}\n`, "utf8");
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_POLICY_BYTES)
    throw cliError("command-invalid");
  const temporary = join(stateRoot, `.claude-hook-routing-${randomUUID()}.tmp`);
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
    assertPrivateFile(complete);
    if (complete.size !== bytes.byteLength) throw cliError("state-permissions");
    await handle.close();
    handle = undefined;
    await rename(temporary, policyPath);
    const committed = await lstat(policyPath);
    assertPrivateFile(committed);
    if (committed.size !== bytes.byteLength)
      throw cliError("state-permissions");
    await syncDirectory(stateRoot);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    if (isCliError(error)) throw error;
    throw cliError("state-write-failed", true);
  }
}

function selectRule(
  policy: ClaudeHookRoutingPolicy,
  cwd: string,
  unavailableRoots: ReadonlySet<string>,
):
  | { readonly status: "invalid" }
  | { readonly status: "none" }
  | { readonly status: "tied" }
  | {
      readonly status: "selected";
      readonly installId: string;
      readonly unavailable: boolean;
    } {
  let selected:
    | {
        readonly rootLength: number;
        readonly installId: string;
        readonly unavailable: boolean;
      }
    | undefined;
  let tied = false;
  for (const rule of policy.rules) {
    if (!safeAbsolutePath(rule.root)) return { status: "invalid" };
    if (!pathIsWithin(rule.root, cwd)) continue;
    const rootLength = rule.root.length;
    if (selected === undefined || rootLength > selected.rootLength) {
      selected = {
        rootLength,
        installId: rule.installId,
        unavailable: unavailableRoots.has(rule.root),
      };
      tied = false;
    } else if (rootLength === selected.rootLength) {
      tied = true;
    }
  }
  if (selected === undefined) return { status: "none" };
  if (tied) return { status: "tied" };
  return {
    status: "selected",
    installId: selected.installId,
    unavailable: selected.unavailable,
  };
}

function runtimeValidatedPolicy(
  value: unknown,
  canonicalHome: string,
): value is ValidatedClaudeHookRoutingPolicy {
  if (
    !record(value) ||
    !exactKeys(value, ["policy", "unresolvableRoots"]) ||
    !Array.isArray(value["unresolvableRoots"]) ||
    value["unresolvableRoots"].length > MAX_RULES ||
    !value["unresolvableRoots"].every((root) =>
      safeCanonicalRoot(root, canonicalHome),
    )
  ) {
    return false;
  }
  return runtimePolicy(value["policy"], canonicalHome);
}

function runtimePolicy(
  value: unknown,
  canonicalHome: string,
): value is ClaudeHookRoutingPolicy {
  if (
    !record(value) ||
    !exactKeys(value, ["format", "revision", "rules", "version"]) ||
    value["format"] !== POLICY_FORMAT ||
    value["version"] !== 1 ||
    !positiveInteger(value["revision"]) ||
    !Array.isArray(value["rules"]) ||
    value["rules"].length > MAX_RULES
  ) {
    return false;
  }
  const roots = new Set<string>();
  for (const rule of value["rules"]) {
    if (
      !record(rule) ||
      !exactKeys(rule, ["installId", "root"]) ||
      !safeCanonicalRoot(rule["root"], canonicalHome) ||
      typeof rule["installId"] !== "string" ||
      !SAFE_INSTALL_ID.test(rule["installId"]) ||
      roots.has(rule["root"])
    ) {
      return false;
    }
    roots.add(rule["root"]);
  }
  return true;
}

async function canonicalHomeDirectory(): Promise<string> {
  const canonicalHome = await realpath(homedir());
  if (
    !safeAbsolutePath(canonicalHome) ||
    !(await stat(canonicalHome)).isDirectory()
  ) {
    throw cliError("state-invalid");
  }
  return canonicalHome;
}

function safeCanonicalRoot(
  value: unknown,
  canonicalHome: string,
): value is string {
  if (!safeAbsolutePath(value)) return false;
  const filesystemRoot = parse(value).root;
  const components = value
    .slice(filesystemRoot.length)
    .split(sep)
    .filter((component) => component.length > 0);
  return (
    value !== filesystemRoot &&
    components.length >= 2 &&
    normalize(value) === value &&
    !value.endsWith(sep) &&
    // STRICT descendant. The home directory itself is a catch-all that would
    // swallow every unrouted cwd into whichever realm claimed it.
    value !== canonicalHome &&
    pathIsWithin(canonicalHome, value)
  );
}

function deny(reason: string): ClaudeHookRealmResolution {
  return { status: "deny", reason };
}

function pathIsWithin(root: string, candidate: string): boolean {
  const remainder = relative(root, candidate);
  return (
    remainder === "" ||
    (!isAbsolute(remainder) &&
      remainder !== ".." &&
      !remainder.startsWith(`..${sep}`))
  );
}

function safeAbsolutePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PATH_LENGTH &&
    isAbsolute(value) &&
    !value.includes("\0")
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

function assertStateDirectory(value: unknown): asserts value is string {
  if (!safeAbsolutePath(value)) throw cliError("command-invalid");
}

function assertPrivateFile(metadata: Stats): void {
  if (
    !metadata.isFile() ||
    metadata.nlink !== 1 ||
    !isOwnedByCurrentUser(metadata.uid) ||
    !isPrivateMode(metadata.mode, 0o600)
  ) {
    throw cliError("state-permissions");
  }
}

function assertSameFile(expected: Stats, current: Stats): void {
  if (
    current.isSymbolicLink() ||
    expected.dev !== current.dev ||
    expected.ino !== current.ino ||
    expected.size !== current.size ||
    expected.mtimeMs !== current.mtimeMs ||
    expected.ctimeMs !== current.ctimeMs ||
    expected.nlink !== current.nlink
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

function isCliErrorCode(error: unknown, code: string): boolean {
  return (
    isCliError(error) &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

function isFilesystemCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

async function pathIsAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (isFilesystemCode(error, "ENOENT")) return true;
    throw cliError("state-permissions");
  }
}
