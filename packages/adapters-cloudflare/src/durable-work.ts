import {
  ClaimRequestSchema,
  DesiredWorkScheduleSchema,
  JsonValueSchema,
  ScheduleResultSchema,
  WorkAcknowledgeResultSchema,
  WorkFailureResultSchema,
  WorkFailureSchema,
  WorkLeaseSchema,
  WorkRenewalResultSchema,
  WorkResultSchema,
  assertSpaceContext,
  type ClaimRequest,
  type DesiredWorkSchedule,
  type JsonValue,
  type ScheduleResult,
  type SpaceContext,
  type WorkAcknowledgeResult,
  type WorkFailure,
  type WorkFailureResult,
  type WorkLease,
  type WorkQueue,
  type WorkRenewalResult,
  type WorkResult,
} from "@memory-cortex/contracts";

import {
  DurableAdapterError,
  opaqueSpaceObjectName,
  parseStrictObject,
  parseWireJson,
  stableOperationFailure,
  type DurableObjectNamespaceLike,
} from "./durable-routing.js";

const WORK_WIRE_FORMAT = "memory-cortex/durable-work";
const WORK_WIRE_VERSION = 1;
const MAX_WORK_KINDS = 100;
const MAX_WORK_PAYLOAD_BYTES = 65_536;
const MAX_WORK_WIRE_BYTES = 131_072;

export const DURABLE_WORK_SQL_SCHEMA = `
CREATE TABLE IF NOT EXISTS mc_work_schema (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mc_work_meta (
  key TEXT PRIMARY KEY CHECK (key IN ('order','lease_sequence')),
  value INTEGER NOT NULL CHECK (value >= 0)
);
INSERT OR IGNORE INTO mc_work_meta(key, value) VALUES ('order', 0);
INSERT OR IGNORE INTO mc_work_meta(key, value) VALUES ('lease_sequence', 0);
CREATE TABLE IF NOT EXISTS mc_work_items (
  work_id TEXT PRIMARY KEY,
  operation TEXT NOT NULL,
  collection TEXT NOT NULL,
  resource_key TEXT NOT NULL,
  target_key TEXT NOT NULL CHECK (
    target_key = lower(hex(CAST(operation AS BLOB))) || ':' ||
                 lower(hex(CAST(collection AS BLOB))) || ':' ||
                 lower(hex(CAST(resource_key AS BLOB)))
  ),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  payload_json TEXT NOT NULL CHECK (length(CAST(payload_json AS BLOB)) <= 65536),
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0 AND max_attempts <= 1000),
  order_value INTEGER NOT NULL UNIQUE CHECK (order_value > 0),
  available_at INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  status TEXT NOT NULL CHECK (status IN ('queued','leased','completed','dead-lettered','stale')),
  lease_id TEXT,
  leased_at INTEGER,
  lease_expires_at INTEGER,
  UNIQUE(target_key, work_id),
  CHECK (
    (status = 'leased' AND lease_id IS NOT NULL AND leased_at IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR
    (status <> 'leased' AND lease_id IS NULL AND leased_at IS NULL AND lease_expires_at IS NULL)
  )
);
CREATE TABLE IF NOT EXISTS mc_work_current (
  target_key TEXT PRIMARY KEY,
  work_id TEXT NOT NULL UNIQUE,
  FOREIGN KEY(target_key, work_id)
    REFERENCES mc_work_items(target_key, work_id)
    ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS mc_work_due_idx
  ON mc_work_items(status, available_at, order_value);
CREATE INDEX IF NOT EXISTS mc_work_lease_expiry_idx
  ON mc_work_items(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS mc_work_target_generation_idx
  ON mc_work_items(target_key, generation DESC);
INSERT OR IGNORE INTO mc_work_schema(version, applied_at) VALUES (1, 0);
`;

type SqlValue = ArrayBuffer | boolean | number | string | null;

export interface DurableSqlCursorLike<Row> {
  toArray(): Row[];
}

export interface DurableSqlLike {
  exec<Row = Record<string, unknown>>(
    query: string,
    ...bindings: readonly SqlValue[]
  ): DurableSqlCursorLike<Row>;
}

