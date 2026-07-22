import {
  VectorRecordSchema,
  VectorQuerySchema,
  NonEmptyIdSchema,
  assertSpaceContext,
  type JsonValue,
  type MutationReceipt,
  type SpaceContext,
  type VectorHit,
  type VectorIndexState,
  type VectorQuery,
  type VectorRecord,
  type VectorStore,
} from "@memory-cortex/contracts";
import type {
  VectorizeIndexLike,
  VectorizeVectorLike,
} from "./cloudflare-types.js";
import { isJsonValue, sha256Hex, utf8ByteLength } from "./util.js";

const MAX_WORKER_BATCH = 1_000;
const MAX_DIMENSIONS = 1_536;
const MAX_TOP_K_WITH_METADATA = 50;
const MAX_METADATA_BYTES = 10 * 1_024;
const MAX_FILTER_BYTES = 2_048;

type FilterScalar = boolean | number | string;

export interface CloudflareVectorStoreOptions {
  readonly model: string;
  readonly dimensions: number;
  readonly generation: number;
  /** Logical metadata key to pre-created Vectorize metadata-index property. */
  readonly metadataFilterMap?: Readonly<Record<string, string>>;
}

export interface NormalizedVectorizeDescription {
  readonly dimensions: number;
  /** Current async bindings omit metric; provisioning remains authoritative. */
  readonly metric: "cosine" | "euclidean" | "dot-product" | null;
}

export function normalizeVectorizeDescription(
  description: Awaited<ReturnType<VectorizeIndexLike["describe"]>>,
): NormalizedVectorizeDescription {
  const dimensions = description.dimensions ?? description.config?.dimensions;
  const metric = description.metric ?? description.config?.metric ?? null;
  if (!Number.isInteger(dimensions) || (dimensions ?? 0) < 1) {
    throw new TypeError("Vectorize describe response has invalid dimensions");
  }
  if (
    metric !== null &&
    metric !== "cosine" &&
    metric !== "euclidean" &&
    metric !== "dot-product"
  ) {
    throw new TypeError("Vectorize describe response has invalid metric");
  }
  return { dimensions: dimensions as number, metric };
}

interface StoredMetadata extends Record<string, unknown> {
  mc_id: string;
  mc_model: string;
  mc_generation: number;
  mc_user: Readonly<Record<string, JsonValue>>;
}

function assertFilterScalar(
  value: JsonValue,
  logicalKey: string,
): asserts value is FilterScalar {
  if (
    typeof value !== "boolean" &&
    typeof value !== "number" &&
    typeof value !== "string"
  ) {
    throw new TypeError(
      `Vectorize metadata filter '${logicalKey}' must be a scalar`,
    );
  }
  if (typeof value === "string" && utf8ByteLength(value) > 64) {
    throw new RangeError(
      `Vectorize indexed string '${logicalKey}' exceeds the 64-byte indexed-value limit`,
    );
  }
}

function toFilter(
  clauses: readonly Readonly<Record<string, unknown>>[],
): Readonly<Record<string, unknown>> {
  const filter = Object.assign({}, ...clauses) as Readonly<
    Record<string, unknown>
  >;
  if (utf8ByteLength(JSON.stringify(filter)) >= MAX_FILTER_BYTES) {
    throw new RangeError(
      "Vectorize metadata filter exceeds the 2,048-byte limit",
    );
  }
  return filter;
}

export class CloudflareVectorStore implements VectorStore {
  readonly #index: VectorizeIndexLike;
  readonly #options: CloudflareVectorStoreOptions;

  constructor(
    index: VectorizeIndexLike,
    options: CloudflareVectorStoreOptions,
  ) {
    if (!options.model.trim())
      throw new TypeError("A non-empty embedding model is required");
    if (utf8ByteLength(options.model) > 64) {
      throw new RangeError(
        "The configured model identifier exceeds Vectorize's 64-byte indexed-string limit",
      );
    }
    if (
      !Number.isInteger(options.dimensions) ||
      options.dimensions < 1 ||
      options.dimensions > MAX_DIMENSIONS
    ) {
      throw new RangeError(
        `Vectorize dimensions must be between 1 and ${MAX_DIMENSIONS}`,
      );
    }
    if (!Number.isInteger(options.generation) || options.generation < 0) {
      throw new RangeError("Vector generation must be a non-negative integer");
    }
    const physicalFilterKeys = new Set<string>();
    for (const [logical, physical] of Object.entries(
      options.metadataFilterMap ?? {},
    )) {
      if (!logical || !/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(physical)) {
        throw new TypeError(
          "Metadata filter mappings require non-empty logical keys and safe physical keys",
        );
      }
      if (physical.startsWith("mc_"))
        throw new TypeError(
          "Metadata filter properties may not use the mc_ prefix",
        );
      if (physicalFilterKeys.has(physical)) {
        throw new TypeError(
          "Metadata filter physical properties must be unique",
        );
      }
      physicalFilterKeys.add(physical);
    }
    this.#index = index;
    this.#options = Object.freeze({ ...options });
  }

