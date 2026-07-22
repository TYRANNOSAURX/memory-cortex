import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  LedgerCommandEnvelope,
  MutationReceipt,
  SingleWriter,
  SpaceContext,
  VectorHit,
  VectorQuery,
  VectorRecord,
} from "@memory-cortex/contracts";
import {
  LocalLedgerStore,
  LocalSingleWriter,
} from "@memory-cortex/adapters-local";
import { LocalSnapshotService } from "@memory-cortex/local-backup";
import { afterEach, describe, expect, it } from "vitest";

import {
  composeLocalRuntime,
  reconcileRestoredLocalProjections,
  retireLocalConnectorSources,
  type ComposedLocalRuntime,
  type LocalConnectorRetirementRuntime,
  type LocalRuntimeIdentity,
} from "../src/index.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("local connector source retirement", () => {
  it("retires applied-uncheckpointed sources in bounded pages and converges after acknowledgement loss", async () => {
    const root = await temporaryRoot();
    const vectors = new InspectableVectorStore();
    const alpha = await semanticRuntime(root, identity("a"), vectors);
    const beta = await semanticRuntime(root, identity("b"), vectors);
    // These pages are durable in the canonical writer without advancing a
    // connector checkpoint, exactly the apply/checkpoint crash boundary.
    for (let index = 0; index < 5; index += 1) {
      await submitSource(
        alpha,
        "retiring-connector",
        `source-${index}`,
        `retire-token-${index}`,
        index + 1,
      );
    }
    await submitSource(
      alpha,
      "other-connector",
      "other-source",
      "other-token",
      20,
    );
    await submitSource(
      beta,
      "retiring-connector",
      "beta-source",
      "beta-token",
      1,
    );
    expect(vectors.count(alpha.space)).toBe(6);
    expect(vectors.count(beta.space)).toBe(1);

    const crashWriter = new AppliedThenCrashWriter(alpha.writer, 1);
    const interrupted = retirementRuntime(alpha, crashWriter);
    await expect(
      retireLocalConnectorSources(interrupted, {
        connectorId: "retiring-connector",
        retirementId: "retirement-2030-01",
        observedAt: "2030-01-01T00:00:00.000Z",
        batchSize: 2,
      }),
    ).rejects.toThrow("synthetic acknowledgement loss");
    expect(crashWriter.pages).toEqual([2]);

    const recordingWriter = new RecordingWriter(alpha.writer);
    const completed = await retireLocalConnectorSources(
      retirementRuntime(alpha, recordingWriter),
      {
        connectorId: "retiring-connector",
        retirementId: "retirement-2030-01",
        observedAt: "2030-01-01T00:00:00.000Z",
        batchSize: 2,
      },
    );
    expect(recordingWriter.pages).toEqual([2, 1]);
    expect(completed).toMatchObject({
      sourcesRetired: 3,
      batchesCommitted: 2,
      currentDocuments: 0,
      immutableLedgerHistoryRetained: true,
      projectionWork: {
        missing: 0,
        pending: 0,
        projecting: 0,
        failed: 0,
        dead: 0,
      },
    });
    expect(vectors.count(alpha.space)).toBe(1);
    expect(vectors.count(beta.space)).toBe(1);
    expect(await exactExcerpts(alpha, "retire-token")).toEqual([]);
    expect(await exactExcerpts(alpha, "other-token")).toEqual(["other-token"]);
    expect(await exactExcerpts(alpha, "beta-token")).toEqual([]);
    expect(await exactExcerpts(beta, "beta-token")).toEqual(["beta-token"]);

    const heads = await alpha.projections.listConnectorSourceHeads(
      alpha.space,
      "retiring-connector",
      { limit: 10 },
    );
    expect(heads.sources).toHaveLength(5);
    expect(
      heads.sources.every(({ disposition }) => disposition === "deleted"),
    ).toBe(true);
    await expect(
      retireLocalConnectorSources(alpha, {
        connectorId: "retiring-connector",
        retirementId: "retirement-2030-01",
        observedAt: "2030-01-01T00:00:00.000Z",
        batchSize: 2,
      }),
    ).resolves.toMatchObject({ sourcesRetired: 0, batchesCommitted: 0 });

    await alpha.close();
    await beta.close();
  });

  it("ignores a superseded historical dead upsert once its retirement delete is ready", async () => {
    const root = await temporaryRoot();
    const runtime = await composeLocalRuntime({
      root,
      profile: "exact-only",
      identity: identity("d"),
    });
    const rawLedger = new LocalLedgerStore({ root });
    const rawWriter = new LocalSingleWriter(rawLedger);
    const historicalWorkId = await submitSource(
      runtime,
      "historical-dead-connector",
      "historical-source",
      "historical-dead-content",
      1,
      rawWriter,
    );
    await markProjectionDead(runtime, historicalWorkId, "historical-upsert");
    await expect(
      runtime.projections.connectorCurrentProjectionWorkStatus(
        runtime.space,
        "historical-dead-connector",
      ),
    ).resolves.toMatchObject({ total: 1, ready: 0, dead: 1 });

    await expect(
      retireLocalConnectorSources(runtime, {
        connectorId: "historical-dead-connector",
        retirementId: "historical-dead-retirement",
        observedAt: "2030-03-01T00:00:00.000Z",
        batchSize: 1,
      }),
    ).resolves.toMatchObject({
      sourcesRetired: 1,
      currentDocuments: 0,
      projectionWork: { total: 1, ready: 1, dead: 0 },
    });
    await expect(
      runtime.projections.connectorProjectionWorkStatus(
        runtime.space,
        "historical-dead-connector",
      ),
    ).resolves.toMatchObject({ total: 2, ready: 1, dead: 1 });
    await expect(
      runtime.projections.connectorCurrentProjectionWorkStatus(
        runtime.space,
        "historical-dead-connector",
      ),
    ).resolves.toMatchObject({ total: 1, ready: 1, dead: 0 });

    await rawLedger.close();
    await runtime.close();
  });

  it("blocks retirement when the canonical retirement delete is dead", async () => {
    const root = await temporaryRoot();
    const runtime = await composeLocalRuntime({
      root,
      profile: "exact-only",
      identity: identity("e"),
    });
    await submitSource(
      runtime,
      "current-dead-connector",
      "current-source",
      "current-content",
      1,
    );
    expect(
      await runtime.projections.countCurrentConnectorDocuments(
        runtime.space,
        "current-dead-connector",
      ),
    ).toBe(1);

    const rawLedger = new LocalLedgerStore({ root });
    const deadDeleteWriter = new DeadRetirementWriter(
      new LocalSingleWriter(rawLedger),
      runtime,
    );
    await expect(
      retireLocalConnectorSources(
        retirementRuntime(runtime, deadDeleteWriter),
        {
          connectorId: "current-dead-connector",
          retirementId: "current-dead-retirement",
          observedAt: "2030-04-01T00:00:00.000Z",
          batchSize: 1,
        },
      ),
    ).rejects.toThrow("Connector retirement projection work is dead");
    await expect(
      runtime.projections.connectorCurrentProjectionWorkStatus(
        runtime.space,
        "current-dead-connector",
      ),
    ).resolves.toMatchObject({ total: 1, ready: 0, dead: 1 });
    await expect(
      runtime.projections.connectorProjectionWorkStatus(
        runtime.space,
        "current-dead-connector",
      ),
    ).resolves.toMatchObject({ total: 2, ready: 1, dead: 1 });
    expect(
      await runtime.projections.countCurrentConnectorDocuments(
        runtime.space,
        "current-dead-connector",
      ),
    ).toBe(1);

    await rawLedger.close();
    await runtime.close();
  });

  it("keeps canonical delete heads through restore so rebuild cannot resurrect retired sources", async () => {
    const base = await mkdtemp(join(tmpdir(), "memory-cortex-retire-restore-"));
    roots.push(base);
    const source = join(base, "source");
    const snapshot = join(base, "snapshot");
    const restored = join(base, "restored");
    await mkdir(source, { mode: 0o700 });
    const localIdentity = identity("c");
    const runtime = await composeLocalRuntime({
      root: source,
      profile: "exact-only",
      identity: localIdentity,
    });
    await submitSource(
      runtime,
      "restore-retired",
      "source-one",
      "must-not-resurrect",
      1,
    );
    await retireLocalConnectorSources(runtime, {
      connectorId: "restore-retired",
      retirementId: "restore-retirement",
      observedAt: "2030-02-01T00:00:00.000Z",
      batchSize: 1,
    });
    await runtime.close();

    const snapshots = new LocalSnapshotService();
    await snapshots.create({ sourceRoot: source, snapshotRoot: snapshot });
    await snapshots.restore({ snapshotRoot: snapshot, targetRoot: restored });
    const reopened = await composeLocalRuntime({
      root: restored,
      profile: "exact-only",
      identity: localIdentity,
    });
    await expect(
      reconcileRestoredLocalProjections({
        root: restored,
        runtimes: [reopened],
      }),
    ).resolves.toMatchObject({ status: "complete" });
    expect(await exactExcerpts(reopened, "must-not-resurrect")).toEqual([]);
    await expect(
      reopened.projections.listConnectorSourceHeads(
        reopened.space,
        "restore-retired",
        { limit: 10 },
      ),
    ).resolves.toMatchObject({
      sources: [{ externalId: "source-one", disposition: "deleted" }],
    });
    await reopened.close();
  });
});

