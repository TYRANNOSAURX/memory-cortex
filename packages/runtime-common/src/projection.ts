import {
  SearchDocumentSchema,
  type Embedder,
  type FactRecord,
  type IdGenerator,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type LedgerStore,
  type LexicalStore,
  type SanitizedSourceDeleteDescriptor,
  type SanitizedSourceUpsertDescriptor,
  type SearchDocument,
  type SingleWriter,
  type SpaceContext,
  type VectorStore,
} from "@memory-cortex/contracts";
import { boundSemanticInput } from "@memory-cortex/core";

export interface ProjectionClaim {
  readonly spaceId: string;
  readonly factId: string;
  readonly generation: number;
  readonly attemptCount: number;
  readonly leaseToken: string;
}

export interface DesiredProjectionWork {
  readonly workId: string;
  readonly sequence: number;
  readonly connectorInstanceId: string;
  readonly sourceManifestId: string;
  readonly changeIndex: number;
  readonly change:
    SanitizedSourceDeleteDescriptor | SanitizedSourceUpsertDescriptor;
}

export interface SourceProjectionDocument {
  readonly document: SearchDocument;
  readonly embeddingText: string;
}

/** Internal persistence seam for durable projection state and source documents. */
export interface ProjectionRepository {
  markPending(
    space: SpaceContext,
    resourceId: string,
    generation: number,
    now?: number,
  ): Promise<void>;
  listDueProjectionSpaces(
    now: number,
    limit: number,
  ): Promise<readonly string[]>;
  seedMissingProjections(
    generation: number,
    now: number,
    limit: number,
  ): Promise<number>;
  acquireProjectionSpace(
    space: SpaceContext,
    leaseToken: string,
    now: number,
    leaseExpiresAt: number,
  ): Promise<boolean>;
  releaseProjectionSpace(
    space: SpaceContext,
    leaseToken: string,
  ): Promise<void>;
  claimProjection(
    space: SpaceContext,
    leaseToken: string,
    now: number,
    leaseExpiresAt: number,
  ): Promise<ProjectionClaim | null>;
  completeProjection(claim: ProjectionClaim, now: number): Promise<boolean>;
  failProjection(
    claim: ProjectionClaim,
    now: number,
    nextAttemptAt: number,
    dead: boolean,
  ): Promise<boolean>;
  upsertFact(
    space: SpaceContext,
    fact: FactRecord,
    indexGeneration: number,
  ): Promise<SearchDocument>;
  retireLogicalFact(space: SpaceContext, fact: FactRecord): Promise<void>;
  retireDocument(space: SpaceContext, documentId: string): Promise<void>;
  loadDesiredWork(
    space: SpaceContext,
    workId: string,
  ): Promise<DesiredProjectionWork | null>;
  isCurrentDesiredWork(
    space: SpaceContext,
    work: DesiredProjectionWork,
  ): Promise<boolean>;
  listCurrentSourceDocumentIds(
    space: SpaceContext,
    connectorInstanceId: string,
    externalId: string,
  ): Promise<readonly string[]>;
  upsertSourceDocuments(
    space: SpaceContext,
    work: DesiredProjectionWork,
    documents: readonly SourceProjectionDocument[],
    indexGeneration: number,
  ): Promise<void>;
  retireSourceDocuments(
    space: SpaceContext,
    work: DesiredProjectionWork,
  ): Promise<void>;
}

export interface MutationBudget {
  consume(
    space: SpaceContext,
    kind: "mutation",
    amount?: number,
  ): Promise<void>;
}

export interface ProjectionRunner {
  reconcileSpace(limit?: number): Promise<number>;
}

export interface ProjectionRebuildTarget {
  readonly spaceId: string;
  readonly generation: number;
  readonly semantic: boolean;
}

export interface ProjectionRebuildSeedResult {
  readonly spaceId: string;
  readonly seeded: number;
  readonly totalSeeded: number;
  readonly complete: boolean;
}

