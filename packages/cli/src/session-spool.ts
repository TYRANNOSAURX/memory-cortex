import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

import { scrubText } from "@memory-cortex/core";

import { cliError } from "./errors.js";

const MAX_SOURCE_BYTES = 512 * 1_024;
const MAX_ITEM_BYTES = 768 * 1_024;
const MAX_QUEUE_FILES = 100_000;
const MAX_ATTEMPTS = 8;
const LEASE_MILLISECONDS = 5 * 60_000;
const STAGING_STALE_MILLISECONDS = 2 * LEASE_MILLISECONDS;
const RETRY_DELAYS = Object.freeze([
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  4 * 60 * 60_000,
  12 * 60 * 60_000,
  24 * 60 * 60_000,
] as const);
const ITEM_NAME = /^session_[a-f0-9]{64}\.json$/u;
const COMPLETION_NAME = /^session_[a-f0-9]{64}\.done$/u;
const PROCESSING_NAME = /^(session_[a-f0-9]{64})\.([1-9][0-9]{0,15})\.json$/u;
const STAGING_NAME =
  /^session_[a-f0-9]{64}\.[1-9][0-9]{0,15}\.[a-f0-9]{16}\.tmp$/u;

interface SessionSpoolOwner {
  readonly format: "memory-cortex/session-spool-owner";
  readonly version: 1;
  readonly installId: string;
}

interface SessionSpoolCompletion {
  readonly format: "memory-cortex/session-spool-completion";
  readonly version: 1;
  readonly spoolId: string;
  readonly completedAt: string;
}

export interface SessionSpoolItem {
  readonly format: "memory-cortex/session-spool-item";
  readonly version: 1;
  readonly spoolId: string;
  readonly spaceKey: string;
  readonly observedAt: string;
  readonly sourceText: string;
  readonly attempts: number;
  readonly nextAttemptAt: string;
}

export interface ClaimedSessionSpoolItem {
  readonly item: SessionSpoolItem;
  readonly leaseUntil: number;
  readonly fileName: string;
}

export interface SessionSpoolEnqueueInput {
  readonly spaceKey: string;
  readonly sessionId: string;
  readonly observedAt: string;
  readonly sourceText: string;
}

export interface SessionSpoolEnqueuePort {
  enqueue(input: SessionSpoolEnqueueInput): Promise<"created" | "duplicate">;
}

/**
 * Private, per-install handoff queue for sanitized SessionEnd text.
 *
 * Raw transcript paths and raw session identifiers are accepted only as
 * ephemeral inputs. The durable item contains an opaque digest and text that
 * has passed the same secret scrubber used by the extraction boundary.
 */
export class NodeSessionSpool implements SessionSpoolEnqueuePort {
  readonly #root: string;
  readonly #ownerPath: string;
  readonly #pending: string;
  readonly #processing: string;
  readonly #deadLetter: string;
  readonly #completed: string;
  readonly #staging: string;

