import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";

import {
  LocalDatabase,
  asRecord,
  parseJson,
  requiredNumber,
  requiredString,
  type LocalPersistenceOptions,
} from "@memory-cortex/adapters-local";
import {
  assertSpaceContext,
  type Hasher,
  type SpaceContext,
} from "@memory-cortex/contracts";
import { scrubText } from "@memory-cortex/core";
import type {
  HookCacheRecord,
  HookContextCache,
  HookIdempotencyStore,
  SessionSpool,
  SessionSpoolRecord,
  TranscriptLocator,
} from "@memory-cortex/hooks";

import { LocalHookError } from "./errors.js";
import { readSanitizedClaudeTranscript } from "./transcript.js";

const MAX_CACHE_CONTEXT_BYTES = 8 * 1024;
const MAX_SPOOL_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_TRANSCRIPTS = 16;
const MAX_SPOOL_ATTEMPTS = 5;
const DAY_MS = 24 * 60 * 60_000;
const DEFAULT_CACHE_RETENTION_MS = 7 * DAY_MS;
const DEFAULT_IDEMPOTENCY_RETENTION_MS = 30 * DAY_MS;
const DEFAULT_COMPLETED_RETENTION_MS = 30 * DAY_MS;
const DEFAULT_DEAD_LETTER_RETENTION_MS = 90 * DAY_MS;
const MAX_RETENTION_MS = 365 * DAY_MS;

export interface LocalHookStateOptions extends LocalPersistenceOptions {
  readonly space: SpaceContext;
  readonly hasher: Pick<Hasher, "digestJson">;
  readonly transcriptRoots?: readonly string[];
  readonly now?: () => Date;
}

export interface LocalSessionSpoolClaim {
  readonly spaceId: string;
  readonly spoolId: string;
  readonly sourceText: string;
  readonly observedAt: string;
  readonly attempts: number;
  readonly leaseToken: string;
  readonly leaseExpiresAt: number;
}

export interface LocalSpoolCounts {
  readonly pending: number;
  readonly processing: number;
  readonly completed: number;
  readonly deadLetter: number;
}

export interface LocalHookPruneOptions {
  readonly now?: Date;
  readonly cacheRetentionMs?: number;
  readonly idempotencyRetentionMs?: number;
  readonly completedRetentionMs?: number;
  readonly deadLetterRetentionMs?: number;
}

export interface LocalHookPruneResult {
  readonly cache: number;
  readonly idempotency: number;
  readonly completed: number;
  readonly deadLetter: number;
}

export interface LocalSanitizedSessionInput {
  /** Ephemeral source identity. It is hashed and is never written to SQLite. */
  readonly sessionId: string;
  /** Cleaned transcript text. The store scrubs it again before persistence. */
  readonly sourceText: string;
  readonly observedAt: string;
}

/**
 * Ephemeral bridge between ClaudeHookRuntime's TranscriptLocator and SessionSpool
 * ports. Only cleaned text crosses the bridge; paths and session IDs never reach
 * SQLite.
 */
export class LocalTranscriptRegistrar implements TranscriptLocator {
  readonly #hasher: Pick<Hasher, "digestJson">;
  readonly #roots: readonly string[] | undefined;
  readonly #pending = new Map<string, string>();

  constructor(hasher: Pick<Hasher, "digestJson">, roots?: readonly string[]) {
    this.#hasher = hasher;
    this.#roots = roots;
  }