/** Structural subset of SQLite-backed Durable Object storage. */
export interface DurableWorkSqlStorageLike {
  readonly sql: DurableSqlLike;
  transactionSync<T>(closure: () => T): T;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface DurableWorkStubLike {
  submitSerialized(request: string): Promise<string>;
}

export interface DurableWorkClock {
  now(): Date;
}

export interface DurableWorkDrainPort {
  claim(request: ClaimRequest): Promise<readonly WorkLease[]>;
  renew(lease: WorkLease, leaseDurationMs: number): Promise<WorkRenewalResult>;
  acknowledge(
    lease: WorkLease,
    result: WorkResult,
  ): Promise<WorkAcknowledgeResult>;
  fail(lease: WorkLease, failure: WorkFailure): Promise<WorkFailureResult>;
}

/** Alarm handler injected by the composition root to apply scheduled effects. */
export interface DurableWorkAlarmDrain {
  drain(port: DurableWorkDrainPort): Promise<void>;
}

type StoredWorkStatus =
  "queued" | "leased" | "completed" | "dead-lettered" | "stale";

interface WorkRow {
  readonly work_id: string;
  readonly operation: string;
  readonly collection: string;
  readonly resource_key: string;
  readonly target_key: string;
  readonly generation: number;
  readonly payload_json: string;
  readonly max_attempts: number;
  readonly order_value: number;
  readonly available_at: number;
  readonly attempt: number;
  readonly status: string;
  readonly lease_id: string | null;
  readonly leased_at: number | null;
  readonly lease_expires_at: number | null;
  readonly current_work_id?: string | null;
}

interface WorkItem {
  readonly workId: string;
  readonly operation: string;
  readonly collection: string;
  readonly resourceKey: string;
  readonly targetKey: string;
  readonly generation: number;
  readonly payload: JsonValue;
  readonly payloadJson: string;
  readonly maxAttempts: number;
  readonly order: number;
  readonly availableAt: number;
  readonly attempt: number;
  readonly status: StoredWorkStatus;
  readonly leaseId: string | null;
  readonly leasedAt: number | null;
  readonly leaseExpiresAt: number | null;
  readonly currentWorkId: string | null | undefined;
}

type WorkWireOperation =
  | { readonly type: "schedule"; readonly desired: DesiredWorkSchedule }
  | { readonly type: "claim"; readonly request: ClaimRequest }
  | {
      readonly type: "renew";
      readonly lease: WorkLease;
      readonly leaseDurationMs: number;
    }
  | {
      readonly type: "acknowledge";
      readonly lease: WorkLease;
      readonly result: WorkResult;
    }
  | {
      readonly type: "fail";
      readonly lease: WorkLease;
      readonly failure: WorkFailure;
    };

type WorkWireResult =
  | ScheduleResult
  | readonly WorkLease[]
  | WorkRenewalResult
  | WorkAcknowledgeResult
  | WorkFailureResult;

const systemClock: DurableWorkClock = Object.freeze({
  now(): Date {
    return new Date();
  },
});

/**
 * Per-space SQLite-backed Durable Object kernel. Work is stored one bounded
 * row per generation; current-target and due-work indexes avoid whole-queue
 * reads and every transition runs inside transactionSync().
 */
export class DurableWorkQueueObject {
  #tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly storage: DurableWorkSqlStorageLike,
    private readonly alarmDrain: DurableWorkAlarmDrain,
    private readonly clock: DurableWorkClock = systemClock,
  ) {
    try {
      this.storage.sql.exec("PRAGMA foreign_keys = ON").toArray();
      this.storage.transactionSync(() => {
        this.storage.sql.exec(DURABLE_WORK_SQL_SCHEMA).toArray();
      });
    } catch {
      throw stableOperationFailure("Durable work initialization failed");
    }
  }

