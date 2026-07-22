import { describe, expect, it } from "vitest";

import {
  createSpaceContext,
  type ClaimRequest,
  type Clock,
  type DesiredWorkSchedule,
  type Hasher,
  type IncrementalHasher,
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
  ReconcileOperationError,
  ReconciliationService,
  canonicalWorkKey,
  type ReconcileOperationHandler,
} from "../src/reconcile/index.js";

class ManualClock implements Clock {
  constructor(private milliseconds = Date.parse("2030-01-01T00:00:00Z")) {}

  now(): Date {
    return new Date(this.milliseconds);
  }

  async sleep(milliseconds: number): Promise<void> {
    this.advance(milliseconds);
  }

  advance(milliseconds: number): void {
    this.milliseconds += milliseconds;
  }
}

interface TestItem {
  readonly desired: DesiredWorkSchedule;
  readonly target: string;
  availableAt: number;
  attempt: number;
  state: "queued" | "leased" | "completed" | "dead" | "stale";
  lease: WorkLease | null;
}

class TestWorkQueue implements WorkQueue {
  readonly failures: WorkFailure[] = [];
  readonly #items = new Map<string, TestItem>();
  readonly #current = new Map<string, string>();
  #leaseSequence = 0;

  constructor(private readonly clock: Clock) {}

  async schedule(
    space: SpaceContext,
    desired: DesiredWorkSchedule,
  ): Promise<ScheduleResult> {
    const target = `${space.spaceId}|${desired.operation}|${desired.collection}|${desired.resourceKey}`;
    const currentId = this.#current.get(target);
    const current =
      currentId === undefined ? undefined : this.#items.get(currentId);
    if (
      current !== undefined &&
      desired.generation < current.desired.generation
    ) {
      return {
        disposition: "stale",
        workId: desired.workId,
        generation: desired.generation,
        currentGeneration: current.desired.generation,
      };
    }
    if (
      current !== undefined &&
      desired.generation === current.desired.generation
    ) {
      if (current.desired.workId !== desired.workId)
        throw new Error("work key mismatch");
      return {
        disposition: "unchanged",
        workId: desired.workId,
        generation: desired.generation,
        currentGeneration: desired.generation,
      };
    }
    if (current !== undefined) {
      current.state = "stale";
      current.lease = null;
    }
    this.#items.set(desired.workId, {
      desired,
      target,
      availableAt: Date.parse(
        desired.availableAt ?? this.clock.now().toISOString(),
      ),
      attempt: 0,
      state: "queued",
      lease: null,
    });
    this.#current.set(target, desired.workId);
    return {
      disposition: current === undefined ? "scheduled" : "superseded",
      workId: desired.workId,
      generation: desired.generation,
      currentGeneration: desired.generation,
    };
  }

  async claim(
    space: SpaceContext,
    request: ClaimRequest,
  ): Promise<readonly WorkLease[]> {
    const now = this.clock.now().getTime();
    for (const item of this.#items.values()) {
      if (
        item.state === "leased" &&
        item.lease !== null &&
        Date.parse(item.lease.expiresAt) <= now
      ) {
        item.state = "queued";
        item.lease = null;
        item.availableAt = now;
      }
    }
    return [...this.#items.values()]
      .filter(
        (item) =>
          item.state === "queued" &&
          this.#current.get(item.target) === item.desired.workId &&
          item.target.startsWith(`${space.spaceId}|`) &&
          item.availableAt <= now &&
          request.kinds.includes(item.desired.operation),
      )
      .slice(0, request.limit)
      .map((item) => {
        item.attempt += 1;
        this.#leaseSequence += 1;
        const lease: WorkLease = {
          workId: item.desired.workId,
          leaseId: `lease-${this.#leaseSequence}`,
          kind: item.desired.operation,
          resourceKey: item.desired.resourceKey,
          generation: item.desired.generation,
          attempt: item.attempt,
          leasedAt: this.clock.now().toISOString(),
          expiresAt: new Date(now + request.leaseDurationMs).toISOString(),
          payload: item.desired.payload,
        };
        item.state = "leased";
        item.lease = lease;
        return lease;
      });
  }

  async renew(
    space: SpaceContext,
    lease: WorkLease,
    leaseDurationMs: number,
  ): Promise<WorkRenewalResult> {
    const active = this.#active(space, lease);
    if (active.disposition !== "active") return active;
    const renewed = {
      ...lease,
      expiresAt: new Date(
        this.clock.now().getTime() + leaseDurationMs,
      ).toISOString(),
    };
    active.item.lease = renewed;
    return { disposition: "renewed", lease: renewed };
  }

  async acknowledge(
    space: SpaceContext,
    lease: WorkLease,
    _result: WorkResult,
  ): Promise<WorkAcknowledgeResult> {
    const active = this.#active(space, lease);
    if (active.disposition !== "active") return active;
    active.item.state = "completed";
    active.item.lease = null;
    return { disposition: "acknowledged" };
  }

  async fail(
    space: SpaceContext,
    lease: WorkLease,
    failure: WorkFailure,
  ): Promise<WorkFailureResult> {
    this.failures.push(failure);
    const active = this.#active(space, lease);
    if (active.disposition !== "active") return active;
    const { item } = active;
    item.lease = null;
    if (!failure.retryable || item.attempt >= item.desired.maxAttempts) {
      item.state = "dead";
      return { disposition: "dead-lettered" };
    }
    item.state = "queued";
    item.availableAt = this.clock.now().getTime() + (failure.retryAfterMs ?? 0);
    return { disposition: "retry-scheduled" };
  }

  #active(
    space: SpaceContext,
    lease: WorkLease,
  ):
    | { readonly disposition: "active"; readonly item: TestItem }
    | { readonly disposition: "stale" }
    | { readonly disposition: "lease-lost" } {
    const item = this.#items.get(lease.workId);
    if (item === undefined || !item.target.startsWith(`${space.spaceId}|`)) {
      return { disposition: "lease-lost" };
    }
    if (this.#current.get(item.target) !== item.desired.workId) {
      return { disposition: "stale" };
    }
    if (
      item.state !== "leased" ||
      item.lease?.leaseId !== lease.leaseId ||
      Date.parse(item.lease.expiresAt) <= this.clock.now().getTime()
    ) {
      if (item.state === "leased") {
        item.state = "queued";
        item.lease = null;
      }
      return { disposition: "lease-lost" };
    }
    return { disposition: "active", item };
  }
}

