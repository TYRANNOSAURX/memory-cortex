import { createHash, randomUUID } from "node:crypto";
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
import { dirname, isAbsolute, join } from "node:path";

import type { LocalRestoreOwnership } from "@memory-cortex/local-backup";

import { cliError } from "./errors.js";

const MAX_ACTIVATION_STATE_BYTES = 32 * 1024;
const SHA256 = /^[a-f0-9]{64}$/u;
const UUID_V4 =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export interface LocalRestoreActivationBinding {
  readonly installId: string;
  readonly snapshotRoot: string;
  readonly targetRoot: string;
  readonly approvalDigest: string;
  readonly configSha256: string;
  readonly snapshotIdentitySha256: string;
}

export interface LocalRestoreActivationState extends LocalRestoreActivationBinding {
  readonly format: "memory-cortex/local-restore-activation";
  readonly version: 1;
  readonly activationId: string;
  readonly createdAt: string;
  readonly credentialsReset: boolean;
  readonly status: "activating" | "complete";
}

export function localRestoreActivationPath(
  stateDirectory: string,
  installId: string,
  approvalDigest: string,
): string {
  if (
    !isAbsolute(stateDirectory) ||
    !SAFE_ID.test(installId) ||
    !SHA256.test(approvalDigest)
  )
    throw cliError("input-invalid");
  return join(
    stateDirectory,
    `${installId}.restore-activation-${approvalDigest}.json`,
  );
}

export function localRestoreBindingSha256(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex");
}

