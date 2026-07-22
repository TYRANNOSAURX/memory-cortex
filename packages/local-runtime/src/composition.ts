import { isAbsolute } from "node:path";

import {
  LocalLedgerStore,
  LocalLexicalStore,
  LocalObjectStore,
  LocalRuntimeHealthProvider,
  LocalRuntimeQueryProvider,
  LocalSingleWriter,
} from "@memory-cortex/adapters-local";
import {
  VectorIndexStateSchema,
  assertSpaceContext,
  type Embedder,
  type FactExtractor,
  type SingleWriter,
  type SpaceContext,
  type VectorStore,
} from "@memory-cortex/contracts";
import {
  HealthService,
  LedgerApplicationService,
  MemoryInspectionService,
  MemoryQueryService,
  SearchIndexStatusService,
  SearchService,
} from "@memory-cortex/core";
import { localReconciliationRequired } from "@memory-cortex/local-backup";
import {
  McpProtocolEngine,
  McpToolHost,
  runStdioTransport,
  type StdioTransportOptions,
} from "@memory-cortex/mcp/local";
import {
  ProjectionReconciler,
  ProjectingSingleWriter,
  type MutationBudget,
  type ProjectionVectorRecovery,
} from "@memory-cortex/runtime-common";

import {
  LocalProcessAuthProvider,
  LocalProcessInvocationFactory,
} from "./auth.js";
import { LocalClock, LocalHasher, LocalIdGenerator } from "./platform.js";
import {
  LocalExactOnlyEmbedder,
  LocalExactOnlyVectorStore,
  LOCAL_RUNTIME_PROFILES,
  type LocalRuntimeOptions,
  type LocalRuntimeProfile,
} from "./profile.js";

export type LocalStdioOptions = Omit<StdioTransportOptions, "createInvocation">;

export interface ComposedLocalRuntime {
  readonly root: string;
  readonly profile: LocalRuntimeProfile;
  readonly semantic: boolean;
  readonly projectionGeneration: number;
  readonly space: SpaceContext;
  readonly auth: LocalProcessAuthProvider;
  readonly engine: McpProtocolEngine;
  readonly ledger: LedgerApplicationService;
  readonly inspection: MemoryInspectionService;
  readonly memoryQueries: MemoryQueryService;
  readonly health: HealthService;
  readonly writer: SingleWriter;
  readonly extractor: FactExtractor | null;
  readonly objectStore: LocalObjectStore;
  readonly projectionReconciler: ProjectionReconciler;
  readonly projections: LocalRuntimeQueryProvider;
  readonly search: Pick<SearchService, "search" | "open" | "similar">;
  readonly indexStatus: SearchIndexStatusService;
  readonly vectorRecovery: ProjectionVectorRecovery | null;
  reconciliationRequired(): Promise<boolean>;
  runStdio(options: LocalStdioOptions): Promise<void>;
  close(): Promise<void>;
}