class StableHasher implements Hasher {
  create(): IncrementalHasher {
    let state = 2_166_136_261;
    return {
      update(chunk: Uint8Array): void {
        for (const byte of chunk) state = Math.imul(state ^ byte, 16_777_619);
      },
      async digest(): Promise<string> {
        return `sha256:${(state >>> 0).toString(16).padStart(8, "0")}`;
      },
    };
  }

  async digestJson(value: JsonValue): Promise<string> {
    let state = 2_166_136_261;
    for (const character of canonicalJson(value)) {
      state = Math.imul(state ^ character.charCodeAt(0), 16_777_619);
    }
    return `sha256:${(state >>> 0).toString(16).padStart(8, "0")}`;
  }
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
}

function operationSpace(
  includeAdmin = true,
  authority: "admin" | "interactive" = "admin",
): SpaceContext {
  return createSpaceContext({
    spaceId: "synthetic-space",
    principalId: "synthetic-operator",
    authority,
    capabilities: includeAdmin
      ? ["operations:admin", "memory:read", "memory:write"]
      : ["memory:read", "memory:write"],
  });
}

function createService(
  handler: ReconcileOperationHandler,
  options: {
    readonly clock?: ManualClock;
    readonly queue?: TestWorkQueue;
    readonly space?: SpaceContext;
  } = {},
) {
  const clock = options.clock ?? new ManualClock();
  const queue = options.queue ?? new TestWorkQueue(clock);
  const hasher = new StableHasher();
  const service = new ReconciliationService({
    space: options.space ?? operationSpace(),
    queue,
    clock,
    hasher,
    workerId: "synthetic-worker",
    handlers: { vectorize: handler },
    maxConcurrency: 4,
    leaseDurationMs: 1_000,
    baseBackoffMs: 100,
    maxBackoffMs: 1_000,
  });
  return { service, queue, clock, hasher };
}

