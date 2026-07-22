import {
  EXTRACTION_FAILURE_REASONS,
  ExtractionIngestError,
  ExtractionIngestService,
  type ExtractionIngestResult,
} from "@memory-cortex/runtime-common";
import {
  LocalHasher,
  type ComposedLocalRuntime,
} from "@memory-cortex/local-runtime";

import { LocalHookStateStore } from "./state.js";

/**
 * A claim is only safe while its lease is live: once the lease lapses the row
 * becomes re-claimable, so a later complete() or fail() from the original
 * worker finds a stale lease token. The defaults therefore satisfy
 * DEFAULT_MAX_ITEMS * ITEM_TIMEOUT_MILLISECONDS <= DEFAULT_LEASE_MILLISECONDS
 * (12 * 120_000 = 1_440_000 <= 1_800_000), leaving six minutes of headroom at
 * the worst case where every item burns the extractor's full timeout.
 */
const ITEM_TIMEOUT_MILLISECONDS = 120_000;
const DEFAULT_MAX_ITEMS = 12;
const DEFAULT_LEASE_MILLISECONDS = 30 * 60_000;
const RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 5 * 60_000] as const;

/**
 * The drain result is serialized into the maintenance log, which is plaintext on
 * disk beside client-confidential data. Reason summaries therefore carry codes
 * only and are hard-bounded on both axes: a key must come from a closed
 * allowlist of codes that already exist in this repository's error unions, and
 * at most MAX_REASON_CODES - 1 distinct reasons are reported individually before
 * the remainder folds into OTHER_REASON. A summary can never exceed
 * MAX_REASON_CODES keys of known-short codes, so its serialized size is bounded
 * by construction and no user-derived text can reach the log.
 */
const MAX_REASON_CODES = 8;
const OTHER_REASON = "other";

/** Local failures, mirroring LocalHookErrorCode. */
const LOCAL_HOOK_REASONS: ReadonlySet<string> = new Set([
  "hook-state-invalid",
  "hook-state-unavailable",
  "spool-claim-invalid",
  "transcript-refused",
]);

function isReasonCode(value: string): boolean {
  return EXTRACTION_FAILURE_REASONS.has(value) || LOCAL_HOOK_REASONS.has(value);
}

/**
 * Ingest codes that describe the request itself. Neither can change between
 * attempts, so retrying only burns the item's five attempts before it dead
 * letters anyway.
 */
const PERMANENT_INGEST_CODES: ReadonlySet<string> = new Set([
  "extraction-input-invalid",
  "session-miner-required",
]);

/**
 * Extractor reasons that are a pure function of the (immutable) spooled
 * transcript rather than of time, network, or provider load.
 *
 * `response-too-large` is the failure that destroyed 71 of 132 captures: the
 * Codex CLI echoes the whole prompt to stderr, so an oversized transcript trips
 * the runner's output bound, the process is SIGTERMed, and the item retried
 * until it exhausted all five attempts. The spooled source text is byte-identical
 * on every attempt, so no retry can shrink it. The extractor's other
 * `response-too-large` site — a result file above maxResultBytes — is likewise
 * not a coin flip: the enforced output schema caps the response at 25 facts of
 * bounded fields (~275 KiB worst case) against a 512 KiB ceiling, so exceeding
 * it means the provider ignored the schema structurally, which will recur for
 * the same input rather than clear inside a five-minute retry window.
 *
 * Deliberately excluded because they ARE time-dependent and must stay retryable:
 * `timed-out`, `provider-unavailable`, `provider-failed` (non-zero exit covers
 * auth refresh, rate limiting, and transient network faults), `cancelled`,
 * `cleanup-failed`, and `response-invalid`.
 */
const PERMANENT_EXTRACTION_REASONS: ReadonlySet<string> = new Set([
  "input-invalid",
  "input-too-large",
  "response-too-large",
]);

export interface LocalSessionSpoolDrainerOptions {
  readonly root: string;
  /** Caller-owned runtime bound to session-miner authority. */
  readonly runtime: ComposedLocalRuntime;
  readonly now?: () => Date;
  readonly leaseMilliseconds?: number;
}

