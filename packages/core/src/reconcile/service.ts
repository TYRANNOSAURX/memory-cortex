import {
  assertSpaceContext,
  type Clock,
  type DesiredWorkSchedule,
  type Hasher,
  type JsonValue,
  type ScheduleResult,
  type SpaceContext,
  type WorkFailureResult,
  type WorkLease,
  type WorkQueue,
  type WorkRenewalResult,
} from "@memory-cortex/contracts";

import { ReconcileOperationError, classifyReconcileFailure } from "./errors.js";
import { ReconcileMetrics } from "./metrics.js";
import type {
  ReconcileEffectResult,
  ReconcileMetricsSnapshot,
  ReconcileOperationHandler,
  ReconcileRunResult,
  ReconcileScheduleRequest,
} from "./types.js";
import { assertTarget, canonicalWorkKey } from "./work-key.js";

const PAYLOAD_PROTOCOL = "memory-cortex:reconcile-payload:v1";

interface ReconcilePayloadEnvelope extends Record<string, JsonValue> {
  readonly protocol: typeof PAYLOAD_PROTOCOL;
  readonly operation: string;
  readonly collection: string;
  readonly resource: string;
  readonly generation: number;
  readonly input: JsonValue;
}

export interface ReconciliationServiceDependencies {
  readonly space: SpaceContext;
  readonly queue: WorkQueue;
  readonly clock: Clock;
  readonly hasher: Hasher;
  readonly workerId: string;
  readonly handlers: Readonly<Record<string, ReconcileOperationHandler>>;
  readonly maxConcurrency?: number;
  readonly leaseDurationMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
}

export class ReconciliationService {
  readonly #space: SpaceContext;
  readonly #queue: WorkQueue;
  readonly #clock: Clock;
  readonly #hasher: Hasher;
  readonly #workerId: string;
  readonly #handlers: ReadonlyMap<string, ReconcileOperationHandler>;
  readonly #maxConcurrency: number;
  readonly #leaseDurationMs: number;
  readonly #baseBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #metrics = new ReconcileMetrics();
  #runTail: Promise<void> = Promise.resolve();

