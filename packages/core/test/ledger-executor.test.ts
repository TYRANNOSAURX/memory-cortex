import {
  createSpaceContext,
  ledgerChainHashMaterial,
  ledgerPayloadHashMaterial,
  type JsonValue,
  type LedgerCommandEnvelope,
} from "@memory-cortex/contracts";
import { describe, expect, it } from "vitest";

import {
  PortableLedgerCommandExecutor,
  PortableLedgerExecutionError,
  type PortableLedgerCommandSnapshot,
} from "../src/ledger/executor.js";

const space = createSpaceContext({
  spaceId: `spc-v1:${"7".repeat(64)}`,
  principalId: "portable-executor-test",
  authority: "interactive",
  capabilities: ["memory:read", "memory:write"],
});
const SPACE_NAMESPACE =
  "3661e25893c62e7737540713724eaec05f9b9d344e20438accc318e66bbfbd9e";
const HEAD_HASH = `sha256:${"a".repeat(64)}`;

const hasher = {
  async digestJson(value: JsonValue): Promise<string> {
    return checksum(canonical(value));
  },
};

describe("portable ledger command executor", () => {
  it("produces a frozen, recomputable fact mutation without provider state", async () => {
    const executor = new PortableLedgerCommandExecutor(hasher);
    const execution = await executor.execute(
      space,
      factEnvelope("first", "value"),
      emptySnapshot(),
    );
    expect(execution.result.status).toBe("applied");
    expect(Object.isFrozen(execution)).toBe(true);
    expect(Object.isFrozen(execution.mutation?.rows[0]?.payload)).toBe(true);
    const row = execution.mutation?.rows[0];
    expect(row).toBeDefined();
    if (row === undefined) return;
    expect(row.payloadHash).toBe(
      await hasher.digestJson(ledgerPayloadHashMaterial(row.kind, row.payload)),
    );
    expect(row.chainHash).toBe(
      await hasher.digestJson(
        ledgerChainHashMaterial({
          previousChainHash: null,
          sequence: 1,
          kind: "fact",
          payloadHash: row.payloadHash,
        }),
      ),
    );
    expect(execution.mutation).toMatchObject({
      expectedHead: { revision: null, sequence: 0, hash: null },
      nextHead: {
        revision: `revision:${SPACE_NAMESPACE}:1`,
        sequence: 1,
      },
      currentFacts: [{ factId: `fact:${SPACE_NAMESPACE}:1` }],
      commandResult: { idempotencyKey: "idempotency-first" },
    });
    expect(execution.mutation?.facts[0]).toMatchObject({
      factId: `fact:${SPACE_NAMESPACE}:1`,
      factUuid: `fact-uuid:${SPACE_NAMESPACE}:1`,
    });
    expect(execution.result).toMatchObject({
      generatedResourceIds: [`fact:${SPACE_NAMESPACE}:1`],
    });
  });

  it("namespaces source manifests, desired work, and audits", async () => {
    const executor = new PortableLedgerCommandExecutor(hasher);
    const execution = await executor.execute(
      space,
      sourceEnvelope(),
      emptySnapshot(),
    );
    expect(execution.result).toMatchObject({
      status: "applied",
      revision: `revision:${SPACE_NAMESPACE}:3`,
      generatedResourceIds: [
        `source-manifest:${SPACE_NAMESPACE}:1`,
        `audit:${SPACE_NAMESPACE}:2`,
        `desired-work:${SPACE_NAMESPACE}:3`,
      ],
    });
    expect(execution.mutation?.rows).toMatchObject([
      {
        kind: "source-manifest",
        payload: { manifestId: `source-manifest:${SPACE_NAMESPACE}:1` },
      },
      {
        kind: "audit",
        payload: {
          auditId: `audit:${SPACE_NAMESPACE}:2`,
          sourceManifestId: `source-manifest:${SPACE_NAMESPACE}:1`,
        },
      },
      {
        kind: "desired-work",
        payload: {
          workId: `desired-work:${SPACE_NAMESPACE}:3`,
          sourceManifestId: `source-manifest:${SPACE_NAMESPACE}:1`,
        },
      },
    ]);
  });

  it("replays an ingest page when only trusted acceptance time changed", async () => {
    const executor = new PortableLedgerCommandExecutor(hasher);
    const firstEnvelope = sourceEnvelope();
    const first = await executor.execute(space, firstEnvelope, emptySnapshot());
    expect(first.result.status).toBe("applied");
    if (first.result.status !== "applied") return;
    const laterEnvelope = sourceEnvelopeAt("2032-02-02T00:00:00.000Z");
    const replay = await executor.execute(space, laterEnvelope, {
      ...emptySnapshot(),
      previousCommand: {
        envelopeHash: first.envelopeHash,
        result: first.result,
      },
    });

    expect(replay.envelopeHash).toBe(first.envelopeHash);
    expect(replay.result.status).toBe("idempotent-replay");
    expect(replay.mutation).toBeNull();
    expect(JSON.stringify(first.mutation?.rows)).toContain(
      firstEnvelope.issuedAt,
    );
    expect(JSON.stringify(first.mutation?.rows)).not.toContain(
      laterEnvelope.issuedAt,
    );
  });

  it("rejects changed content for the same ingest transition without mutation", async () => {
    const executor = new PortableLedgerCommandExecutor(hasher);
    const firstEnvelope = sourceEnvelope();
    const first = await executor.execute(space, firstEnvelope, emptySnapshot());
    expect(first.result.status).toBe("applied");
    if (first.result.status !== "applied") return;
    const changed = changedSourceEnvelope();
    const collision = await executor.execute(space, changed, {
      ...emptySnapshot(),
      previousCommand: {
        envelopeHash: first.envelopeHash,
        result: first.result,
      },
    });

    expect(changed.idempotencyKey).toBe(firstEnvelope.idempotencyKey);
    expect(collision.result).toMatchObject({
      status: "rejected",
      error: { code: "conflict" },
    });
    expect(collision.mutation).toBeNull();
  });

  it("derives disjoint IDs for the same sequence in another space", async () => {
    const executor = new PortableLedgerCommandExecutor(hasher);
    const otherSpace = createSpaceContext({
      spaceId: `spc-v1:${"8".repeat(64)}`,
      principalId: "portable-executor-test",
      authority: "interactive",
      capabilities: ["memory:read", "memory:write"],
    });
    const [first, second] = await Promise.all([
      executor.execute(
        space,
        factEnvelope("space-one", "value"),
        emptySnapshot(),
      ),
      executor.execute(
        otherSpace,
        factEnvelope("space-two", "value"),
        emptySnapshot(),
      ),
    ]);
    expect(first.result.status).toBe("applied");
    expect(second.result.status).toBe("applied");
    if (first.result.status !== "applied" || second.result.status !== "applied")
      return;
    expect(first.result.generatedResourceIds[0]).toBe(
      `fact:${SPACE_NAMESPACE}:1`,
    );
    expect(second.result.generatedResourceIds[0]).toMatch(
      /^fact:[0-9a-f]{64}:1$/u,
    );
    expect(second.result.generatedResourceIds[0]).not.toBe(
      first.result.generatedResourceIds[0],
    );
  });

  it("returns exact replay and rejects an idempotency collision without mutation", async () => {
    const executor = new PortableLedgerCommandExecutor(hasher);
    const envelope = factEnvelope("replay", "value");
    const applied = await executor.execute(space, envelope, emptySnapshot());
    expect(applied.result.status).toBe("applied");
    if (applied.result.status !== "applied") return;
    const snapshot: PortableLedgerCommandSnapshot = {
      ...emptySnapshot(),
      previousCommand: {
        envelopeHash: applied.envelopeHash,
        result: applied.result,
      },
    };
    const replay = await executor.execute(space, envelope, snapshot);
    expect(replay.result.status).toBe("idempotent-replay");
    expect(replay.mutation).toBeNull();

    const legacyReplay = await executor.execute(space, envelope, {
      ...emptySnapshot(),
      head: {
        revision: "revision:1",
        sequence: 1,
        hash: applied.result.chainHash,
      },
      previousCommand: {
        envelopeHash: applied.envelopeHash,
        result: { ...applied.result, revision: "revision:1" },
      },
    });
    expect(legacyReplay.result).toMatchObject({
      status: "idempotent-replay",
      revision: `revision:${SPACE_NAMESPACE}:1`,
    });
    expect(legacyReplay.mutation).toBeNull();
    const legacyDuplicateReplay = await executor.execute(space, envelope, {
      ...emptySnapshot(),
      head: {
        revision: "revision:1",
        sequence: 1,
        hash: applied.result.chainHash,
      },
      previousCommand: {
        envelopeHash: applied.envelopeHash,
        result: {
          protocolVersion: 1,
          status: "duplicate",
          commandId: envelope.commandId,
          revision: "revision:1",
          existingResourceId: "fact:legacy",
          dedupeFingerprint: "sha256:observation-replay",
        },
      },
    });
    expect(legacyDuplicateReplay.result).toMatchObject({
      status: "duplicate",
      revision: `revision:${SPACE_NAMESPACE}:1`,
    });

    const collision = await executor.execute(
      space,
      { ...factEnvelope("replay", "different"), commandId: "different" },
      snapshot,
    );
    expect(collision.result).toMatchObject({
      status: "rejected",
      error: { code: "conflict" },
    });
    expect(collision.mutation).toBeNull();
  });

  it("checks historical dedupe before a stale expected revision", async () => {
    const executor = new PortableLedgerCommandExecutor(hasher);
    const result = await executor.execute(
      space,
      {
        ...factEnvelope("duplicate", "value"),
        expectedRevision: "revision:1",
      },
      {
        ...emptySnapshot(),
        duplicateResourceId: "fact:historical",
      },
    );
    expect(result.result).toMatchObject({
      status: "duplicate",
      revision: `revision:${SPACE_NAMESPACE}:0`,
      existingResourceId: "fact:historical",
    });
    expect(result.mutation?.rows).toEqual([]);
  });

  it("keeps all expected revisions stale on an empty head", async () => {
    const executor = new PortableLedgerCommandExecutor(hasher);
    for (const expectedRevision of [
      "revision:0",
      `revision:${SPACE_NAMESPACE}:0`,
    ]) {
      const execution = await executor.execute(
        space,
        {
          ...factEnvelope(`empty-${expectedRevision.length}`, "value"),
          expectedRevision,
        },
        emptySnapshot(),
      );
      expect(execution.result).toMatchObject({
        status: "stale-precondition",
        currentRevision: `revision:${SPACE_NAMESPACE}:0`,
      });
    }
  });

  it("transitions legacy revision inputs to current-space revision IDs", async () => {
    const executor = new PortableLedgerCommandExecutor(hasher);
    const legacySnapshot: PortableLedgerCommandSnapshot = {
      ...emptySnapshot(),
      head: { revision: "revision:1", sequence: 1, hash: HEAD_HASH },
    };
    const fromLegacyHead = await executor.execute(
      space,
      {
        ...factEnvelope("legacy-head", "value"),
        expectedRevision: "revision:1",
      },
      legacySnapshot,
    );
    expect(fromLegacyHead.result).toMatchObject({
      status: "applied",
      revision: `revision:${SPACE_NAMESPACE}:2`,
      generatedResourceIds: [`fact:${SPACE_NAMESPACE}:2`],
    });
    const namespacedPrecondition = await executor.execute(
      space,
      {
        ...factEnvelope("namespaced-precondition", "value"),
        expectedRevision: `revision:${SPACE_NAMESPACE}:1`,
      },
      legacySnapshot,
    );
    expect(namespacedPrecondition.result.status).toBe("applied");
    const duplicate = await executor.execute(
      space,
      factEnvelope("legacy-duplicate", "value"),
      { ...legacySnapshot, duplicateResourceId: "fact:legacy" },
    );
    expect(duplicate.result).toMatchObject({
      status: "duplicate",
      revision: `revision:${SPACE_NAMESPACE}:1`,
    });
    const stale = await executor.execute(
      space,
      {
        ...factEnvelope("legacy-stale", "value"),
        expectedRevision: "revision:2",
      },
      legacySnapshot,
    );
    expect(stale.result).toMatchObject({
      status: "stale-precondition",
      currentRevision: `revision:${SPACE_NAMESPACE}:1`,
    });

    const namespacedSnapshot: PortableLedgerCommandSnapshot = {
      ...emptySnapshot(),
      head: {
        revision: `revision:${SPACE_NAMESPACE}:1`,
        sequence: 1,
        hash: HEAD_HASH,
      },
    };
    const legacyPrecondition = await executor.execute(
      space,
      {
        ...factEnvelope("legacy-precondition", "value"),
        expectedRevision: "revision:1",
      },
      namespacedSnapshot,
    );
    expect(legacyPrecondition.result.status).toBe("applied");
  });

  it("rejects foreign-space new revisions in snapshots and preconditions", async () => {
    const executor = new PortableLedgerCommandExecutor(hasher);
    const foreignNamespace = "f".repeat(64);
    await expect(
      executor.execute(space, factEnvelope("foreign-head", "value"), {
        ...emptySnapshot(),
        head: {
          revision: `revision:${foreignNamespace}:1`,
          sequence: 1,
          hash: HEAD_HASH,
        },
      }),
    ).rejects.toEqual(new PortableLedgerExecutionError());

    const stale = await executor.execute(
      space,
      {
        ...factEnvelope("foreign-precondition", "value"),
        expectedRevision: `revision:${foreignNamespace}:1`,
      },
      {
        ...emptySnapshot(),
        head: {
          revision: `revision:${SPACE_NAMESPACE}:1`,
          sequence: 1,
          hash: HEAD_HASH,
        },
      },
    );
    expect(stale.result).toMatchObject({
      status: "stale-precondition",
      currentRevision: `revision:${SPACE_NAMESPACE}:1`,
    });
  });

  it("fails closed on malformed provider snapshots with one fixed error", async () => {
    const executor = new PortableLedgerCommandExecutor(hasher);
    await expect(
      executor.execute(space, factEnvelope("bad-snapshot", "value"), {
        ...emptySnapshot(),
        selectedFactIsCurrent: "provider-canary" as unknown as boolean,
      }),
    ).rejects.toEqual(new PortableLedgerExecutionError());
  });
});

