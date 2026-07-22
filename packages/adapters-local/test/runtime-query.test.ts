import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createSpaceContext,
  type LedgerCommandEnvelope,
  type SanitizedSourceChangeDescriptor,
  type SearchDocument,
  type SpaceContext,
} from "@memory-cortex/contracts";
import { describe, expect, it } from "vitest";

import {
  LocalLedgerStore,
  LocalLexicalStore,
  LocalObjectStore,
  LocalRuntimeHealthProvider,
  LocalRuntimeQueryProvider,
  LocalSingleWriter,
} from "../src/index.js";

describe("local runtime projection/query persistence", () => {
  it("purges restored derived state once and resumes bounded multi-space rebuild seeding", async () => {
    const root = temporaryRoot();
    const alpha = sessionSpace("e");
    const beta = sessionSpace("f");
    let ledger = new LocalLedgerStore({ root });
    const writer = new LocalSingleWriter(ledger);
    const alphaOne = await writer.submit(
      alpha,
      factEnvelope("rebuild-alpha-one", "Alpha one"),
    );
    await writer.submit(alpha, factEnvelope("rebuild-alpha-two", "Alpha two"));
    await writer.submit(beta, factEnvelope("rebuild-beta", "Beta one"));
    expect(alphaOne.status).toBe("applied");
    if (alphaOne.status !== "applied") return;
    const alphaFactId = alphaOne.generatedResourceIds[0];
    if (alphaFactId === undefined) return;

    let lexical = new LocalLexicalStore({ root });
    let query = new LocalRuntimeQueryProvider({ root, ledger });
    await query.markPending(alpha, alphaFactId, 9, 10);
    await query.acquireProjectionSpace(alpha, "old-lease", 10, 20);
    const oldClaim = await query.claimProjection(alpha, "old-lease", 10, 20);
    const selected = await ledger.read(alpha, {
      type: "get-fact",
      factId: alphaFactId,
    });
    if (oldClaim === null || selected.type !== "fact" || selected.fact === null)
      return;
    await query.upsertFact(alpha, selected.fact, 9);
    await lexical.apply(alpha, {
      type: "upsert",
      documents: [
        {
          id: alphaFactId,
          body: "stale restored projection",
          metadata: {},
          generation: 9,
        },
      ],
    });
    await query.completeProjection(oldClaim, 11);

    const rebuildId = `sha256:${"1".repeat(64)}`;
    const targets = [
      { spaceId: alpha.spaceId, generation: 9, semantic: true },
      { spaceId: beta.spaceId, generation: 0, semantic: false },
    ];
    await query.beginProjectionRebuild(rebuildId, targets, 30);
    await expect(query.open(alpha, alphaFactId)).resolves.toBeNull();
    await expect(
      lexical.search(alpha, { query: "stale", limit: 10 }),
    ).resolves.toEqual([]);
    await expect(
      query.projectionRebuildStatus(alpha, rebuildId),
    ).resolves.toMatchObject({
      derivedStatePurged: true,
      vectorStateReset: false,
      cohortResources: 0,
      currentDocuments: 0,
      lexicalDocuments: 0,
    });
    await query.markProjectionVectorReset(alpha, rebuildId, 9, 31);
    await query.markProjectionVectorReset(beta, rebuildId, 0, 31);
    await expect(
      query.seedProjectionRebuild(alpha, rebuildId, 9, 32, 1),
    ).resolves.toMatchObject({ seeded: 1, totalSeeded: 1, complete: false });

    query.close();
    lexical.close();
    await ledger.close();

    ledger = new LocalLedgerStore({ root });
    lexical = new LocalLexicalStore({ root });
    query = new LocalRuntimeQueryProvider({ root, ledger });
    await query.beginProjectionRebuild(rebuildId, targets, 40);
    await expect(
      query.seedProjectionRebuild(alpha, rebuildId, 9, 41, 10),
    ).resolves.toMatchObject({ seeded: 1, totalSeeded: 2, complete: true });
    await expect(
      query.projectionRebuildStatus(alpha, rebuildId),
    ).resolves.toMatchObject({
      expectedResources: 2,
      cohortResources: 2,
      pendingResources: 2,
    });
    await expect(
      query.projectionRebuildStatus(beta, rebuildId),
    ).resolves.toMatchObject({
      expectedResources: 0,
      cohortResources: 0,
    });
    await expect(
      query.seedProjectionRebuild(beta, rebuildId, 0, 42, 10),
    ).resolves.toMatchObject({ seeded: 1, totalSeeded: 1, complete: true });
    await expect(
      query.projectionRebuildStatus(beta, rebuildId),
    ).resolves.toMatchObject({
      expectedResources: 1,
      cohortResources: 1,
      pendingResources: 1,
    });

    query.close();
    lexical.close();
    await ledger.close();
  });

  it("repairs the ledger enqueue window and persists retry-to-ready search state", async () => {
    const root = temporaryRoot();
    const space = sessionSpace("a");
    const other = sessionSpace("b");
    const ledger = new LocalLedgerStore({ root });
    const result = await new LocalSingleWriter(ledger).submit(
      space,
      factEnvelope("projection", "Durable decision"),
    );
    expect(result.status).toBe("applied");
    if (result.status !== "applied") return;
    const factId = result.generatedResourceIds[0];
    expect(factId).toMatch(/^fact:[a-f0-9]{64}:1$/u);

    const query = new LocalRuntimeQueryProvider({ root, ledger });
    const pending = await query.listPending(space, { limit: 10 });
    expect(pending.facts).toHaveLength(1);
    expect(pending.facts[0]?.factId).toBe(factId);
    expect(await query.listPending(other, { limit: 10 })).toMatchObject({
      facts: [],
    });

    expect(await query.seedMissingProjections(7, 100, 10)).toBe(1);
    expect(await query.seedMissingProjections(7, 100, 10)).toBe(0);
    expect(await query.listDueProjectionSpaces(100, 10)).toEqual([
      space.spaceId,
    ]);
    expect(
      await query.acquireProjectionSpace(space, "lease-one", 100, 200),
    ).toBe(true);
    const first = await query.claimProjection(space, "lease-one", 100, 200);
    expect(first).toMatchObject({
      factId,
      generation: 7,
      attemptCount: 1,
    });
    if (first === null) return;
    expect(await query.failProjection(first, 110, 150, false)).toBe(true);
    await query.releaseProjectionSpace(space, "lease-one");
    expect(await query.listDueProjectionSpaces(149, 10)).toEqual([]);
    expect(await query.listDueProjectionSpaces(150, 10)).toEqual([
      space.spaceId,
    ]);

    expect(
      await query.acquireProjectionSpace(space, "lease-two", 150, 250),
    ).toBe(true);
    const second = await query.claimProjection(space, "lease-two", 150, 250);
    expect(second).toMatchObject({ factId, attemptCount: 2 });
    if (second === null || pending.facts[0] === undefined) return;
    const document = await query.upsertFact(space, pending.facts[0], 7);
    expect(document).toMatchObject({
      documentId: factId,
      excerpt: "Durable decision",
    });
    expect(await query.completeProjection(second, 160)).toBe(true);
    await query.releaseProjectionSpace(space, "lease-two");
    expect(await query.listDueProjectionSpaces(1_000, 10)).toEqual([]);
    expect(await query.open(other, factId ?? "missing")).toBeNull();
    expect(await query.open(space, factId ?? "missing")).toMatchObject({
      document: { excerpt: "Durable decision" },
      generation: 7,
      current: true,
      authority: "session-miner",
      origin: "session",
    });
    query.close();

    const reopened = new LocalRuntimeQueryProvider({ root, ledger });
    expect(await reopened.open(space, factId ?? "missing")).toMatchObject({
      document: { documentId: factId },
      current: true,
    });
    expect(await reopened.seedMissingProjections(7, 200, 10)).toBe(0);
    reopened.close();
    await ledger.close();
  });

  it("keeps only the newest connector source generation current across restart", async () => {
    const root = temporaryRoot();
    const space = connectorSpace("c");
    const ledger = new LocalLedgerStore({ root });
    const writer = new LocalSingleWriter(ledger);
    const upsertResult = await writer.submit(space, sourceUpsertEnvelope());
    expect(upsertResult.status).toBe("applied");
    if (upsertResult.status !== "applied") return;
    const upsertId = upsertResult.generatedResourceIds.find((id) =>
      id.startsWith("desired-work:"),
    );
    expect(upsertId).toBeDefined();

    const query = new LocalRuntimeQueryProvider({ root, ledger });
    const upsert = await query.loadDesiredWork(space, upsertId ?? "missing");
    expect(upsert?.change.type).toBe("upsert");
    if (upsert === null) return;
    expect(await query.isCurrentDesiredWork(space, upsert)).toBe(true);
    const document = sourceDocument("source-document-one");
    await query.upsertSourceDocuments(
      space,
      upsert,
      [{ document, embeddingText: document.excerpt }],
      3,
    );
    expect(
      await query.listCurrentSourceDocumentIds(
        space,
        "connector-instance",
        "external-a",
      ),
    ).toEqual([document.documentId]);

    const deleteResult = await writer.submit(space, sourceDeleteEnvelope());
    expect(deleteResult.status).toBe("applied");
    if (deleteResult.status !== "applied") return;
    const deleteId = deleteResult.generatedResourceIds.find((id) =>
      id.startsWith("desired-work:"),
    );
    const deletion = await query.loadDesiredWork(space, deleteId ?? "missing");
    expect(deletion?.change.type).toBe("delete");
    if (deletion === null) return;
    expect(await query.isCurrentDesiredWork(space, upsert)).toBe(false);
    expect(await query.isCurrentDesiredWork(space, deletion)).toBe(true);
    await query.retireSourceDocuments(space, deletion);
    expect(
      await query.listCurrentSourceDocumentIds(
        space,
        "connector-instance",
        "external-a",
      ),
    ).toEqual([]);
    query.close();

    const reopened = new LocalRuntimeQueryProvider({ root, ledger });
    expect(await reopened.open(space, document.documentId)).toMatchObject({
      document: { documentId: document.documentId },
      current: false,
    });
    reopened.close();
    await ledger.close();
  });

  it("enumerates canonical connector heads and derived counts without crossing connectors or spaces", async () => {
    const root = temporaryRoot();
    const alpha = connectorSpace("g");
    const beta = connectorSpace("h");
    const ledger = new LocalLedgerStore({ root });
    const writer = new LocalSingleWriter(ledger);
    const results = await Promise.all([
      writer.submit(
        alpha,
        connectorSourceEnvelope("connector-a", "a-upsert", 1, 1, "external-a"),
      ),
      writer.submit(
        alpha,
        connectorSourceEnvelope("connector-a", "b-upsert", 1, 2, "external-b"),
      ),
      writer.submit(
        alpha,
        connectorDeleteEnvelope("connector-a", "a-delete", 2, 3, "external-a"),
      ),
      writer.submit(
        alpha,
        connectorSourceEnvelope("connector-b", "foreign", 1, 4, "foreign"),
      ),
      writer.submit(
        beta,
        connectorSourceEnvelope("connector-a", "other-space", 1, 5, "other"),
      ),
    ]);
    expect(results.every(({ status }) => status === "applied")).toBe(true);

    const query = new LocalRuntimeQueryProvider({ root, ledger });
    await expect(
      query.listConnectorSourceHeads(alpha, "connector-a", { limit: 10 }),
    ).resolves.toMatchObject({
      sources: [
        { externalId: "external-a", disposition: "deleted", generation: 2 },
        { externalId: "external-b", disposition: "present", generation: 1 },
      ],
    });
    await expect(
      query.listConnectorSourceHeads(alpha, "connector-a", {
        limit: 1,
        presentOnly: true,
      }),
    ).resolves.toMatchObject({
      sources: [{ externalId: "external-b" }],
    });
    await expect(
      query.listConnectorSourceHeads(alpha, "connector-b", { limit: 10 }),
    ).resolves.toMatchObject({ sources: [{ externalId: "foreign" }] });
    await expect(
      query.listConnectorSourceHeads(beta, "connector-a", { limit: 10 }),
    ).resolves.toMatchObject({ sources: [{ externalId: "other" }] });

    const activeResult = results[1];
    if (activeResult?.status !== "applied") return;
    const activeWorkId = activeResult.generatedResourceIds.find((id) =>
      id.startsWith("desired-work:"),
    );
    if (activeWorkId === undefined) return;
    const activeWork = await query.loadDesiredWork(alpha, activeWorkId);
    if (activeWork === null) return;
    const document = sourceDocument("source-document-counted");
    await query.upsertSourceDocuments(
      alpha,
      activeWork,
      [{ document, embeddingText: document.excerpt }],
      3,
    );
    await expect(
      query.countCurrentConnectorDocuments(alpha, "connector-a"),
    ).resolves.toBe(1);
    await expect(
      query.countCurrentConnectorDocuments(alpha, "connector-b"),
    ).resolves.toBe(0);
    await expect(
      query.connectorProjectionWorkStatus(alpha, "connector-a"),
    ).resolves.toMatchObject({ total: 3, missing: 3, ready: 0 });
    await expect(
      query.connectorCurrentProjectionWorkStatus(alpha, "connector-a"),
    ).resolves.toMatchObject({ total: 2, missing: 2, ready: 0 });
    for (const result of results.slice(0, 3)) {
      if (result?.status !== "applied") continue;
      const workId = result.generatedResourceIds.find((id) =>
        id.startsWith("desired-work:"),
      );
      if (workId !== undefined) await query.markPending(alpha, workId, 3, 10);
    }
    await expect(
      query.connectorProjectionWorkStatus(alpha, "connector-a"),
    ).resolves.toMatchObject({
      total: 3,
      missing: 0,
      pending: 3,
      failed: 0,
      dead: 0,
    });
    await expect(
      query.connectorCurrentProjectionWorkStatus(alpha, "connector-a"),
    ).resolves.toMatchObject({
      total: 2,
      missing: 0,
      pending: 2,
      failed: 0,
      dead: 0,
    });
    query.close();
    await ledger.close();
  });

  it("reports exact-only readiness and semantic provider degradation from evidence", async () => {
    const root = temporaryRoot();
    const space = sessionSpace("d");
    const ledger = new LocalLedgerStore({ root });
    const lexical = new LocalLexicalStore({ root });
    const objects = new LocalObjectStore({ root });
    const query = new LocalRuntimeQueryProvider({ root, ledger });
    const exact = new LocalRuntimeHealthProvider({
      root,
      ledger,
      lexical,
      objects,
      semantic: false,
    });
    await expect(exact.health(space)).resolves.toMatchObject({
      status: "healthy",
      components: [
        { name: "sqlite", status: "healthy" },
        { name: "ledger", status: "healthy" },
        { name: "lexical", status: "healthy" },
        { name: "objects", status: "healthy" },
      ],
    });
    await expect(exact.indexStatus(space)).resolves.toMatchObject({
      status: "ready",
      lexical: { status: "ready" },
      vector: null,
      code: "indexes-ready-exact",
    });

    const semantic = new LocalRuntimeHealthProvider({
      root,
      ledger,
      lexical,
      objects,
      semantic: true,
      vector: {
        async describe() {
          throw new Error("provider-canary-must-not-leak");
        },
      } as never,
      embedder: {
        async identity() {
          return { model: "model-one", dimensions: 2, metric: "cosine" };
        },
      } as never,
    });
    const report = await semantic.health(space);
    expect(report.status).toBe("degraded");
    expect(JSON.stringify(report)).not.toContain("provider-canary");
    await expect(semantic.indexStatus(space)).resolves.toMatchObject({
      status: "degraded",
      lexical: { status: "ready" },
      vector: null,
      code: "semantic-unavailable",
    });

    semantic.close();
    exact.close();
    query.close();
    objects.close();
    lexical.close();
    await ledger.close();
  });

  it("checks SQLite integrity against the current WAL snapshot after a peer FTS write", async () => {
    const root = temporaryRoot();
    const space = sessionSpace("h");
    const ledger = new LocalLedgerStore({ root });
    const lexical = new LocalLexicalStore({ root });
    const objects = new LocalObjectStore({ root });
    const health = new LocalRuntimeHealthProvider({
      root,
      ledger,
      lexical,
      objects,
      semantic: false,
    });

    await expect(health.health(space)).resolves.toMatchObject({
      status: "healthy",
    });

    // A different runtime/process owns its own SQLite connection and can
    // advance the shared FTS5 index while this health provider remains open.
    const peerLexical = new LocalLexicalStore({ root });
    await peerLexical.apply(space, {
      type: "upsert",
      documents: [
        {
          id: "external-document",
          body: "memorycortexhealthprobe committed by a peer",
          metadata: {},
          generation: 0,
        },
      ],
    });
    peerLexical.close();

    await expect(health.health(space)).resolves.toMatchObject({
      status: "healthy",
      components: expect.arrayContaining([
        { name: "sqlite", status: "healthy", code: "sqlite-available" },
      ]),
    });

    health.close();
    objects.close();
    lexical.close();
    await ledger.close();
  });

  it("reports a degraded SQLite component when the fresh integrity probe cannot open", async () => {
    const root = temporaryRoot();
    const space = sessionSpace("i");
    const ledger = new LocalLedgerStore({ root });
    const lexical = new LocalLexicalStore({ root });
    const objects = new LocalObjectStore({ root });
    const health = new LocalRuntimeHealthProvider({
      root,
      ledger,
      lexical,
      objects,
      semantic: false,
    });

    // Existing providers retain their private handles, while a fresh health
    // connection must reject a root whose ownership boundary is no longer
    // private. The failure belongs in the report, not at the protocol layer.
    chmodSync(root, 0o755);
    try {
      await expect(health.health(space)).resolves.toMatchObject({
        status: "degraded",
        components: expect.arrayContaining([
          {
            name: "sqlite",
            status: "unavailable",
            code: "sqlite-unavailable",
          },
        ]),
      });
    } finally {
      chmodSync(root, 0o700);
      health.close();
      objects.close();
      lexical.close();
      await ledger.close();
    }
  });
});