export async function composeLocalRuntime(
  options: LocalRuntimeOptions,
): Promise<ComposedLocalRuntime> {
  if (!isAbsolute(options.root))
    throw new TypeError("Local runtime root must be absolute");
  if (!(LOCAL_RUNTIME_PROFILES as readonly string[]).includes(options.profile))
    throw new TypeError("Local runtime profile is invalid");

  const auth = new LocalProcessAuthProvider(options.identity);
  const principal = await auth.authenticate({ kind: "local-process" });
  const space = await auth.resolveSpace(principal);
  assertSpaceContext(space);

  const clock = new LocalClock();
  const ids = new LocalIdGenerator();
  const hasher = new LocalHasher();
  const semantic = options.profile !== "exact-only";
  const reconciliationRequired = () =>
    localReconciliationRequired(options.root);
  let embedder: Embedder;
  let vector: VectorStore;
  let extractor: FactExtractor | null;
  let model: string;
  let generation: number;
  if (options.profile === "exact-only") {
    embedder = new LocalExactOnlyEmbedder();
    vector = new LocalExactOnlyVectorStore();
    extractor = null;
    model = "exact-only";
    generation = 0;
  } else {
    embedder = options.embedder;
    vector = options.vectorStore;
    extractor = options.factExtractor ?? null;
    try {
      const [identity, rawState] = await Promise.all([
        embedder.identity(),
        vector.describe(space),
      ]);
      const state = VectorIndexStateSchema.parse(rawState);
      if (
        !identity.model.trim() ||
        !Number.isSafeInteger(identity.dimensions) ||
        identity.dimensions < 1 ||
        identity.metric !== "cosine" ||
        identity.model !== state.model ||
        identity.dimensions !== state.dimensions ||
        identity.metric !== state.metric
      ) {
        throw new TypeError();
      }
      model = identity.model;
      generation = state.generation;
    } catch {
      auth.close();
      throw new TypeError("Local semantic provider identity is incompatible");
    }
  }

  const ledgerStore = new LocalLedgerStore({ root: options.root });
  let lexical: LocalLexicalStore | null = null;
  let objects: LocalObjectStore | null = null;
  let projections: LocalRuntimeQueryProvider | null = null;
  let healthProvider: LocalRuntimeHealthProvider | null = null;
  try {
    lexical = new LocalLexicalStore({ root: options.root });
    objects = new LocalObjectStore({ root: options.root });
    projections = new LocalRuntimeQueryProvider({
      root: options.root,
      ledger: ledgerStore,
    });
    healthProvider = new LocalRuntimeHealthProvider({
      root: options.root,
      ledger: ledgerStore,
      lexical,
      objects,
      semantic,
      reconciliationRequired,
      ...(semantic ? { vector, embedder } : {}),
    });
    const projectionReconciler = new ProjectionReconciler({
      space,
      ledger: ledgerStore,
      projections,
      lexical,
      vector,
      embedder,
      semantic,
      model,
      generation,
      ids,
    });
    const projectingWriter = new ProjectingSingleWriter({
      space,
      base: new LocalSingleWriter(ledgerStore),
      budgets: new UnlimitedLocalMutationBudget(),
      projections,
      generation,
      reconciler: projectionReconciler,
    });
    const writer = new CloseAwareSingleWriter(
      new ReconciliationGuardedSingleWriter(
        projectingWriter,
        reconciliationRequired,
      ),
    );
    const ledger = new LedgerApplicationService({
      space,
      ledger: ledgerStore,
      writer,
      clock,
      ids,
      hasher,
    });
    const searchService = new SearchService({
      lexicalStore: lexical,
      vectorStore: vector,
      embedder,
      documents: projections,
    });
    const indexStatus = new SearchIndexStatusService(space, healthProvider);
    const inspection = new MemoryInspectionService(space, ledgerStore);
    const memoryQueries = new MemoryQueryService(space, projections);
    const health = new HealthService(space, healthProvider);
    const host = new McpToolHost({
      space,
      hasher,
      ledger,
      memoryQueries,
      search: searchService,
      health,
      indexStatus,
    });
    const engine = new McpProtocolEngine(host);
    return new LocalRuntime({
      root: options.root,
      profile: options.profile,
      semantic,
      projectionGeneration: generation,
      space,
      auth,
      engine,
      ledger,
      inspection,
      memoryQueries,
      health,
      writer,
      extractor,
      objectStore: objects,
      projectionReconciler,
      projections,
      search: new ReconciliationGuardedSearch(
        searchService,
        reconciliationRequired,
      ),
      indexStatus,
      vectorRecovery: semantic ? asProjectionVectorRecovery(vector) : null,
      reconciliationRequired,
      lexical,
      healthProvider,
      ledgerStore,
      invocationFactory: new LocalProcessInvocationFactory(auth, clock, ids),
    });
  } catch (error) {
    auth.close();
    await closeResources([
      () => healthProvider?.close(),
      () => projections?.close(),
      () => objects?.close(),
      () => lexical?.close(),
      () => ledgerStore.close(),
    ]).catch(() => undefined);
    throw error;
  }
}

