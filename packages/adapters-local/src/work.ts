import {
  ClaimRequestSchema,
  DesiredWorkScheduleSchema,
  WorkFailureSchema,
  WorkLeaseSchema,
  WorkResultSchema,
  assertSpaceContext,
  type ClaimRequest,
  type Clock,
  type DesiredWorkSchedule,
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
  LocalDatabase,
  asRecord,
  canonicalJson,
  parseJson,
  requiredNumber,
  requiredString,
  type LocalPersistenceOptions,
} from "./database.js";

type WorkState = "queued" | "leased" | "completed" | "dead-lettered" | "stale";

interface WorkRow {
  readonly workId: string;
  readonly operation: string;
  readonly collection: string;
  readonly resourceKey: string;
  readonly generation: number;
  readonly payload: DesiredWorkSchedule["payload"];
  readonly maxAttempts: number;
  readonly orderSequence: number;
  readonly availableAtMs: number;
  readonly attempt: number;
  readonly state: WorkState;
  readonly leaseId: string | null;
  readonly leasedAtMs: number | null;
  readonly expiresAtMs: number | null;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  async sleep(milliseconds: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
  }
}

/** Crash-recoverable SQLite desired-work queue with lease fencing. */
export class LocalWorkQueue implements WorkQueue {
  readonly #local: LocalDatabase;

