import { describe, expect, it } from "vitest";
import {
  createSpaceContext,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type SpaceContext,
  type WorkLease,
} from "@memory-cortex/contracts";

import type { D1DatabaseLike } from "../src/cloudflare-types.js";
import type { D1LedgerTransactionRunner } from "../src/d1.js";
import {
  DurableAdapterError,
  opaqueSpaceObjectName,
  type DurableObjectNamespaceLike,
} from "../src/durable-routing.js";
import { DurableSpaceCoordinatorObject } from "../src/durable-space-object.js";
import {
  CloudflareDurableSingleWriter,
  DurableSingleWriterObject,
  createD1DurableWriterRunner,
  type DurableWriterStubLike,
} from "../src/durable-writer.js";
import {
  CloudflareDurableWorkQueue,
  DURABLE_WORK_SQL_SCHEMA,
  DurableWorkQueueObject,
  type DurableSqlLike,
  type DurableWorkAlarmDrain,
  type DurableWorkClock,
  type DurableWorkSqlStorageLike,
  type DurableWorkStubLike,
} from "../src/durable-work.js";

function space(spaceId: string): SpaceContext {
  return createSpaceContext({
    spaceId,
    principalId: `principal-${spaceId}`,
    authority: "admin",
    capabilities: ["memory:write", "operations:admin"],
  });
}

function envelope(
  index: number,
  idempotencyKey?: string,
): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: `command-${index}`,
    idempotencyKey: idempotencyKey ?? `idempotency-${index}`,
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "purge-source",
      connectorInstanceId: "connector-synthetic",
      externalId: `external-${index}`,
      reason: "synthetic test",
    },
  };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

const syntheticAttestationId = `att-v1:${"a".repeat(64)}`;

class WriterNamespace implements DurableObjectNamespaceLike<DurableWriterStubLike> {
  readonly requestedNames: string[] = [];
  readonly serializedRequests: string[] = [];
  readonly #spaces = new Map<string, SpaceContext>();
  readonly #objects = new Map<string, DurableSingleWriterObject>();

  constructor(
    private readonly runner: ReturnType<typeof createD1DurableWriterRunner>,
  ) {}

  async provision(context: SpaceContext): Promise<void> {
    this.#spaces.set(await opaqueSpaceObjectName(context), context);
  }

  getByName(name: string): DurableWriterStubLike {
    this.requestedNames.push(name);
    let object = this.#objects.get(name);
    if (object === undefined) {
      object = new DurableSingleWriterObject(
        {
          resolve: async () => {
            const bound = this.#spaces.get(name);
            if (bound === undefined) throw new Error("binding unavailable");
            return bound;
          },
        },
        this.runner,
      );
      this.#objects.set(name, object);
    }
    return {
      submitSerialized: async (request: string) => {
        this.serializedRequests.push(request);
        return object.submitSerialized(request);
      },
    };
  }
}

interface MemoryWorkRow {
  work_id: string;
  operation: string;
  collection: string;
  resource_key: string;
  target_key: string;
  generation: number;
  payload_json: string;
  max_attempts: number;
  order_value: number;
  available_at: number;
  attempt: number;
  status: string;
  lease_id: string | null;
  leased_at: number | null;
  lease_expires_at: number | null;
  current_work_id?: string | null;
}

