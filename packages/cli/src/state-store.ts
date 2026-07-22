import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  InstallJournalSchema,
  type InstallJournal,
  type InstallerStateStore,
} from "@memory-cortex/installer";

import { cliError, CliRuntimeError } from "./errors.js";

const MAX_STATE_BYTES = 2 * 1_024 * 1_024;
const MAX_LOCK_BYTES = 4 * 1_024;
const DEFAULT_LOCK_LEASE_MS = 30_000;

interface LeaseLockRecord {
  readonly format: "memory-cortex/state-lock";
  readonly version: 1;
  readonly nonce: string;
  readonly pid: number;
  readonly processStartedAtMs: number;
  readonly acquiredAtMs: number;
  readonly expiresAtMs: number;
}

interface PrivateFile {
  readonly text: string;
  readonly device: number;
  readonly inode: number;
}

export interface NodeInstallerStateStoreOptions {
  readonly directory: string;
  readonly lockAttempts?: number;
  readonly lockDelayMs?: number;
  readonly lockLeaseMs?: number;
}

export interface AcquiredLeaseLock {
  readonly nonce: string;
  release(): Promise<void>;
}

export class NodeInstallerStateStore implements InstallerStateStore {
  readonly #directory: string;
  readonly #lockAttempts: number;
  readonly #lockDelayMs: number;
  readonly #lockLeaseMs: number;