  constructor(
    private readonly options: {
      readonly stateDirectory: string;
      readonly installId: string;
    },
  ) {
    if (!isAbsolute(options.stateDirectory) || !safeId(options.installId))
      throw cliError("client-config-invalid");
    this.#root = join(
      options.stateDirectory,
      "session-spool",
      options.installId,
    );
    this.#ownerPath = join(this.#root, "owner.json");
    this.#pending = join(this.#root, "pending");
    this.#processing = join(this.#root, "processing");
    this.#deadLetter = join(this.#root, "dead-letter");
    this.#completed = join(this.#root, "completed");
    this.#staging = join(this.#root, "staging");
  }

  async install(): Promise<void> {
    await this.#prepare(false);
  }

  async repair(): Promise<void> {
    await this.#prepare(true);
  }

  /**
   * Validate an already-installed spool for normal queue processing.
   *
   * Unlike lifecycle verification, this path permits a fresh staging file:
   * another hook or drainer may be between its fsync and atomic link/rename.
   * Only validated staging files old enough to be abandoned are reclaimed.
   */
  async ensureOperational(): Promise<void> {
    const timestamp = Date.now();
    await this.#assertReady();
    await this.#removeStaleStaging(timestamp);
    await this.#assertOperationalContents();
  }

  async verify(): Promise<boolean> {
    try {
      await this.#assertReady();
      const rootNames = (await boundedNames(this.#root)).sort();
      if (
        rootNames.join(",") !==
        "completed,dead-letter,owner.json,pending,processing,staging"
      )
        return false;
      const pending = await boundedNames(this.#pending);
      const processing = await boundedNames(this.#processing);
      const deadLetter = await boundedNames(this.#deadLetter);
      const completed = await boundedNames(this.#completed);
      const staging = await boundedNames(this.#staging);
      if (staging.length > 0) return false;
      for (const name of [...pending, ...deadLetter]) {
        if (!ITEM_NAME.test(name)) return false;
      }
      for (const name of processing) {
        if (!PROCESSING_NAME.test(name)) return false;
      }
      for (const name of completed) {
        if (!COMPLETION_NAME.test(name)) return false;
        await readCompletion(join(this.#completed, name));
      }
      for (const [directory, names] of [
        [this.#pending, pending],
        [this.#processing, processing],
        [this.#deadLetter, deadLetter],
      ] as const) {
        for (const name of names) await readItem(join(directory, name));
      }
      return true;
    } catch {
      return false;
    }
  }

  async uninstall(): Promise<void> {
    const owner = await readOwner(this.#ownerPath, true);
    if (owner === null) return;
    if (owner.installId !== this.options.installId || !(await this.verify()))
      throw cliError("client-config-conflict");
    await rm(this.#root, { recursive: true });
    await syncDirectory(join(this.options.stateDirectory, "session-spool"));
  }

  async enqueue(
    input: SessionSpoolEnqueueInput,
  ): Promise<"created" | "duplicate"> {
    await this.#assertReady();
    if (
      !safeId(input.spaceKey) ||
      typeof input.sessionId !== "string" ||
      input.sessionId.length < 1 ||
      input.sessionId.length > 4_096 ||
      !exactDate(input.observedAt) ||
      Buffer.byteLength(input.sourceText, "utf8") > MAX_SOURCE_BYTES
    )
      throw cliError("state-invalid");
    const scrubbed = scrubText(input.sourceText, "body");
    if (
      scrubbed.quarantined ||
      Buffer.byteLength(scrubbed.text, "utf8") > MAX_SOURCE_BYTES
    )
      throw cliError("state-invalid");
    const spoolId = opaqueSessionId(
      this.options.installId,
      input.spaceKey,
      input.sessionId,
      scrubbed.text,
    );
    if (await this.#contains(spoolId)) return "duplicate";
    const item: SessionSpoolItem = Object.freeze({
      format: "memory-cortex/session-spool-item",
      version: 1,
      spoolId,
      spaceKey: input.spaceKey,
      observedAt: input.observedAt,
      sourceText: scrubbed.text,
      attempts: 0,
      nextAttemptAt: input.observedAt,
    });
    const temporary = join(
      this.#staging,
      `${spoolId}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    const destination = join(this.#pending, `${spoolId}.json`);
    await writeExclusive(temporary, serializeItem(item));
    try {
      await link(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      if (nodeError(error, "EEXIST")) return "duplicate";
      throw cliError("state-write-failed", true);
    }
    await rm(temporary);
    await Promise.all([
      syncDirectory(this.#staging),
      syncDirectory(this.#pending),
    ]);
    return "created";
  }

  async recoverExpired(now = new Date()): Promise<number> {
    await this.#assertReady();
    const timestamp = now.getTime();
    if (!Number.isFinite(timestamp)) throw cliError("state-invalid");
    let recovered = 0;
    for (const name of await boundedNames(this.#processing)) {
      const match = PROCESSING_NAME.exec(name);
      if (match === null) throw cliError("state-invalid");
      const leaseUntil = Number(match[2]);
      if (!Number.isSafeInteger(leaseUntil) || leaseUntil > timestamp) continue;
      const source = join(this.#processing, name);
      const item = await readItem(source, 2);
      if (item.spoolId !== match[1]) throw cliError("state-invalid");
      if (await this.#completedItem(item.spoolId)) {
        await rm(source, { force: true });
        recovered += 1;
        continue;
      }
      const destination = join(this.#pending, `${item.spoolId}.json`);
      try {
        await link(source, destination);
      } catch (error) {
        if (!nodeError(error, "EEXIST")) {
          if (nodeError(error, "ENOENT")) continue;
          throw cliError("state-write-failed", true);
        }
        const existing = await readItem(destination, 2);
        if (JSON.stringify(existing) !== JSON.stringify(item))
          throw cliError("client-config-conflict");
      }
      await rm(source, { force: true });
      recovered += 1;
    }
    if (recovered > 0)
      await Promise.all([
        syncDirectory(this.#processing),
        syncDirectory(this.#pending),
      ]);
    return recovered;
  }

  async claimNext(now = new Date()): Promise<ClaimedSessionSpoolItem | null> {
    await this.#assertReady();
    const timestamp = now.getTime();
    if (!Number.isFinite(timestamp)) throw cliError("state-invalid");
    for (const name of (await boundedNames(this.#pending)).sort()) {
      if (!ITEM_NAME.test(name)) throw cliError("state-invalid");
      const source = join(this.#pending, name);
      let item: SessionSpoolItem;
      try {
        item = await readItem(source, 2);
      } catch (error) {
        if (nodeError(error, "ENOENT")) continue;
        throw error;
      }
      if (Date.parse(item.nextAttemptAt) > timestamp) continue;
      const leaseUntil = timestamp + LEASE_MILLISECONDS;
      const fileName = `${item.spoolId}.${leaseUntil}.json`;
      const destination = join(this.#processing, fileName);
      try {
        await rename(source, destination);
      } catch (error) {
        if (nodeError(error, "ENOENT") || nodeError(error, "EEXIST")) continue;
        throw cliError("state-write-failed", true);
      }
      await Promise.all([
        syncDirectory(this.#pending),
        syncDirectory(this.#processing),
      ]);
      return Object.freeze({ item, leaseUntil, fileName });
    }
    return null;
  }

  async complete(claim: ClaimedSessionSpoolItem): Promise<void> {
    const path = this.#claimPath(claim);
    const stored = await readItem(path, 2);
    if (stored.spoolId !== claim.item.spoolId)
      throw cliError("client-config-conflict");
    await this.#writeCompletion(stored.spoolId, new Date().toISOString());
    await rm(path);
    await Promise.all([
      syncDirectory(this.#processing),
      syncDirectory(this.#completed),
    ]);
  }

  async fail(
    claim: ClaimedSessionSpoolItem,
    options: { readonly permanent: boolean; readonly now?: Date | undefined },
  ): Promise<"retry" | "dead-letter"> {
    const path = this.#claimPath(claim);
    const stored = await readItem(path, 2);
    if (stored.spoolId !== claim.item.spoolId)
      throw cliError("client-config-conflict");
    const now = options.now ?? new Date();
    const timestamp = now.getTime();
    if (!Number.isFinite(timestamp)) throw cliError("state-invalid");
    const attempts = stored.attempts + 1;
    const deadLetter = options.permanent || attempts >= MAX_ATTEMPTS;
    const delay = RETRY_DELAYS[Math.min(attempts - 1, RETRY_DELAYS.length - 1)];
    const next: SessionSpoolItem = Object.freeze({
      ...stored,
      attempts: Math.min(attempts, MAX_ATTEMPTS),
      nextAttemptAt: new Date(
        timestamp + (deadLetter ? 0 : (delay ?? 0)),
      ).toISOString(),
    });
    await writeReplace(path, serializeItem(next), this.#staging);
    const destination = join(
      deadLetter ? this.#deadLetter : this.#pending,
      `${stored.spoolId}.json`,
    );
    try {
      await link(path, destination);
    } catch (error) {
      if (!nodeError(error, "EEXIST"))
        throw cliError("state-write-failed", true);
      const existing = await readItem(destination, 2);
      if (JSON.stringify(existing) !== JSON.stringify(next))
        throw cliError("client-config-conflict");
    }
    await rm(path, { force: true });
    await Promise.all([
      syncDirectory(this.#processing),
      syncDirectory(deadLetter ? this.#deadLetter : this.#pending),
    ]);
    return deadLetter ? "dead-letter" : "retry";
  }

  async #prepare(repair: boolean): Promise<void> {
    const parent = join(this.options.stateDirectory, "session-spool");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await assertPrivateDirectory(parent);
    const rootExists = await exists(this.#root);
    if (!rootExists) await mkdir(this.#root, { mode: 0o700 });
    await assertPrivateDirectory(this.#root);
    const owner = await readOwner(this.#ownerPath, true);
    if (owner === null) {
      const names = await boundedNames(this.#root);
      if (names.length > 0) throw cliError("client-config-conflict");
      await writeExclusive(
        this.#ownerPath,
        `${JSON.stringify({
          format: "memory-cortex/session-spool-owner",
          version: 1,
          installId: this.options.installId,
        } satisfies SessionSpoolOwner)}\n`,
      );
      await syncDirectory(this.#root);
    } else if (owner.installId !== this.options.installId) {
      throw cliError("client-config-conflict");
    } else if (!repair) {
      if (await this.verify()) return;
      const names = await boundedNames(this.#root);
      const allowed = new Set([
        "owner.json",
        "pending",
        "processing",
        "dead-letter",
        "completed",
        "staging",
      ]);
      if (names.some((name) => !allowed.has(name)))
        throw cliError("client-config-conflict");
    }
    for (const path of [
      this.#pending,
      this.#processing,
      this.#deadLetter,
      this.#completed,
      this.#staging,
    ]) {
      await mkdir(path, { mode: 0o700 }).catch((error) => {
        if (!nodeError(error, "EEXIST")) throw error;
      });
      await assertPrivateDirectory(path);
    }
    await syncDirectory(this.#root);
    await this.ensureOperational();
  }

  async #removeStaleStaging(timestamp: number): Promise<void> {
    let removed = false;
    for (const name of await boundedNames(this.#staging)) {
      if (!STAGING_NAME.test(name)) throw cliError("client-config-conflict");
      const path = join(this.#staging, name);
      let metadata;
      try {
        metadata = await lstat(path);
      } catch (error) {
        if (nodeError(error, "ENOENT")) continue;
        throw error;
      }
      if (!stagingFileMetadata(metadata))
        throw cliError("client-config-conflict");
      if (timestamp - metadata.mtimeMs < STAGING_STALE_MILLISECONDS) continue;
      // A crash can leave a partial single-link write. A two-link artifact was
      // fsynced before link(), so require its complete payload to validate.
      await validateStagingPayload(path, name, metadata.nlink === 1);
      try {
        await rm(path);
        removed = true;
      } catch (error) {
        if (!nodeError(error, "ENOENT")) throw error;
      }
    }
    if (removed) await syncDirectory(this.#staging);
  }

  async #assertOperationalContents(): Promise<void> {
    const rootNames = (await boundedNames(this.#root)).sort();
    if (
      rootNames.join(",") !==
      "completed,dead-letter,owner.json,pending,processing,staging"
    )
      throw cliError("client-config-conflict");
    const pending = await boundedNames(this.#pending);
    const processing = await boundedNames(this.#processing);
    const deadLetter = await boundedNames(this.#deadLetter);
    const completed = await boundedNames(this.#completed);
    for (const name of [...pending, ...deadLetter]) {
      if (!ITEM_NAME.test(name)) throw cliError("client-config-conflict");
    }
    for (const name of processing) {
      if (!PROCESSING_NAME.test(name)) throw cliError("client-config-conflict");
    }
    for (const name of completed) {
      if (!COMPLETION_NAME.test(name)) throw cliError("client-config-conflict");
    }
    for (const [directory, names] of [
      [this.#pending, pending],
      [this.#processing, processing],
      [this.#deadLetter, deadLetter],
    ] as const) {
      for (const name of names) {
        try {
          await readItem(join(directory, name), 2);
        } catch (error) {
          if (!nodeError(error, "ENOENT")) throw error;
        }
      }
    }
    for (const name of completed) {
      try {
        await readCompletion(join(this.#completed, name), 2);
      } catch (error) {
        if (!nodeError(error, "ENOENT")) throw error;
      }
    }
    for (const name of await boundedNames(this.#staging)) {
      if (!STAGING_NAME.test(name)) throw cliError("client-config-conflict");
      try {
        const metadata = await lstat(join(this.#staging, name));
        if (!stagingFileMetadata(metadata))
          throw cliError("client-config-conflict");
      } catch (error) {
        if (!nodeError(error, "ENOENT")) throw error;
      }
    }
  }

  async #assertReady(): Promise<void> {
    const owner = await readOwner(this.#ownerPath, false);
    if (owner?.installId !== this.options.installId)
      throw cliError("client-config-conflict");
    await assertPrivateDirectory(this.#root);
    for (const path of [
      this.#pending,
      this.#processing,
      this.#deadLetter,
      this.#completed,
      this.#staging,
    ])
      await assertPrivateDirectory(path);
  }

  async #contains(spoolId: string): Promise<boolean> {
    for (const directory of [this.#pending, this.#deadLetter]) {
      const path = join(directory, `${spoolId}.json`);
      if (await exists(path)) {
        const item = await readItem(path, 2);
        if (item.spoolId !== spoolId) throw cliError("state-invalid");
        return true;
      }
    }
    if (await this.#completedItem(spoolId)) return true;
    for (const name of await boundedNames(this.#processing)) {
      const match = PROCESSING_NAME.exec(name);
      if (match === null) throw cliError("state-invalid");
      if (match[1] === spoolId) {
        const item = await readItem(join(this.#processing, name), 2);
        if (item.spoolId !== spoolId) throw cliError("state-invalid");
        return true;
      }
    }
    return false;
  }

  async #completedItem(spoolId: string): Promise<boolean> {
    const path = join(this.#completed, `${spoolId}.done`);
    if (!(await exists(path))) return false;
    const completion = await readCompletion(path, 2);
    if (completion.spoolId !== spoolId) throw cliError("state-invalid");
    return true;
  }

  async #writeCompletion(spoolId: string, completedAt: string): Promise<void> {
    const completion: SessionSpoolCompletion = Object.freeze({
      format: "memory-cortex/session-spool-completion",
      version: 1,
      spoolId,
      completedAt,
    });
    const temporary = join(
      this.#staging,
      `${spoolId}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    const destination = join(this.#completed, `${spoolId}.done`);
    await writeExclusive(temporary, `${JSON.stringify(completion)}\n`);
    try {
      await link(temporary, destination);
    } catch (error) {
      if (!nodeError(error, "EEXIST")) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw cliError("state-write-failed", true);
      }
      const existing = await readCompletion(destination, 2);
      if (existing.spoolId !== spoolId)
        throw cliError("client-config-conflict");
    }
    await rm(temporary, { force: true });
    await Promise.all([
      syncDirectory(this.#staging),
      syncDirectory(this.#completed),
    ]);
  }

  #claimPath(claim: ClaimedSessionSpoolItem): string {
    const match = PROCESSING_NAME.exec(claim.fileName);
    if (
      match === null ||
      match[1] !== claim.item.spoolId ||
      Number(match[2]) !== claim.leaseUntil
    )
      throw cliError("client-config-invalid");
    return join(this.#processing, claim.fileName);
  }
}

function opaqueSessionId(
  installId: string,
  spaceKey: string,
  sessionId: string,
  sourceText: string,
): string {
  return `session_${createHash("sha256")
    .update("memory-cortex:session-spool:v1\0")
    .update(installId)
    .update("\0")
    .update(spaceKey)
    .update("\0")
    .update(sessionId)
    .update("\0")
    .update(sourceText)
    .digest("hex")}`;
}

function serializeItem(item: SessionSpoolItem): string {
  const value = `${JSON.stringify(item)}\n`;
  if (Buffer.byteLength(value, "utf8") > MAX_ITEM_BYTES)
    throw cliError("state-invalid");
  return value;
}

async function readItem(
  path: string,
  maximumLinks: 1 | 2 = 1,
): Promise<SessionSpoolItem> {
  const value = parseJson(
    await readPrivateText(path, MAX_ITEM_BYTES, maximumLinks),
  );
  return parseItem(value);
}

function parseItem(value: unknown): SessionSpoolItem {
  if (
    !record(value) ||
    Object.keys(value).sort().join(",") !==
      "attempts,format,nextAttemptAt,observedAt,sourceText,spaceKey,spoolId,version" ||
    value["format"] !== "memory-cortex/session-spool-item" ||
    value["version"] !== 1 ||
    typeof value["spoolId"] !== "string" ||
    !/^session_[a-f0-9]{64}$/u.test(value["spoolId"]) ||
    !safeId(value["spaceKey"]) ||
    !exactDate(value["observedAt"]) ||
    typeof value["sourceText"] !== "string" ||
    value["sourceText"].length === 0 ||
    Buffer.byteLength(value["sourceText"], "utf8") > MAX_SOURCE_BYTES ||
    !Number.isSafeInteger(value["attempts"]) ||
    (value["attempts"] as number) < 0 ||
    (value["attempts"] as number) > MAX_ATTEMPTS ||
    !exactDate(value["nextAttemptAt"])
  )
    throw cliError("state-invalid");
  const scrubbed = scrubText(value["sourceText"], "body");
  if (scrubbed.quarantined || scrubbed.text !== value["sourceText"])
    throw cliError("state-invalid");
  return value as unknown as SessionSpoolItem;
}

async function readOwner(
  path: string,
  missingAllowed: boolean,
): Promise<SessionSpoolOwner | null> {
  let text: string;
  try {
    text = await readPrivateText(path, 1_024);
  } catch (error) {
    if (missingAllowed && nodeError(error, "ENOENT")) return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw cliError("state-invalid");
  }
  if (
    !record(value) ||
    Object.keys(value).sort().join(",") !== "format,installId,version" ||
    value["format"] !== "memory-cortex/session-spool-owner" ||
    value["version"] !== 1 ||
    !safeId(value["installId"])
  )
    throw cliError("state-invalid");
  return value as unknown as SessionSpoolOwner;
}

async function readCompletion(
  path: string,
  maximumLinks: 1 | 2 = 1,
): Promise<SessionSpoolCompletion> {
  const value = parseJson(await readPrivateText(path, 1_024, maximumLinks));
  return parseCompletion(value);
}

function parseCompletion(value: unknown): SessionSpoolCompletion {
  if (
    !record(value) ||
    Object.keys(value).sort().join(",") !==
      "completedAt,format,spoolId,version" ||
    value["format"] !== "memory-cortex/session-spool-completion" ||
    value["version"] !== 1 ||
    typeof value["spoolId"] !== "string" ||
    !/^session_[a-f0-9]{64}$/u.test(value["spoolId"]) ||
    !exactDate(value["completedAt"])
  )
    throw cliError("state-invalid");
  return value as unknown as SessionSpoolCompletion;
}

async function validateStagingPayload(
  path: string,
  name: string,
  allowIncomplete: boolean,
): Promise<void> {
  const match = STAGING_NAME.exec(name);
  if (match === null) throw cliError("client-config-conflict");
  const expectedSpoolId = name.slice(0, name.indexOf(".", "session_".length));
  let text: string;
  try {
    text = await readPrivateText(path, MAX_ITEM_BYTES, 2);
  } catch (error) {
    if (allowIncomplete && error instanceof TypeError) return;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    if (allowIncomplete) return;
    throw cliError("state-invalid");
  }
  const payload =
    record(value) && value["format"] === "memory-cortex/session-spool-item"
      ? parseItem(value)
      : parseCompletion(value);
  if (payload.spoolId !== expectedSpoolId)
    throw cliError("client-config-conflict");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw cliError("state-invalid");
  }
}

async function readPrivateText(
  path: string,
  maximum: number,
  maximumLinks: 1 | 2 = 1,
): Promise<string> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (!privateFileMetadata(metadata, maximumLinks) || metadata.size > maximum)
      throw cliError("state-permissions");
    const buffer = Buffer.alloc(metadata.size + 1);
    const read = await handle.read(buffer, 0, buffer.byteLength, 0);
    if (read.bytesRead !== metadata.size) throw cliError("state-invalid");
    return new TextDecoder("utf8", { fatal: true }).decode(
      buffer.subarray(0, read.bytesRead),
    );
  } catch (error) {
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeExclusive(path: string, value: string): Promise<void> {
  if (Buffer.byteLength(value, "utf8") > MAX_ITEM_BYTES)
    throw cliError("state-invalid");
  let handle;
  try {
    handle = await open(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(value, "utf8");
    await handle.sync();
  } catch {
    throw cliError("state-write-failed", true);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeReplace(
  path: string,
  value: string,
  stagingDirectory: string,
): Promise<void> {
  const itemName = path.slice(path.lastIndexOf("/") + 1);
  const spoolId = PROCESSING_NAME.exec(itemName)?.[1];
  if (spoolId === undefined) throw cliError("client-config-invalid");
  const temporary = join(
    stagingDirectory,
    `${spoolId}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  await writeExclusive(temporary, value);
  try {
    await rename(temporary, path);
    await Promise.all([
      syncDirectory(stagingDirectory),
      syncDirectory(dirname(path)),
    ]);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw cliError("state-write-failed", true);
  }
}

async function assertPrivateDirectory(path: string): Promise<void> {
  const metadata = await lstat(path);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (metadata.mode & 0o077) !== 0 ||
    (uid !== null && metadata.uid !== uid)
  )
    throw cliError("state-permissions");
  if ((metadata.mode & 0o777) !== 0o700) await chmod(path, 0o700);
}

function privateFileMetadata(
  metadata: {
    isFile(): boolean;
    readonly nlink: number;
    readonly mode: number;
    readonly uid: number;
  },
  maximumLinks: 1 | 2 = 1,
): boolean {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  return (
    metadata.isFile() &&
    metadata.nlink >= 1 &&
    metadata.nlink <= maximumLinks &&
    (metadata.mode & 0o777) === 0o600 &&
    (uid === null || metadata.uid === uid)
  );
}

function stagingFileMetadata(metadata: {
  isFile(): boolean;
  readonly nlink: number;
  readonly mode: number;
  readonly uid: number;
  readonly size: number;
  readonly mtimeMs: number;
}): boolean {
  return (
    privateFileMetadata(metadata, 2) &&
    metadata.size <= MAX_ITEM_BYTES &&
    Number.isFinite(metadata.mtimeMs)
  );
}

async function boundedNames(path: string): Promise<string[]> {
  const names = await readdir(path);
  if (names.length > MAX_QUEUE_FILES) throw cliError("state-invalid");
  return names;
}

async function syncDirectory(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    await handle.sync();
  } catch {
    throw cliError("state-write-failed", true);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (nodeError(error, "ENOENT")) return false;
    throw error;
  }
}

function exactDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return (
    Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
  );
}

function safeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nodeError(value: unknown, code: string): boolean {
  return value instanceof Error && "code" in value && value.code === code;
}