export interface ProjectionRebuildSpaceStatus {
  readonly spaceId: string;
  readonly generation: number;
  readonly semantic: boolean;
  readonly derivedStatePurged: boolean;
  readonly vectorStateReset: boolean;
  readonly seedComplete: boolean;
  readonly expectedResources: number;
  readonly cohortResources: number;
  readonly readyResources: number;
  readonly pendingResources: number;
  readonly failedResources: number;
  readonly deadResources: number;
  readonly generationMismatchResources: number;
  readonly currentDocuments: number;
  readonly staleGenerationDocuments: number;
  readonly lexicalDocuments: number;
  readonly missingLexicalDocuments: number;
  readonly extraneousLexicalDocuments: number;
  readonly staleLexicalDocuments: number;
  readonly validated: boolean;
}

export interface ProjectionVectorCoverage {
  readonly generation: number;
  readonly expectedDocuments: number;
  readonly records: number;
  readonly missingDocuments: number;
  readonly extraneousRecords: number;
  readonly staleGenerationRecords: number;
}

/** Local semantic-store maintenance needed only for post-restore recovery. */
export interface ProjectionVectorRecovery {
  resetProjectionSpace(
    space: SpaceContext,
    generation: number,
    rebuildId: string,
  ): Promise<void>;
  projectionCoverage(
    space: SpaceContext,
    generation: number,
  ): Promise<ProjectionVectorCoverage>;
}

/** Durable recovery seam used only after canonical local-state restoration. */
export interface ProjectionRebuildRepository {
  listKnownProjectionSpaceIds(): Promise<readonly string[]>;
  beginProjectionRebuild(
    rebuildId: string,
    targets: readonly ProjectionRebuildTarget[],
    now: number,
  ): Promise<void>;
  seedProjectionRebuild(
    space: SpaceContext,
    rebuildId: string,
    generation: number,
    now: number,
    limit: number,
  ): Promise<ProjectionRebuildSeedResult>;
  markProjectionVectorReset(
    space: SpaceContext,
    rebuildId: string,
    generation: number,
    now: number,
  ): Promise<boolean>;
  projectionRebuildStatus(
    space: SpaceContext,
    rebuildId: string,
  ): Promise<ProjectionRebuildSpaceStatus>;
  markProjectionRebuildValidated(
    rebuildId: string,
    spaceIds: readonly string[],
    now: number,
  ): Promise<boolean>;
}

export function projectionRebuildSpaceComplete(
  status: ProjectionRebuildSpaceStatus,
): boolean {
  return (
    status.derivedStatePurged &&
    status.vectorStateReset &&
    status.seedComplete &&
    status.expectedResources === status.cohortResources &&
    status.cohortResources === status.readyResources &&
    status.pendingResources === 0 &&
    status.failedResources === 0 &&
    status.deadResources === 0 &&
    status.generationMismatchResources === 0 &&
    status.staleGenerationDocuments === 0 &&
    status.currentDocuments === status.lexicalDocuments &&
    status.missingLexicalDocuments === 0 &&
    status.extraneousLexicalDocuments === 0 &&
    status.staleLexicalDocuments === 0
  );
}

export interface ProjectingSingleWriterDependencies {
  readonly space: SpaceContext;
  readonly base: SingleWriter;
  readonly budgets: MutationBudget;
  readonly projections: ProjectionRepository;
  readonly generation: number;
  readonly reconciler: ProjectionRunner;
}

export class ProjectingSingleWriter implements SingleWriter {
  constructor(
    private readonly dependencies: ProjectingSingleWriterDependencies,
  ) {}

  async submit(
    space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult> {
    if (space !== this.dependencies.space)
      throw new TypeError("Writer space binding is invalid");
    await this.dependencies.budgets.consume(space, "mutation", 1);
    const result = await this.dependencies.base.submit(space, envelope);
    if (result.status === "applied") {
      for (const resourceId of result.generatedResourceIds.filter(
        (candidate) => projectableResourceKind(candidate) !== null,
      )) {
        // A scheduled ledger sweep repairs a crash or transient persistence
        // failure between the durable ledger commit and this projection enqueue.
        await this.dependencies.projections
          .markPending(space, resourceId, this.dependencies.generation)
          .catch(() => undefined);
      }
      await this.dependencies.reconciler
        .reconcileSpace(Math.max(1, result.generatedResourceIds.length))
        .catch(() => undefined);
    }
    return result;
  }
}

const PROJECTION_LEASE_MS = 5 * 60_000;
const PROJECTION_MAX_ATTEMPTS = 8;
const PROJECTION_MAX_BACKOFF_MS = 60 * 60_000;

export interface ProjectionReconcilerDependencies {
  readonly space: SpaceContext;
  readonly ledger: LedgerStore;
  readonly projections: ProjectionRepository;
  readonly lexical: LexicalStore;
  readonly vector: VectorStore;
  readonly embedder: Embedder;
  readonly semantic: boolean;
  readonly model: string;
  readonly generation: number;
  readonly ids: IdGenerator;
  readonly now?: () => number;
}

export class ProjectionReconciler implements ProjectionRunner {
  constructor(
    private readonly dependencies: ProjectionReconcilerDependencies,
  ) {}