class AppliedThenCrashWriter implements SingleWriter {
  readonly pages: number[] = [];
  #applied = 0;

  constructor(
    private readonly base: SingleWriter,
    private readonly crashAfter: number,
  ) {}

  async submit(space: SpaceContext, envelope: LedgerCommandEnvelope) {
    const result = await this.base.submit(space, envelope);
    if (
      envelope.command.type === "ingest-source-page" &&
      envelope.idempotencyKey.startsWith("local-connector-retirement:")
    ) {
      this.pages.push(envelope.command.commit.changes.length);
      this.#applied += 1;
      if (this.#applied === this.crashAfter) {
        throw new Error("synthetic acknowledgement loss");
      }
    }
    return result;
  }
}

class RecordingWriter implements SingleWriter {
  readonly pages: number[] = [];

  constructor(private readonly base: SingleWriter) {}

  async submit(space: SpaceContext, envelope: LedgerCommandEnvelope) {
    const result = await this.base.submit(space, envelope);
    if (
      envelope.command.type === "ingest-source-page" &&
      envelope.idempotencyKey.startsWith("local-connector-retirement:")
    ) {
      this.pages.push(envelope.command.commit.changes.length);
    }
    return result;
  }
}

class DeadRetirementWriter implements SingleWriter {
  constructor(
    private readonly base: SingleWriter,
    private readonly runtime: ComposedLocalRuntime,
  ) {}

