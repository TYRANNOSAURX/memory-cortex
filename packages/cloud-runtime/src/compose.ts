import {
  CloudflareDurableSingleWriter,
  CloudflareVectorStore,
  D1ContextAttestationPersistence,
  D1LedgerStore,
  D1LexicalStore,
  DurableContextAttestationIssuer,
  R2ObjectStore,
  WorkersAiEmbedder,
  WorkersAiFactExtractor,
  createCloudflareD1LedgerTransactionRunner,
  systemAttestationClock,
  webCryptoAttestationRandom,
  type D1DatabaseLike,
  type DurableObjectNamespaceLike,
  type DurableWriterStubLike,
  type R2BucketLike,
  type VectorizeIndexLike,
  type WorkersAiLike,
} from "@memory-cortex/adapters-cloudflare";
import {
  createSpaceContext,
  type Embedder,
  type FactExtractor,
  type SingleWriter,
  type SpaceContext,
  type VectorStore,
} from "@memory-cortex/contracts";
import {
  HealthService,
  LedgerApplicationService,
  MemoryQueryService,
  SearchIndexStatusService,
  SearchService,
} from "@memory-cortex/core";
import { McpProtocolEngine, McpToolHost } from "@memory-cortex/mcp";
import {
  ProjectionReconciler,
  ProjectingSingleWriter,
} from "@memory-cortex/runtime-common";

export {
  ProjectionReconciler,
  ProjectingSingleWriter,
  sourceProjectionDocumentId,
} from "@memory-cortex/runtime-common";

import {
  CloudflareSpaceBudgetClient,
  type BudgetDurableNamespaceLike,
} from "./budget.js";
import {
  SystemClock,
  WebCryptoHasher,
  WebCryptoIdGenerator,
} from "./platform.js";
import {
  ExactOnlyEmbedder,
  ExactOnlyVectorStore,
  parseRuntimeProfile,
  type RuntimeProfile,
} from "./profile.js";
import {
  CloudRuntimeHealthProvider,
  D1RuntimeQueryProvider,
} from "./providers.js";

export interface CloudRuntimeCompositionEnvironment {
  readonly DB: D1DatabaseLike;
  readonly VECTOR?: VectorizeIndexLike;
  readonly BACKUPS: R2BucketLike;
  readonly AI?: WorkersAiLike;
  readonly SPACE_WRITER: DurableObjectNamespaceLike<DurableWriterStubLike>;
  readonly SPACE_BUDGET: BudgetDurableNamespaceLike;
  readonly EMBEDDING_MODEL?: string;
  readonly EMBEDDING_DIMENSIONS?: string;
  readonly VECTOR_GENERATION?: string;
  readonly EXTRACTION_MODEL?: string;
  readonly RUNTIME_PROFILE: string;
}

export interface ComposedSpaceRuntime {
  readonly engine: McpProtocolEngine;
  readonly ledger: LedgerApplicationService;
  readonly writer: SingleWriter;
  readonly extractor: FactExtractor | null;
  readonly objectStore: R2ObjectStore;
  readonly profile: RuntimeProfile;
  readonly projectionReconciler: ProjectionReconciler;
  readonly projections: D1RuntimeQueryProvider;
  readonly search: SearchService;
}