  async submitSerialized(request: string): Promise<string> {
    const operation = decodeWorkRequest(request);
    return this.#serialize(async () => {
      try {
        const result = this.#execute(operation);
        await this.#reconcileAlarm();
        return encodeWorkResponse(operation.type, result);
      } catch (error) {
        if (error instanceof DurableAdapterError) throw error;
        throw stableOperationFailure("Durable work operation failed");
      }
    });
  }

  /** Cloudflare alarm entry point. Alarm retries remain safe through leases. */
  async alarm(): Promise<void> {
    await this.#serialize(async () => {
      try {
        await this.alarmDrain.drain(this.#drainPort());
        await this.#reconcileAlarm();
      } catch {
        await this.#reconcileAlarm();
        throw stableOperationFailure("Durable work alarm failed");
      }
    });
  }

  /** Explicit doctor hook; intentionally not paid on every hot-path mutation. */
  verifyIntegrity(): void {
    try {
      this.storage.transactionSync(() => {
        assertSqlIntegrity(this.storage.sql);
      });
    } catch (error) {
      if (error instanceof DurableAdapterError) throw error;
      throw stableOperationFailure("Durable work integrity check failed");
    }
  }

  #drainPort(): DurableWorkDrainPort {
    return Object.freeze({
      claim: async (request: ClaimRequest) =>
        this.#execute({ type: "claim", request }),
      renew: async (lease: WorkLease, leaseDurationMs: number) =>
        this.#execute({ type: "renew", lease, leaseDurationMs }),
      acknowledge: async (lease: WorkLease, result: WorkResult) =>
        this.#execute({ type: "acknowledge", lease, result }),
      fail: async (lease: WorkLease, failure: WorkFailure) =>
        this.#execute({ type: "fail", lease, failure }),
    });
  }

  #execute(
    operation: Extract<WorkWireOperation, { readonly type: "schedule" }>,
  ): ScheduleResult;
  #execute(
    operation: Extract<WorkWireOperation, { readonly type: "claim" }>,
  ): readonly WorkLease[];
  #execute(
    operation: Extract<WorkWireOperation, { readonly type: "renew" }>,
  ): WorkRenewalResult;
  #execute(
    operation: Extract<WorkWireOperation, { readonly type: "acknowledge" }>,
  ): WorkAcknowledgeResult;
  #execute(
    operation: Extract<WorkWireOperation, { readonly type: "fail" }>,
  ): WorkFailureResult;
  #execute(operation: WorkWireOperation): WorkWireResult;
  #execute(operation: WorkWireOperation): WorkWireResult {
    return this.storage.transactionSync(() => {
      const now = this.clock.now();
      switch (operation.type) {
        case "schedule":
          return schedule(this.storage.sql, operation.desired, now);
        case "claim":
          return claim(this.storage.sql, operation.request, now);
        case "renew":
          return renew(
            this.storage.sql,
            operation.lease,
            operation.leaseDurationMs,
            now,
          );
        case "acknowledge":
          return acknowledge(
            this.storage.sql,
            operation.lease,
            operation.result,
            now,
          );
        case "fail":
          return fail(
            this.storage.sql,
            operation.lease,
            operation.failure,
            now,
          );
      }
    });
  }

  async #reconcileAlarm(): Promise<void> {
    const next = this.storage.transactionSync(() => {
      return nextAlarmAt(this.storage.sql);
    });
    const current = await this.storage.getAlarm();
    if (next === null) {
      if (current !== null) await this.storage.deleteAlarm();
      return;
    }
    if (current !== next) await this.storage.setAlarm(next);
  }

  async #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const prior = this.#tail;
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#tail = prior.then(() => current);
    await prior;
    try {
      return await operation();
    } finally {
      release?.();
    }
  }
}

/** Trusted Worker-side router implementing the provider-neutral queue port. */
export class CloudflareDurableWorkQueue implements WorkQueue {
  constructor(
    private readonly namespace: DurableObjectNamespaceLike<DurableWorkStubLike>,
  ) {}

