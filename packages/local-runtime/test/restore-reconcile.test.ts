import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type {
  MutationReceipt,
  SpaceContext,
  VectorHit,
  VectorQuery,
  VectorRecord,
} from "@memory-cortex/contracts";
import {
  LocalSnapshotService,
  readLocalReconciliationMarker,
} from "@memory-cortex/local-backup";
import type { ProjectionVectorCoverage } from "@memory-cortex/runtime-common";
import { afterEach, describe, expect, it } from "vitest";

import {
  composeLocalRuntime,
  reconcileRestoredLocalProjections,
  type ComposedLocalRuntime,
  type LocalRuntimeIdentity,
} from "../src/index.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("restored local projection reconciliation", () => {
  it("purges ghost rows, blocks use, and resumes a bounded semantic rebuild across reopen", async () => {
    const { source, snapshot, restored } = await restorePaths();
    const alphaIdentity = identity("7");
    const betaIdentity = identity("8");
    const sourceVectors = new InspectableVectorStore(source, 2);
    const sourceAlpha = await semanticRuntime(
      source,
      alphaIdentity,
      sourceVectors,
    );
    const sourceBeta = await semanticRuntime(
      source,
      betaIdentity,
      sourceVectors,
    );
    await remember(sourceAlpha, "alpha-one", "Alpha one");
    await remember(sourceAlpha, "alpha-two", "Alpha two");
    await remember(sourceAlpha, "alpha-three", "Alpha three");
    await remember(sourceBeta, "beta-one", "Beta one");
    await remember(sourceBeta, "beta-two", "Beta two");
    await sourceAlpha.close();
    await sourceBeta.close();
    insertGhostProjection(source, alphaIdentity.spaceId, 2);

    const snapshots = new LocalSnapshotService({
      now: () => new Date("2032-03-04T05:06:07.000Z"),
    });
    await snapshots.create({ sourceRoot: source, snapshotRoot: snapshot });
    await snapshots.restore({ snapshotRoot: snapshot, targetRoot: restored });

    const restoredVectors = new InspectableVectorStore(restored, 2);
    let alpha = await semanticRuntime(restored, alphaIdentity, restoredVectors);
    let beta = await semanticRuntime(restored, betaIdentity, restoredVectors);
    await expect(alpha.indexStatus.indexStatus()).resolves.toMatchObject({
      status: "degraded",
      code: "projection-reconcile-required",
    });
    await expect(
      alpha.ledger.assertFact(
        fact("blocked", "must not write"),
        provenance("blocked"),
      ),
    ).rejects.toThrow("reconciliation must complete");
    await expect(
      alpha.search.search(alpha.space, search("Alpha")),
    ).rejects.toThrow("reconciliation must complete");

    const interrupted = await reconcileRestoredLocalProjections({
      root: restored,
      runtimes: [alpha, beta],
      maxPasses: 1,
      seedLimitPerSpace: 1,
      reconcileLimitPerSpace: 1,
    });
    expect(interrupted.status).toBe("incomplete");
    expect(await readLocalReconciliationMarker(restored)).not.toBeNull();
    await expect(
      alpha.projections.open(alpha.space, "ghost-document"),
    ).resolves.toBeNull();
    await alpha.close();
    await beta.close();

    alpha = await semanticRuntime(restored, alphaIdentity, restoredVectors);
    beta = await semanticRuntime(restored, betaIdentity, restoredVectors);
    const completed = await reconcileRestoredLocalProjections({
      root: restored,
      runtimes: [beta, alpha],
      seedLimitPerSpace: 2,
      reconcileLimitPerSpace: 2,
    });
    expect(completed.status).toBe("complete");
    expect(completed.spaces).toHaveLength(2);
    expect(await readLocalReconciliationMarker(restored)).toBeNull();
    await expect(alpha.indexStatus.indexStatus()).resolves.toMatchObject({
      status: "ready",
      code: "indexes-ready",
    });
    const alphaSearch = await alpha.search.search(alpha.space, search("Alpha"));
    const alphaCannotSeeBeta = await alpha.search.search(
      alpha.space,
      search("Beta"),
    );
    const betaSearch = await beta.search.search(beta.space, search("Beta"));
    expect(alphaSearch.exact).toHaveLength(3);
    expect(alphaCannotSeeBeta.exact).toHaveLength(0);
    expect(betaSearch.exact).toHaveLength(2);
    await expect(
      restoredVectors.projectionCoverage(alpha.space, 2),
    ).resolves.toMatchObject({
      expectedDocuments: 3,
      records: 3,
      missingDocuments: 0,
      extraneousRecords: 0,
    });
    await expect(
      restoredVectors.projectionCoverage(beta.space, 2),
    ).resolves.toMatchObject({
      expectedDocuments: 2,
      records: 2,
      missingDocuments: 0,
      extraneousRecords: 0,
    });
    await alpha.close();
    await beta.close();
  });

  it("rebuilds exact-only lexical state and clears the marker without vector work", async () => {
    const { source, snapshot, restored } = await restorePaths();
    const localIdentity = identity("9");
    const sourceRuntime = await composeLocalRuntime({
      root: source,
      identity: localIdentity,
      profile: "exact-only",
    });
    await remember(sourceRuntime, "exact", "Exact restored memory");
    await sourceRuntime.close();
    const snapshots = new LocalSnapshotService();
    await snapshots.create({ sourceRoot: source, snapshotRoot: snapshot });
    await snapshots.restore({ snapshotRoot: snapshot, targetRoot: restored });

    const restoredRuntime = await composeLocalRuntime({
      root: restored,
      identity: localIdentity,
      profile: "exact-only",
    });
    expect(restoredRuntime.vectorRecovery).toBeNull();
    await expect(
      restoredRuntime.indexStatus.indexStatus(),
    ).resolves.toMatchObject({
      status: "degraded",
      code: "projection-reconcile-required",
    });
    await expect(
      reconcileRestoredLocalProjections({
        root: restored,
        runtimes: [restoredRuntime],
      }),
    ).resolves.toMatchObject({ status: "complete" });
    await expect(
      restoredRuntime.indexStatus.indexStatus(),
    ).resolves.toMatchObject({
      status: "ready",
      code: "indexes-ready-exact",
    });
    const result = await restoredRuntime.search.search(
      restoredRuntime.space,
      search("Exact"),
    );
    expect(result.exact).toHaveLength(1);
    await restoredRuntime.close();
  });
});