  async reconcileSpace(limit = 25): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new TypeError("Projection reconcile limit is invalid");
    const leaseToken = this.dependencies.ids.generate("projection-lease");
    const now = this.#now();
    if (
      !(await this.dependencies.projections.acquireProjectionSpace(
        this.dependencies.space,
        leaseToken,
        now,
        now + PROJECTION_LEASE_MS,
      ))
    ) {
      return 0;
    }
    let completed = 0;
    try {
      for (let index = 0; index < limit; index += 1) {
        const claimedAt = this.#now();
        const claim = await this.dependencies.projections.claimProjection(
          this.dependencies.space,
          leaseToken,
          claimedAt,
          claimedAt + PROJECTION_LEASE_MS,
        );
        if (claim === null) break;
        if (await this.#reconcileClaim(claim)) completed += 1;
      }
      return completed;
    } finally {
      await this.dependencies.projections
        .releaseProjectionSpace(this.dependencies.space, leaseToken)
        .catch(() => undefined);
    }
  }

  async #reconcileClaim(claim: ProjectionClaim): Promise<boolean> {
    const now = this.#now();
    try {
      if (claim.generation !== this.dependencies.generation)
        throw new TypeError("Projection generation changed");
      const resourceKind = projectableResourceKind(claim.factId);
      if (resourceKind === null)
        throw new TypeError("Projection resource identity is invalid");
      if (resourceKind === "desired-work") {
        const work = await this.dependencies.projections.loadDesiredWork(
          this.dependencies.space,
          claim.factId,
        );
        if (work !== null) await this.#projectSourceWork(work);
      } else {
        const selected = await this.dependencies.ledger.read(
          this.dependencies.space,
          { type: "get-fact", factId: claim.factId },
        );
        if (selected.type !== "fact" || selected.fact === null) {
          await this.dependencies.projections.retireDocument(
            this.dependencies.space,
            claim.factId,
          );
        } else {
          await this.#projectFact(selected.fact);
        }
      }
      return this.dependencies.projections.completeProjection(
        claim,
        this.#now(),
      );
    } catch {
      const dead = claim.attemptCount >= PROJECTION_MAX_ATTEMPTS;
      const backoff = Math.min(
        PROJECTION_MAX_BACKOFF_MS,
        1_000 * 2 ** Math.max(0, claim.attemptCount - 1),
      );
      await this.dependencies.projections
        .failProjection(claim, now, now + backoff, dead)
        .catch(() => undefined);
      return false;
    }
  }

  async #projectFact(fact: FactRecord): Promise<void> {
    const current = await this.dependencies.ledger.read(
      this.dependencies.space,
      {
        type: "get-current-fact",
        entityId: fact.entityId,
        path: fact.path,
        attribute: fact.attribute,
      },
    );
    if (
      current.type !== "fact" ||
      current.fact === null ||
      current.fact.factId !== fact.factId
    ) {
      await Promise.all([
        this.dependencies.projections.retireDocument(
          this.dependencies.space,
          fact.factId,
        ),
        this.dependencies.lexical.apply(this.dependencies.space, {
          type: "delete",
          ids: [fact.factId],
          generation: this.dependencies.generation,
        }),
        ...(this.dependencies.semantic
          ? [
              this.dependencies.vector.deleteExact(this.dependencies.space, [
                fact.factId,
              ]),
            ]
          : []),
      ]);
      return;
    }

