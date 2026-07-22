import type {
  Authority,
  Capability,
  Embedder,
  FactExtractor,
  MutationReceipt,
  SpaceContext,
  VectorHit,
  VectorIndexState,
  VectorQuery,
  VectorRecord,
  VectorStore,
} from "@memory-cortex/contracts";

export const LOCAL_RUNTIME_PROFILES = Object.freeze([
  "exact-only",
  "ollama-local",
  "codex-hybrid",
  "openai-compatible",
] as const);

export type LocalRuntimeProfile = (typeof LOCAL_RUNTIME_PROFILES)[number];

interface LocalRuntimeBaseOptions {
  readonly root: string;
  readonly identity: LocalRuntimeIdentity;
}

export interface LocalRuntimeIdentity {
  readonly spaceId: string;
  readonly principalId: string;
  readonly authority: Authority;
  readonly capabilities: readonly Capability[];
}

export type LocalRuntimeOptions =
  | (LocalRuntimeBaseOptions & {
      readonly profile: "exact-only";
      readonly embedder?: never;
      readonly vectorStore?: never;
      readonly factExtractor?: never;
    })
  | (LocalRuntimeBaseOptions & {
      readonly profile: "ollama-local" | "codex-hybrid" | "openai-compatible";
      /** Injected provider lifecycles remain owned by the caller. */
      readonly embedder: Embedder;
      readonly vectorStore: VectorStore;
      readonly factExtractor?: FactExtractor;
    });

/** Semantic ports that make no provider call and always report unavailable. */
export class LocalExactOnlyVectorStore implements VectorStore {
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

export class LocalExactOnlyEmbedder implements Embedder {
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