interface LocalRuntimeDependencies {
  readonly root: string;
  readonly profile: LocalRuntimeProfile;
  readonly semantic: boolean;
  readonly projectionGeneration: number;
  readonly space: SpaceContext;
  readonly auth: LocalProcessAuthProvider;
  readonly engine: McpProtocolEngine;
  readonly ledger: LedgerApplicationService;
  readonly inspection: MemoryInspectionService;
  readonly memoryQueries: MemoryQueryService;
  readonly health: HealthService;
  readonly writer: CloseAwareSingleWriter;
  readonly extractor: FactExtractor | null;
  readonly objectStore: LocalObjectStore;
  readonly projectionReconciler: ProjectionReconciler;
  readonly projections: LocalRuntimeQueryProvider;
  readonly search: Pick<SearchService, "search" | "open" | "similar">;
  readonly indexStatus: SearchIndexStatusService;
  readonly vectorRecovery: ProjectionVectorRecovery | null;
  readonly reconciliationRequired: () => Promise<boolean>;
  readonly lexical: LocalLexicalStore;
  readonly healthProvider: LocalRuntimeHealthProvider;
  readonly ledgerStore: LocalLedgerStore;
  readonly invocationFactory: LocalProcessInvocationFactory;
}

class LocalRuntime implements ComposedLocalRuntime {
  readonly root: string;
  readonly profile: LocalRuntimeProfile;
  readonly semantic: boolean;
  readonly projectionGeneration: number;
  readonly space: SpaceContext;
  readonly auth: LocalProcessAuthProvider;
  readonly engine: McpProtocolEngine;
  readonly ledger: LedgerApplicationService;
  readonly inspection: MemoryInspectionService;
  readonly memoryQueries: MemoryQueryService;
  readonly health: HealthService;
  readonly writer: CloseAwareSingleWriter;
  readonly extractor: FactExtractor | null;
  readonly objectStore: LocalObjectStore;
  readonly projectionReconciler: ProjectionReconciler;
  readonly projections: LocalRuntimeQueryProvider;
  readonly search: Pick<SearchService, "search" | "open" | "similar">;
  readonly indexStatus: SearchIndexStatusService;
  readonly vectorRecovery: ProjectionVectorRecovery | null;
  readonly #lexical: LocalLexicalStore;
  readonly #healthProvider: LocalRuntimeHealthProvider;
  readonly #ledgerStore: LocalLedgerStore;
  readonly #invocationFactory: LocalProcessInvocationFactory;
  readonly #reconciliationRequired: () => Promise<boolean>;
  #state: "open" | "closing" | "closed" = "open";
  #activeStdio = 0;
  #closePromise: Promise<void> | null = null;

  constructor(dependencies: LocalRuntimeDependencies) {
    this.root = dependencies.root;
    this.profile = dependencies.profile;
    this.semantic = dependencies.semantic;
    this.projectionGeneration = dependencies.projectionGeneration;
    this.space = dependencies.space;
    this.auth = dependencies.auth;
    this.engine = dependencies.engine;
    this.ledger = dependencies.ledger;
    this.inspection = dependencies.inspection;
    this.memoryQueries = dependencies.memoryQueries;
    this.health = dependencies.health;
    this.writer = dependencies.writer;
    this.extractor = dependencies.extractor;
    this.objectStore = dependencies.objectStore;
    this.projectionReconciler = dependencies.projectionReconciler;
    this.projections = dependencies.projections;
    this.search = dependencies.search;
    this.indexStatus = dependencies.indexStatus;
    this.vectorRecovery = dependencies.vectorRecovery;
    this.#lexical = dependencies.lexical;
    this.#healthProvider = dependencies.healthProvider;
    this.#ledgerStore = dependencies.ledgerStore;
    this.#invocationFactory = dependencies.invocationFactory;
    this.#reconciliationRequired = dependencies.reconciliationRequired;
  }

  async runStdio(options: LocalStdioOptions): Promise<void> {
    this.#assertOpen();
    if (await this.#reconciliationRequired()) {
      throw reconciliationRequiredError();
    }
    this.#activeStdio += 1;
    try {
      await runStdioTransport(this.engine, {
        ...options,
        createInvocation: () => this.#invocationFactory.create(),
      });
    } finally {
      this.#activeStdio -= 1;
    }
  }