  async submit(space: SpaceContext, envelope: LedgerCommandEnvelope) {
    const result = await this.base.submit(space, envelope);
    if (
      result.status === "applied" &&
      envelope.command.type === "ingest-source-page" &&
      envelope.idempotencyKey.startsWith("local-connector-retirement:")
    ) {
      for (const workId of result.generatedResourceIds.filter((id) =>
        id.startsWith("desired-work:"),
      )) {
        await markProjectionDead(this.runtime, workId, "retirement-delete");
      }
    }
    return result;
  }
}

class InspectableVectorStore {
  readonly #spaces = new Map<string, Map<string, VectorRecord>>();

  async describe() {
    return {
      model: "retirement-model",
      dimensions: 2,
      metric: "cosine" as const,
      generation: 1,
      visibility: "immediate" as const,
    };
  }

  async upsert(
    space: SpaceContext,
    records: readonly VectorRecord[],
  ): Promise<MutationReceipt> {
    const target = this.#space(space);
    for (const record of records)
      target.set(record.id, structuredClone(record));
    return { accepted: records.length, generation: 1, visibility: "immediate" };
  }

  async deleteExact(
    space: SpaceContext,
    ids: readonly string[],
  ): Promise<MutationReceipt> {
    const target = this.#space(space);
    let accepted = 0;
    for (const id of ids) if (target.delete(id)) accepted += 1;
    return { accepted, generation: 1, visibility: "immediate" };
  }

  async query(
    space: SpaceContext,
    _query: VectorQuery,
  ): Promise<readonly VectorHit[]> {
    return [...this.#space(space).values()].map((record) => ({
      id: record.id,
      metric: "cosine" as const,
      distance: 0,
      similarity: 1,
      model: record.model,
      generation: record.generation,
      metadata: record.metadata,
    }));
  }

  count(space: SpaceContext): number {
    return this.#space(space).size;
  }

  #space(space: SpaceContext): Map<string, VectorRecord> {
    let target = this.#spaces.get(space.spaceId);
    if (target === undefined) {
      target = new Map();
      this.#spaces.set(space.spaceId, target);
    }
    return target;
  }
}

function retirementRuntime(
  runtime: ComposedLocalRuntime,
  writer: SingleWriter,
): LocalConnectorRetirementRuntime {
  return {
    space: runtime.space,
    writer,
    projections: runtime.projections,
    projectionReconciler: runtime.projectionReconciler,
    projectionGeneration: runtime.projectionGeneration,
  };
}

