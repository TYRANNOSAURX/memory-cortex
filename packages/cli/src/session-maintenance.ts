import { CodexCliFactExtractor } from "@memory-cortex/adapters-codex-cli";
import type {
  ExtractionInput,
  ExtractionResult,
} from "@memory-cortex/contracts";

import type { PersistentCredentialPort } from "./cloudflare-driver.js";
import { runtimeSpace, type InstalledRuntimeConfig } from "./runtime-config.js";
import {
  NodeSessionSpool,
  type ClaimedSessionSpoolItem,
} from "./session-spool.js";

const SUBMISSION_TIMEOUT_MS = 30_000;
const MAX_DRAIN_ITEMS = 8;

/**
 * The maintenance result is serialized into the operator-visible maintenance log
 * (bin.ts writes it to stdout as plaintext), which lands on disk beside
 * client-confidential data. Reason summaries therefore carry codes only and are
 * hard-bounded on both axes: a key must come from a closed allowlist of codes
 * that already exist in this repository's extractor error union, and at most
 * MAX_REASON_CODES - 1 distinct reasons are reported individually before the
 * remainder folds into OTHER_REASON. A summary can never exceed MAX_REASON_CODES
 * keys of known-short codes, so its serialized size is bounded by construction
 * and no user-derived text can reach the log.
 */
const MAX_REASON_CODES = 8;
const OTHER_REASON = "other";

/**
 * Closed allowlist mirroring CodexCliExtractorErrorCode — the only coded errors
 * that reach this drain loop, thrown by extractor.extract() on the codex-hybrid
 * path. Duplicated rather than derived from the adapter's type surface so adding
 * a reachable code is a deliberate act, not a side effect of the provider
 * changing its strings. A shape filter (e.g. /^[a-z][a-z0-9-]{0,31}$/) is
 * deliberately NOT used: a lowercase kebab secret such as
 * `sk-live-0123456789abcdef` would satisfy it, unacceptable next to
 * client-confidential data. A code outside this set is discarded, never
 * sanitized.
 */
const EXTRACTION_REASONS: ReadonlySet<string> = new Set([
  "cancelled",
  "cleanup-failed",
  "input-invalid",
  "input-too-large",
  "provider-failed",
  "provider-unavailable",
  "response-invalid",
  "response-too-large",
  "timed-out",
]);

/**
 * Extractor reasons that are a pure function of the (immutable) spooled
 * transcript rather than of time, network, or provider load. Retrying cannot
 * clear them — the spooled source text is byte-identical on every attempt — so
 * they are classified permanent and fail on attempt 1 instead of burning all
 * eight. `response-too-large` is the failure that misclassified as retryable on
 * this path: the Codex CLI echoes the whole prompt to stderr, so an oversized
 * transcript trips the runner's output bound and is SIGTERMed, and no retry can
 * shrink the input.
 *
 * Deliberately excluded because they ARE time-dependent and stay retryable:
 * `timed-out`, `provider-unavailable`, `provider-failed`, `cancelled`,
 * `cleanup-failed`, and `response-invalid`.
 */
const PERMANENT_EXTRACTION_REASONS: ReadonlySet<string> = new Set([
  "input-invalid",
  "input-too-large",
  "response-too-large",
]);

export interface SessionExtractionPort {
  extract(input: ExtractionInput): Promise<ExtractionResult>;
}

/** Bounded reason-code histogram. Codes only; never user-derived text. */
export type SessionFailureReasons = Readonly<Record<string, number>>;

export interface SessionMaintenanceResult {
  readonly claimed: number;
  readonly completed: number;
  readonly retried: number;
  readonly deadLettered: number;
  readonly recovered: number;
  /**
   * Why items failed this pass. Without this the log reported counts only, so a
   * fleet discarding size-driven captures produced no operator-visible
   * diagnostic — the cloud twin of the capture-loss bug fixed in the local
   * drainer.
   */
  readonly failureReasons: SessionFailureReasons;
  /** The dead-lettered subset, so every discarded capture is attributable. */
  readonly deadLetterReasons: SessionFailureReasons;
}

