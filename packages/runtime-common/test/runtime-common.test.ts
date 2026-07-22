import {
  FactRecordSchema,
  createSpaceContext,
  type ExtractionResult,
  type LedgerCommandResult,
  type LedgerRead,
  type SpaceContext,
} from "@memory-cortex/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  ExtractionIngestError,
  ExtractionIngestService,
  ProjectionReconciler,
  ProjectingSingleWriter,
  prepareExtractionIngestRequest,
} from "../src/index.js";

const space = createSpaceContext({
  spaceId: `spc-v1:${"e".repeat(64)}`,
  principalId: "runtime-common-test",
  authority: "session-miner",
  capabilities: ["memory:write"],
});
const factId = `fact:${"a".repeat(64)}:1`;

describe("provider-neutral projection orchestration", () => {
  it("preserves the durable result and projection call order", async () => {
    const calls: string[] = [];
    const result = appliedResult();
    const writer = new ProjectingSingleWriter({
      space,
      budgets: {
        async consume() {
          calls.push("budget");
        },
      },
      base: {
        async submit() {
          calls.push("ledger");
          return result;
        },
      },
      projections: {
        async markPending(
          _space: SpaceContext,
          resourceId: string,
          generation: number,
        ) {
          calls.push(`pending:${resourceId}:${generation}`);
          if (resourceId === factId)
            throw new Error("ambiguous persistence result");
        },
      } as never,
      generation: 7,
      reconciler: {
        async reconcileSpace(limit) {
          calls.push(`reconcile:${String(limit)}`);
          throw new Error("ambiguous reconciliation result");
        },
      },
    });

    const returned = await writer.submit(space, {} as never);

    expect(returned).toBe(result);
    expect(calls).toEqual([
      "budget",
      "ledger",
      `pending:${factId}:7`,
      "pending:desired-work:2:7",
      "reconcile:3",
    ]);
  });

  it("projects an exact-only fact without touching the model plane", async () => {
    const lexical = vi.fn(async () => undefined);
    const vector = vi.fn(async () => {
      throw new Error("semantic adapter must remain unused");
    });
    const embed = vi.fn(async () => {
      throw new Error("embedder must remain unused");
    });
    let claimed = false;
    const repository = {
      async acquireProjectionSpace() {
        return true;
      },
      async releaseProjectionSpace() {},
      async claimProjection(_space: SpaceContext, leaseToken: string) {
        if (claimed) return null;
        claimed = true;
        return {
          spaceId: space.spaceId,
          factId,
          generation: 0,
          attemptCount: 1,
          leaseToken,
        };
      },
      async completeProjection() {
        return true;
      },
      async failProjection() {
        return true;
      },
      async upsertFact() {
        return {
          documentId: factId,
          entityId: "entity-one",
          excerpt: "Decision alpha",
          sourceKind: "session",
          metadata: {},
          provenance: [storedFact().provenance],
        };
      },
    } as never;
    const reconciler = new ProjectionReconciler({
      space,
      projections: repository,
      ledger: {
        async read(_space: SpaceContext, request: LedgerRead) {
          return request.type === "get-fact"
            ? { type: "fact", fact: storedFact() }
            : { type: "fact", fact: storedFact() };
        },
      } as never,
      lexical: { apply: lexical } as never,
      vector: { upsert: vector, deleteExact: vector } as never,
      embedder: { embed } as never,
      semantic: false,
      model: "exact-only",
      generation: 0,
      ids: { generate: () => "projection-lease:synthetic" },
    });

    await expect(reconciler.reconcileSpace()).resolves.toBe(1);
    expect(lexical).toHaveBeenCalledOnce();
    expect(vector).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
  });

  it("keeps a long fact intact for storage and lexical search while bounding only its semantic input", async () => {
    const fullText = `${"memory ".repeat(1_000)}😀canonical-tail`;
    const fact = FactRecordSchema.parse({
      ...storedFact(),
      value: { type: "string", value: fullText },
    });
    const lexicalBodies: string[] = [];
    const embeddedInputs: string[] = [];
    let storedExcerpt = "";
    let ready = false;
    let claimed = false;
    const repository = {
      async acquireProjectionSpace() {
        return true;
      },
      async releaseProjectionSpace() {},
      async claimProjection(_space: SpaceContext, leaseToken: string) {
        if (claimed) return null;
        claimed = true;
        return {
          spaceId: space.spaceId,
          factId,
          generation: 0,
          attemptCount: 1,
          leaseToken,
        };
      },
      async completeProjection() {
        ready = true;
        return true;
      },
      async failProjection() {
        return true;
      },
      async upsertFact() {
        storedExcerpt = fullText;
        return {
          documentId: factId,
          entityId: fact.entityId,
          excerpt: fullText,
          sourceKind: "session",
          metadata: {},
          provenance: [fact.provenance],
        };
      },
    } as never;
    const reconciler = new ProjectionReconciler({
      space,
      projections: repository,
      ledger: {
        async read() {
          return { type: "fact", fact };
        },
      } as never,
      lexical: {
        async apply(
          _space: SpaceContext,
          mutation: { documents?: { body: string }[] },
        ) {
          lexicalBodies.push(
            ...(mutation.documents ?? []).map(({ body }) => body),
          );
        },
      } as never,
      vector: { async upsert() {}, async deleteExact() {} } as never,
      embedder: {
        async embed(inputs: readonly string[]) {
          embeddedInputs.push(...inputs);
          return inputs.map(() => new Float32Array([1, 0]));
        },
      } as never,
      semantic: true,
      model: "bounded-semantic-fixture",
      generation: 0,
      ids: { generate: () => "projection-lease:bounded-fact" },
    });

    await expect(reconciler.reconcileSpace()).resolves.toBe(1);
    expect(ready).toBe(true);
    expect(storedExcerpt).toBe(fullText);
    expect(lexicalBodies).toEqual([fullText]);
    expect(embeddedInputs).toHaveLength(1);
    expect(new TextEncoder().encode(embeddedInputs[0] ?? "").byteLength).toBe(
      4_096,
    );
    expect(embeddedInputs[0]).not.toContain("canonical-tail");
  });

  it("keeps source chunk text intact while bounding its semantic embedding context", async () => {
    const storedText = `${"source ".repeat(900)}stored-tail`;
    const embeddingText = `Context heading\n\n${storedText}😀embedding-tail`;
    const embeddedInputs: string[] = [];
    let persistedEmbeddingText = "";
    let lexicalBody = "";
    let claimed = false;
    const workId = "desired-work:2";
    const work = {
      workId,
      sequence: 2,
      connectorInstanceId: "connector-fixture",
      sourceManifestId: "manifest-fixture",
      changeIndex: 0,
      change: {
        type: "upsert",
        manifest: {
          externalId: "source-fixture",
          source: "filesystem",
          revision: "revision-one",
          sourceTimestamp: "2030-01-01T00:00:00.000Z",
          observedAt: "2030-01-01T00:00:00.000Z",
          contentHash: `sha256:${"c".repeat(64)}`,
          generation: 1,
          metadata: { label: "Long source" },
          chunkIds: ["chunk-one"],
        },
        chunks: [
          {
            chunkId: "chunk-one",
            ordinal: 0,
            contentHash: `sha256:${"d".repeat(64)}`,
            storedText,
            embeddingText,
            location: {
              kind: "prose",
              start: 0,
              endExclusive: storedText.length,
            },
            metadata: {},
          },
        ],
      },
    } as const;
    const repository = {
      async acquireProjectionSpace() {
        return true;
      },
      async releaseProjectionSpace() {},
      async claimProjection(_space: SpaceContext, leaseToken: string) {
        if (claimed) return null;
        claimed = true;
        return {
          spaceId: space.spaceId,
          factId: workId,
          generation: 0,
          attemptCount: 1,
          leaseToken,
        };
      },
      async completeProjection() {
        return true;
      },
      async failProjection() {
        return true;
      },
      async loadDesiredWork() {
        return work;
      },
      async isCurrentDesiredWork() {
        return true;
      },
      async listCurrentSourceDocumentIds() {
        return [];
      },
      async upsertSourceDocuments(
        _space: SpaceContext,
        _work: unknown,
        documents: readonly { embeddingText: string }[],
      ) {
        persistedEmbeddingText = documents[0]?.embeddingText ?? "";
      },
    } as never;
    const reconciler = new ProjectionReconciler({
      space,
      projections: repository,
      ledger: {} as never,
      lexical: {
        async apply(
          _space: SpaceContext,
          mutation: { documents?: { body: string }[] },
        ) {
          lexicalBody = mutation.documents?.[0]?.body ?? lexicalBody;
        },
      } as never,
      vector: { async upsert() {}, async deleteExact() {} } as never,
      embedder: {
        async embed(inputs: readonly string[]) {
          embeddedInputs.push(...inputs);
          return inputs.map(() => new Float32Array([1, 0]));
        },
      } as never,
      semantic: true,
      model: "bounded-semantic-fixture",
      generation: 0,
      ids: { generate: () => "projection-lease:bounded-source" },
    });

    await expect(reconciler.reconcileSpace()).resolves.toBe(1);
    expect(persistedEmbeddingText).toBe(embeddingText);
    expect(lexicalBody).toBe(storedText);
    expect(new TextEncoder().encode(embeddedInputs[0] ?? "").byteLength).toBe(
      4_096,
    );
    expect(embeddedInputs[0]).not.toContain("embedding-tail");
  });
});