  constructor(dependencies: ReconciliationServiceDependencies) {
    assertSpaceContext(dependencies.space);
    if (
      dependencies.space.authority !== "admin" ||
      !dependencies.space.capabilities.has("operations:admin")
    ) {
      throw new TypeError(
        "admin authority with operations:admin capability is required for reconciliation",
      );
    }
    this.#space = dependencies.space;
    this.#queue = dependencies.queue;
    this.#clock = dependencies.clock;
    this.#hasher = dependencies.hasher;
    this.#workerId = requireNonempty(dependencies.workerId, "workerId");
    this.#maxConcurrency = positiveInteger(
      dependencies.maxConcurrency ?? 4,
      "maxConcurrency",
      100,
    );
    this.#leaseDurationMs = positiveInteger(
      dependencies.leaseDurationMs ?? 30_000,
      "leaseDurationMs",
    );
    this.#baseBackoffMs = positiveInteger(
      dependencies.baseBackoffMs ?? 250,
      "baseBackoffMs",
    );
    this.#maxBackoffMs = positiveInteger(
      dependencies.maxBackoffMs ?? 60_000,
      "maxBackoffMs",
    );
    if (this.#maxBackoffMs < this.#baseBackoffMs) {
      throw new TypeError("maxBackoffMs must be at least baseBackoffMs");
    }
    const handlers = Object.entries(dependencies.handlers).map(
      ([operation, handler]) =>
        [requireNonempty(operation, "handler operation"), handler] as const,
    );
    if (handlers.length === 0) {
      throw new TypeError("at least one reconcile handler is required");
    }
    this.#handlers = new Map(handlers);
  }

  async schedule(request: ReconcileScheduleRequest): Promise<ScheduleResult> {
    assertTarget(request);
    if (!this.#handlers.has(request.operation)) {
      throw new TypeError("no reconcile handler is registered for operation");
    }
    if (
      request.maxAttempts !== undefined &&
      (!Number.isSafeInteger(request.maxAttempts) ||
        request.maxAttempts <= 0 ||
        request.maxAttempts > 1_000)
    ) {
      throw new TypeError("maxAttempts must be a positive safe integer");
    }
    if (
      request.availableAt !== undefined &&
      !Number.isFinite(request.availableAt.getTime())
    ) {
      throw new TypeError("availableAt must be a valid Date");
    }
    const workId = await canonicalWorkKey(this.#hasher, this.#space, request);
    const envelope: ReconcilePayloadEnvelope = {
      protocol: PAYLOAD_PROTOCOL,
      operation: request.operation,
      collection: request.collection,
      resource: request.resource,
      generation: request.generation,
      input: request.payload,
    };
    const desired: DesiredWorkSchedule = {
      workId,
      operation: request.operation,
      collection: request.collection,
      resourceKey: request.resource,
      generation: request.generation,
      payload: envelope,
      maxAttempts: request.maxAttempts ?? 8,
      ...(request.availableAt === undefined
        ? {}
        : { availableAt: request.availableAt.toISOString() }),
    };
    this.#metrics.schedulesRequested += 1;
    const result = await this.#queue.schedule(this.#space, desired);
    switch (result.disposition) {
      case "scheduled":
        this.#metrics.scheduled += 1;
        break;
      case "unchanged":
        this.#metrics.unchangedSchedules += 1;
        break;
      case "superseded":
        this.#metrics.supersededSchedules += 1;
        break;
      case "stale":
        this.#metrics.staleSchedules += 1;
        break;
    }
    return result;
  }

  /** Claims one bounded batch. Concurrent calls share one process-local gate. */
  async reconcileOnce(): Promise<ReconcileRunResult> {
    const prior = this.#runTail;
    let release = (): void => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => current);
    this.#runTail = tail;
    await prior;
    try {
      return await this.#reconcileBatch();
    } finally {
      release();
      if (this.#runTail === tail) this.#runTail = Promise.resolve();
    }
  }

  metrics(): ReconcileMetricsSnapshot {
    return this.#metrics.snapshot();
  }

  async #reconcileBatch(): Promise<ReconcileRunResult> {
    const leases = await this.#queue.claim(this.#space, {
      workerId: this.#workerId,
      kinds: [...this.#handlers.keys()],
      limit: this.#maxConcurrency,
      leaseDurationMs: this.#leaseDurationMs,
    });
    if (leases.length > this.#maxConcurrency) {
      throw new Error("WorkQueue exceeded the requested claim limit");
    }
    this.#metrics.claimed += leases.length;
    this.#metrics.inFlight += leases.length;
    const settled = await Promise.allSettled(
      leases.map((lease) => this.#process(lease)),
    );
    const rejection = settled.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejection !== undefined) throw rejection.reason;
    const dispositions = settled.map((result) => {
      if (result.status !== "fulfilled") {
        throw new Error("reconcile settlement invariant failed");
      }
      return result.value;
    });
    const result: MutableRunResult = {
      claimed: leases.length,
      acknowledged: 0,
      retryScheduled: 0,
      deadLettered: 0,
      stale: 0,
      leaseLost: 0,
    };
    for (const disposition of dispositions) {
      switch (disposition) {
        case "acknowledged":
          result.acknowledged += 1;
          break;
        case "retry-scheduled":
          result.retryScheduled += 1;
          break;
        case "dead-lettered":
          result.deadLettered += 1;
          break;
        case "stale":
          result.stale += 1;
          break;
        case "lease-lost":
          result.leaseLost += 1;
          break;
      }
    }
    return result;
  }

  async #process(lease: WorkLease): Promise<ProcessDisposition> {
    let activeLease = lease;
    try {
      const payload = parseEnvelope(lease.payload);
      await this.#validateLease(lease, payload);
      const initialRenewal = await this.#queue.renew(
        this.#space,
        activeLease,
        this.#leaseDurationMs,
      );
      if (initialRenewal.disposition !== "renewed") {
        return this.#finish(initialRenewal.disposition);
      }
      activeLease = initialRenewal.lease;
      const handler = this.#handlers.get(payload.operation);
      if (handler === undefined) {
        throw deterministicFailure(
          "unsupported-operation",
          "No handler is registered for desired work",
        );
      }
      const renewLease = async (): Promise<WorkRenewalResult> => {
        const renewal = await this.#queue.renew(
          this.#space,
          activeLease,
          this.#leaseDurationMs,
        );
        if (renewal.disposition === "renewed") activeLease = renewal.lease;
        return renewal;
      };
      const effect = await handler.execute({
        workId: activeLease.workId,
        mutationKey: activeLease.workId,
        operation: payload.operation,
        collection: payload.collection,
        resource: payload.resource,
        generation: payload.generation,
        attempt: activeLease.attempt,
        payload: payload.input,
        renewLease,
      });
      return await this.#acknowledge(activeLease, effect);
    } catch (error) {
      return await this.#fail(activeLease, error);
    } finally {
      this.#metrics.inFlight -= 1;
    }
  }

  async #validateLease(
    lease: WorkLease,
    payload: ReconcilePayloadEnvelope,
  ): Promise<void> {
    if (
      lease.kind !== payload.operation ||
      lease.resourceKey !== payload.resource ||
      lease.generation !== payload.generation
    ) {
      throw deterministicFailure(
        "invalid-work-envelope",
        "Desired work envelope does not match its lease",
      );
    }
    const expected = await canonicalWorkKey(this.#hasher, this.#space, payload);
    if (lease.workId !== expected) {
      throw deterministicFailure(
        "invalid-work-key",
        "Desired work does not use its canonical work key",
      );
    }
  }

  async #acknowledge(
    lease: WorkLease,
    effect: ReconcileEffectResult,
  ): Promise<ProcessDisposition> {
    const result = await this.#queue.acknowledge(this.#space, lease, {
      completedAt: this.#clock.now().toISOString(),
    });
    if (result.disposition !== "acknowledged") {
      return this.#finish(result.disposition);
    }
    if (effect.disposition === "stale") return this.#finish("stale");
    if (effect.disposition === "applied") this.#metrics.effectsApplied += 1;
    if (effect.disposition === "already-applied") {
      this.#metrics.effectsAlreadyApplied += 1;
    }
    return this.#finish("acknowledged");
  }

  async #fail(lease: WorkLease, error: unknown): Promise<ProcessDisposition> {
    const failure = classifyReconcileFailure(error);
    const backoff = this.#backoff(lease.attempt);
    const result = await this.#queue.fail(this.#space, lease, {
      failedAt: this.#clock.now().toISOString(),
      code: failure.code,
      message: failure.message,
      retryable: failure.retryable,
      ...(failure.retryable
        ? { retryAfterMs: Math.max(backoff, failure.retryAfterMs ?? 0) }
        : {}),
    });
    return this.#finish(failureDisposition(result));
  }

  #backoff(attempt: number): number {
    const exponent = Math.min(Math.max(0, attempt - 1), 30);
    return Math.min(this.#baseBackoffMs * 2 ** exponent, this.#maxBackoffMs);
  }

  #finish(disposition: ProcessDisposition): ProcessDisposition {
    this.#metrics.complete(disposition);
    return disposition;
  }
}