/** Drain sanitized local SessionEnd work outside the client hook lifecycle. */
export async function runSessionMaintenance(options: {
  readonly config: InstalledRuntimeConfig;
  readonly stateDirectory: string;
  readonly credentials: PersistentCredentialPort;
  readonly fetch: typeof globalThis.fetch;
  readonly extraction?: SessionExtractionPort | undefined;
  readonly now?: (() => Date) | undefined;
  readonly maxItems?: number | undefined;
}): Promise<SessionMaintenanceResult> {
  if (options.config.profile === "exact-only") return emptyResult();
  const maxItems = options.maxItems ?? MAX_DRAIN_ITEMS;
  if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > 64)
    throw new TypeError("Invalid maintenance limit");
  const now = options.now ?? (() => new Date());
  const spool = new NodeSessionSpool({
    stateDirectory: options.stateDirectory,
    installId: options.config.installId,
  });
  await spool.ensureOperational();
  const recovered = await spool.recoverExpired(now());
  let claimed = 0;
  let completed = 0;
  let retried = 0;
  let deadLettered = 0;
  const failureReasons = new Map<string, number>();
  const deadLetterReasons = new Map<string, number>();
  let extractor = options.extraction;
  for (let index = 0; index < maxItems; index += 1) {
    const claim = await spool.claimNext(now());
    if (claim === null) break;
    claimed += 1;
    try {
      if (
        options.config.profile === "codex-hybrid" &&
        extractor === undefined
      ) {
        if (options.config.extractionModel === undefined)
          throw new PermanentSubmissionError();
        extractor = new CodexCliFactExtractor({
          model: options.config.extractionModel,
          reasoningEffort: "low",
          timeoutMs: 120_000,
          maxInputBytes: 512 * 1_024,
        });
      }
      await submitClaim(options, claim, extractor);
      await spool.complete(claim);
      completed += 1;
    } catch (error) {
      // Recorded before spool.fail() so a throwing spool cannot swallow the
      // only evidence of why this item failed.
      const reason = failureReason(error);
      recordReason(failureReasons, reason);
      const outcome = await spool.fail(claim, {
        permanent: isPermanentFailure(error),
        now: now(),
      });
      if (outcome === "dead-letter") {
        deadLettered += 1;
        recordReason(deadLetterReasons, reason);
      } else retried += 1;
    }
  }
  return Object.freeze({
    claimed,
    completed,
    retried,
    deadLettered,
    recovered,
    failureReasons: reasonRecord(failureReasons),
    deadLetterReasons: reasonRecord(deadLetterReasons),
  });
}

/**
 * A failure fails fast (dead-letters on attempt 1) when it is permanent by
 * transport verdict — a 400/409, missing credential, oversized response, or
 * invalid receipt, all raised as PermanentSubmissionError — OR when the
 * extractor's own code names a size/shape-driven failure that no retry can
 * clear. Time-driven extractor failures return false and keep retrying.
 */
function isPermanentFailure(error: unknown): boolean {
  if (error instanceof PermanentSubmissionError) return true;
  return PERMANENT_EXTRACTION_REASONS.has(failureReason(error));
}

/**
 * Names the failure using the extractor's own code where one survived, so a
 * `response-too-large` is no longer indistinguishable from a provider outage or
 * a transport error. Anything without an allowlisted code — PermanentSubmission
 * errors, transport TypeErrors, credential faults — collapses to OTHER_REASON,
 * which keeps user-derived text out of the code even if a future error attaches
 * one.
 */
function failureReason(error: unknown): string {
  if (typeof error !== "object" || error === null) return OTHER_REASON;
  const candidate = (error as { readonly code?: unknown }).code;
  return typeof candidate === "string" && EXTRACTION_REASONS.has(candidate)
    ? candidate
    : OTHER_REASON;
}

/**
 * Folds a failure into the histogram. Unrecognized codes and every reason past
 * the distinct-key budget collapse into OTHER_REASON, so the emitted summary is
 * bounded in keys and in serialized size regardless of what the extractor threw.
 */
function recordReason(target: Map<string, number>, reason: string): void {
  const safe = EXTRACTION_REASONS.has(reason) ? reason : OTHER_REASON;
  const key =
    target.has(safe) || target.size < MAX_REASON_CODES - 1
      ? safe
      : OTHER_REASON;
  target.set(key, (target.get(key) ?? 0) + 1);
}