  constructor(
    options: LocalPersistenceOptions,
    private readonly clock: Clock = new SystemClock(),
  ) {
    this.#local = new LocalDatabase(options);
    this.#local.database.exec(`
      CREATE TABLE IF NOT EXISTS local_work_counters (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL CHECK (value >= 0)
      ) STRICT;
      INSERT OR IGNORE INTO local_work_counters(name, value) VALUES ('order', 0);
      INSERT OR IGNORE INTO local_work_counters(name, value) VALUES ('lease', 0);

      CREATE TABLE IF NOT EXISTS local_work_items (
        space_key TEXT NOT NULL,
        work_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        collection_name TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        payload_json TEXT NOT NULL,
        max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
        order_sequence INTEGER NOT NULL,
        available_at_ms INTEGER NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
        state TEXT NOT NULL CHECK (
          state IN ('queued', 'leased', 'completed', 'dead-lettered', 'stale')
        ),
        lease_id TEXT,
        leased_at_ms INTEGER,
        expires_at_ms INTEGER,
        PRIMARY KEY (space_key, work_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS local_work_targets (
        space_key TEXT NOT NULL,
        operation TEXT NOT NULL,
        collection_name TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        current_work_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        PRIMARY KEY (space_key, operation, collection_name, resource_key)
      ) STRICT;
    `);
  }

  async schedule(
    space: SpaceContext,
    desired: DesiredWorkSchedule,
  ): Promise<ScheduleResult> {
    assertSpaceContext(space);
    const input = DesiredWorkScheduleSchema.parse(desired);
    return this.#local.transaction(() => {
      const currentRaw = this.#local.database
        .prepare(
          `SELECT i.* FROM local_work_targets t
           JOIN local_work_items i
             ON i.space_key = t.space_key AND i.work_id = t.current_work_id
           WHERE t.space_key = ? AND t.operation = ?
             AND t.collection_name = ? AND t.resource_key = ?`,
        )
        .get(
          space.spaceId,
          input.operation,
          input.collection,
          input.resourceKey,
        );
      const current = currentRaw === undefined ? null : workFromRow(currentRaw);
      if (current !== null) {
        if (input.generation < current.generation) {
          return {
            disposition: "stale",
            workId: input.workId,
            generation: input.generation,
            currentGeneration: current.generation,
          };
        }
        if (input.generation === current.generation) {
          if (
            current.workId !== input.workId ||
            canonicalJson(current.payload) !== canonicalJson(input.payload)
          ) {
            throw new Error(
              "equal-generation scheduling must reuse the canonical workId and payload",
            );
          }
          return {
            disposition: "unchanged",
            workId: current.workId,
            generation: current.generation,
            currentGeneration: current.generation,
          };
        }
      }

      const reused = this.#local.database
        .prepare(
          "SELECT 1 AS present FROM local_work_items WHERE space_key = ? AND work_id = ?",
        )
        .get(space.spaceId, input.workId);
      if (reused !== undefined) {
        throw new Error("workId is already bound to another desired target");
      }
      if (current !== null) {
        this.#local.database
          .prepare(
            `UPDATE local_work_items
             SET state = 'stale', lease_id = NULL,
                 leased_at_ms = NULL, expires_at_ms = NULL
             WHERE space_key = ? AND work_id = ?`,
          )
          .run(space.spaceId, current.workId);
      }
      const order = this.#nextCounter("order");
      this.#local.database
        .prepare(
          `INSERT INTO local_work_items(
             space_key, work_id, operation, collection_name, resource_key,
             generation, payload_json, max_attempts, order_sequence,
             available_at_ms, attempt, state
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'queued')`,
        )
        .run(
          space.spaceId,
          input.workId,
          input.operation,
          input.collection,
          input.resourceKey,
          input.generation,
          JSON.stringify(input.payload),
          input.maxAttempts,
          order,
          Date.parse(input.availableAt ?? this.clock.now().toISOString()),
        );
      this.#local.database
        .prepare(
          `INSERT INTO local_work_targets(
             space_key, operation, collection_name, resource_key,
             current_work_id, generation
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_key, operation, collection_name, resource_key)
           DO UPDATE SET current_work_id = excluded.current_work_id,
                         generation = excluded.generation`,
        )
        .run(
          space.spaceId,
          input.operation,
          input.collection,
          input.resourceKey,
          input.workId,
          input.generation,
        );
      return {
        disposition: current === null ? "scheduled" : "superseded",
        workId: input.workId,
        generation: input.generation,
        currentGeneration: input.generation,
      };
    });
  }

  async claim(
    space: SpaceContext,
    request: ClaimRequest,
  ): Promise<readonly WorkLease[]> {
    assertSpaceContext(space);
    const input = ClaimRequestSchema.parse(request);
    if (input.kinds.length === 0) return [];
    return this.#local.transaction(() => {
      const now = this.clock.now().getTime();
      this.#recoverExpired(space.spaceId, now);
      const placeholders = input.kinds.map(() => "?").join(", ");
      const rows = this.#local.database
        .prepare(
          `SELECT i.* FROM local_work_items i
           JOIN local_work_targets t
             ON t.space_key = i.space_key
            AND t.current_work_id = i.work_id
            AND t.generation = i.generation
           WHERE i.space_key = ? AND i.state = 'queued'
             AND i.available_at_ms <= ?
             AND i.operation IN (${placeholders})
           ORDER BY i.order_sequence ASC LIMIT ?`,
        )
        .all(space.spaceId, now, ...input.kinds, input.limit);
      const leases: WorkLease[] = [];
      const update = this.#local.database.prepare(
        `UPDATE local_work_items
         SET state = 'leased', attempt = ?, lease_id = ?,
             leased_at_ms = ?, expires_at_ms = ?
         WHERE space_key = ? AND work_id = ? AND state = 'queued'`,
      );
      for (const raw of rows) {
        const item = workFromRow(raw);
        const attempt = item.attempt + 1;
        const leaseId = `lease:${this.#nextCounter("lease")}`;
        const expiresAt = now + input.leaseDurationMs;
        const result = update.run(
          attempt,
          leaseId,
          now,
          expiresAt,
          space.spaceId,
          item.workId,
        );
        if (result.changes !== 1) continue;
        leases.push({
          workId: item.workId,
          leaseId,
          kind: item.operation,
          resourceKey: item.resourceKey,
          generation: item.generation,
          attempt,
          leasedAt: new Date(now).toISOString(),
          expiresAt: new Date(expiresAt).toISOString(),
          payload: structuredClone(item.payload),
        });
      }
      return leases;
    });
  }