  async upsert(
    space: SpaceContext,
    records: readonly VectorRecord[],
  ): Promise<MutationReceipt> {
    assertSpaceContext(space);
    if (records.length > MAX_WORKER_BATCH) {
      throw new RangeError(
        `Vectorize Worker upserts are limited to ${MAX_WORKER_BATCH} vectors`,
      );
    }
    const namespace = await this.#namespace(space.spaceId);
    const vectors: VectorizeVectorLike[] = [];
    for (const raw of records) {
      const record = VectorRecordSchema.parse(raw);
      this.#assertIdentity(record.model, record.generation);
      if (record.values.length !== this.#options.dimensions) {
        throw new RangeError(
          `Vector '${record.id}' has ${record.values.length} dimensions; expected ${this.#options.dimensions}`,
        );
      }
      const metadata: StoredMetadata = {
        mc_id: record.id,
        mc_model: record.model,
        mc_generation: record.generation,
        mc_user: record.metadata,
      };
      for (const [logicalKey, physicalKey] of Object.entries(
        this.#options.metadataFilterMap ?? {},
      )) {
        const value = record.metadata[logicalKey];
        if (value !== undefined) {
          assertFilterScalar(value, logicalKey);
          metadata[physicalKey] = value;
        }
      }
      if (utf8ByteLength(JSON.stringify(metadata)) > MAX_METADATA_BYTES) {
        throw new RangeError(
          `Vector '${record.id}' metadata exceeds the Vectorize 10 KiB limit`,
        );
      }
      vectors.push({
        id: await this.#physicalId(space.spaceId, record.id),
        namespace,
        values: record.values,
        metadata,
      });
    }
    const result = await this.#index.upsert(vectors);
    return {
      accepted: result.count ?? records.length,
      generation: this.#options.generation,
      visibility: "eventual",
    };
  }

  async deleteExact(
    space: SpaceContext,
    ids: readonly string[],
  ): Promise<MutationReceipt> {
    assertSpaceContext(space);
    const parsedIds = ids.map((id) => NonEmptyIdSchema.parse(id));
    if (parsedIds.length > MAX_WORKER_BATCH) {
      throw new RangeError(
        `Vectorize Worker deletes are limited to ${MAX_WORKER_BATCH} vector IDs`,
      );
    }
    const physicalIds = await Promise.all(
      parsedIds.map((id) => this.#physicalId(space.spaceId, id)),
    );
    const result = await this.#index.deleteByIds(physicalIds);
    return {
      accepted: result.count ?? parsedIds.length,
      generation: this.#options.generation,
      visibility: "eventual",
    };
  }

  async query(
    space: SpaceContext,
    rawQuery: VectorQuery,
  ): Promise<readonly VectorHit[]> {
    assertSpaceContext(space);
    const query = VectorQuerySchema.parse(rawQuery);
    this.#assertIdentity(query.model, query.generation);
    if (query.values.length !== this.#options.dimensions) {
      throw new RangeError(
        `Query has ${query.values.length} dimensions; expected ${this.#options.dimensions}`,
      );
    }
    if (query.limit > MAX_TOP_K_WITH_METADATA) {
      throw new RangeError(
        `Vectorize queries returning metadata are limited to ${MAX_TOP_K_WITH_METADATA} results`,
      );
    }
    const clauses: Readonly<Record<string, unknown>>[] = [
      { mc_model: { $eq: this.#options.model } },
      { mc_generation: { $eq: this.#options.generation } },
    ];
    for (const [logicalKey, value] of Object.entries(query.metadata ?? {})) {
      const physicalKey = this.#options.metadataFilterMap?.[logicalKey];
      if (!physicalKey)
        throw new TypeError(
          `Metadata key '${logicalKey}' has no configured Vectorize metadata index`,
        );
      assertFilterScalar(value, logicalKey);
      clauses.push({ [physicalKey]: { $eq: value } });
    }
    const result = await this.#index.query(query.values, {
      topK: query.limit,
      namespace: await this.#namespace(space.spaceId),
      returnValues: false,
      returnMetadata: "all",
      filter: toFilter(clauses),
    });
    return result.matches.map((match) => {
      const metadata = this.#parseMetadata(match.metadata);
      const similarity = Math.max(-1, Math.min(1, match.score));
      return {
        id: metadata.mc_id,
        metric: "cosine",
        distance: Math.max(0, 1 - similarity),
        similarity,
        model: metadata.mc_model,
        generation: metadata.mc_generation,
        metadata: metadata.mc_user,
      } satisfies VectorHit;
    });
  }

  async describe(space: SpaceContext): Promise<VectorIndexState> {
    assertSpaceContext(space);
    const description = normalizeVectorizeDescription(
      await this.#index.describe(),
    );
    if (
      (description.metric !== null && description.metric !== "cosine") ||
      description.dimensions !== this.#options.dimensions
    ) {
      throw new Error(
        `Vectorize index configuration mismatch: expected cosine/${this.#options.dimensions}`,
      );
    }
    return {
      model: this.#options.model,
      dimensions: description.dimensions,
      metric: "cosine",
      generation: this.#options.generation,
      visibility: "eventual",
    };
  }

  #assertIdentity(model: string, generation: number): void {
    if (
      model !== this.#options.model ||
      generation !== this.#options.generation
    ) {
      throw new TypeError(
        "Embedding model or generation does not match the configured Vectorize index",
      );
    }
  }

  #parseMetadata(
    raw: Readonly<Record<string, unknown>> | undefined,
  ): StoredMetadata {
    if (
      !raw ||
      typeof raw["mc_id"] !== "string" ||
      typeof raw["mc_model"] !== "string" ||
      !Number.isInteger(raw["mc_generation"]) ||
      !isJsonValue(raw["mc_user"]) ||
      typeof raw["mc_user"] !== "object" ||
      raw["mc_user"] === null ||
      Array.isArray(raw["mc_user"])
    ) {
      throw new TypeError(
        "Vectorize returned malformed or incomplete Memory Cortex metadata",
      );
    }
    return raw as StoredMetadata;
  }

  async #namespace(spaceId: string): Promise<string> {
    return `mc-${(await sha256Hex(`space\0${spaceId}`)).slice(0, 60)}`;
  }

  async #physicalId(spaceId: string, logicalId: string): Promise<string> {
    if (!logicalId.trim()) throw new TypeError("Vector ID must be non-empty");
    return sha256Hex(`vector\0${spaceId}\0${logicalId}`);
  }
}