function temporaryRoot(): string {
  return mkdtempSync(join(tmpdir(), "memory-cortex-local-runtime-"));
}

function sessionSpace(seed: string): SpaceContext {
  return createSpaceContext({
    spaceId: `spc-v1:${seed.repeat(64)}`,
    principalId: `session-principal-${seed}`,
    authority: "session-miner",
    capabilities: ["memory:read", "memory:write"],
  });
}

function connectorSpace(seed: string): SpaceContext {
  return createSpaceContext({
    spaceId: `spc-v1:${seed.repeat(64)}`,
    principalId: `connector-principal-${seed}`,
    authority: "connector",
    capabilities: ["memory:read", "memory:write"],
  });
}

function factEnvelope(suffix: string, value: string): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: `command-${suffix}`,
    idempotencyKey: `idempotency-${suffix}`,
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "assert-fact",
      fact: {
        entityId: "entity-one",
        path: "/profile",
        attribute: "decision",
        value: { type: "string", value },
      },
      provenance: {
        kind: "session",
        sourceId: `session-${suffix}`,
        observedAt: "2030-01-01T00:00:00.000Z",
      },
      dedupeFingerprint: `sha256:observation-${suffix}`,
    },
  };
}

function sourceUpsertEnvelope(): LedgerCommandEnvelope {
  return sourceEnvelope("upsert", 1, {
    type: "upsert",
    manifest: {
      externalId: "external-a",
      source: "synthetic",
      revision: "revision-a",
      sourceTimestamp: "2030-01-01T00:00:00.000Z",
      observedAt: "2030-01-01T00:00:00.000Z",
      contentHash: "sha256:sanitized-source",
      generation: 1,
      metadata: {},
      chunkIds: ["chunk-a"],
    },
    chunks: [
      {
        chunkId: "chunk-a",
        ordinal: 0,
        contentHash: "sha256:sanitized-chunk",
        storedText: "Sanitized source text.",
        embeddingText: "Sanitized source text.",
        location: { kind: "prose", start: 0, endExclusive: 22 },
        metadata: {},
      },
    ],
  });
}

