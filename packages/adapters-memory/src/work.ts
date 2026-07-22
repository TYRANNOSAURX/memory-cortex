import {
  ClaimRequestSchema,
  DesiredWorkScheduleSchema,
  WorkFailureSchema,
  WorkLeaseSchema,
  WorkResultSchema,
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

import { canonicalJson, cloneJson, iso, scopeKey } from "./shared.js";

type WorkState = "queued" | "leased" | "completed" | "dead-lettered" | "stale";

interface WorkItem {
  readonly workId: string;
  readonly operation: string;
  readonly collection: string;
  readonly resourceKey: string;
  readonly generation: number;
  readonly payload: DesiredWorkSchedule["payload"];
  readonly maxAttempts: number;
  readonly order: number;
  availableAt: Date;
  attempt: number;
  state: WorkState;
  lease: WorkLease | null;
}

interface SpaceWork {
  readonly items: Map<string, WorkItem>;
  readonly currentByTarget: Map<string, string>;
}

export class ManualClock implements Clock {
  #current: Date;

  constructor(initial = new Date("2030-01-01T00:00:00.000Z")) {
    this.#current = new Date(initial);
  }

  now(): Date {
    return new Date(this.#current);
  }

  async sleep(milliseconds: number): Promise<void> {
    this.advance(milliseconds);
  }

  advance(milliseconds: number): void {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
      throw new Error("milliseconds must be a nonnegative finite number");
    }
    this.#current = new Date(this.#current.getTime() + milliseconds);
  }
}

/** Reference queue with atomic-in-process CAS semantics for conformance tests. */
export class InMemoryWorkQueue implements WorkQueue {
  readonly #spaces = new Map<string, SpaceWork>();
  #order = 0;
  #leaseSequence = 0;

  constructor(private readonly clock: Clock = new ManualClock()) {}

  async schedule(
    space: SpaceContext,
    desired: DesiredWorkSchedule,
  ): Promise<ScheduleResult> {
    const input = DesiredWorkScheduleSchema.parse(desired);
    const state = this.#state(space);
    const target = targetKey(input);
    const currentId = state.currentByTarget.get(target);
    const current =
      currentId === undefined ? undefined : state.items.get(currentId);

    if (current !== undefined) {
      if (input.generation < current.generation) {
        return {
          disposition: "stale",
          workId: input.workId,
          generation: input.generation,
          currentGeneration: current.generation,
        };
      }
      if (input.generation === current.generation) {
        this.#assertIdempotent(current, input);
        return {
          disposition: "unchanged",
          workId: current.workId,
          generation: current.generation,
          currentGeneration: current.generation,
        };
      }
    }

    const existing = state.items.get(input.workId);
    if (existing !== undefined) {
      throw new Error("workId is already bound to another desired target");
    }
    if (current !== undefined) {
      current.state = "stale";
      current.lease = null;
    }

    this.#order += 1;
    const item: WorkItem = {
      workId: input.workId,
      operation: input.operation,
      collection: input.collection,
      resourceKey: input.resourceKey,
      generation: input.generation,
      payload: cloneJson(input.payload),
      maxAttempts: input.maxAttempts,
      order: this.#order,
      availableAt: new Date(input.availableAt ?? this.clock.now()),
      attempt: 0,
      state: "queued",
      lease: null,
    };
    state.items.set(item.workId, item);
    state.currentByTarget.set(target, item.workId);
    return {
      disposition: current === undefined ? "scheduled" : "superseded",
      workId: item.workId,
      generation: item.generation,
      currentGeneration: item.generation,
    };
  }

  async claim(
    space: SpaceContext,
    request: ClaimRequest,
  ): Promise<readonly WorkLease[]> {
    const parsed = ClaimRequestSchema.parse(request);
    const now = this.clock.now();
    const state = this.#state(space);
    this.#recoverExpired(state, now);
    const candidates = [...state.items.values()]
      .filter(
        (item) =>
          item.state === "queued" &&
          this.#isCurrent(state, item) &&
          item.availableAt.getTime() <= now.getTime() &&
          parsed.kinds.includes(item.operation),
      )
      .sort((left, right) => left.order - right.order)
      .slice(0, parsed.limit);
    return candidates.map((item) => {
      item.attempt += 1;
      this.#leaseSequence += 1;
      const lease: WorkLease = {
        workId: item.workId,
        leaseId: `lease:${this.#leaseSequence}`,
        kind: item.operation,
        resourceKey: item.resourceKey,
        generation: item.generation,
        attempt: item.attempt,
        leasedAt: iso(now),
        expiresAt: iso(new Date(now.getTime() + parsed.leaseDurationMs)),
        payload: cloneJson(item.payload),
      };
      item.state = "leased";
      item.lease = lease;
      return structuredClone(lease);
    });
  }

  async renew(
    space: SpaceContext,
    lease: WorkLease,
    leaseDurationMs: number,
  ): Promise<WorkRenewalResult> {
    const parsed = WorkLeaseSchema.parse(lease);
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new TypeError("leaseDurationMs must be a positive safe integer");
    }
    const now = this.clock.now();
    const active = this.#activeLease(space, parsed, now);
    if (active.disposition !== "active") return active;
    const currentLease = active.item.lease;
    if (currentLease === null) throw new Error("active lease invariant failed");
    const renewed: WorkLease = {
      ...currentLease,
      expiresAt: iso(new Date(now.getTime() + leaseDurationMs)),
    };
    active.item.lease = renewed;
    return { disposition: "renewed", lease: structuredClone(renewed) };
  }

  async acknowledge(
    space: SpaceContext,
    lease: WorkLease,
    result: WorkResult,
  ): Promise<WorkAcknowledgeResult> {
    const parsedLease = WorkLeaseSchema.parse(lease);
    WorkResultSchema.parse(result);
    const active = this.#activeLease(space, parsedLease, this.clock.now());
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
    const parsedLease = WorkLeaseSchema.parse(lease);
    const parsedFailure = WorkFailureSchema.parse(failure);
    const active = this.#activeLease(space, parsedLease, this.clock.now());
    if (active.disposition !== "active") return active;
    const { item } = active;
    item.lease = null;
    if (!parsedFailure.retryable || item.attempt >= item.maxAttempts) {
      item.state = "dead-lettered";
      return { disposition: "dead-lettered" };
    }
    item.state = "queued";
    const failedAt = Date.parse(parsedFailure.failedAt);
    item.availableAt = new Date(
      Math.max(this.clock.now().getTime(), failedAt) +
        (parsedFailure.retryAfterMs ?? 0),
    );
    return { disposition: "retry-scheduled" };
  }

  #activeLease(
    space: SpaceContext,
    lease: WorkLease,
    now: Date,
  ):
    | { readonly disposition: "active"; readonly item: WorkItem }
    | { readonly disposition: "stale" }
    | { readonly disposition: "lease-lost" } {
    const state = this.#state(space);
    const item = state.items.get(lease.workId);
    if (item === undefined) return { disposition: "lease-lost" };
    if (!this.#isCurrent(state, item) || item.state === "stale") {
      return { disposition: "stale" };
    }
    if (
      item.state !== "leased" ||
      item.lease?.leaseId !== lease.leaseId ||
      item.generation !== lease.generation
    ) {
      return { disposition: "lease-lost" };
    }
    if (Date.parse(item.lease.expiresAt) <= now.getTime()) {
      item.state = "queued";
      item.lease = null;
      item.availableAt = now;
      return { disposition: "lease-lost" };
    }
    return { disposition: "active", item };
  }

  #recoverExpired(state: SpaceWork, now: Date): void {
    for (const item of state.items.values()) {
      if (
        item.state === "leased" &&
        item.lease !== null &&
        Date.parse(item.lease.expiresAt) <= now.getTime()
      ) {
        item.state = "queued";
        item.lease = null;
        item.availableAt = now;
      }
    }
  }

  #isCurrent(state: SpaceWork, item: WorkItem): boolean {
    return state.currentByTarget.get(targetKey(item)) === item.workId;
  }

  #assertIdempotent(current: WorkItem, desired: DesiredWorkSchedule): void {
    if (
      current.workId !== desired.workId ||
      canonicalJson(current.payload) !== canonicalJson(desired.payload)
    ) {
      throw new Error(
        "equal-generation scheduling must reuse the canonical workId and payload",
      );
    }
  }

  #state(space: SpaceContext): SpaceWork {
    const key = scopeKey(space);
    const existing = this.#spaces.get(key);
    if (existing !== undefined) return existing;
    const created: SpaceWork = {
      items: new Map<string, WorkItem>(),
      currentByTarget: new Map<string, string>(),
    };
    this.#spaces.set(key, created);
    return created;
  }
}

function targetKey(
  target: Pick<DesiredWorkSchedule, "operation" | "collection" | "resourceKey">,
): string {
  return [target.operation, target.collection, target.resourceKey]
    .map((part) => `${part.length}:${part}`)
    .join("|");
}