export interface LocalSessionDrainOptions {
  readonly maxItems?: number;
}

/** Bounded reason-code histogram. Codes only; never user-derived text. */
export type LocalSessionFailureReasons = Readonly<Record<string, number>>;

export interface LocalSessionDrainResult {
  readonly format: "memory-cortex/local-session-drain-result";
  readonly version: 1;
  readonly exactOnly: boolean;
  readonly claimed: number;
  readonly completed: number;
  readonly retried: number;
  readonly deadLettered: number;
  readonly accepted: number;
  readonly refusedEvidence: number;
  readonly refusedSecret: number;
  readonly ledgerRejected: number;
  /**
   * Why items failed this pass. Without this the log reported counts only, so a
   * fleet discarding 47% of its input produced no operator-visible diagnostic.
   */
  readonly failureReasons: LocalSessionFailureReasons;
  /** The dead-lettered subset, so every discarded capture is attributable. */
  readonly deadLetterReasons: LocalSessionFailureReasons;
}

/** Crash-safe, bounded consumer for the SQLite session spool. */
export class LocalSessionSpoolDrainer {
  readonly state: LocalHookStateStore;
  readonly #runtime: ComposedLocalRuntime;
  readonly #now: () => Date;
  readonly #leaseMilliseconds: number;
  readonly #ingest: ExtractionIngestService | null;
  #closed = false;