export function composeSpaceRuntime(
  env: CloudRuntimeCompositionEnvironment,
  space: SpaceContext,
  options: {
    readonly restoredProtocolVersion?: string;
    readonly restoredLifecycle?: "awaiting-initialized" | "ready";
  } = {},
): ComposedSpaceRuntime {
  const hasher = new WebCryptoHasher();
  const clock = new SystemClock();
  const ids = new WebCryptoIdGenerator();
  const profile = parseRuntimeProfile(env.RUNTIME_PROFILE);
  const semantic = profile !== "exact-only";
  const dimensions = semantic
    ? boundedInteger(env.EMBEDDING_DIMENSIONS, 1, 1_536)
    : 0;
  const generation = semantic
    ? boundedInteger(env.VECTOR_GENERATION, 0, 1_000_000)
    : 0;
  const transactionRunner = createCloudflareD1LedgerTransactionRunner(hasher);
  const ledgerStore = new D1LedgerStore(env.DB, transactionRunner, []);
  const attestationPersistence = new D1ContextAttestationPersistence(env.DB);
  const durableWriter = new CloudflareDurableSingleWriter(
    env.SPACE_WRITER,
    new DurableContextAttestationIssuer(
      attestationPersistence,
      systemAttestationClock(),
      webCryptoAttestationRandom(),
    ),
  );
  const budgets = new CloudflareSpaceBudgetClient(env.SPACE_BUDGET);
  const lexical = new D1LexicalStore(env.DB);
  const vector: VectorStore = semantic
    ? new CloudflareVectorStore(requireVector(env.VECTOR), {
        model: requiredModel(env.EMBEDDING_MODEL),
        dimensions,
        generation,
        metadataFilterMap: {
          authority: "authority",
          sourceKind: "source_kind",
          entityId: "entity_id",
        },
      })
    : new ExactOnlyVectorStore();
  const embedder: Embedder = semantic
    ? new BudgetedEmbedder(
        space,
        budgets,
        new WorkersAiEmbedder(requireAi(env.AI), {
          model: requiredModel(env.EMBEDDING_MODEL),
          expectedDimensions: dimensions,
        }),
      )
    : new ExactOnlyEmbedder();
  const projections = new D1RuntimeQueryProvider(env.DB);
  const projectionReconciler = new ProjectionReconciler({
    space,
    ledger: ledgerStore,
    projections,
    lexical,
    vector,
    embedder,
    semantic,
    model: env.EMBEDDING_MODEL ?? "exact-only",
    generation,
    ids,
  });
  const writer = new ProjectingSingleWriter({
    space,
    base: durableWriter,
    budgets,
    projections,
    generation,
    reconciler: projectionReconciler,
  });
  const ledger = new LedgerApplicationService({
    space,
    ledger: ledgerStore,
    writer,
    clock,
    ids,
    hasher,
  });
  const objectStore = new R2ObjectStore(env.BACKUPS);
  const healthProvider = new CloudRuntimeHealthProvider(env.DB, objectStore, {
    ...(semantic ? { vector, embedder } : {}),
  });
  const search = new SearchService({
    lexicalStore: lexical,
    vectorStore: vector,
    embedder,
    documents: projections,
  });
  const host = new McpToolHost({
    space,
    hasher,
    ledger,
    memoryQueries: new MemoryQueryService(space, projections),
    search,
    health: new HealthService(space, healthProvider),
    indexStatus: new SearchIndexStatusService(space, healthProvider),
  });
  return Object.freeze({
    engine: new McpProtocolEngine(host, {
      ...(options.restoredProtocolVersion === undefined
        ? {}
        : { restoredProtocolVersion: options.restoredProtocolVersion }),
      ...(options.restoredLifecycle === undefined
        ? {}
        : { restoredLifecycle: options.restoredLifecycle }),
    }),
    ledger,
    writer,
    extractor:
      profile === "cloud-native"
        ? new WorkersAiFactExtractor(requireAi(env.AI), {
            model: requiredModel(env.EXTRACTION_MODEL),
          })
        : null,
    objectStore,
    profile,
    projectionReconciler,
    projections,
    search,
  });
}

class BudgetedEmbedder implements Embedder {
  constructor(
    private readonly space: SpaceContext,
    private readonly budgets: CloudflareSpaceBudgetClient,
    private readonly base: Embedder,
  ) {}

  identity(): ReturnType<Embedder["identity"]> {
    return this.base.identity();
  }

  async embed(texts: readonly string[]): Promise<readonly Float32Array[]> {
    if (texts.length > 0)
      await this.budgets.consume(this.space, "embedding", texts.length);
    return this.base.embed(texts);
  }
}

export async function reconcileDueProjections(
  env: CloudRuntimeCompositionEnvironment,
  options: {
    readonly now?: number;
    readonly maxSeed?: number;
    readonly maxSpaces?: number;
    readonly maxPerSpace?: number;
  } = {},
): Promise<{ readonly seeded: number; readonly completed: number }> {
  const now = options.now ?? Date.now();
  const maxSeed = options.maxSeed ?? 250;
  const maxSpaces = options.maxSpaces ?? 20;
  const maxPerSpace = options.maxPerSpace ?? 25;
  const profile = parseRuntimeProfile(env.RUNTIME_PROFILE);
  const generation =
    profile === "exact-only"
      ? 0
      : boundedInteger(env.VECTOR_GENERATION, 0, 1_000_000);
  const projections = new D1RuntimeQueryProvider(env.DB);
  const seeded = await projections.seedMissingProjections(
    generation,
    now,
    maxSeed,
  );
  const spaces = await projections.listDueProjectionSpaces(now, maxSpaces);
  let completed = 0;
  for (const spaceId of spaces) {
    const space = createSpaceContext({
      spaceId,
      principalId: "projection-reconciler",
      authority: "admin",
      capabilities: [],
    });
    completed += await composeSpaceRuntime(env, space)
      .projectionReconciler.reconcileSpace(maxPerSpace)
      .catch(() => 0);
  }
  return Object.freeze({ seeded, completed });
}

function requireAi(value: WorkersAiLike | undefined): WorkersAiLike {
  if (value === undefined)
    throw new TypeError("Workers AI binding is required");
  return value;
}

function requireVector(
  value: VectorizeIndexLike | undefined,
): VectorizeIndexLike {
  if (value === undefined) throw new TypeError("Vectorize binding is required");
  return value;
}

function requiredModel(value: string | undefined): string {
  if (value === undefined || !value.trim())
    throw new TypeError("Model configuration is invalid");
  return value;
}

function boundedInteger(
  value: string | undefined,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || !/^(0|[1-9]\d*)$/.test(value))
    throw new TypeError("Numeric configuration is invalid");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum)
    throw new TypeError("Numeric configuration is invalid");
  return parsed;
}