describe("desired-work reconciliation", () => {
  it("twenty concurrent calls produce one embed and vector mutation per generation", async () => {
    let embeds = 0;
    let mutations = 0;
    const embeddingCache = new Set<string>();
    const mutationKeys = new Set<string>();
    const handler: ReconcileOperationHandler = {
      async execute(input) {
        if (!embeddingCache.has(input.mutationKey)) {
          embeddingCache.add(input.mutationKey);
          embeds += 1;
        }
        const renewal = await input.renewLease();
        if (renewal.disposition !== "renewed") return { disposition: "stale" };
        if (mutationKeys.has(input.mutationKey)) {
          return { disposition: "already-applied" };
        }
        mutationKeys.add(input.mutationKey);
        mutations += 1;
        return { disposition: "applied" };
      },
    };
    const { service } = createService(handler);

    for (const generation of [1, 2]) {
      await Promise.all(
        Array.from({ length: 20 }, () =>
          service.schedule({
            operation: "vectorize",
            collection: "facts",
            resource: "resource-one",
            generation,
            payload: { text: `generation-${generation}` },
          }),
        ),
      );
      await Promise.all(
        Array.from({ length: 20 }, () => service.reconcileOnce()),
      );
    }

    expect({ embeds, mutations }).toEqual({ embeds: 2, mutations: 2 });
    expect(service.metrics()).toMatchObject({
      claimed: 2,
      acknowledged: 2,
      effectsApplied: 2,
      conserved: true,
      conservationDelta: 0,
    });
  });

  it("a stale completion cannot overwrite a newer generation", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = (): void => undefined;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const applied: number[] = [];
    const handler: ReconcileOperationHandler = {
      async execute(input) {
        if (input.generation === 1) {
          started();
          await gate;
        }
        const renewal = await input.renewLease();
        if (renewal.disposition !== "renewed") return { disposition: "stale" };
        applied.push(input.generation);
        return { disposition: "applied" };
      },
    };
    const { service } = createService(handler);
    await service.schedule({
      operation: "vectorize",
      collection: "facts",
      resource: "resource-one",
      generation: 1,
      payload: { text: "old" },
    });
    const oldRun = service.reconcileOnce();
    await began;
    await service.schedule({
      operation: "vectorize",
      collection: "facts",
      resource: "resource-one",
      generation: 2,
      payload: { text: "new" },
    });
    release();
    await oldRun;
    await service.reconcileOnce();
    expect(applied).toEqual([2]);
    expect(service.metrics()).toMatchObject({
      staleCompletions: 1,
      acknowledged: 1,
      conserved: true,
    });
  });

  it("recovers expired leases and uses the next attempt", async () => {
    const attempts: number[] = [];
    const handler: ReconcileOperationHandler = {
      async execute(input) {
        attempts.push(input.attempt);
        return { disposition: "applied" };
      },
    };
    const { service, queue, clock, hasher } = createService(handler);
    const scheduled = {
      operation: "vectorize",
      collection: "facts",
      resource: "resource-one",
      generation: 1,
      payload: { text: "synthetic" },
    } as const;
    await service.schedule(scheduled);
    const workId = await canonicalWorkKey(hasher, operationSpace(), scheduled);
    const abandoned = await queue.claim(operationSpace(), {
      workerId: "abandoned-worker",
      kinds: ["vectorize"],
      limit: 1,
      leaseDurationMs: 1_000,
    });
    expect(abandoned[0]?.workId).toBe(workId);
    clock.advance(1_001);
    await service.reconcileOnce();
    expect(attempts).toEqual([2]);
  });

  it("dead-letters deterministic refusal once and scrubs exception text", async () => {
    let calls = 0;
    const handler: ReconcileOperationHandler = {
      async execute() {
        calls += 1;
        throw new ReconcileOperationError({
          code: "provider-refused",
          message: "credential=synthetic-secret-like-value",
          retryable: false,
        });
      },
    };
    const { service, queue, clock } = createService(handler);
    await service.schedule({
      operation: "vectorize",
      collection: "facts",
      resource: "resource-one",
      generation: 1,
      payload: null,
    });
    expect(await service.reconcileOnce()).toMatchObject({ deadLettered: 1 });
    clock.advance(100_000);
    expect(await service.reconcileOnce()).toMatchObject({ claimed: 0 });
    expect(calls).toBe(1);
    expect(queue.failures).toHaveLength(1);
    expect(queue.failures[0]).toMatchObject({
      code: "provider-refused",
      message: "Reconcile operation failed",
      retryable: false,
    });
    expect(JSON.stringify(queue.failures)).not.toContain("synthetic-secret");
  });

  it("retries a crash after a side effect with the same mutation key", async () => {
    const keys = new Set<string>();
    let mutations = 0;
    const handler: ReconcileOperationHandler = {
      async execute(input) {
        if (!keys.has(input.mutationKey)) {
          keys.add(input.mutationKey);
          mutations += 1;
          throw new ReconcileOperationError({
            code: "transport-lost",
            message: "Synthetic crash after provider commit",
            retryable: true,
          });
        }
        return { disposition: "already-applied" };
      },
    };
    const { service, clock } = createService(handler);
    await service.schedule({
      operation: "vectorize",
      collection: "facts",
      resource: "resource-one",
      generation: 1,
      payload: { text: "synthetic" },
    });
    expect(await service.reconcileOnce()).toMatchObject({ retryScheduled: 1 });
    clock.advance(100);
    expect(await service.reconcileOnce()).toMatchObject({ acknowledged: 1 });
    expect(mutations).toBe(1);
    expect(service.metrics()).toMatchObject({
      effectsAlreadyApplied: 1,
      conserved: true,
    });
  });

  it("retries a crash before the side effect without suppressing work", async () => {
    let calls = 0;
    let mutations = 0;
    const handler: ReconcileOperationHandler = {
      async execute() {
        calls += 1;
        if (calls === 1) throw new Error("Synthetic pre-effect crash");
        mutations += 1;
        return { disposition: "applied" };
      },
    };
    const { service, clock } = createService(handler);
    await service.schedule({
      operation: "vectorize",
      collection: "facts",
      resource: "resource-one",
      generation: 1,
      payload: null,
    });
    expect(await service.reconcileOnce()).toMatchObject({ retryScheduled: 1 });
    clock.advance(100);
    expect(await service.reconcileOnce()).toMatchObject({ acknowledged: 1 });
    expect({ calls, mutations }).toEqual({ calls: 2, mutations: 1 });
  });

  it("honors provider throttling above exponential backoff", async () => {
    let calls = 0;
    const handler: ReconcileOperationHandler = {
      async execute() {
        calls += 1;
        if (calls === 1) {
          throw new ReconcileOperationError({
            code: "provider-throttled",
            message: "Synthetic throttle",
            retryable: true,
            retryAfterMs: 750,
          });
        }
        return { disposition: "applied" };
      },
    };
    const { service, clock, queue } = createService(handler);
    await service.schedule({
      operation: "vectorize",
      collection: "facts",
      resource: "resource-one",
      generation: 1,
      payload: null,
    });
    expect(await service.reconcileOnce()).toMatchObject({ retryScheduled: 1 });
    expect(queue.failures[0]?.retryAfterMs).toBe(750);
    clock.advance(749);
    expect(await service.reconcileOnce()).toMatchObject({ claimed: 0 });
    clock.advance(1);
    expect(await service.reconcileOnce()).toMatchObject({ acknowledged: 1 });
  });

  it("rapid repeated schedules converge on only the newest generation", async () => {
    const applied: number[] = [];
    const handler: ReconcileOperationHandler = {
      async execute(input) {
        applied.push(input.generation);
        return { disposition: "applied" };
      },
    };
    const { service } = createService(handler);
    await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        service.schedule({
          operation: "vectorize",
          collection: "facts",
          resource: "resource-one",
          generation: index + 1,
          payload: { version: index + 1 },
        }),
      ),
    );
    await service.reconcileOnce();
    expect(applied).toEqual([50]);
  });

  it("bounds one reconcile batch to configured concurrency", async () => {
    let active = 0;
    let maximum = 0;
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let allStarted = (): void => undefined;
    const started = new Promise<void>((resolve) => {
      allStarted = resolve;
    });
    const handler: ReconcileOperationHandler = {
      async execute() {
        active += 1;
        maximum = Math.max(maximum, active);
        if (active === 4) allStarted();
        await gate;
        active -= 1;
        return { disposition: "applied" };
      },
    };
    const { service } = createService(handler);
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        service.schedule({
          operation: "vectorize",
          collection: "facts",
          resource: `resource-${index}`,
          generation: 1,
          payload: null,
        }),
      ),
    );
    const run = service.reconcileOnce();
    await started;
    expect(active).toBe(4);
    release();
    expect(await run).toMatchObject({ claimed: 4, acknowledged: 4 });
    expect(maximum).toBe(4);
  });

  it("dead-letters malformed array payload without invoking a handler", async () => {
    let calls = 0;
    const handler: ReconcileOperationHandler = {
      async execute() {
        calls += 1;
        return { disposition: "applied" };
      },
    };
    const { service, queue, hasher } = createService(handler);
    const target = {
      operation: "vectorize",
      collection: "facts",
      resource: "resource-one",
      generation: 1,
    };
    await queue.schedule(operationSpace(), {
      workId: await canonicalWorkKey(hasher, operationSpace(), target),
      operation: target.operation,
      collection: target.collection,
      resourceKey: target.resource,
      generation: target.generation,
      payload: ["malformed"],
      maxAttempts: 8,
    });
    expect(await service.reconcileOnce()).toMatchObject({ deadLettered: 1 });
    expect(calls).toBe(0);
    expect(queue.failures[0]).toMatchObject({
      code: "invalid-work-envelope",
      retryable: false,
    });
  });

  it("requires operations admin authority", () => {
    const handler: ReconcileOperationHandler = {
      async execute() {
        return { disposition: "applied" };
      },
    };
    expect(() =>
      createService(handler, { space: operationSpace(false) }),
    ).toThrow(/operations:admin/);
    expect(() =>
      createService(handler, { space: operationSpace(true, "interactive") }),
    ).toThrow(/admin authority/);
  });
});