function sourceDeleteEnvelope(): LedgerCommandEnvelope {
  return sourceEnvelope("delete", 2, {
    type: "delete",
    externalId: "external-a",
    revision: "revision-b",
    observedAt: "2030-01-01T00:01:00.000Z",
    generation: 2,
  });
}

function sourceEnvelope(
  suffix: string,
  sequence: number,
  change: SanitizedSourceChangeDescriptor,
): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: `command-source-${suffix}`,
    idempotencyKey: `idempotency-source-${suffix}`,
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "ingest-source-page",
      connectorInstanceId: "connector-instance",
      commit: {
        formatVersion: 1,
        changes: [change],
        candidateCheckpoint: {
          connectorId: "connector-instance",
          cursor: {
            connectorId: "connector-instance",
            position: { offset: sequence },
            sequence,
          },
          pageId: `page-${suffix}`,
          eventCount: 1,
          observedAt: "2030-01-01T00:00:00.000Z",
        },
      },
    },
  };
}

function connectorSourceEnvelope(
  connectorId: string,
  suffix: string,
  generation: number,
  sequence: number,
  externalId: string,
): LedgerCommandEnvelope {
  return connectorEnvelope(connectorId, suffix, sequence, {
    type: "upsert",
    manifest: {
      externalId,
      source: "synthetic",
      revision: `revision-${suffix}`,
      sourceTimestamp: "2030-01-01T00:00:00.000Z",
      observedAt: "2030-01-01T00:00:00.000Z",
      contentHash: `sha256:source-${suffix}`,
      generation,
      metadata: {},
      chunkIds: [`chunk-${suffix}`],
    },
    chunks: [
      {
        chunkId: `chunk-${suffix}`,
        ordinal: 0,
        contentHash: `sha256:chunk-${suffix}`,
        storedText: `Text ${suffix}`,
        embeddingText: `Text ${suffix}`,
        location: { kind: "prose", start: 0, endExclusive: suffix.length + 5 },
        metadata: {},
      },
    ],
  });
}