type ProcessDisposition =
  "acknowledged" | "retry-scheduled" | "dead-lettered" | "stale" | "lease-lost";

interface MutableRunResult {
  claimed: number;
  acknowledged: number;
  retryScheduled: number;
  deadLettered: number;
  stale: number;
  leaseLost: number;
}

function failureDisposition(result: WorkFailureResult): ProcessDisposition {
  return result.disposition;
}

function deterministicFailure(code: string, message: string): Error {
  return new ReconcileOperationError({
    code,
    message,
    retryable: false,
  });
}

function parseEnvelope(value: JsonValue): ReconcilePayloadEnvelope {
  if (!isJsonRecord(value)) {
    throw deterministicFailure(
      "invalid-work-envelope",
      "Desired work payload is not an object",
    );
  }
  const protocol = value["protocol"];
  const operation = value["operation"];
  const collection = value["collection"];
  const resource = value["resource"];
  const generation = value["generation"];
  const input = value["input"];
  if (
    protocol !== PAYLOAD_PROTOCOL ||
    typeof operation !== "string" ||
    typeof collection !== "string" ||
    typeof resource !== "string" ||
    typeof generation !== "number" ||
    input === undefined
  ) {
    throw deterministicFailure(
      "invalid-work-envelope",
      "Desired work payload is invalid",
    );
  }
  const parsed = {
    protocol: PAYLOAD_PROTOCOL,
    operation,
    collection,
    resource,
    generation,
  } as const;
  assertTarget(parsed);
  return { ...parsed, input };
}

function isJsonRecord(
  value: JsonValue,
): value is { readonly [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonempty(value: string, name: string): string {
  if (value.trim().length === 0)
    throw new TypeError(`${name} must be nonempty`);
  return value;
}

function positiveInteger(
  value: number,
  name: string,
  maximum?: number,
): number {
  if (
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    (maximum !== undefined && value > maximum)
  ) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}