    const replaced = fact.replacesFactId;
    if (fact.tombstone || fact.value === null) {
      await this.dependencies.projections.retireLogicalFact(
        this.dependencies.space,
        fact,
      );
    }
    if (replaced !== undefined) {
      await Promise.all([
        this.dependencies.projections.retireDocument(
          this.dependencies.space,
          replaced,
        ),
        this.dependencies.lexical.apply(this.dependencies.space, {
          type: "delete",
          ids: [replaced],
          generation: this.dependencies.generation,
        }),
        ...(this.dependencies.semantic
          ? [
              this.dependencies.vector.deleteExact(this.dependencies.space, [
                replaced,
              ]),
            ]
          : []),
      ]);
    }
    if (fact.tombstone || fact.value === null) return;

    const document = await this.dependencies.projections.upsertFact(
      this.dependencies.space,
      fact,
      this.dependencies.generation,
    );
    const metadata = {
      authority: fact.authority,
      sourceKind: document.sourceKind,
      entityId: fact.entityId,
    };
    const lexical = this.dependencies.lexical.apply(this.dependencies.space, {
      type: "upsert",
      documents: [
        {
          id: document.documentId,
          ...(document.title === undefined ? {} : { title: document.title }),
          body: document.excerpt,
          metadata,
          generation: this.dependencies.generation,
        },
      ],
    });
    if (!this.dependencies.semantic) {
      await lexical;
      return;
    }
    const vectors = await this.dependencies.embedder.embed([
      boundSemanticInput(document.excerpt),
    ]);
    const vector = vectors[0];
    if (vector === undefined) throw new TypeError("Embedding is unavailable");
    await Promise.all([
      lexical,
      this.dependencies.vector.upsert(this.dependencies.space, [
        {
          id: document.documentId,
          values: Array.from(vector),
          model: this.dependencies.model,
          generation: this.dependencies.generation,
          metadata,
        },
      ]),
    ]);
  }

  async #projectSourceWork(work: DesiredProjectionWork): Promise<void> {
    if (
      !(await this.dependencies.projections.isCurrentDesiredWork(
        this.dependencies.space,
        work,
      ))
    ) {
      return;
    }
    const oldIds =
      await this.dependencies.projections.listCurrentSourceDocumentIds(
        this.dependencies.space,
        work.connectorInstanceId,
        work.change.type === "upsert"
          ? work.change.manifest.externalId
          : work.change.externalId,
      );
    if (work.change.type === "delete") {
      await this.dependencies.projections.retireSourceDocuments(
        this.dependencies.space,
        work,
      );
      if (
        !(await this.dependencies.projections.isCurrentDesiredWork(
          this.dependencies.space,
          work,
        ))
      ) {
        return;
      }
      await this.#deleteIndexDocuments(oldIds);
      return;
    }

    const documents = sourceProjectionDocuments(work);
    await this.dependencies.projections.upsertSourceDocuments(
      this.dependencies.space,
      work,
      documents,
      this.dependencies.generation,
    );
    if (
      !(await this.dependencies.projections.isCurrentDesiredWork(
        this.dependencies.space,
        work,
      ))
    ) {
      return;
    }
    const newIds = new Set(
      documents.map(({ document }) => document.documentId),
    );
    await this.#deleteIndexDocuments(oldIds.filter((id) => !newIds.has(id)));
    for (let offset = 0; offset < documents.length; offset += 25) {
      const batch = documents.slice(offset, offset + 25);
      await this.dependencies.lexical.apply(this.dependencies.space, {
        type: "upsert",
        documents: batch.map(({ document }) => ({
          id: document.documentId,
          ...(document.title === undefined ? {} : { title: document.title }),
          body: document.excerpt,
          metadata: sourceIndexMetadata(document),
          generation: this.dependencies.generation,
        })),
      });
      if (!this.dependencies.semantic) continue;
      const vectors = await this.dependencies.embedder.embed(
        batch.map(({ embeddingText }) => boundSemanticInput(embeddingText)),
      );
      if (vectors.length !== batch.length)
        throw new TypeError("Embedding result count is invalid");
      await this.dependencies.vector.upsert(
        this.dependencies.space,
        batch.map(({ document }, index) => {
          const vector = vectors[index];
          if (vector === undefined)
            throw new TypeError("Embedding is unavailable");
          return {
            id: document.documentId,
            values: Array.from(vector),
            model: this.dependencies.model,
            generation: this.dependencies.generation,
            metadata: sourceIndexMetadata(document),
          };
        }),
      );
    }
  }

  async #deleteIndexDocuments(ids: readonly string[]): Promise<void> {
    for (let offset = 0; offset < ids.length; offset += 25) {
      const batch = ids.slice(offset, offset + 25);
      await this.dependencies.lexical.apply(this.dependencies.space, {
        type: "delete",
        ids: batch,
        generation: this.dependencies.generation,
      });
      if (this.dependencies.semantic)
        await this.dependencies.vector.deleteExact(
          this.dependencies.space,
          batch,
        );
    }
  }

  #now(): number {
    const value = this.dependencies.now?.() ?? Date.now();
    if (!Number.isSafeInteger(value) || value < 0)
      throw new TypeError("Projection clock is invalid");
    return value;
  }
}