describe("provider-neutral extraction ingest", () => {
  it("scrubs before provider use and asserts only source-backed facts", async () => {
    const canary = `api_key_${"z".repeat(32)}`;
    let providerText = "";
    const assertions: unknown[] = [];
    const service = new ExtractionIngestService({
      space,
      extractor: {
        async extract(input) {
          providerText = input.text;
          return extractionResult();
        },
      },
      hasher: {
        async digestJson() {
          return `sha256:${"f".repeat(64)}`;
        },
      } as never,
      ledger: {
        async assertFact(fact, provenance) {
          assertions.push({ fact, provenance });
          return { status: "applied" } as LedgerCommandResult;
        },
      },
    });

    const result = await service.ingest({
      sessionId: "session-one",
      observedAt: "2030-01-01T00:00:00.000Z",
      sourceText: `Decision alpha api_key=${canary}`,
      extraction: { kind: "provider" },
    });

    expect(providerText).toContain("Decision alpha");
    expect(providerText).not.toContain(canary);
    expect(result).toEqual({
      format: "memory-cortex/extraction-result",
      version: 1,
      accepted: 1,
      refusedEvidence: 1,
      refusedSecret: 0,
      ledgerRejected: 0,
    });
    expect(assertions).toHaveLength(1);
    expect(assertions[0]).toMatchObject({
      provenance: {
        kind: "session",
        sourceId: `sha256:${"f".repeat(64)}`,
        observedAt: "2030-01-01T00:00:00.000Z",
      },
    });
    expect(JSON.stringify(assertions[0])).not.toContain("model-provenance");
  });

  it("quarantines private-key input before any provider or ledger call", () => {
    expect(() =>
      prepareExtractionIngestRequest({
        sessionId: "session-private-key",
        observedAt: "2030-01-01T00:00:00.000Z",
        sourceText: [
          "-----BEGIN ",
          "PRIVATE KEY-----\n",
          "synthetic-private-material\n",
          "-----END ",
          "PRIVATE KEY-----",
        ].join(""),
        extraction: { kind: "provider" },
      }),
    ).toThrowError(
      expect.objectContaining<Partial<ExtractionIngestError>>({
        code: "extraction-input-invalid",
      }),
    );
  });

  it("carries the provider's own failure code through the ingest error", async () => {
    const service = failingService(
      Object.assign(new Error("provider exploded"), {
        code: "response-too-large",
      }),
    );

    await expect(
      service.ingest({
        sessionId: "session-oversized",
        observedAt: "2030-01-01T00:00:00.000Z",
        sourceText: "An oversized capture that the provider refused.",
        extraction: { kind: "provider" },
      }),
    ).rejects.toThrowError(
      expect.objectContaining<Partial<ExtractionIngestError>>({
        code: "extraction-provider-unavailable",
        // Collapsing this to the code alone is what made a 47% loss invisible.
        reason: "response-too-large",
      }),
    );
  });

  it("refuses a reason that is not a bare code", async () => {
    for (const code of [
      "/Users/operator/Dropbox/client-budget.xlsx",
      "Alex approved the vendor risk position",
      "RESPONSE_TOO_LARGE",
      // Lower kebab-case, so a shape filter alone would have let it through.
      "sk-live-0123456789abcdef",
      "a".repeat(33),
      "",
      42,
    ]) {
      const service = failingService(
        Object.assign(new Error("provider exploded"), { code }),
      );

      await expect(
        service.ingest({
          sessionId: "session-hostile",
          observedAt: "2030-01-01T00:00:00.000Z",
          sourceText: "A capture whose provider returned a hostile code.",
          extraction: { kind: "provider" },
        }),
      ).rejects.toThrowError(
        expect.objectContaining<Partial<ExtractionIngestError>>({
          reason: "extraction-provider-unavailable",
        }),
      );
    }
  });

  it("defaults the reason to the code when no cause is supplied", () => {
    expect(new ExtractionIngestError("session-miner-required").reason).toBe(
      "session-miner-required",
    );
  });
});