  async renew(
    space: SpaceContext,
    lease: WorkLease,
    leaseDurationMs: number,
  ): Promise<WorkRenewalResult> {
    assertSpaceContext(space);
    const input = WorkLeaseSchema.parse(lease);
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new TypeError("leaseDurationMs must be a positive safe integer");
    }
    return this.#local.transaction(() => {
      const now = this.clock.now().getTime();
      const active = this.#activeLease(space.spaceId, input, now);
      if (active.disposition !== "active") return active;
      const expiresAt = now + leaseDurationMs;
      this.#local.database
        .prepare(
          `UPDATE local_work_items SET expires_at_ms = ?
           WHERE space_key = ? AND work_id = ?`,
        )
        .run(expiresAt, space.spaceId, active.item.workId);
      return {
        disposition: "renewed",
        lease: leaseFromItem(active.item, expiresAt),
      };
    });
  }

  async acknowledge(
    space: SpaceContext,
    lease: WorkLease,
    result: WorkResult,
  ): Promise<WorkAcknowledgeResult> {
    assertSpaceContext(space);
    const input = WorkLeaseSchema.parse(lease);
    WorkResultSchema.parse(result);
    return this.#local.transaction(() => {
      const active = this.#activeLease(
        space.spaceId,
        input,
        this.clock.now().getTime(),
      );
      if (active.disposition !== "active") return active;
      this.#setState(space.spaceId, active.item.workId, "completed");
      return { disposition: "acknowledged" };
    });
  }

  async fail(
    space: SpaceContext,
    lease: WorkLease,
    failure: WorkFailure,
  ): Promise<WorkFailureResult> {
    assertSpaceContext(space);
    const inputLease = WorkLeaseSchema.parse(lease);
    const inputFailure = WorkFailureSchema.parse(failure);
    return this.#local.transaction(() => {
      const now = this.clock.now().getTime();
      const active = this.#activeLease(space.spaceId, inputLease, now);
      if (active.disposition !== "active") return active;
      if (
        !inputFailure.retryable ||
        active.item.attempt >= active.item.maxAttempts
      ) {
        this.#setState(space.spaceId, active.item.workId, "dead-lettered");
        return { disposition: "dead-lettered" };
      }
      const availableAt =
        Math.max(now, Date.parse(inputFailure.failedAt)) +
        (inputFailure.retryAfterMs ?? 0);
      this.#local.database
        .prepare(
          `UPDATE local_work_items
           SET state = 'queued', available_at_ms = ?, lease_id = NULL,
               leased_at_ms = NULL, expires_at_ms = NULL
           WHERE space_key = ? AND work_id = ?`,
        )
        .run(availableAt, space.spaceId, active.item.workId);
      return { disposition: "retry-scheduled" };
    });
  }

  close(): void {
    this.#local.close();
  }

  #activeLease(
    spaceId: string,
    lease: WorkLease,
    now: number,
  ):
    | { readonly disposition: "active"; readonly item: WorkRow }
    | { readonly disposition: "stale" }
    | { readonly disposition: "lease-lost" } {
    const raw = this.#local.database
      .prepare(
        "SELECT * FROM local_work_items WHERE space_key = ? AND work_id = ?",
      )
      .get(spaceId, lease.workId);
    if (raw === undefined) return { disposition: "lease-lost" };
    const item = workFromRow(raw);
    const target = this.#local.database
      .prepare(
        `SELECT current_work_id FROM local_work_targets
         WHERE space_key = ? AND operation = ?
           AND collection_name = ? AND resource_key = ?`,
      )
      .get(spaceId, item.operation, item.collection, item.resourceKey);
    if (
      item.state === "stale" ||
      target === undefined ||
      requiredString(asRecord(target), "current_work_id") !== item.workId
    ) {
      return { disposition: "stale" };
    }
    if (
      item.state !== "leased" ||
      item.leaseId !== lease.leaseId ||
      item.generation !== lease.generation
    ) {
      return { disposition: "lease-lost" };
    }
    if (item.expiresAtMs === null || item.expiresAtMs <= now) {
      this.#local.database
        .prepare(
          `UPDATE local_work_items
           SET state = 'queued', available_at_ms = ?, lease_id = NULL,
               leased_at_ms = NULL, expires_at_ms = NULL
           WHERE space_key = ? AND work_id = ?`,
        )
        .run(now, spaceId, item.workId);
      return { disposition: "lease-lost" };
    }
    return { disposition: "active", item };
  }

  #recoverExpired(spaceId: string, now: number): void {
    this.#local.database
      .prepare(
        `UPDATE local_work_items
         SET state = 'queued', available_at_ms = ?, lease_id = NULL,
             leased_at_ms = NULL, expires_at_ms = NULL
         WHERE space_key = ? AND state = 'leased' AND expires_at_ms <= ?`,
      )
      .run(now, spaceId, now);
  }

  #setState(spaceId: string, workId: string, state: WorkState): void {
    this.#local.database
      .prepare(
        `UPDATE local_work_items
         SET state = ?, lease_id = NULL, leased_at_ms = NULL,
             expires_at_ms = NULL
         WHERE space_key = ? AND work_id = ?`,
      )
      .run(state, spaceId, workId);
  }

  #nextCounter(name: "order" | "lease"): number {
    this.#local.database
      .prepare(
        "UPDATE local_work_counters SET value = value + 1 WHERE name = ?",
      )
      .run(name);
    const row = asRecord(
      this.#local.database
        .prepare("SELECT value FROM local_work_counters WHERE name = ?")
        .get(name),
    );
    return requiredNumber(row, "value");
  }
}

