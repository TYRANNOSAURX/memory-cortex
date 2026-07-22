import type {
  JsonValue,
  MutationReceipt,
  SpaceContext,
  VectorHit,
  VectorIndexState,
  VectorQuery,
  VectorRecord,
  VectorStore,
} from "@memory-cortex/contracts";

import { cloneJson, metadataMatches, scopeKey } from "./shared.js";

export interface InMemoryVectorStoreOptions {
  readonly model: string;
  readonly dimensions: number;
  readonly generation?: number;
}

interface SpaceVectors {
  readonly records: Map<string, VectorRecord>;
  generation: number;
}

export class InMemoryVectorStore implements VectorStore {
  readonly #spaces = new Map<string, SpaceVectors>();
  readonly #model: string;
  readonly #dimensions: number;
  readonly #initialGeneration: number;

  constructor(options: InMemoryVectorStoreOptions) {
    if (options.model.trim().length === 0) throw new Error("model is required");
    if (!Number.isInteger(options.dimensions) || options.dimensions <= 0) {
      throw new Error("dimensions must be a positive integer");
    }
    this.#model = options.model;
    this.#dimensions = options.dimensions;
    this.#initialGeneration = options.generation ?? 0;
  }

  async upsert(
    space: SpaceContext,
    records: readonly VectorRecord[],
  ): Promise<MutationReceipt> {
    const state = this.#state(space);
    for (const record of records) this.#validateRecord(record);
    for (const record of records) {
      state.records.set(record.id, {
        ...record,
        values: [...record.values],
        metadata: cloneJson(record.metadata as JsonValue) as Record<
          string,
          JsonValue
        >,
      });
      state.generation = Math.max(state.generation, record.generation);
    }
    return {
      accepted: records.length,
      generation: state.generation,
      visibility: "immediate",
    };
  }

  async deleteExact(
    space: SpaceContext,
    ids: readonly string[],
  ): Promise<MutationReceipt> {
    const state = this.#state(space);
    let accepted = 0;
    for (const id of new Set(ids)) {
      if (state.records.delete(id)) accepted += 1;
    }
    return {
      accepted,
      generation: state.generation,
      visibility: "immediate",
    };
  }

  async query(
    space: SpaceContext,
    query: VectorQuery,
  ): Promise<readonly VectorHit[]> {
    if (query.model !== this.#model) throw new Error("vector model mismatch");
    if (query.values.length !== this.#dimensions) {
      throw new Error("query vector dimension mismatch");
    }
    const state = this.#state(space);
    return [...state.records.values()]
      .filter(
        (record) =>
          record.model === query.model &&
          record.generation === query.generation &&
          metadataMatches(record.metadata, query.metadata),
      )
      .map((record) => {
        const similarity = cosine(query.values, record.values);
        return {
          id: record.id,
          metric: "cosine" as const,
          distance: 1 - similarity,
          similarity,
          model: record.model,
          generation: record.generation,
          metadata: cloneJson(record.metadata as JsonValue) as Record<
            string,
            JsonValue
          >,
        };
      })
      .sort(
        (left, right) =>
          right.similarity - left.similarity || left.id.localeCompare(right.id),
      )
      .slice(0, query.limit);
  }

  async describe(space: SpaceContext): Promise<VectorIndexState> {
    return {
      model: this.#model,
      dimensions: this.#dimensions,
      metric: "cosine",
      generation: this.#state(space).generation,
      visibility: "immediate",
    };
  }

  #state(space: SpaceContext): SpaceVectors {
    const key = scopeKey(space);
    const existing = this.#spaces.get(key);
    if (existing !== undefined) return existing;
    const created = {
      records: new Map<string, VectorRecord>(),
      generation: this.#initialGeneration,
    };
    this.#spaces.set(key, created);
    return created;
  }

  #validateRecord(record: VectorRecord): void {
    if (record.model !== this.#model) throw new Error("vector model mismatch");
    if (record.values.length !== this.#dimensions) {
      throw new Error("record vector dimension mismatch");
    }
  }
}

function cosine(left: readonly number[], right: readonly number[]): number {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const leftValue = left[index] ?? 0;
    const rightValue = right[index] ?? 0;
    dot += leftValue * rightValue;
    leftNorm += leftValue * leftValue;
    rightNorm += rightValue * rightValue;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return Math.max(-1, Math.min(1, dot / Math.sqrt(leftNorm * rightNorm)));
}