  async register(input: {
    readonly sessionId: string;
    readonly transcriptPath: string;
    readonly cwd: string;
  }): Promise<string> {
    void input.cwd;
    const sourceText = await readSanitizedClaudeTranscript(
      input.transcriptPath,
      this.#roots === undefined ? {} : { allowedRoots: this.#roots },
    );
    const transcriptRef = await this.#hasher.digestJson(
      {
        domain: "memory-cortex:local-hook-transcript-ref:v1",
        sessionId: input.sessionId,
        sourceText,
      },
      "sha-256",
    );
    if (!this.#pending.has(transcriptRef)) {
      if (this.#pending.size >= MAX_PENDING_TRANSCRIPTS) {
        const oldest = this.#pending.keys().next().value;
        if (typeof oldest === "string") this.#pending.delete(oldest);
      }
      this.#pending.set(transcriptRef, sourceText);
    }
    return transcriptRef;
  }

  peek(transcriptRef: string): string | null {
    return this.#pending.get(transcriptRef) ?? null;
  }

  discard(transcriptRef: string): void {
    this.#pending.delete(transcriptRef);
  }
}

/** Same-database hook state, scoped by the runtime's authenticated space. */
export class LocalHookStateStore
  implements HookContextCache, HookIdempotencyStore, SessionSpool
{
  readonly transcripts: LocalTranscriptRegistrar;
  readonly #local: LocalDatabase;
  readonly #space: SpaceContext;
  readonly #hasher: Pick<Hasher, "digestJson">;
  readonly #now: () => Date;

  constructor(options: LocalHookStateOptions) {
    if (!isAbsolute(options.root)) {
      throw new TypeError("Local hook root must be absolute");
    }
    assertSpaceContext(options.space);
    this.#space = options.space;
    this.#hasher = options.hasher;
    this.#now = options.now ?? (() => new Date());
    this.transcripts = new LocalTranscriptRegistrar(
      options.hasher,
      options.transcriptRoots,
    );
    this.#local = new LocalDatabase(options);
    this.#local.database.exec("PRAGMA secure_delete = ON;");
    this.#local.database.exec(`
      CREATE TABLE IF NOT EXISTS local_hook_cache (
        space_key TEXT NOT NULL,
        session_key TEXT NOT NULL,
        record_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        PRIMARY KEY (space_key, session_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS local_hook_idempotency (
        space_key TEXT NOT NULL,
        claim_key TEXT NOT NULL,
        claimed_at INTEGER NOT NULL CHECK (claimed_at >= 0),
        PRIMARY KEY (space_key, claim_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS local_hook_spool (
        space_key TEXT NOT NULL,
        spool_id TEXT NOT NULL,
        source_text TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN ('pending','processing','completed','dead-letter')
        ),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (
          attempts >= 0 AND attempts <= ${MAX_SPOOL_ATTEMPTS}
        ),
        next_attempt_at INTEGER NOT NULL CHECK (next_attempt_at >= 0),
        lease_token TEXT,
        lease_expires_at INTEGER,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        PRIMARY KEY (space_key, spool_id),
        CHECK (
          (status = 'processing' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL) OR
          (status <> 'processing' AND lease_token IS NULL AND lease_expires_at IS NULL)
        ),
        CHECK (status NOT IN ('completed','dead-letter') OR source_text = '')
      ) STRICT;
      CREATE INDEX IF NOT EXISTS local_hook_spool_due_idx
        ON local_hook_spool(space_key, status, next_attempt_at, lease_expires_at, created_at);
    `);
    // Upgrade pre-beta rows created before terminal-state minimization.
    this.#local.transaction(() => {
      this.#local.database
        .prepare(
          `UPDATE local_hook_spool SET source_text = ''
           WHERE status IN ('completed','dead-letter') AND source_text <> ''`,
        )
        .run();
    });
  }

  async read(sessionKey: string): Promise<HookCacheRecord | null> {
    assertOpaqueKey(sessionKey);
    const row = this.#local.database
      .prepare(
        `SELECT record_json FROM local_hook_cache
         WHERE space_key = ? AND session_key = ? LIMIT 1`,
      )
      .get(this.#space.spaceId, sessionKey);
    if (row === undefined) return null;
    return parseCacheRecord(requiredString(asRecord(row), "record_json"));
  }

  async write(sessionKey: string, record: HookCacheRecord): Promise<void> {
    assertOpaqueKey(sessionKey);
    const checked = parseCacheRecord(JSON.stringify(record));
    const now = checkedTimestamp(this.#now());
    this.#local.transaction(() => {
      this.#local.database
        .prepare(
          `INSERT INTO local_hook_cache(
             space_key, session_key, record_json, updated_at
           ) VALUES (?, ?, ?, ?)
           ON CONFLICT(space_key, session_key) DO UPDATE SET
             record_json = excluded.record_json,
             updated_at = excluded.updated_at`,
        )
        .run(this.#space.spaceId, sessionKey, JSON.stringify(checked), now);
    });
  }

  async claim(key: string): Promise<boolean> {
    assertOpaqueKey(key);
    const now = checkedTimestamp(this.#now());
    return this.#local.transaction(
      () =>
        this.#local.database
          .prepare(
            `INSERT INTO local_hook_idempotency(
               space_key, claim_key, claimed_at
             ) VALUES (?, ?, ?)
             ON CONFLICT(space_key, claim_key) DO NOTHING`,
          )
          .run(this.#space.spaceId, key, now).changes === 1,
    );
  }

  async enqueue(record: SessionSpoolRecord): Promise<"created" | "duplicate"> {
    assertSpoolRecord(record);
    const sourceText = this.transcripts.peek(record.transcriptRef);
    if (record.deferMining || sourceText === "") {
      this.transcripts.discard(record.transcriptRef);
      return "created";
    }
    if (sourceText === null) {
      const duplicate = this.#spoolExists(record.spoolId);
      if (duplicate) return "duplicate";
      throw new LocalHookError("hook-state-invalid");
    }
    const result = this.#enqueueSource(record, sourceText);
    this.transcripts.discard(record.transcriptRef);
    return result;
  }

  /**
   * Imports already-cleaned SessionEnd text through the same opaque identity and
   * durable spool boundary as the live hook. Raw source IDs remain ephemeral.
   */
  async enqueueSanitizedSession(
    input: LocalSanitizedSessionInput,
  ): Promise<"created" | "duplicate"> {
    if (
      typeof input.sessionId !== "string" ||
      input.sessionId.length < 1 ||
      input.sessionId.length > 1_024 ||
      typeof input.sourceText !== "string" ||
      input.sourceText.length === 0 ||
      Buffer.byteLength(input.sourceText, "utf8") > MAX_SPOOL_SOURCE_BYTES ||
      !Number.isFinite(Date.parse(input.observedAt))
    ) {
      throw new LocalHookError("hook-state-invalid");
    }
    const scrubbed = scrubText(input.sourceText, "body");
    if (
      scrubbed.quarantined ||
      scrubbed.text.length === 0 ||
      Buffer.byteLength(scrubbed.text, "utf8") > MAX_SPOOL_SOURCE_BYTES
    ) {
      throw new LocalHookError("hook-state-invalid");
    }
    const sessionKey = await this.#hasher.digestJson(
      {
        domain: "memory-cortex:hook-session:v1",
        sessionId: input.sessionId,
      },
      "sha-256",
    );
    const transcriptRef = await this.#hasher.digestJson(
      {
        domain: "memory-cortex:local-hook-transcript-ref:v1",
        sessionId: input.sessionId,
        sourceText: scrubbed.text,
      },
      "sha-256",
    );
    const spoolId = await this.#hasher.digestJson(
      {
        domain: "memory-cortex:session-spool:v1",
        sessionKey,
        transcriptRef,
      },
      "sha-256",
    );
    return this.#enqueueSource(
      {
        protocolVersion: 1,
        spoolId,
        sessionKey,
        transcriptRef,
        observedAt: input.observedAt,
        reason: "other",
        deferMining: false,
      },
      scrubbed.text,
    );
  }

  claimNext(
    now: Date,
    leaseMilliseconds: number,
  ): LocalSessionSpoolClaim | null {
    const timestamp = checkedTimestamp(now);
    if (
      !Number.isSafeInteger(leaseMilliseconds) ||
      leaseMilliseconds < 1_000 ||
      leaseMilliseconds > 60 * 60_000
    ) {
      throw new RangeError("Spool lease is invalid");
    }
    const leaseToken = `lease:${randomBytes(24).toString("hex")}`;
    const leaseExpiresAt = timestamp + leaseMilliseconds;
    return this.#local.transaction(() => {
      const raw = this.#local.database
        .prepare(
          `SELECT spool_id, source_text, observed_at, attempts
           FROM local_hook_spool
           WHERE space_key = ? AND (
             (status = 'pending' AND next_attempt_at <= ?) OR
             (status = 'processing' AND lease_expires_at <= ?)
           )
           ORDER BY created_at ASC, spool_id ASC LIMIT 1`,
        )
        .get(this.#space.spaceId, timestamp, timestamp);
      if (raw === undefined) return null;
      const row = asRecord(raw);
      const spoolId = requiredString(row, "spool_id");
      const sourceText = requiredString(row, "source_text");
      const observedAt = requiredString(row, "observed_at");
      const attempts = requiredNumber(row, "attempts");
      if (
        sourceText.length === 0 ||
        !Number.isSafeInteger(attempts) ||
        attempts < 0 ||
        attempts >= MAX_SPOOL_ATTEMPTS ||
        !Number.isFinite(Date.parse(observedAt))
      ) {
        throw new LocalHookError("hook-state-invalid");
      }
      const updated = this.#local.database
        .prepare(
          `UPDATE local_hook_spool SET
             status = 'processing', lease_token = ?, lease_expires_at = ?,
             updated_at = ?
           WHERE space_key = ? AND spool_id = ? AND (
             (status = 'pending' AND next_attempt_at <= ?) OR
             (status = 'processing' AND lease_expires_at <= ?)
           )`,
        )
        .run(
          leaseToken,
          leaseExpiresAt,
          timestamp,
          this.#space.spaceId,
          spoolId,
          timestamp,
          timestamp,
        ).changes;
      if (updated !== 1) return null;
      return Object.freeze({
        spaceId: this.#space.spaceId,
        spoolId,
        sourceText,
        observedAt,
        attempts,
        leaseToken,
        leaseExpiresAt,
      });
    });
  }

  complete(claim: LocalSessionSpoolClaim, now: Date): void {
    this.#assertClaim(claim);
    const timestamp = checkedTimestamp(now);
    const changed = this.#local.transaction(
      () =>
        this.#local.database
          .prepare(
            `UPDATE local_hook_spool SET
               status = 'completed', source_text = '', next_attempt_at = ?,
               lease_token = NULL, lease_expires_at = NULL, updated_at = ?
             WHERE space_key = ? AND spool_id = ? AND status = 'processing'
               AND lease_token = ?`,
          )
          .run(
            timestamp,
            timestamp,
            this.#space.spaceId,
            claim.spoolId,
            claim.leaseToken,
          ).changes,
    );
    if (changed !== 1) throw new LocalHookError("spool-claim-invalid");
  }

  fail(
    claim: LocalSessionSpoolClaim,
    options: {
      readonly now: Date;
      readonly retryAt: Date;
      readonly permanent: boolean;
    },
  ): "retry" | "dead-letter" {
    this.#assertClaim(claim);
    const now = checkedTimestamp(options.now);
    const retryAt = checkedTimestamp(options.retryAt);
    const attempts = claim.attempts + 1;
    const deadLetter = options.permanent || attempts >= MAX_SPOOL_ATTEMPTS;
    const changed = this.#local.transaction(
      () =>
        this.#local.database
          .prepare(
            `UPDATE local_hook_spool SET
               status = ?, source_text = CASE WHEN ? THEN '' ELSE source_text END,
               attempts = ?, next_attempt_at = ?,
               lease_token = NULL, lease_expires_at = NULL, updated_at = ?
             WHERE space_key = ? AND spool_id = ? AND status = 'processing'
               AND lease_token = ?`,
          )
          .run(
            deadLetter ? "dead-letter" : "pending",
            deadLetter ? 1 : 0,
            attempts,
            deadLetter ? now : retryAt,
            now,
            this.#space.spaceId,
            claim.spoolId,
            claim.leaseToken,
          ).changes,
    );
    if (changed !== 1) throw new LocalHookError("spool-claim-invalid");
    return deadLetter ? "dead-letter" : "retry";
  }

  prune(options: LocalHookPruneOptions = {}): LocalHookPruneResult {
    const now = checkedTimestamp(options.now ?? this.#now());
    const cacheRetention = checkedRetention(
      options.cacheRetentionMs ?? DEFAULT_CACHE_RETENTION_MS,
    );
    const idempotencyRetention = checkedRetention(
      options.idempotencyRetentionMs ?? DEFAULT_IDEMPOTENCY_RETENTION_MS,
    );
    const completedRetention = checkedRetention(
      options.completedRetentionMs ?? DEFAULT_COMPLETED_RETENTION_MS,
    );
    const deadLetterRetention = checkedRetention(
      options.deadLetterRetentionMs ?? DEFAULT_DEAD_LETTER_RETENTION_MS,
    );
    return Object.freeze(
      this.#local.transaction(() => ({
        cache: changeCount(
          this.#local.database
            .prepare(
              `DELETE FROM local_hook_cache
               WHERE space_key = ? AND updated_at < ?`,
            )
            .run(this.#space.spaceId, Math.max(0, now - cacheRetention))
            .changes,
        ),
        idempotency: changeCount(
          this.#local.database
            .prepare(
              `DELETE FROM local_hook_idempotency
               WHERE space_key = ? AND claimed_at < ?`,
            )
            .run(this.#space.spaceId, Math.max(0, now - idempotencyRetention))
            .changes,
        ),
        completed: changeCount(
          this.#local.database
            .prepare(
              `DELETE FROM local_hook_spool
               WHERE space_key = ? AND status = 'completed' AND updated_at < ?`,
            )
            .run(this.#space.spaceId, Math.max(0, now - completedRetention))
            .changes,
        ),
        deadLetter: changeCount(
          this.#local.database
            .prepare(
              `DELETE FROM local_hook_spool
               WHERE space_key = ? AND status = 'dead-letter' AND updated_at < ?`,
            )
            .run(this.#space.spaceId, Math.max(0, now - deadLetterRetention))
            .changes,
        ),
      })),
    );
  }

  counts(): LocalSpoolCounts {
    const counts = {
      pending: 0,
      processing: 0,
      completed: 0,
      deadLetter: 0,
    };
    for (const raw of this.#local.database
      .prepare(
        `SELECT status, COUNT(*) AS count FROM local_hook_spool
         WHERE space_key = ? GROUP BY status`,
      )
      .all(this.#space.spaceId)) {
      const row = asRecord(raw);
      const status = requiredString(row, "status");
      const count = requiredNumber(row, "count");
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new LocalHookError("hook-state-invalid");
      }
      if (status === "pending") counts.pending = count;
      else if (status === "processing") counts.processing = count;
      else if (status === "completed") counts.completed = count;
      else if (status === "dead-letter") counts.deadLetter = count;
      else throw new LocalHookError("hook-state-invalid");
    }
    return Object.freeze(counts);
  }

  close(): void {
    this.#local.close();
  }

  #spoolExists(spoolId: string): boolean {
    return (
      this.#local.database
        .prepare(
          `SELECT 1 AS present FROM local_hook_spool
           WHERE space_key = ? AND spool_id = ? LIMIT 1`,
        )
        .get(this.#space.spaceId, spoolId) !== undefined
    );
  }

  #enqueueSource(
    record: SessionSpoolRecord,
    sourceText: string,
  ): "created" | "duplicate" {
    assertSpoolRecord(record);
    if (
      sourceText.length === 0 ||
      Buffer.byteLength(sourceText, "utf8") > MAX_SPOOL_SOURCE_BYTES
    ) {
      throw new LocalHookError("hook-state-invalid");
    }
    const observedAt = Date.parse(record.observedAt);
    if (!Number.isFinite(observedAt))
      throw new LocalHookError("hook-state-invalid");
    const now = checkedTimestamp(this.#now());
    const created = this.#local.transaction(
      () =>
        this.#local.database
          .prepare(
            `INSERT INTO local_hook_spool(
               space_key, spool_id, source_text, observed_at, status,
               attempts, next_attempt_at, lease_token, lease_expires_at,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?)
             ON CONFLICT(space_key, spool_id) DO NOTHING`,
          )
          .run(
            this.#space.spaceId,
            record.spoolId,
            sourceText,
            record.observedAt,
            observedAt,
            now,
            now,
          ).changes === 1,
    );
    return created ? "created" : "duplicate";
  }

  #assertClaim(claim: LocalSessionSpoolClaim): void {
    if (
      claim.spaceId !== this.#space.spaceId ||
      !/^sha256:[a-f0-9]{64}$/u.test(claim.spoolId) ||
      !/^lease:[a-f0-9]{48}$/u.test(claim.leaseToken) ||
      !Number.isSafeInteger(claim.attempts) ||
      claim.attempts < 0 ||
      claim.attempts >= MAX_SPOOL_ATTEMPTS
    ) {
      throw new LocalHookError("spool-claim-invalid");
    }
  }
}

function parseCacheRecord(serialized: string): HookCacheRecord {
  let raw: unknown;
  try {
    raw = parseJson<unknown>(serialized);
  } catch {
    throw new LocalHookError("hook-state-invalid");
  }
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    Object.keys(raw).sort().join(",") !==
      "context,generatedAt,partial,stale,status"
  ) {
    throw new LocalHookError("hook-state-invalid");
  }
  const value = raw as Readonly<Record<string, unknown>>;
  if (
    typeof value["context"] !== "string" ||
    Buffer.byteLength(value["context"], "utf8") > MAX_CACHE_CONTEXT_BYTES ||
    typeof value["generatedAt"] !== "string" ||
    !Number.isFinite(Date.parse(value["generatedAt"])) ||
    !["ready", "degraded", "offline"].includes(String(value["status"])) ||
    typeof value["stale"] !== "boolean" ||
    typeof value["partial"] !== "boolean"
  ) {
    throw new LocalHookError("hook-state-invalid");
  }
  return value as unknown as HookCacheRecord;
}

function assertOpaqueKey(value: string): void {
  if (!/^sha256:[a-f0-9]{64}$/u.test(value)) {
    throw new LocalHookError("hook-state-invalid");
  }
}

function assertSpoolRecord(record: SessionSpoolRecord): void {
  if (
    record.protocolVersion !== 1 ||
    !/^sha256:[a-f0-9]{64}$/u.test(record.spoolId) ||
    !/^sha256:[a-f0-9]{64}$/u.test(record.sessionKey) ||
    !/^sha256:[a-f0-9]{64}$/u.test(record.transcriptRef) ||
    !Number.isFinite(Date.parse(record.observedAt)) ||
    typeof record.deferMining !== "boolean" ||
    ![
      "bypass_permissions_disabled",
      "clear",
      "logout",
      "other",
      "prompt_input_exit",
      "resume",
    ].includes(record.reason)
  ) {
    throw new LocalHookError("hook-state-invalid");
  }
}

function checkedTimestamp(value: Date): number {
  const timestamp = value.getTime();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new LocalHookError("hook-state-invalid");
  }
  return timestamp;
}

function checkedRetention(value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 60 * 60_000 ||
    value > MAX_RETENTION_MS
  ) {
    throw new RangeError("Local hook retention is invalid");
  }
  return value;
}

function changeCount(value: number | bigint): number {
  const count = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new LocalHookError("hook-state-invalid");
  }
  return count;
}