function reasonRecord(source: Map<string, number>): SessionFailureReasons {
  const entries: Record<string, number> = {};
  for (const key of [...source.keys()].sort()) {
    entries[key] = source.get(key) ?? 0;
  }
  return Object.freeze(entries);
}

async function submitClaim(
  options: {
    readonly config: InstalledRuntimeConfig;
    readonly credentials: PersistentCredentialPort;
    readonly fetch: typeof globalThis.fetch;
  },
  claim: ClaimedSessionSpoolItem,
  extractor: SessionExtractionPort | undefined,
): Promise<void> {
  const space = runtimeSpace(options.config, claim.item.spaceKey);
  const credentialKey = space.credentialKeys.sessionMiner;
  if (credentialKey === undefined) throw new PermanentSubmissionError();
  const common = {
    format: "memory-cortex/local-extraction" as const,
    version: 1 as const,
    sessionId: claim.item.spoolId,
    observedAt: claim.item.observedAt,
    sourceText: claim.item.sourceText,
  };
  let body: string;
  if (options.config.profile === "cloud-native") {
    body = JSON.stringify(common);
  } else if (options.config.profile === "codex-hybrid") {
    if (extractor === undefined) throw new PermanentSubmissionError();
    const result = await extractor.extract({
      sourceId: claim.item.spoolId,
      sourceKind: "session",
      text: claim.item.sourceText,
      observedAt: claim.item.observedAt,
      maxFacts: 25,
    });
    body = JSON.stringify({ ...common, result });
  } else {
    throw new PermanentSubmissionError();
  }
  let credential: Uint8Array | undefined;
  try {
    credential = await options.credentials.get(credentialKey);
    const parsed = parseAccessCredential(credential);
    const endpoint = new URL(options.config.endpoint);
    endpoint.pathname = "/hooks/v1/extractions";
    endpoint.search = "";
    const response = await options.fetch(endpoint, {
      method: "POST",
      redirect: "manual",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "CF-Access-Client-ID": parsed.clientId,
        "CF-Access-Client-Secret": parsed.clientSecret,
      },
      body,
      signal: AbortSignal.timeout(SUBMISSION_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      if (response.status === 400 || response.status === 409)
        throw new PermanentSubmissionError();
      throw new TypeError("Extraction unavailable");
    }
    const responseBody = await response.text();
    if (Buffer.byteLength(responseBody, "utf8") > 16 * 1_024)
      throw new PermanentSubmissionError();
    let value: unknown;
    try {
      value = JSON.parse(responseBody) as unknown;
    } catch {
      throw new PermanentSubmissionError();
    }
    if (!validExtractionReceipt(value)) throw new PermanentSubmissionError();
  } finally {
    credential?.fill(0);
  }
}

class PermanentSubmissionError extends Error {
  constructor() {
    super("Extraction submission rejected");
    this.name = "PermanentSubmissionError";
  }
}

function parseAccessCredential(bytes: Uint8Array): {
  readonly clientId: string;
  readonly clientSecret: string;
} {
  const value = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(bytes),
  ) as unknown;
  if (
    !record(value) ||
    typeof value["clientId"] !== "string" ||
    typeof value["clientSecret"] !== "string" ||
    !safe(value["clientId"]) ||
    !safe(value["clientSecret"])
  )
    throw new TypeError("Credential invalid");
  return { clientId: value["clientId"], clientSecret: value["clientSecret"] };
}

function validExtractionReceipt(value: unknown): boolean {
  return (
    record(value) &&
    value["format"] === "memory-cortex/extraction-result" &&
    value["version"] === 1 &&
    nonnegative(value["accepted"]) &&
    nonnegative(value["refusedEvidence"]) &&
    nonnegative(value["refusedSecret"]) &&
    nonnegative(value["ledgerRejected"]) &&
    Object.keys(value).length === 6
  );
}

function emptyResult(): SessionMaintenanceResult {
  return Object.freeze({
    claimed: 0,
    completed: 0,
    retried: 0,
    deadLettered: 0,
    recovered: 0,
    failureReasons: Object.freeze({}),
    deadLetterReasons: Object.freeze({}),
  });
}

function nonnegative(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function safe(value: string): boolean {
  return (
    value.length >= 8 &&
    value.length <= 4_096 &&
    ![...value].some((character) => character.charCodeAt(0) <= 31)
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