class MemorySqlStorage implements DurableWorkSqlStorageLike {
  readonly items = new Map<string, MemoryWorkRow>();
  readonly current = new Map<string, string>();
  readonly counters = new Map<string, number>([
    ["order", 0],
    ["lease_sequence", 0],
  ]);
  alarmAt: number | null = null;
  failureMessage: string | null = null;
  readonly sql: DurableSqlLike = {
    exec: <Row>(query: string, ...bindings: readonly unknown[]) => ({
      toArray: () => structuredClone(this.#execute(query, bindings)) as Row[],
    }),
  };

  transactionSync<T>(closure: () => T): T {
    const items = structuredClone(this.items);
    const current = structuredClone(this.current);
    const counters = structuredClone(this.counters);
    try {
      return closure();
    } catch (error) {
      this.items.clear();
      for (const [key, value] of items) this.items.set(key, value);
      this.current.clear();
      for (const [key, value] of current) this.current.set(key, value);
      this.counters.clear();
      for (const [key, value] of counters) this.counters.set(key, value);
      throw error;
    }
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }

  async setAlarm(scheduledTime: number): Promise<void> {
    this.alarmAt = scheduledTime;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }

  orphanActive(workId: string): void {
    const item = this.items.get(workId);
    if (item !== undefined) this.current.delete(item.target_key);
  }

  #execute(query: string, bindings: readonly unknown[]): unknown[] {
    if (this.failureMessage !== null) throw new Error(this.failureMessage);
    if (query === "PRAGMA foreign_keys = ON") return [];
    if (query === DURABLE_WORK_SQL_SCHEMA) return [];
    if (query.includes("mc-work:integrity-current")) {
      for (const [target, workId] of this.current) {
        const item = this.items.get(workId);
        if (item === undefined || item.target_key !== target)
          return [{ invalid: 1 }];
      }
      return [];
    }
    if (query.includes("mc-work:integrity-active")) {
      for (const item of this.items.values()) {
        if (
          item.target_key !==
            syntheticTargetKey(
              item.operation,
              item.collection,
              item.resource_key,
            ) ||
          ((item.status === "queued" || item.status === "leased") &&
            this.current.get(item.target_key) !== item.work_id)
        )
          return [{ invalid: 1 }];
      }
      return [];
    }
    if (query.includes("mc-work:select-current")) {
      const target = bindings[0] as string;
      const workId = this.current.get(target);
      const item = workId === undefined ? undefined : this.items.get(workId);
      return item === undefined ? [] : [{ ...item, current_work_id: workId }];
    }
    if (query.includes("mc-work:work-id-exists")) {
      return this.items.has(bindings[0] as string) ? [{ found: 1 }] : [];
    }
    if (query.includes("mc-work:mark-stale")) {
      const item = this.#item(bindings[0]);
      item.status = "stale";
      item.lease_id = null;
      item.leased_at = null;
      item.lease_expires_at = null;
      return [];
    }
    if (query.includes("mc-work:increment-counter")) {
      const key = bindings[0] as string;
      const value = (this.counters.get(key) ?? 0) + 1;
      this.counters.set(key, value);
      return [{ value }];
    }
    if (query.includes("mc-work:insert-item")) {
      const [
        workId,
        operation,
        collection,
        resourceKey,
        targetKey,
        generation,
        payloadJson,
        maxAttempts,
        order,
        availableAt,
      ] = bindings as readonly [
        string,
        string,
        string,
        string,
        string,
        number,
        string,
        number,
        number,
        number,
      ];
      this.items.set(workId, {
        work_id: workId,
        operation,
        collection,
        resource_key: resourceKey,
        target_key: targetKey,
        generation,
        payload_json: payloadJson,
        max_attempts: maxAttempts,
        order_value: order,
        available_at: availableAt,
        attempt: 0,
        status: "queued",
        lease_id: null,
        leased_at: null,
        lease_expires_at: null,
      });
      return [];
    }
    if (query.includes("mc-work:set-current")) {
      this.current.set(bindings[0] as string, bindings[1] as string);
      return [];
    }
    if (query.includes("mc-work:recover-expired")) {
      const now = bindings[0] as number;
      for (const item of this.items.values()) {
        if (
          item.status === "leased" &&
          (item.lease_expires_at ?? Number.POSITIVE_INFINITY) <= now &&
          this.current.get(item.target_key) === item.work_id
        ) {
          item.status = "queued";
          item.available_at = now;
          item.lease_id = null;
          item.leased_at = null;
          item.lease_expires_at = null;
        }
      }
      return [];
    }
    if (query.includes("mc-work:select-due")) {
      const now = bindings[0] as number;
      const limit = bindings.at(-1) as number;
      const kinds = new Set(bindings.slice(1, -1) as string[]);
      return [...this.items.values()]
        .filter(
          (item) =>
            item.status === "queued" &&
            item.available_at <= now &&
            kinds.has(item.operation) &&
            this.current.get(item.target_key) === item.work_id,
        )
        .sort((left, right) => left.order_value - right.order_value)
        .slice(0, limit)
        .map((item) => ({ ...item, current_work_id: item.work_id }));
    }
    if (query.includes("mc-work:lease-item")) {
      const item = this.#item(bindings[4]);
      item.status = "leased";
      item.attempt = bindings[0] as number;
      item.lease_id = bindings[1] as string;
      item.leased_at = bindings[2] as number;
      item.lease_expires_at = bindings[3] as number;
      return [];
    }
    if (query.includes("mc-work:select-lease")) {
      const item = this.items.get(bindings[0] as string);
      if (item === undefined) return [];
      return [
        {
          ...item,
          current_work_id:
            this.current.get(item.target_key) === item.work_id
              ? item.work_id
              : null,
        },
      ];
    }
    if (query.includes("mc-work:renew-lease")) {
      this.#item(bindings[1]).lease_expires_at = bindings[0] as number;
      return [];
    }
    if (query.includes("mc-work:expire-one")) {
      const item = this.#item(bindings[1]);
      item.status = "queued";
      item.available_at = bindings[0] as number;
      item.lease_id = null;
      item.leased_at = null;
      item.lease_expires_at = null;
      return [];
    }
    if (query.includes("mc-work:clear-lease")) {
      const item = this.#item(bindings[1]);
      item.status = bindings[0] as string;
      item.lease_id = null;
      item.leased_at = null;
      item.lease_expires_at = null;
      return [];
    }
    if (query.includes("mc-work:retry-item")) {
      const item = this.#item(bindings[1]);
      item.status = "queued";
      item.available_at = bindings[0] as number;
      item.lease_id = null;
      item.leased_at = null;
      item.lease_expires_at = null;
      return [];
    }
    if (query.includes("mc-work:next-alarm")) {
      const candidates = [...this.items.values()]
        .filter(
          (item) =>
            (item.status === "queued" || item.status === "leased") &&
            this.current.get(item.target_key) === item.work_id,
        )
        .map((item) =>
          item.status === "queued"
            ? item.available_at
            : (item.lease_expires_at ?? Number.POSITIVE_INFINITY),
        );
      return [
        { next_at: candidates.length === 0 ? null : Math.min(...candidates) },
      ];
    }
    throw new Error(`Unhandled synthetic SQL marker: ${query}`);
  }