  async schedule(
    space: SpaceContext,
    desired: DesiredWorkSchedule,
  ): Promise<ScheduleResult> {
    const result = ScheduleResultSchema.safeParse(
      await this.#call(space, {
        type: "schedule",
        desired: DesiredWorkScheduleSchema.parse(desired),
      }),
    );
    if (!result.success) throw invalidResponse();
    return result.data;
  }

  async claim(
    space: SpaceContext,
    request: ClaimRequest,
  ): Promise<readonly WorkLease[]> {
    const result = await this.#call(space, {
      type: "claim",
      request: ClaimRequestSchema.parse(request),
    });
    if (!Array.isArray(result)) throw invalidResponse();
    const parsed = result.map((lease) => WorkLeaseSchema.safeParse(lease));
    if (parsed.some((lease) => !lease.success)) throw invalidResponse();
    return parsed.map((lease) => {
      if (!lease.success) throw invalidResponse();
      return lease.data;
    });
  }

  async renew(
    space: SpaceContext,
    lease: WorkLease,
    leaseDurationMs: number,
  ): Promise<WorkRenewalResult> {
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new TypeError("leaseDurationMs must be a positive safe integer");
    }
    const result = WorkRenewalResultSchema.safeParse(
      await this.#call(space, {
        type: "renew",
        lease: WorkLeaseSchema.parse(lease),
        leaseDurationMs,
      }),
    );
    if (!result.success) throw invalidResponse();
    return result.data;
  }

  async acknowledge(
    space: SpaceContext,
    lease: WorkLease,
    result: WorkResult,
  ): Promise<WorkAcknowledgeResult> {
    const response = WorkAcknowledgeResultSchema.safeParse(
      await this.#call(space, {
        type: "acknowledge",
        lease: WorkLeaseSchema.parse(lease),
        result: WorkResultSchema.parse(result),
      }),
    );
    if (!response.success) throw invalidResponse();
    return response.data;
  }

  async fail(
    space: SpaceContext,
    lease: WorkLease,
    failure: WorkFailure,
  ): Promise<WorkFailureResult> {
    const result = WorkFailureResultSchema.safeParse(
      await this.#call(space, {
        type: "fail",
        lease: WorkLeaseSchema.parse(lease),
        failure: WorkFailureSchema.parse(failure),
      }),
    );
    if (!result.success) throw invalidResponse();
    return result.data;
  }

  async #call(
    space: SpaceContext,
    operation: WorkWireOperation,
  ): Promise<unknown> {
    assertSpaceContext(space);
    const instanceName = await opaqueSpaceObjectName(space);
    try {
      const response = await this.namespace
        .getByName(instanceName)
        .submitSerialized(encodeWorkRequest(operation));
      return decodeWorkResponse(response, operation.type);
    } catch (error) {
      if (error instanceof DurableAdapterError) throw error;
      throw stableOperationFailure("Durable work operation failed");
    }
  }
}

function assertSqlIntegrity(sql: DurableSqlLike): void {
  const invalidCurrent = sql
    .exec<{ readonly invalid: number }>(
      `
      /* mc-work:integrity-current */
      SELECT 1 AS invalid
      FROM mc_work_current c
      LEFT JOIN mc_work_items i ON i.work_id = c.work_id
      WHERE i.work_id IS NULL OR i.target_key <> c.target_key
      LIMIT 1
    `,
    )
    .toArray();
  const orphanActive = sql
    .exec<{ readonly invalid: number }>(
      `
      /* mc-work:integrity-active */
      SELECT 1 AS invalid
      FROM mc_work_items i
      LEFT JOIN mc_work_current c
        ON c.work_id = i.work_id AND c.target_key = i.target_key
      WHERE (
        i.target_key <> lower(hex(CAST(i.operation AS BLOB))) || ':' ||
                        lower(hex(CAST(i.collection AS BLOB))) || ':' ||
                        lower(hex(CAST(i.resource_key AS BLOB)))
      ) OR (i.status IN ('queued','leased') AND c.work_id IS NULL)
      LIMIT 1
    `,
    )
    .toArray();
  if (invalidCurrent.length > 0 || orphanActive.length > 0) {
    throw invalidState();
  }
}