function emptySnapshot(): PortableLedgerCommandSnapshot {
  return {
    head: { revision: null, sequence: 0, hash: null },
    previousCommand: null,
    duplicateResourceId: null,
    logicalCurrentFact: null,
    selectedFact: null,
    selectedFactIsCurrent: false,
  };
}

function factEnvelope(suffix: string, value: string): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: `command-${suffix}`,
    idempotencyKey: `idempotency-${suffix}`,
    issuedAt: "2031-01-01T00:00:00.000Z",
    command: {
      type: "assert-fact",
      fact: {
        entityId: "entity-one",
        path: "/profile",
        attribute: "label",
        value: { type: "string", value },
      },
      provenance: {
        kind: "interactive",
        sourceId: `source-${suffix}`,
        observedAt: "2031-01-01T00:00:00.000Z",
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
    issuedAt: "2031-01-01T00:00:00.000Z",
    command: {
      type: "ingest-source-page",
      connectorInstanceId: "connector-instance",
      commit: {
        formatVersion: 1,
        changes: [
          {
            type: "quarantined",
            externalId: "quarantined-source",
            revision: "source-revision-one",
            observedAt: "2031-01-01T00:00:00.000Z",
            generation: 1,
            reasonCode: "secret-detected",
            categoryCodes: ["body"],
          },
          {
            type: "delete",
            externalId: "deleted-source",
            revision: "source-revision-two",
            observedAt: "2031-01-01T00:00:00.000Z",
            generation: 2,
          },
        ],
        candidateCheckpoint: {
          connectorId: "connector-instance",
          cursor: {
            connectorId: "connector-instance",
            position: { offset: 2 },
            sequence: 2,
          },
          pageId: "source-page",
          eventCount: 2,
          observedAt: "2031-01-01T00:00:00.000Z",
        },
      },
    },
  };
}

