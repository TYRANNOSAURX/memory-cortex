import type { Embedder } from "@memory-cortex/contracts";
import type { WorkersAiLike } from "./cloudflare-types.js";

export interface WorkersAiEmbedderOptions {
  readonly model: string;
  readonly pooling?: "cls" | "mean";
  /** Optional deployment fence. Runtime output is still checked on every call. */
  readonly expectedDimensions?: number;
}

interface EmbeddingResponse {
  readonly shape?: readonly number[];
  readonly data: readonly (readonly number[])[];
  readonly pooling?: string;
}

function parseEmbeddingResponse(
  value: unknown,
  expectedRows: number,
): EmbeddingResponse {
  if (
    typeof value !== "object" ||
    value === null ||
    !("data" in value) ||
    !Array.isArray(value.data)
  ) {
    throw new TypeError("Workers AI returned an invalid embedding response");
  }
  const data: number[][] = [];
  for (const row of value.data) {
    if (
      !Array.isArray(row) ||
      row.some((item) => typeof item !== "number" || !Number.isFinite(item))
    ) {
      throw new TypeError("Workers AI returned a malformed embedding vector");
    }
    data.push(row);
  }
  if (data.length !== expectedRows) {
    throw new TypeError(
      `Workers AI returned ${data.length} vectors for ${expectedRows} inputs`,
    );
  }
  const response = value as {
    readonly shape?: unknown;
    readonly pooling?: unknown;
  };
  return {
    data,
    ...(Array.isArray(response.shape) && response.shape.every(Number.isInteger)
      ? { shape: response.shape as number[] }
      : {}),
    ...(typeof response.pooling === "string"
      ? { pooling: response.pooling }
      : {}),
  };
}

export class WorkersAiEmbedder implements Embedder {
  readonly #binding: WorkersAiLike;
  readonly #options: WorkersAiEmbedderOptions;
  #identityPromise:
    | Promise<{
        readonly model: string;
        readonly dimensions: number;
        readonly metric: "cosine";
      }>
    | undefined;

  constructor(binding: WorkersAiLike, options: WorkersAiEmbedderOptions) {
    if (!options.model.trim())
      throw new TypeError("A Workers AI model identifier is required");
    if (
      options.expectedDimensions !== undefined &&
      (!Number.isInteger(options.expectedDimensions) ||
        options.expectedDimensions < 1)
    ) {
      throw new RangeError(
        "Expected embedding dimensions must be a positive integer",
      );
    }
    this.#binding = binding;
    this.#options = Object.freeze({ pooling: "cls", ...options });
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
    if (texts.some((text) => typeof text !== "string" || text.length === 0)) {
      throw new TypeError("Embedding inputs must be non-empty strings");
    }
    const response = await this.#run(texts);
    const dimensions = response.data[0]?.length ?? 0;
    if (
      dimensions < 1 ||
      response.data.some((row) => row.length !== dimensions)
    ) {
      throw new TypeError(
        "Workers AI returned inconsistent embedding dimensions",
      );
    }
    const identity = await this.identity();
    if (dimensions !== identity.dimensions) {
      throw new Error(
        `Workers AI model dimension drift: expected ${identity.dimensions}, received ${dimensions}`,
      );
    }
    return response.data.map((row) => Float32Array.from(row));
  }

  async #probeIdentity(): Promise<{
    readonly model: string;
    readonly dimensions: number;
    readonly metric: "cosine";
  }> {
    const response = await this.#run([
      "memory cortex embedding dimension probe",
    ]);
    const dimensions = response.data[0]?.length ?? 0;
    if (dimensions < 1)
      throw new TypeError(
        "Workers AI dimension probe returned an empty vector",
      );
    if (
      this.#options.expectedDimensions !== undefined &&
      dimensions !== this.#options.expectedDimensions
    ) {
      throw new Error(
        `Workers AI model dimension mismatch: expected ${this.#options.expectedDimensions}, received ${dimensions}`,
      );
    }
    return Object.freeze({
      model: this.#options.model,
      dimensions,
      metric: "cosine" as const,
    });
  }

  async #run(texts: readonly string[]): Promise<EmbeddingResponse> {
    const raw = await this.#binding.run(this.#options.model, {
      text: [...texts],
      pooling: this.#options.pooling ?? "cls",
    });
    return parseEmbeddingResponse(raw, texts.length);
  }
}
