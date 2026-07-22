import {
  ExtractionInputSchema,
  ExtractionResultSchema,
  type AssertFactRequest,
  type ExtractedFact,
  type ExtractionResult,
  type FactExtractor,
  type Hasher,
  type JsonValue,
  type LedgerCommandResult,
  type Provenance,
  type SpaceContext,
} from "@memory-cortex/contracts";
import { scrubMetadata, scrubText } from "@memory-cortex/core";

export const MAX_EXTRACTION_FACTS = 25;

export type ExtractionIngestErrorCode =
  | "extraction-input-invalid"
  | "extraction-provider-unavailable"
  | "session-miner-required";

/**
 * Failure reasons cross into the operator-visible maintenance log, which is
 * plaintext on disk beside client-confidential data. A shape filter is not
 * enough there — a lower kebab-case secret such as an `sk-live-...` token would
 * satisfy one — so the vocabulary is a closed allowlist of codes that already
 * exist in this repository's error unions. A provider code outside the list is
 * discarded, never sanitized, so adding one is a deliberate act rather than a
 * side effect of a provider changing its strings.
 *
 * Extractor codes mirror CodexCliExtractorErrorCode and ingest codes mirror
 * ExtractionIngestErrorCode. The list is duplicated rather than imported so
 * runtime-common keeps no dependency on an adapter package.
 */
export const EXTRACTION_FAILURE_REASONS: ReadonlySet<string> = new Set([
  "cancelled",
  "cleanup-failed",
  "extraction-input-invalid",
  "extraction-provider-unavailable",
  "input-invalid",
  "input-too-large",
  "provider-failed",
  "provider-unavailable",
  "response-invalid",
  "response-too-large",
  "session-miner-required",
  "timed-out",
]);

/**
 * Reads a provider's own failure code off an unknown error so a distinct
 * extractor failure is not collapsed into an opaque ingest code. Returns
 * undefined when the error carries no allowlisted code.
 */
export function extractionFailureReason(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && EXTRACTION_FAILURE_REASONS.has(code)
    ? code
    : undefined;
}

export class ExtractionIngestError extends Error {
  readonly code: ExtractionIngestErrorCode;
  /**
   * Provider-neutral token naming the underlying failure. Callers classify
   * retryability on this, because `code` alone cannot distinguish an oversized
   * input from a provider that is genuinely down. Defaults to `code` when the
   * cause carried no usable reason.
   */
  readonly reason: string;

  constructor(code: ExtractionIngestErrorCode, reason?: string) {
    super("Extraction ingest was rejected");
    this.name = "ExtractionIngestError";
    this.code = code;
    this.reason =
      reason !== undefined && EXTRACTION_FAILURE_REASONS.has(reason)
        ? reason
        : code;
  }
}

export type ExtractionIngestRequest = Readonly<{
  sessionId: string;
  observedAt: string;
  sourceText: string;
  extraction:
    | Readonly<{ kind: "provider" }>
    | Readonly<{ kind: "submitted"; result: ExtractionResult }>;
}>;

const PREPARED_EXTRACTION_REQUEST = Symbol("prepared-extraction-request");

export type PreparedExtractionIngestRequest = ExtractionIngestRequest &
  Readonly<{ [PREPARED_EXTRACTION_REQUEST]: true }>;

export interface ExtractionIngestResult {
  readonly format: "memory-cortex/extraction-result";
  readonly version: 1;
  readonly accepted: number;
  readonly refusedEvidence: number;
  readonly refusedSecret: number;
  readonly ledgerRejected: number;
}

export interface FactAssertionSink {
  assertFact(
    fact: AssertFactRequest,
    provenance: Provenance,
  ): Promise<LedgerCommandResult>;
}

export interface ExtractionIngestDependencies {
  readonly space: SpaceContext;
  readonly ledger: FactAssertionSink;
  readonly hasher: Hasher;
  readonly extractor?: FactExtractor | null;
}