function projectableResourceKind(
  resourceId: string,
): "desired-work" | "fact" | null {
  const match = /^(fact|desired-work):(?:[a-f0-9]{64}:)?[1-9][0-9]*$/u.exec(
    resourceId,
  );
  return match?.[1] === "fact" || match?.[1] === "desired-work"
    ? match[1]
    : null;
}

export function sourceProjectionDocumentId(
  connectorInstanceId: string,
  sourceGeneration: number,
  chunkId: string,
): string {
  if (
    !connectorInstanceId ||
    !Number.isSafeInteger(sourceGeneration) ||
    sourceGeneration < 1 ||
    !chunkId
  )
    throw new TypeError("Source projection identity is invalid");
  return `source-chunk:${connectorInstanceId}:${sourceGeneration}:${chunkId}`;
}

function sourceProjectionDocuments(
  work: DesiredProjectionWork,
): readonly SourceProjectionDocument[] {
  if (work.change.type !== "upsert") return [];
  const { manifest } = work.change;
  const title =
    typeof manifest.metadata["label"] === "string"
      ? manifest.metadata["label"]
      : undefined;
  return work.change.chunks.map((chunk): SourceProjectionDocument => {
    const document: SearchDocument = SearchDocumentSchema.parse({
      documentId: sourceProjectionDocumentId(
        work.connectorInstanceId,
        manifest.generation,
        chunk.chunkId,
      ),
      entityId: manifest.externalId,
      ...(title === undefined ? {} : { title }),
      excerpt: chunk.storedText,
      sourceKind: manifest.source,
      metadata: {
        authority: "connector",
        connectorId: work.connectorInstanceId,
        externalId: manifest.externalId,
        revision: manifest.revision,
        sourceTimestamp: manifest.sourceTimestamp,
        observedAt: manifest.observedAt,
        contentHash: chunk.contentHash,
        chunkId: chunk.chunkId,
        ordinal: chunk.ordinal,
        location: chunk.location,
        source: manifest.metadata,
      },
      provenance: [
        {
          kind: "connector",
          sourceId: manifest.externalId,
          sourceRevision: manifest.revision,
          connectorId: work.connectorInstanceId,
          externalId: manifest.externalId,
          observedAt: manifest.observedAt,
        },
      ],
    });
    return Object.freeze({ document, embeddingText: chunk.embeddingText });
  });
}

function sourceIndexMetadata(
  document: SearchDocument,
): Readonly<Record<string, string>> {
  return Object.freeze({
    authority: "connector",
    ...(isVectorIndexedString(document.sourceKind)
      ? { sourceKind: document.sourceKind }
      : {}),
    ...(document.entityId !== undefined &&
    isVectorIndexedString(document.entityId)
      ? { entityId: document.entityId }
      : {}),
  });
}

function isVectorIndexedString(value: string): boolean {
  return utf8ByteLength(value) <= 64;
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index);
    if (codePoint === undefined) break;
    if (codePoint <= 0x7f) bytes += 1;
    else if (codePoint <= 0x7ff) bytes += 2;
    else if (codePoint <= 0xffff) bytes += 3;
    else {
      bytes += 4;
      index += 1;
    }
  }
  return bytes;
}