function schedule(
  sql: DurableSqlLike,
  rawDesired: DesiredWorkSchedule,
  now: Date,
): ScheduleResult {
  const desired = DesiredWorkScheduleSchema.parse(rawDesired);
  const payloadJson = canonicalJson(desired.payload);
  if (
    new TextEncoder().encode(payloadJson).byteLength > MAX_WORK_PAYLOAD_BYTES
  ) {
    throw new RangeError("work payload exceeds adapter limit");
  }
  const target = targetKey(desired);
  const currentRow = sql
    .exec<WorkRow>(
      `
      /* mc-work:select-current */
      SELECT i.*, c.work_id AS current_work_id
      FROM mc_work_current c
      JOIN mc_work_items i ON i.work_id = c.work_id
      WHERE c.target_key = ?
      LIMIT 1
    `,
      target,
    )
    .toArray()[0];
  const current =
    currentRow === undefined ? undefined : parseWorkRow(currentRow);
  if (current !== undefined) {
    if (
      current.targetKey !== target ||
      current.currentWorkId !== current.workId
    )
      throw invalidState();
    if (desired.generation < current.generation) {
      return {
        disposition: "stale",
        workId: desired.workId,
        generation: desired.generation,
        currentGeneration: current.generation,
      };
    }
    if (desired.generation === current.generation) {
      if (
        desired.workId !== current.workId ||
        payloadJson !== current.payloadJson
      )
        throw new Error("non-idempotent equal generation");
      return {
        disposition: "unchanged",
        workId: current.workId,
        generation: current.generation,
        currentGeneration: current.generation,
      };
    }
  }
  if (
    sql
      .exec<{ readonly found: number }>(
        `
        /* mc-work:work-id-exists */
        SELECT 1 AS found FROM mc_work_items WHERE work_id = ? LIMIT 1
      `,
        desired.workId,
      )
      .toArray().length > 0
  ) {
    throw new Error("work identifier collision");
  }
  if (current !== undefined) {
    sql
      .exec(
        `
      /* mc-work:mark-stale */
      UPDATE mc_work_items
      SET status = 'stale', lease_id = NULL, leased_at = NULL, lease_expires_at = NULL
      WHERE work_id = ?
    `,
        current.workId,
      )
      .toArray();
  }
  const order = incrementCounter(sql, "order");
  sql
    .exec(
      `
    /* mc-work:insert-item */
    INSERT INTO mc_work_items(
      work_id, operation, collection, resource_key, target_key, generation,
      payload_json, max_attempts, order_value, available_at, attempt, status,
      lease_id, leased_at, lease_expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'queued', NULL, NULL, NULL)
  `,
      desired.workId,
      desired.operation,
      desired.collection,
      desired.resourceKey,
      target,
      desired.generation,
      payloadJson,
      desired.maxAttempts,
      order,
      Date.parse(desired.availableAt ?? now.toISOString()),
    )
    .toArray();
  sql
    .exec(
      `
    /* mc-work:set-current */
    INSERT INTO mc_work_current(target_key, work_id) VALUES (?, ?)
    ON CONFLICT(target_key) DO UPDATE SET work_id = excluded.work_id
  `,
      target,
      desired.workId,
    )
    .toArray();
  return {
    disposition: current === undefined ? "scheduled" : "superseded",
    workId: desired.workId,
    generation: desired.generation,
    currentGeneration: desired.generation,
  };
}

function claim(
  sql: DurableSqlLike,
  rawRequest: ClaimRequest,
  now: Date,
): readonly WorkLease[] {
  const request = ClaimRequestSchema.parse(rawRequest);
  if (request.kinds.length > MAX_WORK_KINDS)
    throw new RangeError("work kind filter exceeds adapter limit");
  recoverExpired(sql, now.getTime());
  if (request.kinds.length === 0) return [];
  const placeholders = request.kinds.map(() => "?").join(",");
  const rows = sql
    .exec<WorkRow>(
      `
      /* mc-work:select-due */
      SELECT i.*, c.work_id AS current_work_id
      FROM mc_work_items i
      JOIN mc_work_current c
        ON c.work_id = i.work_id AND c.target_key = i.target_key
      WHERE i.status = 'queued'
        AND i.available_at <= ?
        AND i.operation IN (${placeholders})
      ORDER BY i.order_value ASC
      LIMIT ?
    `,
      now.getTime(),
      ...request.kinds,
      request.limit,
    )
    .toArray();
  return rows.map((row) => {
    const item = parseWorkRow(row);
    if (item.currentWorkId !== item.workId) throw invalidState();
    const leaseSequence = incrementCounter(sql, "lease_sequence");
    const lease: WorkLease = {
      workId: item.workId,
      leaseId: `lease-v1:${leaseSequence}`,
      kind: item.operation,
      resourceKey: item.resourceKey,
      generation: item.generation,
      attempt: item.attempt + 1,
      leasedAt: now.toISOString(),
      expiresAt: new Date(
        now.getTime() + request.leaseDurationMs,
      ).toISOString(),
      payload: structuredClone(item.payload),
    };
    sql
      .exec(
        `
      /* mc-work:lease-item */
      UPDATE mc_work_items
      SET status = 'leased', attempt = ?, lease_id = ?, leased_at = ?, lease_expires_at = ?
      WHERE work_id = ? AND status = 'queued'
    `,
        lease.attempt,
        lease.leaseId,
        Date.parse(lease.leasedAt),
        Date.parse(lease.expiresAt),
        lease.workId,
      )
      .toArray();
    return lease;
  });
}