function connectorDeleteEnvelope(
  connectorId: string,
  suffix: string,
  generation: number,
  sequence: number,
  externalId: string,
): LedgerCommandEnvelope {
  return connectorEnvelope(connectorId, suffix, sequence, {
    type: "delete",
    externalId,
    revision: `revision-${suffix}`,
    observedAt: "2030-01-01T00:00:00.000Z",
    generation,
  });
}

function connectorEnvelope(
  connectorId: string,
  suffix: string,
  sequence: number,
  change: SanitizedSourceChangeDescriptor,
): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: `command-${suffix}`,
    idempotencyKey: `idempotency-${suffix}`,
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "ingest-source-page",
      connectorInstanceId: connectorId,
      commit: {
        formatVersion: 1,
        changes: [change],
        candidateCheckpoint: {
          connectorId,
          cursor: {
            connectorId,
            position: { offset: sequence },
            sequence,
          },
          pageId: `page-${suffix}`,
          eventCount: 1,
          observedAt: "2030-01-01T00:00:00.000Z",
        },
      },
    },
  };
}

function sourceDocument(documentId: string): SearchDocument {
  return {
    documentId,
    title: "Source title",
    excerpt: "Sanitized source text.",
    sourceKind: "connector",
    metadata: { connectorInstanceId: "connector-instance" },
    provenance: [
      {
        kind: "connector",
        sourceId: "connector-instance",
        connectorId: "connector-instance",
        externalId: "external-a",
        observedAt: "2030-01-01T00:00:00.000Z",
      },
    ],
  };
}