  constructor(options: LocalSessionSpoolDrainerOptions) {
    if (
      options.runtime.space.authority !== "session-miner" ||
      !options.runtime.space.capabilities.has("memory:read") ||
      !options.runtime.space.capabilities.has("memory:write")
    ) {
      throw new TypeError(
        "Local session drainer requires session-miner authority",
      );
    }
    this.#runtime = options.runtime;
    this.#now = options.now ?? (() => new Date());
    this.#leaseMilliseconds =
      options.leaseMilliseconds ?? DEFAULT_LEASE_MILLISECONDS;
    if (
      !Number.isSafeInteger(this.#leaseMilliseconds) ||
      this.#leaseMilliseconds < 1_000 ||
      this.#leaseMilliseconds > 60 * 60_000
    ) {
      throw new RangeError("Local session lease is invalid");
    }
    const hasher = new LocalHasher();
    this.state = new LocalHookStateStore({
      root: options.root,
      space: options.runtime.space,
      hasher,
      now: this.#now,
    });
    if (options.runtime.profile === "exact-only") {
      this.#ingest = null;
    } else {
      if (options.runtime.extractor === null) {
        this.state.close();
        throw new TypeError("Local session extractor is unavailable");
      }
      this.#ingest = new ExtractionIngestService({
        space: options.runtime.space,
        ledger: options.runtime.ledger,
        hasher,
        extractor: options.runtime.extractor,
      });
    }
  }

  async drain(
    options: LocalSessionDrainOptions = {},
  ): Promise<LocalSessionDrainResult> {
    if (this.#closed) throw new Error("Local session drainer is closed");
    const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
    if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > 100) {
      throw new RangeError("Local session drain limit is invalid");
    }
    if (maxItems * ITEM_TIMEOUT_MILLISECONDS > this.#leaseMilliseconds) {
      throw new RangeError("Local session drain batch can outlive its lease");
    }
    this.state.prune({ now: this.#now() });
    if (this.#ingest === null || this.#runtime.profile === "exact-only") {
      return result(true);
    }

    const aggregate = mutableResult();
    for (let index = 0; index < maxItems; index += 1) {
      const claimedAt = this.#now();
      const claim = this.state.claimNext(claimedAt, this.#leaseMilliseconds);
      if (claim === null) break;
      aggregate.claimed += 1;
      try {
        const ingested = await this.#ingest.ingest({
          sessionId: claim.spoolId,
          observedAt: claim.observedAt,
          sourceText: claim.sourceText,
          extraction: { kind: "provider" },
        });
        addIngest(aggregate, ingested);
        this.state.complete(claim, this.#now());
        aggregate.completed += 1;
      } catch (error) {
        // Recorded before fail() so a throwing state store cannot swallow the
        // only evidence of why this item failed.
        const reason = failureReason(error);
        recordReason(aggregate.failureReasons, reason);
        const now = this.#now();
        const delay =
          RETRY_DELAYS_MS[
            Math.min(claim.attempts, RETRY_DELAYS_MS.length - 1)
          ] ??
          RETRY_DELAYS_MS.at(-1) ??
          0;
        const outcome = this.state.fail(claim, {
          now,
          retryAt: new Date(now.getTime() + delay),
          permanent: permanentFailure(error),
        });
        if (outcome === "dead-letter") {
          aggregate.deadLettered += 1;
          recordReason(aggregate.deadLetterReasons, reason);
        } else aggregate.retried += 1;
      }
    }
    return freezeResult(aggregate);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.state.close();
  }
}

type MutableCounters = {
  -readonly [
    Key in keyof Omit<
      LocalSessionDrainResult,
      "failureReasons" | "deadLetterReasons"
    >
  ]: LocalSessionDrainResult[Key];
};

interface MutableDrainResult extends MutableCounters {
  readonly failureReasons: Map<string, number>;
  readonly deadLetterReasons: Map<string, number>;
}

function mutableResult(): MutableDrainResult {
  return {
    format: "memory-cortex/local-session-drain-result",
    version: 1,
    exactOnly: false,
    claimed: 0,
    completed: 0,
    retried: 0,
    deadLettered: 0,
    accepted: 0,
    refusedEvidence: 0,
    refusedSecret: 0,
    ledgerRejected: 0,
    failureReasons: new Map(),
    deadLetterReasons: new Map(),
  };
}

function freezeResult(aggregate: MutableDrainResult): LocalSessionDrainResult {
  const { failureReasons, deadLetterReasons, ...counters } = aggregate;
  return Object.freeze({
    ...counters,
    failureReasons: reasonRecord(failureReasons),
    deadLetterReasons: reasonRecord(deadLetterReasons),
  });
}

function result(exactOnly: boolean): LocalSessionDrainResult {
  const empty = mutableResult();
  empty.exactOnly = exactOnly;
  return freezeResult(empty);
}

/**
 * Folds a failure into the histogram. Unrecognized shapes and every reason past
 * the distinct-key budget collapse into OTHER_REASON, so the emitted summary is
 * bounded in keys and in size regardless of what the extractor threw.
 */
function recordReason(target: Map<string, number>, reason: string): void {
  const safe = isReasonCode(reason) ? reason : OTHER_REASON;
  const key =
    target.has(safe) || target.size < MAX_REASON_CODES - 1
      ? safe
      : OTHER_REASON;
  target.set(key, (target.get(key) ?? 0) + 1);
}

function reasonRecord(source: Map<string, number>): LocalSessionFailureReasons {
  const entries: Record<string, number> = {};
  for (const key of [...source.keys()].sort()) {
    entries[key] = source.get(key) ?? 0;
  }
  return Object.freeze(entries);
}

/**
 * Names the failure using the provider's own code where one survived, so a
 * `response-too-large` is no longer indistinguishable from a provider outage.
 */
function failureReason(error: unknown): string {
  if (typeof error !== "object" || error === null) return OTHER_REASON;
  // `reason` is preferred because it names the underlying provider failure;
  // `code` covers local errors and any ingest build predating that field.
  const candidate =
    error instanceof ExtractionIngestError
      ? ((error as { readonly reason?: unknown }).reason ?? error.code)
      : (error as { readonly code?: unknown }).code;
  return typeof candidate === "string" ? candidate : OTHER_REASON;
}

function addIngest(
  aggregate: MutableDrainResult,
  ingested: ExtractionIngestResult,
): void {
  aggregate.accepted += ingested.accepted;
  aggregate.refusedEvidence += ingested.refusedEvidence;
  aggregate.refusedSecret += ingested.refusedSecret;
  aggregate.ledgerRejected += ingested.ledgerRejected;
}

function permanentFailure(error: unknown): boolean {
  if (!(error instanceof ExtractionIngestError)) return false;
  return (
    PERMANENT_INGEST_CODES.has(error.code) ||
    PERMANENT_EXTRACTION_REASONS.has(error.reason)
  );
}