async function semanticRuntime(
  root: string,
  localIdentity: LocalRuntimeIdentity,
  vectorStore: InspectableVectorStore,
): Promise<ComposedLocalRuntime> {
  return composeLocalRuntime({
    root,
    profile: "ollama-local",
    identity: localIdentity,
    vectorStore,
    embedder: {
      async identity() {
        return { model: "retirement-model", dimensions: 2, metric: "cosine" };
      },
      async embed(texts) {
        return texts.map(() => Float32Array.from([1, 0]));
      },
    },
  });
}

async function submitSource(
  runtime: ComposedLocalRuntime,
  connectorId: string,
  externalId: string,
  content: string,
  sequence: number,
  writer: SingleWriter = runtime.writer,
): Promise<string> {
  const suffix = `${runtime.space.spaceId.slice(-1)}-${connectorId}-${sequence}`;
  const result = await writer.submit(runtime.space, {
    protocolVersion: 1,
    commandId: `source-command-${suffix}`,
    idempotencyKey: `source-idempotency-${suffix}`,
    issuedAt: "2029-01-01T00:00:00.000Z",
    command: {
      type: "ingest-source-page",
      connectorInstanceId: connectorId,
      commit: {
        formatVersion: 1,
        changes: [
          {
            type: "upsert",
            manifest: {
              externalId,
              source: "retirement-test",
              revision: `revision-${sequence}`,
              sourceTimestamp: "2029-01-01T00:00:00.000Z",
              observedAt: "2029-01-01T00:00:00.000Z",
              contentHash: `sha256:source-${suffix}`,
              generation: 1,
              metadata: { label: externalId },
              chunkIds: [`chunk-${suffix}`],
            },
            chunks: [
              {
                chunkId: `chunk-${suffix}`,
                ordinal: 0,
                contentHash: `sha256:chunk-${suffix}`,
                storedText: content,
                embeddingText: content,
                location: {
                  kind: "prose",
                  start: 0,
                  endExclusive: content.length,
                },
                metadata: {},
              },
            ],
          },
        ],
        candidateCheckpoint: {
          connectorId,
          cursor: { connectorId, position: { sequence }, sequence },
          pageId: `source-page-${suffix}`,
          eventCount: 1,
          observedAt: "2029-01-01T00:00:00.000Z",
        },
      },
    },
  });
  expect(result.status).toBe("applied");
  if (result.status !== "applied") {
    throw new Error("Source write was not applied");
  }
  const workId = result.generatedResourceIds.find((id) =>
    id.startsWith("desired-work:"),
  );
  if (workId === undefined) {
    throw new Error("Source write did not create projection work");
  }
  return workId;
}

async function markProjectionDead(
  runtime: ComposedLocalRuntime,
  workId: string,
  leaseSuffix: string,
): Promise<void> {
  const now = 100;
  const leaseToken = `dead-work-lease-${leaseSuffix}`;
  await runtime.projections.markPending(
    runtime.space,
    workId,
    runtime.projectionGeneration,
    now,
  );
  if (
    !(await runtime.projections.acquireProjectionSpace(
      runtime.space,
      leaseToken,
      now,
      now + 100,
    ))
  ) {
    throw new Error("Failed to acquire projection lease for dead-work test");
  }
  try {
    const claim = await runtime.projections.claimProjection(
      runtime.space,
      leaseToken,
      now,
      now + 100,
    );
    if (claim === null || claim.factId !== workId) {
      throw new Error("Dead-work test claimed an unexpected projection");
    }
    if (
      !(await runtime.projections.failProjection(claim, now + 1, now + 1, true))
    ) {
      throw new Error("Failed to mark projection dead for test");
    }
  } finally {
    await runtime.projections.releaseProjectionSpace(runtime.space, leaseToken);
  }
}

async function exactExcerpts(
  runtime: ComposedLocalRuntime,
  query: string,
): Promise<string[]> {
  const result = await runtime.search.search(runtime.space, {
    protocolVersion: 1,
    query,
    limit: 20,
    includeProvenance: false,
  });
  return result.exact.map(({ document }) => document.excerpt);
}

function identity(seed: string): LocalRuntimeIdentity {
  return {
    spaceId: `spc-v1:${seed.repeat(64)}`,
    principalId: `connector-retirement-${seed}`,
    authority: "connector",
    capabilities: [
      "memory:read",
      "memory:write",
      "source:read",
      "source:manage",
      "operations:read",
    ],
  };
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-retirement-"));
  roots.push(root);
  return root;
}