class InspectableVectorStore {
  readonly #records = new Map<string, Map<string, VectorRecord>>();
  readonly #resets = new Map<string, string>();

  constructor(
    private readonly root: string,
    private readonly generation: number,
  ) {}

  async describe() {
    return {
      model: "restore-model",
      dimensions: 2,
      metric: "cosine" as const,
      generation: this.generation,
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
    return {
      accepted: records.length,
      generation: this.generation,
      visibility: "immediate",
    };
  }

  async deleteExact(
    space: SpaceContext,
    ids: readonly string[],
  ): Promise<MutationReceipt> {
    const target = this.#space(space);
    let accepted = 0;
    for (const id of ids) if (target.delete(id)) accepted += 1;
    return { accepted, generation: this.generation, visibility: "immediate" };
  }

  async query(
    _space: SpaceContext,
    _query: VectorQuery,
  ): Promise<readonly VectorHit[]> {
    return [];
  }

  async resetProjectionSpace(
    space: SpaceContext,
    generation: number,
    rebuildId: string,
  ): Promise<void> {
    if (generation !== this.generation) throw new Error("generation mismatch");
    if (this.#resets.get(space.spaceId) === rebuildId) return;
    this.#records.set(space.spaceId, new Map());
    this.#resets.set(space.spaceId, rebuildId);
  }

  async projectionCoverage(
    space: SpaceContext,
    generation: number,
  ): Promise<ProjectionVectorCoverage> {
    const database = new DatabaseSync(join(this.root, "cortex.sqlite"), {
      readOnly: true,
    });
    let expected: string[];
    try {
      expected = database
        .prepare(
          `SELECT document_id FROM local_search_documents
           WHERE space_key = ? AND current = 1 AND generation = ?
           ORDER BY document_id ASC`,
        )
        .all(space.spaceId, generation)
        .map((row) => String((row as Record<string, unknown>)["document_id"]));
    } finally {
      database.close();
    }
    const actual = [...this.#space(space).keys()].sort();
    const expectedSet = new Set(expected);
    const actualSet = new Set(actual);
    return {
      generation,
      expectedDocuments: expected.length,
      records: actual.length,
      missingDocuments: expected.filter((id) => !actualSet.has(id)).length,
      extraneousRecords: actual.filter((id) => !expectedSet.has(id)).length,
      staleGenerationRecords: [...this.#space(space).values()].filter(
        (record) => record.generation !== generation,
      ).length,
    };
  }

  #space(space: SpaceContext): Map<string, VectorRecord> {
    let target = this.#records.get(space.spaceId);
    if (target === undefined) {
      target = new Map();
      this.#records.set(space.spaceId, target);
    }
    return target;
  }
}

async function semanticRuntime(
  root: string,
  identity: LocalRuntimeIdentity,
  vectorStore: InspectableVectorStore,
): Promise<ComposedLocalRuntime> {
  return composeLocalRuntime({
    root,
    identity,
    profile: "ollama-local",
    vectorStore,
    embedder: {
      async identity() {
        return {
          model: "restore-model",
          dimensions: 2,
          metric: "cosine" as const,
        };
      },
      async embed(texts) {
        return texts.map(() => Float32Array.from([1, 0]));
      },
    },
  });
}

async function remember(
  runtime: ComposedLocalRuntime,
  suffix: string,
  content: string,
): Promise<void> {
  const result = await runtime.ledger.assertFact(
    fact(suffix, content),
    provenance(suffix),
  );
  expect(result.status).toBe("applied");
}

function fact(suffix: string, content: string) {
  return {
    entityId: `entity:${suffix}`,
    path: "/decision",
    attribute: "value",
    value: { type: "string" as const, value: content },
    confidence: 1,
  };
}

function provenance(suffix: string) {
  return {
    kind: "interactive" as const,
    sourceId: `source:${suffix}`,
    observedAt: "2031-02-03T04:05:06.000Z",
  };
}

function search(query: string) {
  return {
    protocolVersion: 1 as const,
    query,
    limit: 10,
    includeProvenance: false,
  };
}

function identity(seed: string): LocalRuntimeIdentity {
  return {
    spaceId: `spc-v1:${seed.repeat(64)}`,
    principalId: `restore-${seed}`,
    authority: "interactive",
    capabilities: [
      "memory:read",
      "memory:write",
      "memory:promote",
      "operations:read",
    ],
  };
}

async function restorePaths(): Promise<{
  readonly source: string;
  readonly snapshot: string;
  readonly restored: string;
}> {
  const base = await mkdtemp(
    join(tmpdir(), "memory-cortex-restore-reconcile-"),
  );
  roots.push(base);
  const source = join(base, "source");
  await mkdir(source, { mode: 0o700 });
  return {
    source,
    snapshot: join(base, "snapshot"),
    restored: join(base, "restored"),
  };
}

function insertGhostProjection(
  root: string,
  spaceId: string,
  generation: number,
): void {
  const database = new DatabaseSync(join(root, "cortex.sqlite"));
  try {
    database
      .prepare(
        `INSERT INTO local_search_documents(
           space_key, document_id, logical_key, source_key, source_generation,
           document_json, authority, origin, generation, fact_sequence, current
         ) VALUES (?, 'ghost-document', '["ghost"]', NULL, NULL, ?,
                   'interactive', 'interactive', ?, 999, 1)`,
      )
      .run(
        spaceId,
        JSON.stringify({
          documentId: "ghost-document",
          title: "Ghost projection",
          excerpt: "Ghost restored projection",
          sourceKind: "interactive",
          metadata: {},
          provenance: [provenance("ghost")],
        }),
        generation,
      );
    database
      .prepare(
        `INSERT INTO local_lexical_fts(
           space_key, document_id, title, body, metadata_json, generation
         ) VALUES (?, 'ghost-document', 'Ghost projection',
                   'Ghost restored projection', '{}', ?)`,
      )
      .run(spaceId, generation);
    database
      .prepare(
        `INSERT INTO local_projection_state(
           space_key, resource_id, generation, status, code, attempt_count,
           next_attempt_at, lease_token, lease_expires_at, rebuild_id, updated_at
         ) VALUES (?, ?, ?, 'ready', 'projection-ready', 1, 0,
                   NULL, NULL, NULL, 0)`,
      )
      .run(spaceId, `fact:${"f".repeat(64)}:999`, generation);
  } finally {
    database.close();
  }
}
