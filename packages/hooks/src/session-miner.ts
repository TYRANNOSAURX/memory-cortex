import {
  ExtractionResultSchema,
  assertSpaceContext,
  type AssertFactRequest,
  type ExtractedFact,
  type JsonValue,
  type Provenance,
} from "@memory-cortex/contracts";
import { scrubMetadata, scrubText } from "@memory-cortex/core";

import { cleanClaudeTranscript } from "./transcript.js";
import type {
  SessionMiningDependencies,
  SessionMiningResult,
  SessionSpoolRecord,
  TranscriptBounds,
} from "./types.js";

const DEFAULT_MAX_FACTS = 25;

export type SessionMiningErrorCode =
  "extraction-failed" | "ledger-failed" | "transcript-failed";

/** Stable error with no provider, transcript, model, or ledger detail. */
export class SessionMiningError extends Error {
  constructor(readonly code: SessionMiningErrorCode) {
    super(
      code === "extraction-failed"
        ? "Session extraction failed"
        : code === "ledger-failed"
          ? "Session fact commit failed"
          : "Session transcript processing failed",
    );
    this.name = "SessionMiningError";
    Object.freeze(this);
  }
}

function transcriptSummary(
  transcript: Awaited<ReturnType<typeof cleanClaudeTranscript>>,
): Omit<typeof transcript, "turns"> {
  return {
    userTurns: transcript.userTurns,
    characters: transcript.characters,
    totalLines: transcript.totalLines,
    parseErrors: transcript.parseErrors,
    quarantinedTurns: transcript.quarantinedTurns,
    truncated: transcript.truncated,
  };
}

function extractionText(
  turns: Awaited<ReturnType<typeof cleanClaudeTranscript>>["turns"],
): string {
  return turns
    .map(
      (turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`,
    )
    .join("\n\n");
}

function scrubIdentifier(value: string): string | null {
  const result = scrubText(value, "source-id");
  return result.findings.length === 0 && !result.quarantined
    ? result.text
    : null;
}

function scrubFact(candidate: ExtractedFact): AssertFactRequest | null {
  const entityId = scrubIdentifier(candidate.fact.entityId);
  const path = scrubIdentifier(candidate.fact.path);
  const attribute = scrubIdentifier(candidate.fact.attribute);
  if (entityId === null || path === null || attribute === null) return null;
  const wrapped = scrubMetadata({ value: candidate.fact.value.value });
  if (wrapped.quarantined || wrapped.metadata["value"] === undefined) {
    return null;
  }
  return {
    entityId,
    path,
    attribute,
    value: {
      type: candidate.fact.value.type,
      value: wrapped.metadata["value"] as JsonValue,
    },
    confidence: candidate.confidence,
    ...(candidate.fact.validAt === undefined
      ? {}
      : { validAt: candidate.fact.validAt }),
  };
}

export class SessionMiningService {
  readonly #dependencies: SessionMiningDependencies;
  readonly #maxFacts: number;
  readonly #bounds: Partial<TranscriptBounds>;

  constructor(dependencies: SessionMiningDependencies) {
    assertSpaceContext(dependencies.space);
    if (
      dependencies.space.authority !== "session-miner" ||
      !dependencies.space.capabilities.has("memory:read") ||
      !dependencies.space.capabilities.has("memory:write") ||
      !dependencies.ledger.isBoundTo(dependencies.space)
    ) {
      throw new TypeError(
        "Session mining requires a same-space session-miner ledger binding",
      );
    }
    this.#dependencies = dependencies;
    this.#maxFacts = dependencies.maxFacts ?? DEFAULT_MAX_FACTS;
    if (
      !Number.isSafeInteger(this.#maxFacts) ||
      this.#maxFacts <= 0 ||
      this.#maxFacts > 100
    ) {
      throw new RangeError("maxFacts must be between 1 and 100");
    }
    this.#bounds = dependencies.transcriptBounds ?? {};
  }

  async mine(
    record: SessionSpoolRecord,
    lines: AsyncIterable<string>,
  ): Promise<SessionMiningResult> {
    let transcript: Awaited<ReturnType<typeof cleanClaudeTranscript>>;
    try {
      transcript = await cleanClaudeTranscript(lines, this.#bounds);
    } catch {
      throw new SessionMiningError("transcript-failed");
    }
    const text = extractionText(transcript.turns);
    if (transcript.userTurns === 0 || text.length === 0) {
      return {
        extracted: 0,
        accepted: 0,
        refusedEvidence: 0,
        refusedSecret: 0,
        ledgerRejected: 0,
        transcript: transcriptSummary(transcript),
      };
    }
    let extraction;
    try {
      extraction = ExtractionResultSchema.parse(
        await this.#dependencies.extractor.extract({
          sourceId: record.spoolId,
          sourceKind: "session",
          text,
          observedAt: record.observedAt,
          maxFacts: this.#maxFacts,
        }),
      );
    } catch {
      throw new SessionMiningError("extraction-failed");
    }
    let accepted = 0;
    let refusedEvidence = 0;
    let refusedSecret = 0;
    let ledgerRejected = 0;
    const provenance: Provenance = {
      kind: "session",
      sourceId: record.spoolId,
      observedAt: record.observedAt,
    };
    for (const candidate of extraction.facts.slice(0, this.#maxFacts)) {
      if (!text.includes(candidate.evidence)) {
        refusedEvidence += 1;
        continue;
      }
      const fact = scrubFact(candidate);
      if (fact === null) {
        refusedSecret += 1;
        continue;
      }
      let outcome;
      try {
        outcome = await this.#dependencies.ledger.assertFact(fact, provenance);
      } catch {
        throw new SessionMiningError("ledger-failed");
      }
      if (outcome.status === "applied" || outcome.status === "duplicate") {
        accepted += 1;
      } else {
        ledgerRejected += 1;
      }
    }
    return {
      extracted: extraction.facts.length,
      accepted,
      refusedEvidence,
      refusedSecret,
      ledgerRejected,
      transcript: transcriptSummary(transcript),
    };
  }
}
