import {
  ContractError,
  assertSpaceContext,
  type SpaceContext,
} from "@memory-cortex/contracts";
import type {
  CloudflareDurableObjectStateLike,
  DurableObjectBaseConstructor,
} from "@memory-cortex/adapters-cloudflare";

import { sha256Bytes } from "./platform.js";

export type CloudBudgetKind = "embedding" | "mutation" | "request";

export interface CloudBudgetLimits {
  readonly requestsPerMinute: number;
  readonly mutationsPerDay: number;
  readonly embeddingsPerDay: number;
}

export interface BudgetDurableStubLike {
  consumeSerialized(request: string): Promise<string>;
}

export interface BudgetDurableNamespaceLike {
  getByName(name: string): BudgetDurableStubLike;
}

export interface BudgetClock {
  now(): Date;
}

interface BudgetVerdict {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterMs: number;
}

const WINDOWS: Readonly<Record<CloudBudgetKind, number>> = Object.freeze({
  request: 60_000,
  mutation: 86_400_000,
  embedding: 86_400_000,
});

export class CloudflareSpaceBudgetClient {
  constructor(
    private readonly namespace: BudgetDurableNamespaceLike,
    private readonly clock: BudgetClock = { now: () => new Date() },
  ) {}

  async consume(
    space: SpaceContext,
    kind: CloudBudgetKind,
    amount = 1,
  ): Promise<void> {
    assertSpaceContext(space);
    if (!Number.isSafeInteger(amount) || amount <= 0)
      throw new TypeError("Budget amount is invalid");
    try {
      const serialized = await this.namespace
        .getByName(await budgetObjectName(space.spaceId))
        .consumeSerialized(
          JSON.stringify({
            format: "memory-cortex/budget/v1",
            kind,
            amount,
            nowMs: this.clock.now().getTime(),
          }),
        );
      const verdict = parseVerdict(serialized);
      if (verdict.allowed) return;
      throw new ContractError({
        protocolVersion: 1,
        code: "rate_limited",
        message: "Space budget was exhausted",
        retryable: true,
        retryAfterMs: verdict.retryAfterMs,
      });
    } catch (error) {
      if (error instanceof ContractError) throw error;
      throw new ContractError({
        protocolVersion: 1,
        code: "temporarily_unavailable",
        message: "Space budget service is unavailable",
        retryable: true,
      });
    }
  }
}

export function createBudgetDurableObjectClass<Environment extends object>(
  Base: DurableObjectBaseConstructor<Environment>,
  limitsFromEnvironment: (environment: Environment) => CloudBudgetLimits,
) {
  return class MemoryCortexBudgetDurableObject extends Base {
    readonly #state: CloudflareDurableObjectStateLike;
    readonly #limits: CloudBudgetLimits;

    constructor(
      state: CloudflareDurableObjectStateLike,
      environment: Environment,
    ) {
      super(state, environment);
      this.#state = state;
      this.#limits = parseLimits(limitsFromEnvironment(environment));
      this.#state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS mc_budget_windows (kind TEXT NOT NULL CHECK (kind IN ('request','mutation','embedding')), window_start INTEGER NOT NULL, used INTEGER NOT NULL CHECK (used >= 0), PRIMARY KEY(kind, window_start))",
      );
    }

    async consumeSerialized(serialized: string): Promise<string> {
      try {
        const request = parseRequest(serialized);
        const limit = limitFor(this.#limits, request.kind);
        const windowMs = WINDOWS[request.kind];
        const windowStart = Math.floor(request.nowMs / windowMs) * windowMs;
        const verdict = this.#state.storage.transactionSync(() => {
          this.#state.storage.sql.exec(
            "DELETE FROM mc_budget_windows WHERE window_start < ?",
            windowStart - windowMs,
          );
          const existing = this.#state.storage.sql
            .exec<{ readonly used: number }>(
              "SELECT used FROM mc_budget_windows WHERE kind = ? AND window_start = ? LIMIT 1",
              request.kind,
              windowStart,
            )
            .toArray()[0];
          const used = existing?.used ?? 0;
          if (used + request.amount > limit) {
            return {
              allowed: false,
              remaining: Math.max(0, limit - used),
              retryAfterMs: Math.max(1, windowStart + windowMs - request.nowMs),
            } satisfies BudgetVerdict;
          }
          this.#state.storage.sql.exec(
            "INSERT INTO mc_budget_windows(kind, window_start, used) VALUES (?, ?, ?) ON CONFLICT(kind, window_start) DO UPDATE SET used = excluded.used",
            request.kind,
            windowStart,
            used + request.amount,
          );
          return {
            allowed: true,
            remaining: limit - used - request.amount,
            retryAfterMs: 0,
          } satisfies BudgetVerdict;
        });
        return JSON.stringify({
          format: "memory-cortex/budget/v1",
          ...verdict,
        });
      } catch {
        throw new Error("Budget operation failed");
      }
    }
  };
}