  async reconciliationRequired(): Promise<boolean> {
    this.#assertOpen();
    return this.#reconciliationRequired();
  }

  async close(): Promise<void> {
    if (this.#state === "closed") return;
    if (this.#state === "closing") {
      if (this.#closePromise !== null) await this.#closePromise;
      return;
    }
    if (this.#activeStdio > 0)
      throw new Error("Cannot close local runtime with active stdio");
    this.#state = "closing";
    this.auth.close();
    this.#closePromise = (async () => {
      await this.writer.close();
      await closeResources([
        () => this.#healthProvider.close(),
        () => this.projections.close(),
        () => this.objectStore.close(),
        () => this.#lexical.close(),
        () => this.#ledgerStore.close(),
      ]);
    })();
    try {
      await this.#closePromise;
    } finally {
      this.#state = "closed";
    }
  }

  #assertOpen(): void {
    if (this.#state !== "open") throw new Error("Local runtime is closed");
    this.auth.assertOpen();
  }
}

class ReconciliationGuardedSingleWriter implements SingleWriter {
  constructor(
    private readonly base: SingleWriter,
    private readonly reconciliationRequired: () => Promise<boolean>,
  ) {}

  async submit(
    space: SpaceContext,
    envelope: Parameters<SingleWriter["submit"]>[1],
  ) {
    if (await this.reconciliationRequired()) {
      throw reconciliationRequiredError();
    }
    return this.base.submit(space, envelope);
  }
}

class ReconciliationGuardedSearch implements Pick<
  SearchService,
  "search" | "open" | "similar"
> {
  constructor(
    private readonly base: SearchService,
    private readonly reconciliationRequired: () => Promise<boolean>,
  ) {}

  async search(...args: Parameters<SearchService["search"]>) {
    await this.#assertAvailable();
    return this.base.search(...args);
  }

  async open(...args: Parameters<SearchService["open"]>) {
    await this.#assertAvailable();
    return this.base.open(...args);
  }

  async similar(...args: Parameters<SearchService["similar"]>) {
    await this.#assertAvailable();
    return this.base.similar(...args);
  }

  async #assertAvailable(): Promise<void> {
    if (await this.reconciliationRequired()) {
      throw reconciliationRequiredError();
    }
  }
}

function reconciliationRequiredError(): Error {
  return new Error(
    "Local projection reconciliation must complete before runtime use",
  );
}

function asProjectionVectorRecovery(
  vector: VectorStore,
): ProjectionVectorRecovery | null {
  const candidate = vector as Partial<ProjectionVectorRecovery>;
  return typeof candidate.resetProjectionSpace === "function" &&
    typeof candidate.projectionCoverage === "function"
    ? (vector as VectorStore & ProjectionVectorRecovery)
    : null;
}

class CloseAwareSingleWriter implements SingleWriter {
  readonly #active = new Set<Promise<unknown>>();
  #accepting = true;

  constructor(private readonly base: SingleWriter) {}

  async submit(
    space: SpaceContext,
    envelope: Parameters<SingleWriter["submit"]>[1],
  ) {
    if (!this.#accepting) throw new Error("Local runtime is closing");
    const operation = this.base.submit(space, envelope);
    this.#active.add(operation);
    try {
      return await operation;
    } finally {
      this.#active.delete(operation);
    }
  }

  async close(): Promise<void> {
    this.#accepting = false;
    await Promise.allSettled([...this.#active]);
  }
}

class UnlimitedLocalMutationBudget implements MutationBudget {
  async consume(
    space: SpaceContext,
    kind: "mutation",
    amount = 1,
  ): Promise<void> {
    assertSpaceContext(space);
    if (kind !== "mutation" || !Number.isSafeInteger(amount) || amount < 1)
      throw new TypeError("Mutation budget request is invalid");
  }
}

async function closeResources(
  closers: readonly (() => unknown | Promise<unknown>)[],
): Promise<void> {
  const failures: unknown[] = [];
  for (const close of closers) {
    try {
      await close();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new Error("Local runtime close failed");
}
