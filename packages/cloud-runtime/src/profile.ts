import {
  type Embedder,
  type MutationReceipt,
  type SpaceContext,
  type VectorHit,
  type VectorIndexState,
  type VectorQuery,
  type VectorRecord,
  type VectorStore,
} from "@memory-cortex/contracts";

export const RUNTIME_PROFILES = Object.freeze([
  "cloud-native",
  "codex-hybrid",
  "exact-only",
] as const);

export type RuntimeProfile = (typeof RUNTIME_PROFILES)[number];

export function parseRuntimeProfile(value: unknown): RuntimeProfile {
  if (
    typeof value !== "string" ||
    !(RUNTIME_PROFILES as readonly string[]).includes(value)
  ) {
    throw new TypeError("Runtime profile is invalid");
  }
  return value as RuntimeProfile;
}

/** Semantic ports that make no provider call and always report unavailable. */
export class ExactOnlyVectorStore implements VectorStore {
  async upsert(
    space: SpaceContext,
    records: readonly VectorRecord[],
  ): Promise<MutationReceipt> {
    void space;
    void records;
    throw unavailable();
  }

  async deleteExact(
    space: SpaceContext,
    ids: readonly string[],
  ): Promise<MutationReceipt> {
    void space;
    void ids;
    throw unavailable();
  }

  async query(
    space: SpaceContext,
    query: VectorQuery,
  ): Promise<readonly VectorHit[]> {
    void space;
    void query;
    throw unavailable();
  }

  async describe(space: SpaceContext): Promise<VectorIndexState> {
    void space;
    throw unavailable();
  }
}

export class ExactOnlyEmbedder implements Embedder {
  async identity(): Promise<{
    readonly model: string;
    readonly dimensions: number;
    readonly metric: "cosine";
  }> {
    throw unavailable();
  }

  async embed(texts: readonly string[]): Promise<readonly Float32Array[]> {
    void texts;
    throw unavailable();
  }
}

function unavailable(): Error {
  return new Error("Semantic search is unavailable in this runtime profile");
}
