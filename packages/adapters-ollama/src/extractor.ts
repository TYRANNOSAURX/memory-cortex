import {
  ExtractionInputSchema,
  type ExtractionInput,
  type ExtractionResult,
  type FactExtractor,
} from "@memory-cortex/contracts";

import {
  candidateDataPrompt,
  candidateJsonSchema,
  candidateSystemPrompt,
  parseCandidateResult,
  type CandidateBounds,
} from "@memory-cortex/adapters-model-common";
import { invalidInput, invalidOutput } from "./errors.js";
import {
  boundedInteger,
  createOllamaTransport,
  parseModel,
  type OllamaTransport,
  type OllamaTransportOptions,
} from "./http.js";

const DEFAULT_MAX_FACTS = 25;
const DEFAULT_MAX_INPUT_BYTES = 64 * 1_024;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1_024;
const DEFAULT_MAX_OUTPUT_DEPTH = 12;
const DEFAULT_MAX_OUTPUT_NODES = 4_096;
const DEFAULT_MAX_EVIDENCE_BYTES = 4 * 1_024;
const DEFAULT_MAX_FIELD_BYTES = 1_024;

export interface OllamaFactExtractorOptions extends OllamaTransportOptions {
  readonly model: string;
  readonly maxFacts?: number;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
  readonly maxOutputDepth?: number;
  readonly maxOutputNodes?: number;
  readonly maxEvidenceBytes?: number;
  readonly maxFieldBytes?: number;
}

/** Ollama proposes candidates; provenance and authority are rebuilt from trusted input. */
export class OllamaFactExtractor implements FactExtractor {
  readonly #model: string;
  readonly #maxFacts: number;
  readonly #maxInputBytes: number;
  readonly #bounds: CandidateBounds;
  readonly #transport: OllamaTransport;

  constructor(options: OllamaFactExtractorOptions) {
    this.#model = parseModel(options.model);
    this.#maxFacts = boundedInteger(
      options.maxFacts ?? DEFAULT_MAX_FACTS,
      1,
      100,
    );
    this.#maxInputBytes = boundedInteger(
      options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
      1,
      1_048_576,
    );
    this.#bounds = Object.freeze({
      maxOutputBytes: boundedInteger(
        options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        128,
        1_048_576,
      ),
      maxOutputDepth: boundedInteger(
        options.maxOutputDepth ?? DEFAULT_MAX_OUTPUT_DEPTH,
        2,
        32,
      ),
      maxOutputNodes: boundedInteger(
        options.maxOutputNodes ?? DEFAULT_MAX_OUTPUT_NODES,
        10,
        100_000,
      ),
      maxEvidenceBytes: boundedInteger(
        options.maxEvidenceBytes ?? DEFAULT_MAX_EVIDENCE_BYTES,
        1,
        65_536,
      ),
      maxFieldBytes: boundedInteger(
        options.maxFieldBytes ?? DEFAULT_MAX_FIELD_BYTES,
        1,
        8_192,
      ),
    });
    this.#transport = createOllamaTransport(options);
  }

  identity(): Readonly<{ model: string }> {
    return Object.freeze({ model: this.#model });
  }

  async extract(rawInput: ExtractionInput): Promise<ExtractionResult> {
    const parsed = ExtractionInputSchema.safeParse(rawInput);
    if (
      !parsed.success ||
      Buffer.byteLength(parsed.data.text, "utf8") > this.#maxInputBytes
    ) {
      throw invalidInput("extraction");
    }
    const input = parsed.data;
    const factLimit = Math.min(input.maxFacts, this.#maxFacts);
    if (input.text.trim().length === 0) {
      return parseCandidateResult(
        { facts: [] },
        input,
        factLimit,
        this.#model,
        this.#bounds,
        () => invalidOutput("extraction"),
      );
    }
    const raw = await this.#transport.postJson(
      "/api/generate",
      Object.freeze({
        model: this.#model,
        system: candidateSystemPrompt(factLimit),
        prompt: candidateDataPrompt(input.text),
        format: candidateJsonSchema(factLimit, this.#bounds),
        stream: false,
        options: Object.freeze({ temperature: 0 }),
      }),
      this.#bounds.maxOutputBytes,
      "extraction",
    );
    const response = providerResponse(raw);
    let candidatePayload: unknown;
    try {
      candidatePayload = JSON.parse(response) as unknown;
    } catch {
      throw invalidOutput("extraction");
    }
    return parseCandidateResult(
      candidatePayload,
      input,
      factLimit,
      this.#model,
      this.#bounds,
      () => invalidOutput("extraction"),
    );
  }
}

function providerResponse(raw: unknown): string {
  if (
    raw === null ||
    typeof raw !== "object" ||
    typeof (raw as { readonly response?: unknown }).response !== "string"
  ) {
    throw invalidOutput("extraction");
  }
  return (raw as { readonly response: string }).response;
}
