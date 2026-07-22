import {
  ExtractionInputSchema,
  ExtractionResultSchema,
  type SpaceContext,
} from "@memory-cortex/contracts";
import {
  ExtractionIngestError,
  ExtractionIngestService,
  MAX_EXTRACTION_FACTS,
  prepareExtractionIngestRequest,
  type ExtractionIngestRequest,
  type ExtractionIngestResult,
} from "@memory-cortex/runtime-common";

import {
  composeSpaceRuntime,
  type CloudRuntimeCompositionEnvironment,
  type ComposedSpaceRuntime,
} from "./compose.js";
import { WebCryptoHasher } from "./platform.js";
import { parseRuntimeProfile } from "./profile.js";

export class ExtractionSubmissionError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 503,
    readonly code:
      | "extraction-input-invalid"
      | "extraction-profile-disabled"
      | "extraction-provider-unavailable"
      | "session-miner-required",
  ) {
    super("Extraction submission was rejected");
    this.name = "ExtractionSubmissionError";
  }
}

export type ExtractionSubmissionResult = ExtractionIngestResult;

export async function executeExtractionSubmission(
  environment: CloudRuntimeCompositionEnvironment,
  space: SpaceContext,
  raw: unknown,
  options: {
    readonly compose?: (
      environment: CloudRuntimeCompositionEnvironment,
      space: SpaceContext,
    ) => ComposedSpaceRuntime;
  } = {},
): Promise<ExtractionSubmissionResult> {
  if (
    space.authority !== "session-miner" ||
    !space.capabilities.has("memory:write")
  ) {
    throw new ExtractionSubmissionError(403, "session-miner-required");
  }
  const profile = parseRuntimeProfile(environment.RUNTIME_PROFILE);
  if (profile === "exact-only")
    throw new ExtractionSubmissionError(409, "extraction-profile-disabled");
  const request = parseSubmission(raw, profile);
  let prepared;
  try {
    prepared = prepareExtractionIngestRequest(request);
  } catch (error) {
    throw mapIngestError(error);
  }
  const runtime = (options.compose ?? composeSpaceRuntime)(environment, space);
  const service = new ExtractionIngestService({
    space,
    ledger: runtime.ledger,
    hasher: new WebCryptoHasher(),
    ...(profile === "cloud-native" ? { extractor: runtime.extractor } : {}),
  });
  try {
    return await service.ingestPrepared(prepared);
  } catch (error) {
    throw mapIngestError(error);
  }
}

function parseSubmission(
  raw: unknown,
  profile: "cloud-native" | "codex-hybrid",
): ExtractionIngestRequest {
  try {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      throw new TypeError();
    const record = raw as Readonly<Record<string, unknown>>;
    const expected =
      profile === "cloud-native"
        ? "format,observedAt,sessionId,sourceText,version"
        : "format,observedAt,result,sessionId,sourceText,version";
    if (
      Object.keys(record).sort().join(",") !== expected ||
      record["format"] !== "memory-cortex/local-extraction" ||
      record["version"] !== 1 ||
      typeof record["sessionId"] !== "string" ||
      record["sessionId"].length === 0 ||
      record["sessionId"].length > 1_024 ||
      typeof record["sourceText"] !== "string"
    ) {
      throw new TypeError();
    }
    const input = ExtractionInputSchema.parse({
      sourceId: record["sessionId"],
      sourceKind: "session",
      text: record["sourceText"],
      observedAt: record["observedAt"],
      maxFacts: MAX_EXTRACTION_FACTS,
    });
    return {
      sessionId: input.sourceId,
      observedAt: input.observedAt,
      sourceText: input.text,
      extraction:
        profile === "codex-hybrid"
          ? {
              kind: "submitted",
              result: ExtractionResultSchema.parse(record["result"]),
            }
          : { kind: "provider" },
    };
  } catch {
    throw new ExtractionSubmissionError(400, "extraction-input-invalid");
  }
}

function mapIngestError(error: unknown): ExtractionSubmissionError | never {
  if (!(error instanceof ExtractionIngestError)) throw error;
  switch (error.code) {
    case "extraction-input-invalid":
      return new ExtractionSubmissionError(400, error.code);
    case "extraction-provider-unavailable":
      return new ExtractionSubmissionError(503, error.code);
    case "session-miner-required":
      return new ExtractionSubmissionError(403, error.code);
  }
  throw new TypeError("Extraction ingest error code is invalid");
}