  #item(value: unknown): MemoryWorkRow {
    const item = this.items.get(value as string);
    if (item === undefined) throw new Error("synthetic item missing");
    return item;
  }
}

function syntheticTargetKey(...parts: readonly string[]): string {
  return parts
    .map((part) =>
      [...new TextEncoder().encode(part)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join(""),
    )
    .join(":");
}

class MutableClock implements DurableWorkClock {
  constructor(private current: Date) {}

  now(): Date {
    return new Date(this.current);
  }

  advance(milliseconds: number): void {
    this.current = new Date(this.current.getTime() + milliseconds);
  }
}

class WorkNamespace implements DurableObjectNamespaceLike<DurableWorkStubLike> {
  readonly requestedNames: string[] = [];
  readonly serializedRequests: string[] = [];
  readonly storages = new Map<string, MemorySqlStorage>();
  readonly objects = new Map<string, DurableWorkQueueObject>();

  constructor(
    private readonly clock: MutableClock,
    private readonly drain: DurableWorkAlarmDrain,
  ) {}

  getByName(name: string): DurableWorkStubLike {
    this.requestedNames.push(name);
    let object = this.objects.get(name);
    if (object === undefined) {
      const storage = new MemorySqlStorage();
      object = new DurableWorkQueueObject(storage, this.drain, this.clock);
      this.storages.set(name, storage);
      this.objects.set(name, object);
    }
    return {
      submitSerialized: async (request: string) => {
        this.serializedRequests.push(request);
        return object.submitSerialized(request);
      },
    };
  }
}

describe("Cloudflare per-space Durable Object writer", () => {
  it("shares one named coordinator instance between writer, work, alarms, and doctor", async () => {
    const context = space("combined-space");
    const clock = new MutableClock(new Date("2030-01-01T00:00:00.000Z"));
    const workObject = new DurableWorkQueueObject(
      new MemorySqlStorage(),
      { drain: async () => {} },
      clock,
    );
    const writerObject = new DurableSingleWriterObject(
      { resolve: async () => context },
      {
        async submit(_space, command) {
          return {
            protocolVersion: 1,
            status: "idempotent-replay",
            commandId: command.commandId,
            revision: "revision-combined",
          };
        },
      },
    );
    const coordinator = new DurableSpaceCoordinatorObject(
      writerObject,
      workObject,
    );
    const names: string[] = [];
    const namespace = {
      getByName(name: string) {
        names.push(name);
        return coordinator;
      },
    };
    const writer = new CloudflareDurableSingleWriter(namespace, {
      attest: async () => syntheticAttestationId,
    });
    const queue = new CloudflareDurableWorkQueue(namespace);
    await expect(writer.submit(context, envelope(77))).resolves.toMatchObject({
      status: "idempotent-replay",
    });
    await queue.schedule(context, {
      workId: "combined-work",
      operation: "index",
      collection: "documents",
      resourceKey: "combined-resource",
      generation: 1,
      payload: {},
      maxAttempts: 3,
    });
    await expect(
      queue.claim(context, {
        workerId: "combined-worker",
        kinds: ["index"],
        limit: 1,
        leaseDurationMs: 1_000,
      }),
    ).resolves.toHaveLength(1);
    coordinator.verifyIntegrity();
    expect(new Set(names)).toEqual(
      new Set([await opaqueSpaceObjectName(context)]),
    );
  });

  it("serializes 20-way writes per space, isolates two randomized spaces, and delegates replay to D1", async () => {
    const active = new Map<string, number>();
    const maximum = new Map<string, number>();
    const sequence = new Map<string, number>();
    const seen = new Map<string, string>();
    let globalActive = 0;
    let maximumGlobal = 0;
    const transactionRunner: D1LedgerTransactionRunner = {
      async transact(_database, context, operation) {
        const replayKey = `${context.spaceId}:${operation.envelope.idempotencyKey}`;
        const replayRevision = seen.get(replayKey);
        if (replayRevision !== undefined) {
          return {
            protocolVersion: 1,
            status: "idempotent-replay",
            commandId: operation.envelope.commandId,
            revision: replayRevision,
          };
        }
        const perSpaceActive = (active.get(context.spaceId) ?? 0) + 1;
        active.set(context.spaceId, perSpaceActive);
        maximum.set(
          context.spaceId,
          Math.max(maximum.get(context.spaceId) ?? 0, perSpaceActive),
        );
        globalActive += 1;
        maximumGlobal = Math.max(maximumGlobal, globalActive);
        const index = Number(operation.envelope.commandId.split("-").at(-1));
        await delay((index * 7) % 5);
        const next = (sequence.get(context.spaceId) ?? 0) + 1;
        sequence.set(context.spaceId, next);
        const result: LedgerCommandResult = {
          protocolVersion: 1,
          status: "applied",
          commandId: operation.envelope.commandId,
          revision: `revision-${next}`,
          chainSequence: next,
          chainHash: `sha256:chain-${next}`,
          generatedResourceIds: [],
        };
        seen.set(replayKey, result.revision);
        active.set(context.spaceId, perSpaceActive - 1);
        globalActive -= 1;
        return result;
      },
    };
    const database = {} as D1DatabaseLike;
    const namespace = new WriterNamespace(
      createD1DurableWriterRunner(database, transactionRunner),
    );
    const first = space(`space-${crypto.randomUUID()}`);
    const second = space(`space-${crypto.randomUUID()}`);
    await Promise.all([
      namespace.provision(first),
      namespace.provision(second),
    ]);
    const writer = new CloudflareDurableSingleWriter(namespace, {
      attest: async () => syntheticAttestationId,
    });

    const calls = [first, second].flatMap((context, spaceIndex) =>
      Array.from({ length: 20 }, (_, index) =>
        writer.submit(context, envelope(spaceIndex * 100 + index)),
      ),
    );
    const results = await Promise.all(calls);

    expect(results).toHaveLength(40);
    expect(maximum.get(first.spaceId)).toBe(1);
    expect(maximum.get(second.spaceId)).toBe(1);
    expect(maximumGlobal).toBeGreaterThan(1);
    expect(sequence.get(first.spaceId)).toBe(20);
    expect(sequence.get(second.spaceId)).toBe(20);
    expect(new Set(namespace.requestedNames)).toHaveLength(2);
    for (const name of namespace.requestedNames) {
      expect(name).toMatch(/^[a-f0-9]{64}$/);
      expect(name).not.toContain(first.spaceId);
      expect(name).not.toContain(second.spaceId);
    }

    const replayEnvelope = envelope(999, "stable-replay-key");
    const applied = await writer.submit(first, replayEnvelope);
    const replayed = await writer.submit(first, replayEnvelope);
    expect(applied.status).toBe("applied");
    expect(replayed.status).toBe("idempotent-replay");
    expect(sequence.get(first.spaceId)).toBe(21);

    for (const request of namespace.serializedRequests) {
      expect(request).not.toContain(first.spaceId);
      expect(request).not.toContain(second.spaceId);
      expect(request).not.toContain(first.principalId);
      expect(request).not.toContain(second.principalId);
    }
  });

  it("rejects client-supplied identity and never leaks runner failures", async () => {
    const context = space("space-private");
    const object = new DurableSingleWriterObject(
      { resolve: async () => context },
      {
        async submit() {
          throw new Error("credential=ultra-private-value");
        },
      },
    );
    const identityInjected = JSON.stringify({
      format: "memory-cortex/durable-writer",
      version: 1,
      envelope: envelope(1),
      spaceId: "attacker-space",
    });
    await expect(
      object.submitSerialized(identityInjected),
    ).rejects.toMatchObject({
      code: "invalid-durable-request",
      message: "Durable Object request is invalid",
    });
    const valid = JSON.stringify({
      format: "memory-cortex/durable-writer",
      version: 1,
      attestationId: syntheticAttestationId,
      envelope: envelope(2),
    });
    await expect(object.submitSerialized(valid)).rejects.toMatchObject({
      code: "durable-operation-failed",
      message: "Durable writer command failed",
    });
    await expect(object.submitSerialized(valid)).rejects.not.toThrow(
      /ultra-private-value/,
    );
  });
});

describe("Cloudflare Durable Object scheduled-work queue", () => {
  it("generation-fences randomized two-space schedules and 20 concurrent claims", async () => {
    const clock = new MutableClock(new Date("2030-01-01T00:00:00.000Z"));
    const namespace = new WorkNamespace(clock, { drain: async () => {} });
    const queue = new CloudflareDurableWorkQueue(namespace);
    const first = space(`work-space-${crypto.randomUUID()}`);
    const second = space(`work-space-${crypto.randomUUID()}`);

    for (const context of [first, second]) {
      await Promise.all(
        Array.from({ length: 20 }, async (_, offset) => {
          const generation = offset + 1;
          await delay((generation * 11) % 7);
          return queue.schedule(context, {
            workId: `generation-${generation}`,
            operation: "index",
            collection: "documents",
            resourceKey: "shared-resource",
            generation,
            payload: { generation },
            maxAttempts: 3,
          });
        }),
      );
      const current = await queue.claim(context, {
        workerId: "generation-inspector",
        kinds: ["index"],
        limit: 100,
        leaseDurationMs: 10_000,
      });
      expect(current).toHaveLength(1);
      expect(current[0]?.generation).toBe(20);
      await queue.acknowledge(context, current[0]!, {
        completedAt: clock.now().toISOString(),
      });

      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          queue.schedule(context, {
            workId: `independent-${index}`,
            operation: "index",
            collection: "documents",
            resourceKey: `resource-${index}`,
            generation: 1,
            payload: { index },
            maxAttempts: 3,
          }),
        ),
      );
      const batches = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          queue.claim(context, {
            workerId: `worker-${index}`,
            kinds: ["index"],
            limit: 1,
            leaseDurationMs: 10_000,
          }),
        ),
      );
      const leases = batches.flat();
      expect(leases).toHaveLength(20);
      expect(new Set(leases.map((lease) => lease.workId))).toHaveLength(20);
      expect(new Set(leases.map((lease) => lease.leaseId))).toHaveLength(20);
    }

    expect(new Set(namespace.requestedNames)).toHaveLength(2);
    for (const name of namespace.requestedNames) {
      expect(name).toMatch(/^[a-f0-9]{64}$/);
      expect(name).not.toContain(first.spaceId);
      expect(name).not.toContain(second.spaceId);
    }
    for (const request of namespace.serializedRequests) {
      expect(request).not.toContain(first.spaceId);
      expect(request).not.toContain(second.spaceId);
      expect(request).not.toContain(first.principalId);
      expect(request).not.toContain(second.principalId);
    }
  });

  it("fences stale leases, renews current leases, retries, and dead-letters", async () => {
    const clock = new MutableClock(new Date("2030-01-01T00:00:00.000Z"));
    const namespace = new WorkNamespace(clock, { drain: async () => {} });
    const queue = new CloudflareDurableWorkQueue(namespace);
    const context = space("generation-fence-space");
    const base = {
      operation: "index",
      collection: "documents",
      resourceKey: "resource",
      maxAttempts: 2,
    } as const;
    await queue.schedule(context, {
      ...base,
      workId: "work-generation-1",
      generation: 1,
      payload: { generation: 1 },
    });
    const oldLease = (
      await queue.claim(context, {
        workerId: "worker-a",
        kinds: ["index"],
        limit: 1,
        leaseDurationMs: 1_000,
      })
    )[0]!;
    await queue.schedule(context, {
      ...base,
      workId: "work-generation-2",
      generation: 2,
      payload: { generation: 2 },
    });
    await expect(queue.renew(context, oldLease, 5_000)).resolves.toEqual({
      disposition: "stale",
    });
    await expect(
      queue.acknowledge(context, oldLease, {
        completedAt: clock.now().toISOString(),
      }),
    ).resolves.toEqual({ disposition: "stale" });
    await expect(
      queue.fail(context, oldLease, {
        failedAt: clock.now().toISOString(),
        code: "stale-test",
        message: "synthetic",
        retryable: true,
      }),
    ).resolves.toEqual({ disposition: "stale" });

    const current = (
      await queue.claim(context, {
        workerId: "worker-b",
        kinds: ["index"],
        limit: 1,
        leaseDurationMs: 1_000,
      })
    )[0]!;
    const tamperedLeases: WorkLease[] = [
      { ...current, attempt: current.attempt + 1 },
      { ...current, kind: "different-kind" },
      { ...current, resourceKey: "different-resource" },
      {
        ...current,
        leasedAt: new Date(Date.parse(current.leasedAt) + 1).toISOString(),
      },
      { ...current, payload: { tampered: true } },
      {
        ...current,
        expiresAt: new Date(Date.parse(current.expiresAt) + 1).toISOString(),
      },
    ];
    for (const tampered of tamperedLeases) {
      expect(tampered.leaseId).toBe(current.leaseId);
      await expect(queue.renew(context, tampered, 5_000)).resolves.toEqual({
        disposition: "lease-lost",
      });
    }
    const renewed = await queue.renew(context, current, 5_000);
    expect(renewed.disposition).toBe("renewed");
    if (renewed.disposition !== "renewed") throw new Error("test invariant");
    await expect(
      queue.fail(context, renewed.lease, {
        failedAt: clock.now().toISOString(),
        code: "retryable-test",
        message: "synthetic",
        retryable: true,
      }),
    ).resolves.toEqual({ disposition: "retry-scheduled" });
    const retry = (
      await queue.claim(context, {
        workerId: "worker-c",
        kinds: ["index"],
        limit: 1,
        leaseDurationMs: 1_000,
      })
    )[0]!;
    expect(retry.attempt).toBe(2);
    await expect(
      queue.fail(context, retry, {
        failedAt: clock.now().toISOString(),
        code: "terminal-test",
        message: "synthetic",
        retryable: true,
      }),
    ).resolves.toEqual({ disposition: "dead-lettered" });
  });

  it("arms one alarm and exposes a scoped scheduled-drain seam", async () => {
    const clock = new MutableClock(new Date("2030-01-01T00:00:00.000Z"));
    const drained: WorkLease[] = [];
    const drain: DurableWorkAlarmDrain = {
      async drain(port) {
        const leases = await port.claim({
          workerId: "alarm-worker",
          kinds: ["index"],
          limit: 10,
          leaseDurationMs: 1_000,
        });
        for (const lease of leases) {
          drained.push(lease);
          await port.acknowledge(lease, {
            completedAt: clock.now().toISOString(),
          });
        }
      },
    };
    const namespace = new WorkNamespace(clock, drain);
    const queue = new CloudflareDurableWorkQueue(namespace);
    const context = space("alarm-space");
    await queue.schedule(context, {
      workId: "alarm-work",
      operation: "index",
      collection: "documents",
      resourceKey: "alarm-resource",
      generation: 1,
      payload: {},
      maxAttempts: 3,
    });
    const name = await opaqueSpaceObjectName(context);
    expect(namespace.storages.get(name)?.alarmAt).toBe(clock.now().getTime());
    await namespace.objects.get(name)!.alarm();
    expect(drained.map((lease) => lease.workId)).toEqual(["alarm-work"]);
    expect(namespace.storages.get(name)?.alarmAt).toBeNull();
  });

  it("recovers expired leases and rejects orphaned persisted active rows", async () => {
    const clock = new MutableClock(new Date("2030-01-01T00:00:00.000Z"));
    const namespace = new WorkNamespace(clock, { drain: async () => {} });
    const queue = new CloudflareDurableWorkQueue(namespace);
    const context = space("lease-recovery-space");
    await queue.schedule(context, {
      workId: "recoverable-work",
      operation: "index",
      collection: "documents",
      resourceKey: "recoverable-resource",
      generation: 1,
      payload: {},
      maxAttempts: 3,
    });
    const first = (
      await queue.claim(context, {
        workerId: "first-worker",
        kinds: ["index"],
        limit: 1,
        leaseDurationMs: 100,
      })
    )[0]!;
    clock.advance(101);
    const recovered = (
      await queue.claim(context, {
        workerId: "recovery-worker",
        kinds: ["index"],
        limit: 1,
        leaseDurationMs: 100,
      })
    )[0]!;
    expect(recovered.workId).toBe(first.workId);
    expect(recovered.leaseId).not.toBe(first.leaseId);
    expect(recovered.attempt).toBe(2);

    const name = await opaqueSpaceObjectName(context);
    namespace.storages.get(name)!.orphanActive(recovered.workId);
    expect(() => namespace.objects.get(name)!.verifyIntegrity()).toThrow(
      expect.objectContaining({
        code: "durable-state-invalid",
        message: "Durable Object state is invalid",
      }),
    );
  });

  it("rejects identity-bearing work RPC and returns stable non-leaking errors", async () => {
    const clock = new MutableClock(new Date("2030-01-01T00:00:00.000Z"));
    const storage = new MemorySqlStorage();
    const object = new DurableWorkQueueObject(
      storage,
      { drain: async () => {} },
      clock,
    );
    const injected = JSON.stringify({
      format: "memory-cortex/durable-work",
      version: 1,
      operation: {
        type: "claim",
        request: {
          workerId: "worker",
          kinds: ["index"],
          limit: 1,
          leaseDurationMs: 1_000,
        },
      },
      principalId: "attacker",
    });
    await expect(object.submitSerialized(injected)).rejects.toMatchObject({
      code: "invalid-durable-request",
      message: "Durable Object request is invalid",
    });
    storage.failureMessage = "token=private-work-credential";
    const valid = JSON.stringify({
      format: "memory-cortex/durable-work",
      version: 1,
      operation: {
        type: "claim",
        request: {
          workerId: "worker",
          kinds: ["index"],
          limit: 1,
          leaseDurationMs: 1_000,
        },
      },
    });
    await expect(object.submitSerialized(valid)).rejects.toEqual(
      expect.objectContaining({
        code: "durable-operation-failed",
        message: "Durable work operation failed",
      }),
    );
    try {
      await object.submitSerialized(valid);
    } catch (error) {
      expect(error).toBeInstanceOf(DurableAdapterError);
      expect(String(error)).not.toContain("private-work-credential");
    }
  });

  it("bounds each persisted payload instead of growing one queue-wide value", async () => {
    const clock = new MutableClock(new Date("2030-01-01T00:00:00.000Z"));
    const namespace = new WorkNamespace(clock, { drain: async () => {} });
    const queue = new CloudflareDurableWorkQueue(namespace);
    await expect(
      queue.schedule(space("bounded-payload-space"), {
        workId: "oversized-work",
        operation: "index",
        collection: "documents",
        resourceKey: "oversized-resource",
        generation: 1,
        payload: { text: "x".repeat(65_537) },
        maxAttempts: 3,
      }),
    ).rejects.toMatchObject({
      code: "durable-operation-failed",
      message: "Durable work operation failed",
    });
  });
});