export async function readLocalRestoreActivation(
  path: string,
): Promise<LocalRestoreActivationState | null> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | noFollowFlag());
    const beforePath = await lstat(path);
    const before = await handle.stat();
    assertPrivateFile(beforePath, [1, 2]);
    assertPrivateFile(before, [1, 2]);
    if (!sameIdentity(beforePath, before)) throw cliError("state-busy", true);
    if (before.size < 2 || before.size > MAX_ACTIVATION_STATE_BYTES)
      throw cliError("state-invalid");
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const result = await handle.read(
        bytes,
        offset,
        bytes.byteLength - offset,
        offset,
      );
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    const after = await handle.stat();
    const afterPath = await lstat(path);
    if (
      offset !== bytes.byteLength ||
      !sameStableFile(before, after) ||
      !sameStableFile(after, afterPath)
    )
      throw cliError("state-busy", true);
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        new TextDecoder("utf8", { fatal: true }).decode(bytes),
      ) as unknown;
    } catch {
      throw cliError("state-invalid");
    }
    const state = parseActivationState(parsed);
    if (after.nlink === 2) await recoverPublishedCreateLink(path, after);
    return state;
  } catch (error) {
    if (nodeError(error, "ENOENT")) return null;
    if (isCliError(error)) throw error;
    throw cliError("state-invalid");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function createLocalRestoreActivation(
  path: string,
  binding: LocalRestoreActivationBinding,
  now: Date,
  randomId: () => string = randomUUID,
): Promise<LocalRestoreActivationState> {
  assertBinding(binding);
  if (!Number.isFinite(now.getTime())) throw cliError("state-invalid");
  const state: LocalRestoreActivationState = {
    format: "memory-cortex/local-restore-activation",
    version: 1,
    activationId: validUuid(randomId()),
    createdAt: validTimestamp(now.toISOString()),
    credentialsReset: false,
    status: "activating",
    ...binding,
  };
  await writeExclusive(path, state);
  return Object.freeze(state);
}

export async function markLocalRestoreCredentialsReset(
  path: string,
  expected: LocalRestoreActivationState,
): Promise<LocalRestoreActivationState> {
  const current = await requireMatchingActivation(path, expected);
  if (current.credentialsReset) return current;
  const next: LocalRestoreActivationState = {
    ...current,
    credentialsReset: true,
  };
  await replaceExact(path, current, next);
  return Object.freeze(next);
}

export async function completeLocalRestoreActivation(
  path: string,
  expected: LocalRestoreActivationState,
): Promise<LocalRestoreActivationState> {
  const current = await requireMatchingActivation(path, expected);
  if (current.status === "complete") return current;
  const complete: LocalRestoreActivationState = {
    ...current,
    status: "complete",
  };
  await replaceExact(path, current, complete);
  return Object.freeze(complete);
}

export async function requireMatchingActivation(
  path: string,
  expected: LocalRestoreActivationBinding | LocalRestoreActivationState,
): Promise<LocalRestoreActivationState> {
  const current = await readLocalRestoreActivation(path);
  if (current === null || !sameBinding(current, expected))
    throw cliError("restore-consent-drift");
  if (
    "activationId" in expected &&
    (current.activationId !== expected.activationId ||
      current.createdAt !== expected.createdAt ||
      current.credentialsReset !== expected.credentialsReset ||
      current.status !== expected.status)
  )
    throw cliError("restore-consent-drift");
  return current;
}

export function localRestoreOwnership(
  state: LocalRestoreActivationState,
): LocalRestoreOwnership {
  return Object.freeze({
    format: "memory-cortex/local-restore-ownership",
    version: 1,
    activationId: state.activationId,
    bindingSha256: state.approvalDigest,
  });
}

function parseActivationState(value: unknown): LocalRestoreActivationState {
  if (!record(value)) throw cliError("state-invalid");
  const expectedKeys = [
    "activationId",
    "approvalDigest",
    "configSha256",
    "createdAt",
    "credentialsReset",
    "format",
    "installId",
    "snapshotIdentitySha256",
    "snapshotRoot",
    "status",
    "targetRoot",
    "version",
  ].sort();
  if (Object.keys(value).sort().join("\0") !== expectedKeys.join("\0"))
    throw cliError("state-invalid");
  const binding: LocalRestoreActivationBinding = {
    installId: string(value["installId"]),
    snapshotRoot: string(value["snapshotRoot"]),
    targetRoot: string(value["targetRoot"]),
    approvalDigest: string(value["approvalDigest"]),
    configSha256: string(value["configSha256"]),
    snapshotIdentitySha256: string(value["snapshotIdentitySha256"]),
  };
  assertBinding(binding);
  if (
    value["format"] !== "memory-cortex/local-restore-activation" ||
    value["version"] !== 1 ||
    typeof value["credentialsReset"] !== "boolean" ||
    (value["status"] !== "activating" && value["status"] !== "complete")
  )
    throw cliError("state-invalid");
  return Object.freeze({
    format: "memory-cortex/local-restore-activation",
    version: 1,
    activationId: validUuid(value["activationId"]),
    createdAt: validTimestamp(value["createdAt"]),
    credentialsReset: value["credentialsReset"],
    status: value["status"],
    ...binding,
  });
}

function assertBinding(value: LocalRestoreActivationBinding): void {
  if (
    !SAFE_ID.test(value.installId) ||
    !safeAbsolutePath(value.snapshotRoot) ||
    !safeAbsolutePath(value.targetRoot) ||
    !SHA256.test(value.approvalDigest) ||
    !SHA256.test(value.configSha256) ||
    !SHA256.test(value.snapshotIdentitySha256)
  )
    throw cliError("state-invalid");
}

function safeAbsolutePath(value: string): boolean {
  return (
    isAbsolute(value) &&
    value.length <= 4_096 &&
    !value.includes("\0") &&
    !value.includes("\r") &&
    !value.includes("\n")
  );
}

function sameBinding(
  left: LocalRestoreActivationBinding,
  right: LocalRestoreActivationBinding,
): boolean {
  return (
    left.installId === right.installId &&
    left.snapshotRoot === right.snapshotRoot &&
    left.targetRoot === right.targetRoot &&
    left.approvalDigest === right.approvalDigest &&
    left.configSha256 === right.configSha256 &&
    left.snapshotIdentitySha256 === right.snapshotIdentitySha256
  );
}

async function writeExclusive(
  path: string,
  state: LocalRestoreActivationState,
): Promise<void> {
  const temporary = join(
    dirname(path),
    `${activationStagePrefix(path)}${randomUUID()}.create`,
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
    assertPrivateFile(await handle.stat());
    await handle.writeFile(serialize(state));
    await handle.sync();
    await handle.close();
    handle = undefined;
    await link(temporary, path);
    await syncDirectory(dirname(path));
    await rm(temporary);
    await syncDirectory(dirname(path));
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    if (nodeError(error, "EEXIST")) throw cliError("state-busy", true);
    if (isCliError(error)) throw error;
    throw cliError("state-write-failed", true);
  }
}

async function replaceExact(
  path: string,
  expected: LocalRestoreActivationState,
  next: LocalRestoreActivationState,
): Promise<void> {
  await requireMatchingActivation(path, expected);
  const temporary = join(
    dirname(path),
    `${activationStagePrefix(path)}${randomUUID()}.tmp`,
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
    assertPrivateFile(await handle.stat());
    await handle.writeFile(serialize(next));
    await handle.sync();
    await handle.close();
    handle = undefined;
    await requireMatchingActivation(path, expected);
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    if (isCliError(error)) throw error;
    throw cliError("state-write-failed", true);
  }
}

function serialize(value: LocalRestoreActivationState): Uint8Array {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  if (bytes.byteLength > MAX_ACTIVATION_STATE_BYTES)
    throw cliError("state-invalid");
  return bytes;
}

async function recoverPublishedCreateLink(
  path: string,
  expected: Stats,
): Promise<void> {
  const parent = dirname(path);
  const prefix = activationStagePrefix(path);
  const candidates = (await readdir(parent)).filter(
    (name) => name.startsWith(prefix) && name.endsWith(".create"),
  );
  let recovered = false;
  for (const name of candidates) {
    const candidate = join(parent, name);
    const metadata = await lstat(candidate).catch(() => undefined);
    if (metadata === undefined || !sameIdentity(metadata, expected)) continue;
    assertPrivateFile(metadata, [2]);
    await rm(candidate);
    recovered = true;
    break;
  }
  if (!recovered) throw cliError("state-permissions");
  await syncDirectory(parent);
  const final = await lstat(path);
  assertPrivateFile(final);
  if (!sameIdentity(final, expected)) throw cliError("state-busy", true);
}

function activationStagePrefix(path: string): string {
  const pathDigest = createHash("sha256")
    .update(path, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `.restore-activation-${pathDigest}.`;
}

function assertPrivateFile(
  metadata: Stats,
  allowedLinks: readonly number[] = [1],
): void {
  const currentUid = process.getuid?.();
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    !allowedLinks.includes(metadata.nlink) ||
    (metadata.mode & 0o077) !== 0 ||
    (currentUid !== undefined && metadata.uid !== currentUid)
  )
    throw cliError("state-permissions");
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameStableFile(left: Stats, right: Stats): boolean {
  return (
    sameIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

function noFollowFlag(): number {
  return constants.O_NOFOLLOW ?? 0;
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

function validUuid(value: unknown): string {
  if (typeof value !== "string" || !UUID_V4.test(value))
    throw cliError("state-invalid");
  return value;
}

function validTimestamp(value: unknown): string {
  if (typeof value !== "string") throw cliError("state-invalid");
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value)
    throw cliError("state-invalid");
  return value;
}

function string(value: unknown): string {
  if (typeof value !== "string") throw cliError("state-invalid");
  return value;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCliError(error: unknown): error is Error {
  return error instanceof Error && error.name === "CliRuntimeError";
}

function nodeError(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}
