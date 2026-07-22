import type { Embedder } from "@memory-cortex/contracts";

import { invalidInput, invalidOutput } from "./errors.js";
import {
  DEFAULT_MAX_REQUEST_BYTES,
  boundedInteger,
  createOpenAiCompatibleTransport,
  parseModel,
  type OpenAiCompatibleTransport,
  type OpenAiCompatibleTransportOptions,
} from "./http.js";

const DEFAULT_MAX_BATCH = 256;
const DEFAULT_MAX_TEXT_BYTES = 256 * 1_024;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1_024 * 1_024;

export interface OpenAiCompatibleEmbedderOptions extends OpenAiCompatibleTransportOptions {
  readonly model: string;
  readonly expectedDimensions?: number;
  readonly maxBatch?: number;
  readonly maxTextBytes?: number;
  readonly maxResponseBytes?: number;
}

export class OpenAiCompatibleEmbedder implements Embedder {
  readonly #model: string;
  readonly #expectedDimensions: number | undefined;
  readonly #maxBatch: number;
  readonly #maxTextBytes: number;
  readonly #maxRequestBytes: number;
  readonly #maxResponseBytes: number;
  readonly #transport: OpenAiCompatibleTransport;
  #identityPromise:
    | Promise<{
        readonly model: string;
        readonly dimensions: number;
        readonly metric: "cosine";
      }>
    | undefined;

  constructor(options: OpenAiCompatibleEmbedderOptions) {
    this.#model = parseModel(options.model);
    this.#expectedDimensions =
      options.expectedDimensions === undefined
        ? undefined
        : boundedInteger(options.expectedDimensions, 1, 65_536);
    this.#maxBatch = boundedInteger(
      options.maxBatch ?? DEFAULT_MAX_BATCH,
      1,
      4_096,
    );
    this.#maxTextBytes = boundedInteger(
      options.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES,
      1,
      16 * 1_024 * 1_024,
    );
    this.#maxRequestBytes = boundedInteger(
      options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
      128,
      64 * 1_024 * 1_024,
    );
    this.#maxResponseBytes = boundedInteger(
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      128,
      256 * 1_024 * 1_024,
    );
    this.#transport = createOpenAiCompatibleTransport(options);
  }

  identity(): Promise<{
    readonly model: string;
    readonly dimensions: number;
    readonly metric: "cosine";
  }> {
    this.#identityPromise ??= this.#probeIdentity();
    return this.#identityPromise;
  }

  async embed(texts: readonly string[]): Promise<readonly Float32Array[]> {
    if (texts.length === 0) return [];
    if (
      texts.length > this.#maxBatch ||
      !validTextBatch(texts, this.#maxTextBytes, this.#maxRequestBytes)
    ) {
      throw invalidInput("embedding");
    }
    const rows = await this.#run(texts);
    const dimensions = rows[0]?.length ?? 0;
    if (dimensions < 1 || rows.some((row) => row.length !== dimensions)) {
      throw invalidOutput("embedding");
    }
    const identity = await this.identity();
    if (dimensions !== identity.dimensions) throw invalidOutput("embedding");
    return rows;
  }

  async #probeIdentity(): Promise<{
    readonly model: string;
    readonly dimensions: number;
    readonly metric: "cosine";
  }> {
    const vectors = await this.#run([
      "memory cortex embedding dimension probe",
    ]);
    const dimensions = vectors[0]?.length ?? 0;
    if (
      dimensions < 1 ||
      (this.#expectedDimensions !== undefined &&
        dimensions !== this.#expectedDimensions)
    ) {
      throw invalidOutput("embedding");
    }
    return Object.freeze({
      model: this.#model,
      dimensions,
      metric: "cosine" as const,
    });
  }

  async #run(texts: readonly string[]): Promise<readonly Float32Array[]> {
    const raw = await this.#transport.postJson(
      "embeddings",
      Object.freeze({ model: this.#model, input: [...texts] }),
      this.#maxResponseBytes,
      "embedding",
    );
    if (raw === null || typeof raw !== "object") {
      throw invalidOutput("embedding");
    }
    const data = (raw as { readonly data?: unknown }).data;
    if (!Array.isArray(data) || data.length !== texts.length) {
      throw invalidOutput("embedding");
    }
    const ordered: (Float32Array | undefined)[] = Array.from({
      length: texts.length,
    });
    for (const item of data) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        throw invalidOutput("embedding");
      }
      const index = (item as { readonly index?: unknown }).index;
      const embedding = (item as { readonly embedding?: unknown }).embedding;
      if (
        !Number.isSafeInteger(index) ||
        (index as number) < 0 ||
        (index as number) >= texts.length ||
        ordered[index as number] !== undefined ||
        !Array.isArray(embedding) ||
        embedding.length === 0 ||
        embedding.some(
          (value) => typeof value !== "number" || !Number.isFinite(value),
        )
      ) {
        throw invalidOutput("embedding");
      }
      ordered[index as number] = finiteFloat32(
        embedding as number[],
        "embedding",
      );
    }
    if (ordered.some((row) => row === undefined)) {
      throw invalidOutput("embedding");
    }
    return ordered as Float32Array[];
  }
}

function validTextBatch(
  texts: readonly string[],
  maxTextBytes: number,
  maxRequestBytes: number,
): boolean {
  let aggregateBytes = 0;
  for (const text of texts) {
    if (typeof text !== "string" || text.length === 0) return false;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxTextBytes) return false;
    aggregateBytes += bytes;
    if (
      !Number.isSafeInteger(aggregateBytes) ||
      aggregateBytes > maxRequestBytes
    )
      return false;
  }
  return true;
}

function finiteFloat32(
  values: readonly number[],
  operation: "embedding",
): Float32Array {
  const converted = Float32Array.from(values);
  if (converted.some((value) => !Number.isFinite(value))) {
    converted.fill(0);
    throw invalidOutput(operation);
  }
  return converted;
}
