import {
  HealthReportSchema,
  SearchIndexStatusSchema,
  VectorIndexStateSchema,
  assertSpaceContext,
  type Embedder,
  type HealthComponent,
  type HealthProvider,
  type HealthReport,
  type LedgerStore,
  type LexicalStore,
  type ObjectStore,
  type SearchIndexStatus,
  type SearchIndexStatusProvider,
  type SpaceContext,
  type VectorIndexState,
  type VectorStore,
} from "@memory-cortex/contracts";

import {
  LocalDatabase,
  asRecord,
  requiredNumber,
  type LocalPersistenceOptions,
} from "./database.js";

export interface LocalRuntimeHealthProviderOptions extends LocalPersistenceOptions {
  readonly ledger: LedgerStore;
  readonly lexical: LexicalStore;
  readonly objects: ObjectStore;
  readonly vector?: VectorStore;
  readonly embedder?: Embedder;
  /** Whether semantic search is part of this runtime profile. */
  readonly semantic?: boolean;
  /** True while restored canonical state still requires a full projection rebuild. */
  readonly reconciliationRequired?: () => boolean | Promise<boolean>;
}

/** Evidence-based, exception-sanitized health for the local runtime. */
export class LocalRuntimeHealthProvider
  implements HealthProvider, SearchIndexStatusProvider
{
  readonly #local: LocalDatabase;
  readonly #ledger: LedgerStore;
  readonly #lexical: LexicalStore;
  readonly #objects: ObjectStore;
  readonly #vector: VectorStore | undefined;
  readonly #embedder: Embedder | undefined;
  readonly #semantic: boolean;
  readonly #reconciliationRequired: () => boolean | Promise<boolean>;

  constructor(options: LocalRuntimeHealthProviderOptions) {
    this.#local = new LocalDatabase(options);
    this.#ledger = options.ledger;
    this.#lexical = options.lexical;
    this.#objects = options.objects;
    this.#vector = options.vector;
    this.#embedder = options.embedder;
    this.#semantic =
      options.semantic ??
      (options.vector !== undefined || options.embedder !== undefined);
    this.#reconciliationRequired =
      options.reconciliationRequired ?? (() => false);
  }

  async health(space: SpaceContext): Promise<HealthReport> {
    assertSpaceContext(space);
    const [sqlite, ledger, lexical, objects, reconciliation] =
      await Promise.allSettled([
        // Defer the synchronous probe so an open/integrity failure becomes
        // component evidence instead of rejecting the entire health report.
        Promise.resolve().then(() => this.#checkSqlite()),
        this.#ledger.read(space, { type: "get-chain-head" }),
        this.#lexical.search(space, {
          query: "memorycortexhealthprobe",
          limit: 1,
        }),
        this.#objects.head(space, "health/sentinel"),
        this.#reconciliationRequired(),
      ]);
    const components: HealthComponent[] = [
      component("sqlite", sqlite.status === "fulfilled", "sqlite"),
      component("ledger", ledger.status === "fulfilled", "ledger"),
      component("lexical", lexical.status === "fulfilled", "lexical"),
      component("objects", objects.status === "fulfilled", "objects"),
    ];
    if (reconciliation.status === "rejected" || reconciliation.value === true) {
      components.push({
        name: "projection-reconcile",
        status: "unavailable",
        code: "projection-reconcile-required",
      });
    }
    if (this.#semantic) {
      const [vector, embedder] = await Promise.allSettled([
        this.#describeVector(space),
        this.#readEmbedderIdentity(),
      ]);
      components.push(
        component("vector", vector.status === "fulfilled", "vector"),
        component("embedder", embedder.status === "fulfilled", "embedder"),
      );
      if (
        vector.status === "fulfilled" &&
        embedder.status === "fulfilled" &&
        !identitiesMatch(vector.value, embedder.value)
      ) {
        components.splice(
          components.length - 2,
          2,
          component("vector", false, "vector"),
          component("embedder", false, "embedder"),
        );
      }
    }
    return HealthReportSchema.parse({
      protocolVersion: 1,
      status: components.every(({ status }) => status === "healthy")
        ? "healthy"
        : components.some(({ status }) => status === "healthy")
          ? "degraded"
          : "unavailable",
      components,
    });
  }

  async indexStatus(space: SpaceContext): Promise<SearchIndexStatus> {
    assertSpaceContext(space);
    const [projection, lexical, reconciliation] = await Promise.allSettled([
      this.#projectionCounts(space.spaceId),
      this.#lexical.search(space, {
        query: "memorycortexindexprobe",
        limit: 1,
      }),
      this.#reconciliationRequired(),
    ]);
    const projectionReady =
      projection.status === "fulfilled" &&
      projection.value.pending === 0 &&
      projection.value.failed === 0;
    const lexicalAvailable = lexical.status === "fulfilled";
    const lexicalReady = projectionReady && lexicalAvailable;

    let vectorState: VectorIndexState | null = null;
    let semanticReady = !this.#semantic;
    let semanticAvailable = !this.#semantic;
    const reconciliationRequired =
      reconciliation.status === "rejected" || reconciliation.value === true;
    if (this.#semantic) {
      const [vector, embedder] = await Promise.allSettled([
        this.#describeVector(space),
        this.#readEmbedderIdentity(),
      ]);
      if (
        vector.status === "fulfilled" &&
        embedder.status === "fulfilled" &&
        identitiesMatch(vector.value, embedder.value)
      ) {
        vectorState = vector.value;
        semanticReady = true;
        semanticAvailable = true;
      }
    }
    if (reconciliationRequired) {
      semanticReady = false;
      semanticAvailable = false;
    }

    const ready = lexicalReady && semanticReady && !reconciliationRequired;
    const unavailable =
      projection.status === "rejected" ||
      (!lexicalAvailable && (!this.#semantic || !semanticAvailable));
    return SearchIndexStatusSchema.parse({
      protocolVersion: 1,
      status: ready ? "ready" : unavailable ? "unavailable" : "degraded",
      lexical: {
        status: !lexicalAvailable
          ? "unavailable"
          : projectionReady
            ? "ready"
            : "degraded",
        code: !lexicalAvailable
          ? "lexical-unavailable"
          : projectionReady
            ? "lexical-ready"
            : "lexical-projection-behind",
      },
      vector: vectorState,
      code: ready
        ? this.#semantic
          ? "indexes-ready"
          : "indexes-ready-exact"
        : reconciliationRequired
          ? "projection-reconcile-required"
          : unavailable
            ? "indexes-unavailable"
            : this.#semantic && vectorState === null
              ? "semantic-unavailable"
              : "indexes-not-fully-ready",
    });
  }

  close(): void {
    this.#local.close();
  }

  #checkSqlite(): void {
    // FTS5 can retain a connection-local view of its shadow tables after a
    // peer process commits through WAL. Running quick_check on that long-lived
    // connection can then report a false checksum mismatch even though a new
    // reader sees a valid database. Health is cross-process evidence, so probe
    // through a fresh connection that must observe the current WAL snapshot.
    const probe = new LocalDatabase({ root: this.#local.root });
    try {
      const raw = probe.database.prepare("PRAGMA quick_check(1)").get();
      const row = asRecord(raw);
      if (!Object.values(row).includes("ok")) {
        throw new Error("SQLite integrity evidence is unavailable");
      }
    } finally {
      probe.close();
    }
  }

  #projectionCounts(spaceId: string): {
    readonly pending: number;
    readonly failed: number;
  } {
    const raw = this.#local.database
      .prepare(
        `SELECT
           COALESCE(SUM(CASE
             WHEN status IN ('pending','projecting') THEN 1 ELSE 0 END), 0)
             AS pending,
           COALESCE(SUM(CASE
             WHEN status IN ('failed','dead') THEN 1 ELSE 0 END), 0)
             AS failed
         FROM local_projection_state WHERE space_key = ?`,
      )
      .get(spaceId);
    const row = asRecord(raw);
    return {
      pending: requiredNumber(row, "pending"),
      failed: requiredNumber(row, "failed"),
    };
  }

  async #describeVector(space: SpaceContext): Promise<VectorIndexState> {
    if (this.#vector === undefined) {
      throw new Error("Vector provider is unavailable");
    }
    return VectorIndexStateSchema.parse(await this.#vector.describe(space));
  }

  async #readEmbedderIdentity(): Promise<EmbedderIdentity> {
    if (this.#embedder === undefined) {
      throw new Error("Embedder is unavailable");
    }
    const identity = await this.#embedder.identity();
    if (
      !identity.model.trim() ||
      !Number.isSafeInteger(identity.dimensions) ||
      identity.dimensions < 1 ||
      identity.metric !== "cosine"
    ) {
      throw new TypeError("Embedder identity is invalid");
    }
    return identity;
  }
}

interface EmbedderIdentity {
  readonly model: string;
  readonly dimensions: number;
  readonly metric: "cosine";
}

function component(
  name: string,
  healthy: boolean,
  prefix: string,
): HealthComponent {
  return {
    name,
    status: healthy ? "healthy" : "unavailable",
    code: healthy ? `${prefix}-available` : `${prefix}-unavailable`,
  };
}

function identitiesMatch(
  state: VectorIndexState,
  identity: EmbedderIdentity,
): boolean {
  return (
    state.model === identity.model &&
    state.dimensions === identity.dimensions &&
    state.metric === identity.metric
  );
}
