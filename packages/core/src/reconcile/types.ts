import type {
  JsonValue,
  ScheduleResult,
  WorkRenewalResult,
} from "@memory-cortex/contracts";

export interface ReconcileScheduleRequest {
  readonly operation: string;
  readonly collection: string;
  readonly resource: string;
  readonly generation: number;
  readonly payload: JsonValue;
  readonly availableAt?: Date;
  readonly maxAttempts?: number;
}

export type ReconcileEffectResult =
  | { readonly disposition: "applied" }
  | { readonly disposition: "already-applied" }
  | { readonly disposition: "stale" };

export interface ReconcileOperationInput {
  readonly workId: string;
  /** Stable across retries; provider adapters must use it as idempotency key. */
  readonly mutationKey: string;
  readonly operation: string;
  readonly collection: string;
  readonly resource: string;
  readonly generation: number;
  readonly attempt: number;
  readonly payload: JsonValue;
  /**
   * Refreshes and generation-checks the lease. Provider adapters must call
   * this immediately before a slow or irreversible effect. Their mutation
   * must also be atomic-monotonic by generation because no queue can make a
   * transaction span an independent provider.
   */
  readonly renewLease: () => Promise<WorkRenewalResult>;
}

export interface ReconcileOperationHandler {
  execute(input: ReconcileOperationInput): Promise<ReconcileEffectResult>;
}

export interface ReconcileMetricsSnapshot {
  readonly schedulesRequested: number;
  readonly scheduled: number;
  readonly unchangedSchedules: number;
  readonly supersededSchedules: number;
  readonly staleSchedules: number;
  readonly claimed: number;
  readonly acknowledged: number;
  readonly retryScheduled: number;
  readonly deadLettered: number;
  readonly staleCompletions: number;
  readonly leaseLost: number;
  readonly inFlight: number;
  readonly effectsApplied: number;
  readonly effectsAlreadyApplied: number;
  readonly conservationDelta: number;
  readonly conserved: boolean;
}

export interface ReconcileRunResult {
  readonly claimed: number;
  readonly acknowledged: number;
  readonly retryScheduled: number;
  readonly deadLettered: number;
  readonly stale: number;
  readonly leaseLost: number;
}

export interface ReconcileScheduleResult extends ScheduleResult {}