function failingService(failure: unknown): ExtractionIngestService {
  return new ExtractionIngestService({
    space,
    extractor: {
      async extract() {
        throw failure;
      },
    },
    hasher: {
      async digestJson() {
        return `sha256:${"f".repeat(64)}`;
      },
    } as never,
    ledger: {
      async assertFact() {
        return { status: "applied" } as LedgerCommandResult;
      },
    },
  });
}

function appliedResult(): LedgerCommandResult {
  return {
    protocolVersion: 1,
    status: "applied",
    commandId: "command-one",
    revision: "revision-one",
    chainSequence: 1,
    chainHash: `sha256:${"b".repeat(64)}`,
    generatedResourceIds: [factId, "desired-work:2", "not-projectable"],
  };
}

function extractionResult(): ExtractionResult {
  return {
    model: "synthetic-extractor",
    warnings: [],
    facts: [
      {
        fact: {
          entityId: "entity-one",
          path: "/profile",
          attribute: "decision",
          value: { type: "string", value: "Decision alpha" },
        },
        confidence: 0.9,
        evidence: "Decision alpha",
        provenance: {
          kind: "interactive",
          sourceId: "model-provenance",
          observedAt: "2030-01-01T00:00:00.000Z",
        },
      },
      {
        fact: {
          entityId: "entity-two",
          path: "/profile",
          attribute: "decision",
          value: { type: "string", value: "Missing evidence" },
        },
        confidence: 0.8,
        evidence: "Missing evidence",
        provenance: {
          kind: "interactive",
          sourceId: "model-provenance",
          observedAt: "2030-01-01T00:00:00.000Z",
        },
      },
    ],
  };
}

function storedFact() {
  return FactRecordSchema.parse({
    factId,
    factUuid: "uuid-one",
    entityId: "entity-one",
    path: "/profile",
    attribute: "decision",
    value: { type: "string", value: "Decision alpha" },
    valueHash: `sha256:${"a".repeat(64)}`,
    authority: "session-miner",
    confidence: 0.9,
    assertedAt: "2030-01-01T00:00:00.000Z",
    provenance: {
      kind: "session",
      sourceId: "session-one",
      observedAt: "2030-01-01T00:00:00.000Z",
    },
    tombstone: false,
    chainSequence: 1,
    chainHash: `sha256:${"b".repeat(64)}`,
  });
}