  constructor(options: NodeInstallerStateStoreOptions) {
    if (options.directory.trim().length === 0) throw cliError("state-invalid");
    this.#directory = options.directory;
    this.#lockAttempts = boundedInteger(options.lockAttempts ?? 50, 1, 1_000);
    this.#lockDelayMs = boundedInteger(options.lockDelayMs ?? 20, 1, 1_000);
    this.#lockLeaseMs = boundedInteger(
      options.lockLeaseMs ?? DEFAULT_LOCK_LEASE_MS,
      100,
      5 * 60_000,
    );
  }

  async load(installId: string): Promise<InstallJournal | null> {
    const path = this.#statePath(installId);
    await this.#ensureDirectory();
    return this.#read(path);
  }

  async compareAndSwap(
    installId: string,
    expectedRevision: number | null,
    next: InstallJournal,
  ): Promise<boolean> {
    const path = this.#statePath(installId);
    await this.#ensureDirectory();
    const lock = await acquireNonceLeaseLock({
      path: join(this.#directory, `.${installId}.lock`),
      attempts: this.#lockAttempts,
      delayMs: this.#lockDelayMs,
      leaseMs: this.#lockLeaseMs,
    });
    try {
      const current = await this.#read(path);
      if ((current?.revision ?? null) !== expectedRevision) return false;
      let parsed: InstallJournal;
      try {
        parsed = InstallJournalSchema.parse(next);
      } catch {
        throw cliError("state-invalid");
      }
      if (
        parsed.installId !== installId ||
        parsed.ownershipTag !== `memory-cortex:${installId}` ||
        parsed.revision !==
          (expectedRevision === null ? 0 : expectedRevision + 1)
      ) {
        throw cliError("state-invalid");
      }
      validateJournalInvariants(parsed);
      await atomicPrivateWrite(path, JSON.stringify(parsed));
      return true;
    } catch (error) {
      if (error instanceof CliRuntimeError) throw error;
      throw cliError("state-write-failed", true);
    } finally {
      await lock.release();
    }
  }

  #statePath(installId: string): string {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(installId)) {
      throw cliError("state-invalid");
    }
    return join(this.#directory, `${installId}.json`);
  }

  async #ensureDirectory(): Promise<void> {
    let handle: FileHandle | undefined;
    try {
      await mkdir(this.#directory, { recursive: true, mode: 0o700 });
      handle = await open(
        this.#directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      const metadata = await handle.stat();
      if (
        !metadata.isDirectory() ||
        !isOwnedByCurrentUser(metadata.uid) ||
        (metadata.mode & 0o777) !== 0o700
      ) {
        throw cliError("state-permissions");
      }
    } catch (error) {
      if (error instanceof CliRuntimeError) throw error;
      throw cliError("state-permissions");
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async #read(path: string): Promise<InstallJournal | null> {
    let file: PrivateFile;
    try {
      file = await readPrivateFile(path, MAX_STATE_BYTES);
    } catch (error) {
      if (isMissing(error)) return null;
      if (error instanceof CliRuntimeError) throw error;
      throw cliError("state-invalid");
    }
    try {
      const journal = InstallJournalSchema.parse(JSON.parse(file.text));
      validateJournalInvariants(journal);
      return journal;
    } catch {
      throw cliError("state-invalid");
    }
  }
}

/** @internal Exported so the filesystem race contract can be tested directly. */
export async function acquireNonceLeaseLock(options: {
  readonly path: string;
  readonly attempts: number;
  readonly delayMs: number;
  readonly leaseMs: number;
}): Promise<AcquiredLeaseLock> {
  for (let attempt = 0; attempt < options.attempts; attempt += 1) {
    const now = Date.now();
    const nonce = randomBytes(32).toString("hex");
    let handle: FileHandle | undefined;
    let createdIdentity:
      { readonly device: number; readonly inode: number } | undefined;
    try {
      handle = await open(
        options.path,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      const metadata = await handle.stat();
      createdIdentity = { device: metadata.dev, inode: metadata.ino };
      if (
        !metadata.isFile() ||
        metadata.nlink !== 1 ||
        !isOwnedByCurrentUser(metadata.uid) ||
        (metadata.mode & 0o777) !== 0o600
      ) {
        throw cliError("state-permissions");
      }
      const record: LeaseLockRecord = {
        format: "memory-cortex/state-lock",
        version: 1,
        nonce,
        pid: process.pid,
        processStartedAtMs: Math.max(
          0,
          Math.floor(now - process.uptime() * 1_000),
        ),
        acquiredAtMs: now,
        expiresAtMs: now + options.leaseMs,
      };
      await handle.writeFile(JSON.stringify(record), "utf8");
      await handle.sync();
      const device = metadata.dev;
      const inode = metadata.ino;
      let released = false;
      return Object.freeze({
        nonce,
        async release() {
          if (released) return;
          released = true;
          await handle?.close().catch(() => undefined);
          await releaseOwnedLock(options.path, { nonce, device, inode });
        },
      });
    } catch (error) {
      await handle?.close().catch(() => undefined);
      if (createdIdentity !== undefined) {
        await removeOwnedLockInode(options.path, createdIdentity);
        if (error instanceof CliRuntimeError) throw error;
        throw cliError("state-write-failed", true);
      }
      if (!isExists(error)) {
        if (error instanceof CliRuntimeError) throw error;
        throw cliError("state-write-failed", true);
      }
      const reclaimed = await reclaimStaleLock(options.path, now);
      if (!reclaimed && attempt + 1 < options.attempts) {
        await delay(options.delayMs);
      }
    }
  }
  throw cliError("state-busy", true);
}

async function reclaimStaleLock(path: string, now: number): Promise<boolean> {
  let existing: PrivateFile;
  try {
    existing = await readPrivateFile(path, MAX_LOCK_BYTES);
  } catch (error) {
    if (isMissing(error)) return true;
    if (error instanceof CliRuntimeError) throw error;
    throw cliError("state-invalid");
  }
  const record = parseLeaseLock(existing.text);
  if (record.expiresAtMs > now) return false;

  const quarantine = join(
    dirname(path),
    `.stale-${record.nonce}-${randomBytes(12).toString("hex")}.lock`,
  );
  try {
    await rename(path, quarantine);
  } catch (error) {
    if (isMissing(error)) return true;
    throw cliError("state-write-failed", true);
  }

  try {
    const moved = await readPrivateFile(quarantine, MAX_LOCK_BYTES);
    const movedRecord = parseLeaseLock(moved.text);
    if (
      moved.device !== existing.device ||
      moved.inode !== existing.inode ||
      movedRecord.nonce !== record.nonce
    ) {
      await restoreQuarantinedLock(quarantine, path);
      return false;
    }
    await rm(quarantine);
    return true;
  } catch (error) {
    await restoreQuarantinedLock(quarantine, path);
    if (error instanceof CliRuntimeError) throw error;
    throw cliError("state-write-failed", true);
  }
}

async function releaseOwnedLock(
  path: string,
  expected: {
    readonly nonce: string;
    readonly device: number;
    readonly inode: number;
  },
): Promise<void> {
  let current: PrivateFile;
  try {
    current = await readPrivateFile(path, MAX_LOCK_BYTES);
  } catch (error) {
    if (isMissing(error)) return;
    return;
  }
  let record: LeaseLockRecord;
  try {
    record = parseLeaseLock(current.text);
  } catch {
    return;
  }
  if (
    current.device !== expected.device ||
    current.inode !== expected.inode ||
    record.nonce !== expected.nonce
  ) {
    return;
  }
  await removeOwnedLockInode(path, expected);
}

async function removeOwnedLockInode(
  path: string,
  expected: { readonly device: number; readonly inode: number },
): Promise<void> {
  const quarantine = join(
    dirname(path),
    `.release-${randomBytes(24).toString("hex")}.lock`,
  );
  try {
    await rename(path, quarantine);
  } catch {
    return;
  }
  try {
    const moved = await lstat(quarantine);
    if (moved.dev === expected.device && moved.ino === expected.inode) {
      await rm(quarantine).catch(() => undefined);
      return;
    }
    await restoreQuarantinedLock(quarantine, path);
  } catch {
    await restoreQuarantinedLock(quarantine, path);
  }
}

async function restoreQuarantinedLock(
  quarantine: string,
  path: string,
): Promise<void> {
  try {
    await rename(quarantine, path);
  } catch {
    // A concurrent lock owner now owns the canonical path. Preserve its lock.
    await rm(quarantine, { force: true }).catch(() => undefined);
  }
}

async function readPrivateFile(
  path: string,
  maximumBytes: number,
): Promise<PrivateFile> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      !isOwnedByCurrentUser(metadata.uid) ||
      (metadata.mode & 0o777) !== 0o600 ||
      metadata.size > maximumBytes
    ) {
      throw cliError("state-permissions");
    }
    const chunks: Buffer[] = [];
    let bytesRead = 0;
    while (bytesRead <= maximumBytes) {
      const capacity = Math.min(64 * 1_024, maximumBytes + 1 - bytesRead);
      const buffer = Buffer.allocUnsafe(capacity);
      const result = await handle.read(buffer, 0, capacity, bytesRead);
      if (result.bytesRead === 0) break;
      chunks.push(buffer.subarray(0, result.bytesRead));
      bytesRead += result.bytesRead;
    }
    if (bytesRead > maximumBytes) throw cliError("state-permissions");
    return {
      text: Buffer.concat(chunks, bytesRead).toString("utf8"),
      device: metadata.dev,
      inode: metadata.ino,
    };
  } catch (error) {
    if (error instanceof CliRuntimeError || isMissing(error)) throw error;
    if (isSymlinkLoop(error)) throw cliError("state-permissions");
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function atomicPrivateWrite(path: string, value: string): Promise<void> {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > MAX_STATE_BYTES) throw cliError("state-invalid");
  const temporary = join(
    dirname(path),
    `.${randomBytes(24).toString("hex")}.tmp`,
  );
  let handle;
  let renamed = false;
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(value, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
    renamed = true;
    const directory = await open(
      dirname(path),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    if (renamed) {
      try {
        const committed = await readPrivateFile(path, MAX_STATE_BYTES);
        if (committed.text === value) return;
      } catch {
        // The caller receives an explicit ambiguous-write failure below.
      }
    }
    throw error;
  }
}

function validateJournalInvariants(journal: InstallJournal): void {
  const completed = new Set(journal.completedStepIds);
  const resourceSteps = new Set(journal.resources.map(({ stepId }) => stepId));
  if (
    completed.size !== journal.completedStepIds.length ||
    resourceSteps.size !== journal.resources.length ||
    completed.size !== resourceSteps.size ||
    [...completed].some((stepId) => !resourceSteps.has(stepId)) ||
    journal.resources.some(
      (resource) => resource.ownershipTag !== journal.ownershipTag,
    )
  ) {
    throw cliError("state-invalid");
  }
}

function parseLeaseLock(value: string): LeaseLockRecord {
  let candidate: unknown;
  try {
    candidate = JSON.parse(value);
  } catch {
    throw cliError("state-invalid");
  }
  if (
    candidate === null ||
    typeof candidate !== "object" ||
    Array.isArray(candidate)
  ) {
    throw cliError("state-invalid");
  }
  const record = candidate as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expected = [
    "acquiredAtMs",
    "expiresAtMs",
    "format",
    "nonce",
    "pid",
    "processStartedAtMs",
    "version",
  ];
  if (
    keys.length !== expected.length ||
    keys.some((key, index) => key !== expected[index]) ||
    record["format"] !== "memory-cortex/state-lock" ||
    record["version"] !== 1 ||
    typeof record["nonce"] !== "string" ||
    !/^[a-f0-9]{64}$/.test(record["nonce"]) ||
    !isNonnegativeSafeInteger(record["pid"]) ||
    record["pid"] === 0 ||
    !isNonnegativeSafeInteger(record["processStartedAtMs"]) ||
    !isNonnegativeSafeInteger(record["acquiredAtMs"]) ||
    !isNonnegativeSafeInteger(record["expiresAtMs"]) ||
    record["expiresAtMs"] < record["acquiredAtMs"]
  ) {
    throw cliError("state-invalid");
  }
  return record as unknown as LeaseLockRecord;
}

function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw cliError("state-invalid");
  }
  return value;
}

function isOwnedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== "function" || uid === process.getuid();
}

function isNonnegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isMissing(error: unknown): boolean {
  return isNodeError(error) && error.code === "ENOENT";
}

function isExists(error: unknown): boolean {
  return isNodeError(error) && error.code === "EEXIST";
}

function isSymlinkLoop(error: unknown): boolean {
  return isNodeError(error) && error.code === "ELOOP";
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
