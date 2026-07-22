import type { ReconcileMetricsSnapshot } from "./types.js";

type Completion =
  "acknowledged" | "retry-scheduled" | "dead-lettered" | "stale" | "lease-lost";

export class ReconcileMetrics {
  schedulesRequested = 0;
  scheduled = 0;
  unchangedSchedules = 0;
  supersededSchedules = 0;
  staleSchedules = 0;
  claimed = 0;
  acknowledged = 0;
  retryScheduled = 0;
  deadLettered = 0;
  staleCompletions = 0;
  leaseLost = 0;
  inFlight = 0;
  effectsApplied = 0;
  effectsAlreadyApplied = 0;

  complete(disposition: Completion): void {
    switch (disposition) {
      case "acknowledged":
        this.acknowledged += 1;
        break;
      case "retry-scheduled":
        this.retryScheduled += 1;
        break;
      case "dead-lettered":
        this.deadLettered += 1;
        break;
      case "stale":
        this.staleCompletions += 1;
        break;
      case "lease-lost":
        this.leaseLost += 1;
        break;
    }
  }

  snapshot(): ReconcileMetricsSnapshot {
    const accounted =
      this.acknowledged +
      this.retryScheduled +
      this.deadLettered +
      this.staleCompletions +
      this.leaseLost +
      this.inFlight;
    const conservationDelta = this.claimed - accounted;
    return Object.freeze({
      schedulesRequested: this.schedulesRequested,
      scheduled: this.scheduled,
      unchangedSchedules: this.unchangedSchedules,
      supersededSchedules: this.supersededSchedules,
      staleSchedules: this.staleSchedules,
      claimed: this.claimed,
      acknowledged: this.acknowledged,
      retryScheduled: this.retryScheduled,
      deadLettered: this.deadLettered,
      staleCompletions: this.staleCompletions,
      leaseLost: this.leaseLost,
      inFlight: this.inFlight,
      effectsApplied: this.effectsApplied,
      effectsAlreadyApplied: this.effectsAlreadyApplied,
      conservationDelta,
      conserved: conservationDelta === 0,
    });
  }
}