export function prepareExtractionIngestRequest(
  request: ExtractionIngestRequest,
): PreparedExtractionIngestRequest {
  try {
    const input = ExtractionInputSchema.parse({
      sourceId: request.sessionId,
      sourceKind: "session",
      text: request.sourceText,
      observedAt: request.observedAt,
      maxFacts: MAX_EXTRACTION_FACTS,
    });
    const scrubbedSource = scrubText(input.text, "body");
    if (scrubbedSource.quarantined) throw new TypeError();
    return Object.freeze({
      [PREPARED_EXTRACTION_REQUEST]: true as const,
      sessionId: input.sourceId,
      observedAt: input.observedAt,
      sourceText: scrubbedSource.text,
      extraction:
        request.extraction.kind === "submitted"
          ? Object.freeze({
              kind: "submitted" as const,
              result: ExtractionResultSchema.parse(request.extraction.result),
            })
          : Object.freeze({ kind: "provider" as const }),
    });
  } catch {
    throw new ExtractionIngestError("extraction-input-invalid");
  }
}

export class ExtractionIngestService {
  constructor(private readonly dependencies: ExtractionIngestDependencies) {}

  async ingest(
    request: ExtractionIngestRequest,
  ): Promise<ExtractionIngestResult> {
    return this.ingestPrepared(prepareExtractionIngestRequest(request));
  }

  async ingestPrepared(
    request: PreparedExtractionIngestRequest,
  ): Promise<ExtractionIngestResult> {
    if (request[PREPARED_EXTRACTION_REQUEST] !== true)
      throw new ExtractionIngestError("extraction-input-invalid");
    const { space } = this.dependencies;
    if (
      space.authority !== "session-miner" ||
      !space.capabilities.has("memory:write")
    ) {
      throw new ExtractionIngestError("session-miner-required");
    }
    let extraction: ExtractionResult;
    if (request.extraction.kind === "provider") {
      const extractor = this.dependencies.extractor;
      if (extractor === undefined || extractor === null)
        throw new ExtractionIngestError("extraction-provider-unavailable");
      try {
        extraction = ExtractionResultSchema.parse(
          await extractor.extract({
            sourceId: request.sessionId,
            sourceKind: "session",
            text: request.sourceText,
            observedAt: request.observedAt,
            maxFacts: MAX_EXTRACTION_FACTS,
          }),
        );
      } catch (error) {
        throw new ExtractionIngestError(
          "extraction-provider-unavailable",
          extractionFailureReason(error),
        );
      }
    } else {
      extraction = request.extraction.result;
    }

    const sourceId = await this.dependencies.hasher.digestJson(
      {
        domain: "memory-cortex:local-session-extraction:v1",
        sessionId: request.sessionId,
      },
      "sha-256",
    );
    let accepted = 0;
    let refusedEvidence = 0;
    let refusedSecret = 0;
    let ledgerRejected = 0;
    for (const candidate of extraction.facts.slice(0, MAX_EXTRACTION_FACTS)) {
      if (!request.sourceText.includes(candidate.evidence)) {
        refusedEvidence += 1;
        continue;
      }
      const fact = scrubCandidate(candidate);
      if (fact === null) {
        refusedSecret += 1;
        continue;
      }
      const outcome = await this.dependencies.ledger.assertFact(fact, {
        kind: "session",
        sourceId,
        observedAt: request.observedAt,
      });
      if (outcome.status === "applied" || outcome.status === "duplicate")
        accepted += 1;
      else ledgerRejected += 1;
    }
    return Object.freeze({
      format: "memory-cortex/extraction-result",
      version: 1,
      accepted,
      refusedEvidence,
      refusedSecret,
      ledgerRejected,
    });
  }
}

function scrubCandidate(candidate: ExtractedFact): AssertFactRequest | null {
  const entityId = scrubIdentifier(candidate.fact.entityId);
  const path = scrubIdentifier(candidate.fact.path);
  const attribute = scrubIdentifier(candidate.fact.attribute);
  if (entityId === null || path === null || attribute === null) return null;
  const wrapped = scrubMetadata({ value: candidate.fact.value.value });
  const value = wrapped.metadata["value"];
  if (wrapped.quarantined || value === undefined) return null;
  return {
    entityId,
    path,
    attribute,
    value: { type: candidate.fact.value.type, value: value as JsonValue },
    confidence: candidate.confidence,
    ...(candidate.fact.validAt === undefined
      ? {}
      : { validAt: candidate.fact.validAt }),
  };
}

function scrubIdentifier(value: string): string | null {
  const result = scrubText(value, "source-id");
  return result.findings.length === 0 && !result.quarantined
    ? result.text
    : null;
}