function sourceEnvelopeAt(acceptedAt: string): LedgerCommandEnvelope {
  const envelope = sourceEnvelope();
  if (envelope.command.type !== "ingest-source-page") return envelope;
  return {
    ...envelope,
    issuedAt: acceptedAt,
    command: {
      ...envelope.command,
      commit: {
        ...envelope.command.commit,
        changes: envelope.command.commit.changes.map((change) =>
          change.type === "upsert"
            ? {
                ...change,
                manifest: { ...change.manifest, observedAt: acceptedAt },
              }
            : { ...change, observedAt: acceptedAt },
        ),
        candidateCheckpoint: {
          ...envelope.command.commit.candidateCheckpoint,
          observedAt: acceptedAt,
        },
      },
    },
  };
}

function changedSourceEnvelope(): LedgerCommandEnvelope {
  const envelope = sourceEnvelope();
  if (envelope.command.type !== "ingest-source-page") return envelope;
  const [first, ...rest] = envelope.command.commit.changes;
  if (first === undefined || first.type !== "quarantined") return envelope;
  return {
    ...envelope,
    commandId: "command-source-page-changed",
    command: {
      ...envelope.command,
      commit: {
        ...envelope.command.commit,
        changes: [{ ...first, revision: "changed-revision" }, ...rest],
      },
    },
  };
}

async function checksum(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `sha256:${hex}`;
}

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => canonical(item)).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(",")}}`;
}
