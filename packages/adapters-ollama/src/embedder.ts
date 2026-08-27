import type { Embedder } from "@memory-cortex/contracts";
import { availableParallelism } from "node:os";

import { invalidInput, invalidOutput } from "./errors.js";
import {
  DEFAULT_MAX_REQUEST_BYTES,
  boundedInteger,
  createOllamaTransport,
  parseModel,
  type OllamaTransport,
  type OllamaTransportOptions,
} from "./http.js";

const DEFAULT_MAX_BATCH = 256;
const DEFAULT_MAX_TEXT_BYTES = 256 * 1_024;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1_024 * 1_024;

export interface OllamaEmbedderOptions extends OllamaTransportOptions {
  readonly model: string;
  readonly expectedDimensions?: number;
  readonly maxBatch?: number;
  readonly maxTextBytes?: number;
  readonly maxResponseBytes?: number;
  readonly numThreads?: number;
}

export interface OllamaEmbedderEnvironment {
  readonly platform: NodeJS.Platform;
  readonly availableParallelism: () => number;
}

const DEFAULT_ENVIRONMENT: OllamaEmbedderEnvironment = Object.freeze({
  platform: process.platform,
  availableParallelism,
});

/** Local `/api/embed` adapter with a loopback fence and fail-closed model identity. */
export class OllamaEmbedder implements Embedder {
  readonly #model: string;
  readonly #expectedDimensions: number | undefined;
  readonly #maxBatch: number;
  readonly #maxTextBytes: number;
  readonly #maxRequestBytes: number;
  readonly #maxResponseBytes: number;
  readonly #transport: OllamaTransport;
  readonly #requestOptions: Readonly<{ num_thread: number }> | undefined;
  #identityPromise:
    | Promise<{
        readonly model: string;
        readonly dimensions: number;
        readonly metric: "cosine";
      }>
    | undefined;

  constructor(
    options: OllamaEmbedderOptions,
    environment: OllamaEmbedderEnvironment = DEFAULT_ENVIRONMENT,
  ) {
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
    this.#transport = createOllamaTransport(options);
    const explicitNumThreads =
      options.numThreads === undefined
        ? undefined
        : boundedInteger(options.numThreads, 1, 256);
    const numThreads =
      explicitNumThreads ??
      (this.#transport.isLoopback && environment.platform === "linux"
        ? boundedInteger(
            Math.min(environment.availableParallelism(), 256),
            1,
            256,
          )
        : undefined);
    this.#requestOptions =
      numThreads === undefined
        ? undefined
        : Object.freeze({ num_thread: numThreads });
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
      "/api/embed",
      Object.freeze({
        model: this.#model,
        input: [...texts],
        truncate: false,
        ...(this.#requestOptions === undefined
          ? {}
          : { options: this.#requestOptions }),
      }),
      this.#maxResponseBytes,
      "embedding",
    );
    if (
      raw === null ||
      typeof raw !== "object" ||
      !Array.isArray((raw as { readonly embeddings?: unknown }).embeddings)
    ) {
      throw invalidOutput("embedding");
    }
    const embeddings = (raw as { readonly embeddings: readonly unknown[] })
      .embeddings;
    if (embeddings.length !== texts.length) throw invalidOutput("embedding");
    return embeddings.map((row) => {
      if (
        !Array.isArray(row) ||
        row.length === 0 ||
        row.some(
          (value) => typeof value !== "number" || !Number.isFinite(value),
        )
      ) {
        throw invalidOutput("embedding");
      }
      return finiteFloat32(row as number[], "embedding");
    });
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