function renew(
  sql: DurableSqlLike,
  rawLease: WorkLease,
  leaseDurationMs: number,
  now: Date,
): WorkRenewalResult {
  const lease = WorkLeaseSchema.parse(rawLease);
  if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0)
    throw new TypeError("lease duration is invalid");
  const active = activeLease(sql, lease, now);
  if (active.disposition !== "active") return active;
  const expiresAt = now.getTime() + leaseDurationMs;
  sql
    .exec(
      `
    /* mc-work:renew-lease */
    UPDATE mc_work_items SET lease_expires_at = ?
    WHERE work_id = ? AND lease_id = ? AND generation = ? AND status = 'leased'
  `,
      expiresAt,
      lease.workId,
      lease.leaseId,
      lease.generation,
    )
    .toArray();
  const storedLeaseId = active.item.leaseId;
  const storedLeasedAt = active.item.leasedAt;
  if (storedLeaseId === null || storedLeasedAt === null) throw invalidState();
  return {
    disposition: "renewed",
    lease: {
      workId: active.item.workId,
      leaseId: storedLeaseId,
      kind: active.item.operation,
      resourceKey: active.item.resourceKey,
      generation: active.item.generation,
      attempt: active.item.attempt,
      leasedAt: new Date(storedLeasedAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      payload: structuredClone(active.item.payload),
    },
  };
}

function acknowledge(
  sql: DurableSqlLike,
  rawLease: WorkLease,
  rawResult: WorkResult,
  now: Date,
): WorkAcknowledgeResult {
  const lease = WorkLeaseSchema.parse(rawLease);
  WorkResultSchema.parse(rawResult);
  const active = activeLease(sql, lease, now);
  if (active.disposition !== "active") return active;
  clearLease(sql, lease.workId, "completed");
  return { disposition: "acknowledged" };
}

function fail(
  sql: DurableSqlLike,
  rawLease: WorkLease,
  rawFailure: WorkFailure,
  now: Date,
): WorkFailureResult {
  const lease = WorkLeaseSchema.parse(rawLease);
  const failure = WorkFailureSchema.parse(rawFailure);
  const active = activeLease(sql, lease, now);
  if (active.disposition !== "active") return active;
  if (!failure.retryable || active.item.attempt >= active.item.maxAttempts) {
    clearLease(sql, lease.workId, "dead-lettered");
    return { disposition: "dead-lettered" };
  }
  const availableAt =
    Math.max(now.getTime(), Date.parse(failure.failedAt)) +
    (failure.retryAfterMs ?? 0);
  sql
    .exec(
      `
    /* mc-work:retry-item */
    UPDATE mc_work_items
    SET status = 'queued', available_at = ?, lease_id = NULL, leased_at = NULL, lease_expires_at = NULL
    WHERE work_id = ?
  `,
      availableAt,
      lease.workId,
    )
    .toArray();
  return { disposition: "retry-scheduled" };
}

function activeLease(
  sql: DurableSqlLike,
  lease: WorkLease,
  now: Date,
):
  | { readonly disposition: "active"; readonly item: WorkItem }
  | { readonly disposition: "stale" }
  | { readonly disposition: "lease-lost" } {
  const row = sql
    .exec<WorkRow>(
      `
      /* mc-work:select-lease */
      SELECT i.*, c.work_id AS current_work_id
      FROM mc_work_items i
      LEFT JOIN mc_work_current c
        ON c.work_id = i.work_id AND c.target_key = i.target_key
      WHERE i.work_id = ?
      LIMIT 1
    `,
      lease.workId,
    )
    .toArray()[0];
  if (row === undefined) return { disposition: "lease-lost" };
  const item = parseWorkRow(row);
  if (item.currentWorkId !== item.workId || item.status === "stale")
    return { disposition: "stale" };
  if (
    item.status !== "leased" ||
    item.leaseId !== lease.leaseId ||
    item.generation !== lease.generation ||
    item.operation !== lease.kind ||
    item.resourceKey !== lease.resourceKey ||
    item.attempt !== lease.attempt ||
    item.leasedAt !== Date.parse(lease.leasedAt) ||
    item.leaseExpiresAt !== Date.parse(lease.expiresAt) ||
    item.payloadJson !== canonicalJson(lease.payload)
  ) {
    return { disposition: "lease-lost" };
  }
  if ((item.leaseExpiresAt ?? 0) <= now.getTime()) {
    sql
      .exec(
        `
      /* mc-work:expire-one */
      UPDATE mc_work_items
      SET status = 'queued', available_at = ?, lease_id = NULL, leased_at = NULL, lease_expires_at = NULL
      WHERE work_id = ?
    `,
        now.getTime(),
        item.workId,
      )
      .toArray();
    return { disposition: "lease-lost" };
  }
  return { disposition: "active", item };
}