export function parseCloudBudgetLimits(input: {
  readonly REQUESTS_PER_MINUTE: string;
  readonly MUTATIONS_PER_DAY: string;
  readonly EMBEDDINGS_PER_DAY: string;
}): CloudBudgetLimits {
  return parseLimits({
    requestsPerMinute: Number(input.REQUESTS_PER_MINUTE),
    mutationsPerDay: Number(input.MUTATIONS_PER_DAY),
    embeddingsPerDay: Number(input.EMBEDDINGS_PER_DAY),
  });
}

function parseLimits(limits: CloudBudgetLimits): CloudBudgetLimits {
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 10_000_000)
      throw new TypeError("Budget limits are invalid");
  }
  return Object.freeze({ ...limits });
}

function parseRequest(serialized: string): {
  readonly kind: CloudBudgetKind;
  readonly amount: number;
  readonly nowMs: number;
} {
  const raw = JSON.parse(serialized) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new TypeError();
  const record = raw as Readonly<Record<string, unknown>>;
  if (
    Object.keys(record).sort().join(",") !== "amount,format,kind,nowMs" ||
    record["format"] !== "memory-cortex/budget/v1" ||
    !["request", "mutation", "embedding"].includes(String(record["kind"])) ||
    typeof record["amount"] !== "number" ||
    !Number.isSafeInteger(record["amount"]) ||
    record["amount"] <= 0 ||
    typeof record["nowMs"] !== "number" ||
    !Number.isSafeInteger(record["nowMs"]) ||
    record["nowMs"] < 0
  ) {
    throw new TypeError();
  }
  return {
    kind: record["kind"] as CloudBudgetKind,
    amount: record["amount"],
    nowMs: record["nowMs"],
  };
}

function parseVerdict(serialized: string): BudgetVerdict {
  const raw = JSON.parse(serialized) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new TypeError();
  const record = raw as Readonly<Record<string, unknown>>;
  if (
    record["format"] !== "memory-cortex/budget/v1" ||
    typeof record["allowed"] !== "boolean" ||
    typeof record["remaining"] !== "number" ||
    !Number.isSafeInteger(record["remaining"]) ||
    record["remaining"] < 0 ||
    typeof record["retryAfterMs"] !== "number" ||
    !Number.isSafeInteger(record["retryAfterMs"]) ||
    record["retryAfterMs"] < 0
  ) {
    throw new TypeError();
  }
  return {
    allowed: record["allowed"],
    remaining: record["remaining"],
    retryAfterMs: record["retryAfterMs"],
  };
}

function limitFor(limits: CloudBudgetLimits, kind: CloudBudgetKind): number {
  if (kind === "request") return limits.requestsPerMinute;
  if (kind === "mutation") return limits.mutationsPerDay;
  return limits.embeddingsPerDay;
}

async function budgetObjectName(spaceId: string): Promise<string> {
  const digest = await sha256Bytes(
    new TextEncoder().encode(`memory-cortex:space-budget:v1\0${spaceId}`),
  );
  return digest.slice("sha256:".length);
}
