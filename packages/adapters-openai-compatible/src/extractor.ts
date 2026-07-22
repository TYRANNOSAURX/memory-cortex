import {
  candidateDataPrompt,
  candidateSystemPrompt,
  parseCandidateResult,
  type CandidateBounds,
} from "@memory-cortex/adapters-model-common";
import {
  ExtractionInputSchema,
  type ExtractionInput,
  type ExtractionResult,
  type FactExtractor,
} from "@memory-cortex/contracts";

import { invalidInput, invalidOutput } from "./errors.js";
import {
  boundedInteger,
  createOpenAiCompatibleTransport,
  parseModel,
  type OpenAiCompatibleTransport,
  type OpenAiCompatibleTransportOptions,
} from "./http.js";

const DEFAULT_MAX_FACTS = 25;
const DEFAULT_MAX_INPUT_BYTES = 64 * 1_024;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1_024;
const DEFAULT_MAX_OUTPUT_DEPTH = 12;
const DEFAULT_MAX_OUTPUT_NODES = 4_096;
const DEFAULT_MAX_EVIDENCE_BYTES = 4 * 1_024;
const DEFAULT_MAX_FIELD_BYTES = 1_024;

export interface OpenAiCompatibleFactExtractorOptions extends OpenAiCompatibleTransportOptions {
  readonly model: string;
  readonly maxFacts?: number;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
  readonly maxOutputDepth?: number;
  readonly maxOutputNodes?: number;
  readonly maxEvidenceBytes?: number;
  readonly maxFieldBytes?: number;
}

/** Provider candidates are untrusted; authority and provenance are rebuilt locally. */
export class OpenAiCompatibleFactExtractor implements FactExtractor {
  readonly #model: string;
  readonly #maxFacts: number;
  readonly #maxInputBytes: number;
  readonly #bounds: CandidateBounds;
  readonly #transport: OpenAiCompatibleTransport;

  constructor(options: OpenAiCompatibleFactExtractorOptions) {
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
    this.#transport = createOpenAiCompatibleTransport(options);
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
    if (input.text.trim().length === 0)
      return this.#parse({}, input, factLimit);
    const raw = await this.#transport.postJson(
      "chat/completions",
      Object.freeze({
        model: this.#model,
        temperature: 0,
        messages: Object.freeze([
          Object.freeze({
            role: "system",
            content: candidateSystemPrompt(factLimit),
          }),
          Object.freeze({
            role: "user",
            content: candidateDataPrompt(input.text),
          }),
        ]),
        response_format: Object.freeze({
          // JSON mode is accepted by official OpenAI and by the wider
          // compatible-provider surface. Candidate structure is deliberately
          // enforced by the bounded, strict local parser below: OpenAI's
          // Structured Outputs subset cannot represent our optional validAt
          // plus arbitrary typed JSON value without changing core semantics.
          type: "json_object",
        }),
      }),
      this.#bounds.maxOutputBytes,
      "extraction",
    );
    const content = providerContent(raw);
    let candidates: unknown;
    try {
      candidates = JSON.parse(content) as unknown;
    } catch {
      throw invalidOutput("extraction");
    }
    return this.#parse(candidates, input, factLimit);
  }

  #parse(
    candidates: unknown,
    input: ExtractionInput,
    factLimit: number,
  ): ExtractionResult {
    return parseCandidateResult(
      input.text.trim().length === 0 ? { facts: [] } : candidates,
      input,
      factLimit,
      this.#model,
      this.#bounds,
      () => invalidOutput("extraction"),
    );
  }
}

function providerContent(raw: unknown): string {
  if (raw === null || typeof raw !== "object") {
    throw invalidOutput("extraction");
  }
  const choices = (raw as { readonly choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length !== 1) {
    throw invalidOutput("extraction");
  }
  const choice = choices[0];
  if (choice === null || typeof choice !== "object") {
    throw invalidOutput("extraction");
  }
  const message = (choice as { readonly message?: unknown }).message;
  if (
    message === null ||
    typeof message !== "object" ||
    typeof (message as { readonly content?: unknown }).content !== "string"
  ) {
    throw invalidOutput("extraction");
  }
  return (message as { readonly content: string }).content;
}