function recoverExpired(sql: DurableSqlLike, now: number): void {
  sql
    .exec(
      `
    /* mc-work:recover-expired */
    UPDATE mc_work_items
    SET status = 'queued', available_at = ?, lease_id = NULL, leased_at = NULL, lease_expires_at = NULL
    WHERE status = 'leased' AND lease_expires_at <= ?
      AND EXISTS (
        SELECT 1 FROM mc_work_current c
        WHERE c.work_id = mc_work_items.work_id
          AND c.target_key = mc_work_items.target_key
      )
  `,
      now,
      now,
    )
    .toArray();
}

function clearLease(
  sql: DurableSqlLike,
  workId: string,
  status: "completed" | "dead-lettered",
): void {
  sql
    .exec(
      `
    /* mc-work:clear-lease */
    UPDATE mc_work_items
    SET status = ?, lease_id = NULL, leased_at = NULL, lease_expires_at = NULL
    WHERE work_id = ?
  `,
      status,
      workId,
    )
    .toArray();
}

function incrementCounter(
  sql: DurableSqlLike,
  key: "order" | "lease_sequence",
): number {
  const row = sql
    .exec<{ readonly value: number }>(
      `
      /* mc-work:increment-counter */
      UPDATE mc_work_meta SET value = value + 1 WHERE key = ? RETURNING value
    `,
      key,
    )
    .toArray()[0];
  if (row === undefined || !Number.isSafeInteger(row.value) || row.value <= 0)
    throw invalidState();
  return row.value;
}

function nextAlarmAt(sql: DurableSqlLike): number | null {
  const row = sql
    .exec<{ readonly next_at: number | null }>(
      `
      /* mc-work:next-alarm */
      SELECT MIN(
        CASE WHEN i.status = 'queued' THEN i.available_at ELSE i.lease_expires_at END
      ) AS next_at
      FROM mc_work_items i
      JOIN mc_work_current c
        ON c.work_id = i.work_id AND c.target_key = i.target_key
      WHERE i.status IN ('queued','leased')
    `,
    )
    .toArray()[0];
  if (row === undefined || row.next_at === null) return null;
  if (!Number.isSafeInteger(row.next_at)) throw invalidState();
  return row.next_at;
}

function parseWorkRow(row: WorkRow): WorkItem {
  const payloadRaw = parseJson(row.payload_json);
  const payload = JsonValueSchema.safeParse(payloadRaw);
  if (
    !payload.success ||
    !isNonempty(row.work_id) ||
    !isNonempty(row.operation) ||
    !isNonempty(row.collection) ||
    !isNonempty(row.resource_key) ||
    !isNonempty(row.target_key) ||
    !Number.isSafeInteger(row.generation) ||
    row.generation < 0 ||
    !Number.isSafeInteger(row.max_attempts) ||
    row.max_attempts <= 0 ||
    !Number.isSafeInteger(row.order_value) ||
    row.order_value <= 0 ||
    !Number.isSafeInteger(row.available_at) ||
    !Number.isSafeInteger(row.attempt) ||
    row.attempt < 0 ||
    !isStoredStatus(row.status)
  ) {
    throw invalidState();
  }
  const leaseFieldsPresent =
    row.lease_id !== null &&
    row.leased_at !== null &&
    row.lease_expires_at !== null;
  if ((row.status === "leased") !== leaseFieldsPresent) throw invalidState();
  const item: WorkItem = {
    workId: row.work_id,
    operation: row.operation,
    collection: row.collection,
    resourceKey: row.resource_key,
    targetKey: row.target_key,
    generation: row.generation,
    payload: payload.data,
    payloadJson: canonicalJson(payload.data),
    maxAttempts: row.max_attempts,
    order: row.order_value,
    availableAt: row.available_at,
    attempt: row.attempt,
    status: row.status,
    leaseId: row.lease_id,
    leasedAt: row.leased_at,
    leaseExpiresAt: row.lease_expires_at,
    currentWorkId: row.current_work_id,
  };
  if (item.targetKey !== targetKey(item)) throw invalidState();
  return item;
}

