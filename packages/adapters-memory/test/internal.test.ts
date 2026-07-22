import {
  createSpaceContext,
  type LedgerCommandEnvelope,
} from "@memory-cortex/contracts";
import { describe, expect, it } from "vitest";

import {
  InMemoryLedgerStore,
  InMemoryObjectStore,
  InMemoryVectorStore,
  hashJson,
} from "../src/index.js";

const space = createSpaceContext({
  spaceId: "unit-space",
  principalId: "unit-principal",
  authority: "interactive",
  capabilities: ["memory:read", "memory:write"],
});

describe("in-memory adapter internals", () => {
  it("derives collision-free fact, UUID, and revision IDs from the space", async () => {
    const store = new InMemoryLedgerStore();
    const namespace = expectedNamespace(space.spaceId);
    const first = await store.transact(space, {
      type: "apply-command",
      envelope: factEnvelope("first"),
    });
    expect(first).toMatchObject({
      status: "applied",
      revision: `revision:${namespace}:1`,
      generatedResourceIds: [`fact:${namespace}:1`],
    });
    const stored = await store.read(space, {
      type: "get-fact",
      factId: `fact:${namespace}:1`,
    });
    expect(stored).toMatchObject({
      type: "fact",
      fact: {
        factId: `fact:${namespace}:1`,
        factUuid: `fact-uuid:${namespace}:1`,
      },
    });

    const legacyRevision = await store.transact(space, {
      type: "apply-command",
      envelope: factEnvelope("legacy-revision", "revision:1"),
    });
    expect(legacyRevision).toMatchObject({
      status: "applied",
      revision: `revision:${namespace}:2`,
      generatedResourceIds: [`fact:${namespace}:2`],
    });

    const otherSpace = createSpaceContext({
      spaceId: "unit-space-other",
      principalId: "unit-principal",
      authority: "interactive",
      capabilities: ["memory:read", "memory:write"],
    });
    const other = await store.transact(otherSpace, {
      type: "apply-command",
      envelope: factEnvelope("first"),
    });
    const otherNamespace = expectedNamespace(otherSpace.spaceId);
    expect(other).toMatchObject({
      status: "applied",
      revision: `revision:${otherNamespace}:1`,
      generatedResourceIds: [`fact:${otherNamespace}:1`],
    });
    expect(otherNamespace).not.toBe(namespace);
  });

  it("namespaces source manifests, desired work, and audit rows", async () => {
    const store = new InMemoryLedgerStore();
    const namespace = expectedNamespace(space.spaceId);
    const result = await store.transact(space, {
      type: "apply-command",
      envelope: sourceEnvelope(),
    });
    expect(result).toMatchObject({
      status: "applied",
      revision: `revision:${namespace}:3`,
      generatedResourceIds: [
        `source-manifest:${namespace}:1`,
        `desired-work:${namespace}:2`,
        `audit:${namespace}:3`,
      ],
    });
    const rows = [];
    for await (const row of store.scan(space, { limit: 10 })) rows.push(row);
    expect(rows.map(({ kind, payload }) => ({ kind, payload }))).toMatchObject([
      {
        kind: "source-manifest",
        payload: { manifestId: `source-manifest:${namespace}:1` },
      },
      {
        kind: "desired-work",
        payload: { workId: `desired-work:${namespace}:2` },
      },
      {
        kind: "audit",
        payload: { auditId: `audit:${namespace}:3` },
      },
    ]);
  });

  it("releases an aborted object writer reservation", async () => {
    const store = new InMemoryObjectStore();
    const first = await store.createWriter(space, "object", {
      contentType: "application/octet-stream",
      expectedAbsent: true,
      metadata: {},
    });
    await first.abort();
    const second = await store.createWriter(space, "object", {
      contentType: "application/octet-stream",
      expectedAbsent: true,
      metadata: {},
    });
    await second.abort();
  });

  it("reports configured vector index identity before writes", async () => {
    const store = new InMemoryVectorStore({
      model: "unit-model",
      dimensions: 3,
      generation: 2,
    });
    await expect(store.describe(space)).resolves.toEqual({
      model: "unit-model",
      dimensions: 3,
      metric: "cosine",
      generation: 2,
      visibility: "immediate",
    });
  });

  it("applies schema migrations exactly from the current version", async () => {
    const store = new InMemoryLedgerStore();
    await expect(
      store.migrate({
        fromVersion: 0,
        toVersion: 1,
        steps: [{ id: "create-ledger", checksum: "sha256:migration-one" }],
      }),
    ).resolves.toEqual({
      fromVersion: 0,
      toVersion: 1,
      appliedStepIds: ["create-ledger"],
    });
    await expect(
      store.migrate({
        fromVersion: 0,
        toVersion: 2,
        steps: [
          { id: "invalid-one", checksum: "sha256:migration-two" },
          { id: "invalid-two", checksum: "sha256:migration-three" },
        ],
      }),
    ).rejects.toThrow(/current version/);
  });
});

function expectedNamespace(spaceId: string): string {
  return hashJson({
    domain: "memory-cortex:space-resource-namespace:v1",
    spaceId,
  }).slice("sha256:".length);
}

function factEnvelope(
  suffix: string,
  expectedRevision?: string,
): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: `command-${suffix}`,
    idempotencyKey: `idempotency-${suffix}`,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "assert-fact",
      fact: {
        entityId: "entity-one",
        path: "/profile",
        attribute: suffix,
        value: { type: "string", value: suffix },
      },
      provenance: {
        kind: "interactive",
        sourceId: `source-${suffix}`,
        observedAt: "2030-01-01T00:00:00.000Z",
      },
      dedupeFingerprint: `sha256:observation-${suffix}`,
    },
  };
}

function sourceEnvelope(): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: "command-source-page",
    idempotencyKey: "idempotency-source-page",
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "ingest-source-page",
      connectorInstanceId: "connector-instance",
      commit: {
        formatVersion: 1,
        changes: [
          {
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
          },
          {
            type: "quarantined",
            externalId: "external-quarantined",
            revision: "revision-quarantined",
            observedAt: "2030-01-01T00:00:00.000Z",
            generation: 2,
            reasonCode: "secret-detected",
            categoryCodes: ["body"],
          },
        ],
        candidateCheckpoint: {
          connectorId: "connector-instance",
          cursor: {
            connectorId: "connector-instance",
            position: { offset: 2 },
            sequence: 2,
          },
          pageId: "page-one",
          eventCount: 2,
          observedAt: "2030-01-01T00:00:00.000Z",
        },
      },
    },
  };
}