function workFromRow(raw: unknown): WorkRow {
  const row = asRecord(raw);
  const state = requiredString(row, "state");
  if (!isWorkState(state)) throw new Error("SQLite work state is invalid");
  return {
    workId: requiredString(row, "work_id"),
    operation: requiredString(row, "operation"),
    collection: requiredString(row, "collection_name"),
    resourceKey: requiredString(row, "resource_key"),
    generation: requiredNumber(row, "generation"),
    payload: parseJson<DesiredWorkSchedule["payload"]>(
      requiredString(row, "payload_json"),
    ),
    maxAttempts: requiredNumber(row, "max_attempts"),
    orderSequence: requiredNumber(row, "order_sequence"),
    availableAtMs: requiredNumber(row, "available_at_ms"),
    attempt: requiredNumber(row, "attempt"),
    state,
    leaseId: nullableString(row["lease_id"], "lease_id"),
    leasedAtMs: nullableNumber(row["leased_at_ms"], "leased_at_ms"),
    expiresAtMs: nullableNumber(row["expires_at_ms"], "expires_at_ms"),
  };
}

function leaseFromItem(item: WorkRow, expiresAt: number): WorkLease {
  if (item.leaseId === null || item.leasedAtMs === null) {
    throw new Error("Active local work lease is incomplete");
  }
  return {
    workId: item.workId,
    leaseId: item.leaseId,
    kind: item.operation,
    resourceKey: item.resourceKey,
    generation: item.generation,
    attempt: item.attempt,
    leasedAt: new Date(item.leasedAtMs).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    payload: structuredClone(item.payload),
  };
}

function nullableString(value: unknown, name: string): string | null {
  if (value === null || typeof value === "string") return value;
  throw new Error(`SQLite ${name} is invalid`);
}

function nullableNumber(value: unknown, name: string): number | null {
  if (value === null || typeof value === "number") return value;
  throw new Error(`SQLite ${name} is invalid`);
}

function isWorkState(value: string): value is WorkState {
  return ["queued", "leased", "completed", "dead-lettered", "stale"].includes(
    value,
  );
}