function targetKey(
  target: Pick<DesiredWorkSchedule, "operation" | "collection" | "resourceKey">,
): string {
  return [target.operation, target.collection, target.resourceKey]
    .map((part) =>
      [...new TextEncoder().encode(part)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join(""),
    )
    .join(":");
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function encodeWorkRequest(operation: WorkWireOperation): string {
  return JSON.stringify({
    format: WORK_WIRE_FORMAT,
    version: WORK_WIRE_VERSION,
    operation,
  });
}

function decodeWorkRequest(serialized: string): WorkWireOperation {
  if (new TextEncoder().encode(serialized).byteLength > MAX_WORK_WIRE_BYTES)
    throw invalidRequest();
  const record = parseStrictObject(parseWireJson(serialized), [
    "format",
    "version",
    "operation",
  ]);
  if (
    record["format"] !== WORK_WIRE_FORMAT ||
    record["version"] !== WORK_WIRE_VERSION
  ) {
    throw invalidRequest();
  }
  return parseWireOperation(record["operation"]);
}

function parseWireOperation(raw: unknown): WorkWireOperation {
  if (!isRecord(raw) || typeof raw["type"] !== "string") throw invalidRequest();
  try {
    switch (raw["type"]) {
      case "schedule": {
        const record = parseStrictObject(raw, ["type", "desired"]);
        return {
          type: "schedule",
          desired: DesiredWorkScheduleSchema.parse(record["desired"]),
        };
      }
      case "claim": {
        const record = parseStrictObject(raw, ["type", "request"]);
        return {
          type: "claim",
          request: ClaimRequestSchema.parse(record["request"]),
        };
      }
      case "renew": {
        const record = parseStrictObject(raw, [
          "type",
          "lease",
          "leaseDurationMs",
        ]);
        if (
          !Number.isSafeInteger(record["leaseDurationMs"]) ||
          (record["leaseDurationMs"] as number) <= 0
        )
          throw invalidRequest();
        return {
          type: "renew",
          lease: WorkLeaseSchema.parse(record["lease"]),
          leaseDurationMs: record["leaseDurationMs"] as number,
        };
      }
      case "acknowledge": {
        const record = parseStrictObject(raw, ["type", "lease", "result"]);
        return {
          type: "acknowledge",
          lease: WorkLeaseSchema.parse(record["lease"]),
          result: WorkResultSchema.parse(record["result"]),
        };
      }
      case "fail": {
        const record = parseStrictObject(raw, ["type", "lease", "failure"]);
        return {
          type: "fail",
          lease: WorkLeaseSchema.parse(record["lease"]),
          failure: WorkFailureSchema.parse(record["failure"]),
        };
      }
      default:
        throw invalidRequest();
    }
  } catch (error) {
    if (error instanceof DurableAdapterError) throw error;
    throw invalidRequest();
  }
}

function encodeWorkResponse(
  operation: WorkWireOperation["type"],
  result: WorkWireResult,
): string {
  return JSON.stringify({
    format: WORK_WIRE_FORMAT,
    version: WORK_WIRE_VERSION,
    operation,
    result,
  });
}

function decodeWorkResponse(serialized: string, operation: string): unknown {
  let record: Readonly<Record<string, unknown>>;
  try {
    record = parseStrictObject(JSON.parse(serialized) as unknown, [
      "format",
      "version",
      "operation",
      "result",
    ]);
  } catch {
    throw invalidResponse();
  }
  if (
    record["format"] !== WORK_WIRE_FORMAT ||
    record["version"] !== WORK_WIRE_VERSION ||
    record["operation"] !== operation
  )
    throw invalidResponse();
  return record["result"];
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw invalidState();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isStoredStatus(value: unknown): value is StoredWorkStatus {
  return (
    value === "queued" ||
    value === "leased" ||
    value === "completed" ||
    value === "dead-lettered" ||
    value === "stale"
  );
}

function invalidRequest(): DurableAdapterError {
  return new DurableAdapterError(
    "invalid-durable-request",
    "Durable Object request is invalid",
  );
}

function invalidResponse(): DurableAdapterError {
  return new DurableAdapterError(
    "invalid-durable-response",
    "Durable Object response is invalid",
  );
}

function invalidState(): DurableAdapterError {
  return new DurableAdapterError(
    "durable-state-invalid",
    "Durable Object state is invalid",
  );
}
