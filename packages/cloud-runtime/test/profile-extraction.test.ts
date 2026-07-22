import {
  FactRecordSchema,
  createSpaceContext,
  type ExtractionResult,
  type SpaceContext,
} from "@memory-cortex/contracts";
import { describe, expect, it, vi } from "vitest";

import type {
  CloudRuntimeCompositionEnvironment,
  ComposedSpaceRuntime,
} from "../src/compose.js";
import {
  ProjectionReconciler,
  ProjectingSingleWriter,
} from "../src/compose.js";
import { CloudflareSpaceBudgetClient } from "../src/budget.js";
import {
  ExtractionSubmissionError,
  executeExtractionSubmission,
} from "../src/extraction-submission.js";
import { cloudRuntimeDeploymentManifest } from "../src/deployment-manifest.js";
import {
  CONNECTOR_LEDGER_PATH,
  MAX_CONNECTOR_LEDGER_REQUEST_BYTES,
} from "../src/connector-ledger.js";
import { CloudRuntimeHealthProvider } from "../src/providers.js";

const miner = createSpaceContext({
  spaceId: `spc-v1:${"e".repeat(64)}`,
  principalId: "service-token-miner",
  authority: "session-miner",
  capabilities: ["memory:write"],
});
const PROJECTED_FACT_ID = `fact:${"a".repeat(64)}:1`;

describe("explicit runtime profiles", () => {
  it("advertises exact resource requirements without AI or Vectorize", () => {
    const exact = cloudRuntimeDeploymentManifest.runtimeProfiles.find(
      ({ id }) => id === "exact-only",
    );
    const hybrid = cloudRuntimeDeploymentManifest.runtimeProfiles.find(
      ({ id }) => id === "codex-hybrid",
    );
    const native = cloudRuntimeDeploymentManifest.runtimeProfiles.find(
      ({ id }) => id === "cloud-native",
    );
    expect(exact).toMatchObject({ extraction: "none", embeddings: "none" });
    expect(exact?.coreBindingNames).not.toContain("AI");
    expect(exact?.coreBindingNames).not.toContain("VECTOR");
    expect(exact?.coreVariableNames).not.toContain("EXTRACTION_MODEL");
    expect(hybrid).toMatchObject({
      extraction: "local-evidence-submission",
      embeddings: "workers-ai",
    });
    expect(hybrid?.coreBindingNames).toEqual(
      expect.arrayContaining(["AI", "VECTOR"]),
    );
    expect(hybrid?.coreVariableNames).not.toContain("EXTRACTION_MODEL");
    expect(native).toMatchObject({
      extraction: "workers-ai",
      embeddings: "workers-ai",
    });
    expect(native?.coreVariableNames).toContain("EXTRACTION_MODEL");
    expect(
      cloudRuntimeDeploymentManifest.httpEndpoints.find(
        ({ path }) => path === CONNECTOR_LEDGER_PATH,
      ),
    ).toEqual({
      method: "POST",
      path: CONNECTOR_LEDGER_PATH,
      profiles: ["cloud-native", "codex-hybrid", "exact-only"],
      maxRequestBytes: MAX_CONNECTOR_LEDGER_REQUEST_BYTES,
      requiredRole: "ingest",
    });
    for (const profile of cloudRuntimeDeploymentManifest.runtimeProfiles)
      expect(profile.credentialRoles).toContain("ingest");
  });

  it("reports lexical readiness and semantic unavailability in exact-only mode", async () => {
    const provider = new CloudRuntimeHealthProvider(
      {
        prepare(query: string) {
          return {
            bind() {
              return this;
            },
            async first<T>() {
              return (
                query.includes("SUM(") ? { pending: 0, failed: 0 } : { ok: 1 }
              ) as T;
            },
            async all<T>() {
              return { success: true, results: [] as T[] };
            },
            async run<T>() {
              return { success: true, results: [] as T[] };
            },
            async raw<T>() {
              return [] as T[];
            },
          };
        },
        async batch() {
          return [];
        },
        async exec() {
          return { count: 0, duration: 0 };
        },
      },
      {
        async head() {
          return null;
        },
      } as never,
      {},
    );
    await expect(provider.health(interactiveSpace())).resolves.toMatchObject({
      status: "degraded",
      components: expect.arrayContaining([
        { name: "d1", status: "healthy", code: "d1-available" },
        {
          name: "vector",
          status: "unavailable",
          code: "vector-unavailable",
        },
      ]),
    });
    await expect(provider.indexStatus(interactiveSpace())).resolves.toEqual({
      protocolVersion: 1,
      status: "degraded",
      lexical: { status: "ready", code: "lexical-ready" },
      vector: null,
      code: "semantic-unavailable",
    });
  });

  it("projects exact-only mutations to authoritative documents and lexical only", async () => {
    const lexical = vi.fn(async () => undefined);
    const vectorDelete = vi.fn(async () => {
      throw new Error("vector must not be called");
    });
    const vectorUpsert = vi.fn(async () => {
      throw new Error("vector must not be called");
    });
    const embed = vi.fn(async () => {
      throw new Error("embedder must not be called");
    });
    const ready = vi.fn(async () => true);
    let claimed = false;
    const projections = {
      markPending: async () => undefined,
      acquireProjectionSpace: async () => true,
      releaseProjectionSpace: async () => undefined,
      claimProjection: async (_space: SpaceContext, leaseToken: string) => {
        if (claimed) return null;
        claimed = true;
        return {
          spaceId: miner.spaceId,
          factId: PROJECTED_FACT_ID,
          generation: 0,
          attemptCount: 1,
          leaseToken,
        };
      },
      completeProjection: ready,
      failProjection: async () => true,
      retireDocument: async () => undefined,
      retireLogicalFact: async () => undefined,
      upsertFact: async () => ({
        documentId: PROJECTED_FACT_ID,
        entityId: "entity-one",
        title: "Entity decision",
        excerpt: "Decision alpha",
        sourceKind: "session",
        metadata: {},
        provenance: [projectedFact().provenance],
      }),
    } as never;
    const ledger = {
      async read() {
        return { type: "fact", fact: projectedFact() };
      },
    } as never;
    const reconciler = new ProjectionReconciler({
      space: miner,
      ledger,
      projections,
      lexical: { apply: lexical } as never,
      vector: {
        deleteExact: vectorDelete,
        upsert: vectorUpsert,
      } as never,
      embedder: { embed } as never,
      semantic: false,
      model: "exact-only",
      generation: 0,
      ids: { generate: () => "projection-lease:synthetic" },
    });
    const writer = new ProjectingSingleWriter({
      space: miner,
      base: {
        async submit() {
          return {
            protocolVersion: 1,
            status: "applied",
            commandId: "command-one",
            revision: "revision-one",
            chainSequence: 1,
            chainHash: `sha256:${"c".repeat(64)}`,
            generatedResourceIds: [PROJECTED_FACT_ID],
          };
        },
      },
      budgets: new CloudflareSpaceBudgetClient({
        getByName: () => ({
          consumeSerialized: async () =>
            JSON.stringify({
              format: "memory-cortex/budget/v1",
              allowed: true,
              remaining: 10,
              retryAfterMs: 0,
            }),
        }),
      }),
      projections,
      generation: 0,
      reconciler,
    });
    await expect(
      writer.submit(miner, {
        protocolVersion: 1,
        commandId: "command-one",
        idempotencyKey: "idempotency-one",
        issuedAt: "2030-01-01T00:00:00.000Z",
        command: {
          type: "assert-fact",
          fact: {
            entityId: "entity-one",
            path: "/profile",
            attribute: "decision",
            value: { type: "string", value: "Decision alpha" },
          },
          provenance: {
            kind: "session",
            sourceId: "source-one",
            observedAt: "2030-01-01T00:00:00.000Z",
          },
          dedupeFingerprint: `sha256:${"d".repeat(64)}`,
        },
      }),
    ).resolves.toMatchObject({ status: "applied" });
    expect(lexical).toHaveBeenCalledOnce();
    expect(ready).toHaveBeenCalledOnce();
    expect(vectorDelete).not.toHaveBeenCalled();
    expect(vectorUpsert).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
  });
});

describe("profile-gated local extraction", () => {
  it("accepts only evidence-bearing codex output and overwrites model provenance", async () => {
    const assertions: unknown[] = [];
    const result = await executeExtractionSubmission(
      environment("codex-hybrid"),
      miner,
      submission("Decision alpha", extraction("Decision alpha")),
      {
        compose: () =>
          fakeRuntime("codex-hybrid", null, async (fact, provenance) => {
            assertions.push({ fact, provenance });
            return { status: "applied", generatedResourceIds: ["fact-one"] };
          }),
      },
    );
    expect(result).toMatchObject({ accepted: 1, refusedEvidence: 0 });
    expect(assertions).toHaveLength(1);
    expect(assertions[0]).toMatchObject({
      provenance: {
        kind: "session",
        observedAt: "2030-01-01T00:00:00.000Z",
      },
    });
    expect(JSON.stringify(assertions[0])).not.toContain("attacker-provenance");

    const refused = await executeExtractionSubmission(
      environment("codex-hybrid"),
      miner,
      submission("Different source", extraction("Missing evidence")),
      { compose: () => fakeRuntime("codex-hybrid", null, vi.fn()) },
    );
    expect(refused).toMatchObject({ accepted: 0, refusedEvidence: 1 });
  });

  it("scrubs the complete source before Workers AI and quarantines private keys", async () => {
    const canary = `api_key_${"z".repeat(32)}`;
    let providerText = "";
    const runtime = fakeRuntime(
      "cloud-native",
      {
        async extract(input) {
          providerText = input.text;
          return extraction("Decision alpha");
        },
      },
      async () => ({ status: "duplicate", generatedResourceIds: [] }),
    );
    const result = await executeExtractionSubmission(
      environment("cloud-native"),
      miner,
      {
        format: "memory-cortex/local-extraction",
        version: 1,
        sessionId: "session-cloud",
        observedAt: "2030-01-01T00:00:00.000Z",
        sourceText: `Decision alpha api_key=${canary}`,
      },
      { compose: () => runtime },
    );
    expect(result.accepted).toBe(1);
    expect(providerText).toContain("Decision alpha");
    expect(providerText).not.toContain(canary);

    let composed = false;
    await expect(
      executeExtractionSubmission(
        environment("cloud-native"),
        miner,
        {
          format: "memory-cortex/local-extraction",
          version: 1,
          sessionId: "session-quarantine",
          observedAt: "2030-01-01T00:00:00.000Z",
          sourceText: [
            "-----BEGIN ",
            "PRIVATE KEY-----\n",
            "synthetic-private-material\n",
            "-----END ",
            "PRIVATE KEY-----",
          ].join(""),
        },
        {
          compose: () => {
            composed = true;
            return runtime;
          },
        },
      ),
    ).rejects.toBeInstanceOf(ExtractionSubmissionError);
    expect(composed).toBe(false);
  });

  it("rejects exact-only and non-session-miner callers before composition", async () => {
    let composed = false;
    await expect(
      executeExtractionSubmission(
        environment("exact-only"),
        miner,
        submission("Decision", extraction("Decision")),
        {
          compose: () => {
            composed = true;
            return fakeRuntime("exact-only", null, vi.fn());
          },
        },
      ),
    ).rejects.toMatchObject({ code: "extraction-profile-disabled" });
    expect(composed).toBe(false);
    await expect(
      executeExtractionSubmission(
        environment("codex-hybrid"),
        interactiveSpace(),
        submission("Decision", extraction("Decision")),
      ),
    ).rejects.toMatchObject({ code: "session-miner-required" });
  });
});

function environment(profile: string): CloudRuntimeCompositionEnvironment {
  return { RUNTIME_PROFILE: profile } as CloudRuntimeCompositionEnvironment;
}

function submission(sourceText: string, result: ExtractionResult) {
  return {
    format: "memory-cortex/local-extraction",
    version: 1,
    sessionId: "session-local",
    observedAt: "2030-01-01T00:00:00.000Z",
    sourceText,
    result,
  };
}

function extraction(evidence: string): ExtractionResult {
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
        evidence,
        provenance: {
          kind: "interactive",
          sourceId: "attacker-provenance",
          observedAt: "2030-01-01T00:00:00.000Z",
        },
      },
    ],
  };
}

function projectedFact() {
  return FactRecordSchema.parse({
    factId: PROJECTED_FACT_ID,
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
      sourceId: "source-one",
      observedAt: "2030-01-01T00:00:00.000Z",
    },
    tombstone: false,
    chainSequence: 1,
    chainHash: `sha256:${"b".repeat(64)}`,
  });
}

function fakeRuntime(
  profile: "cloud-native" | "codex-hybrid" | "exact-only",
  extractor: ComposedSpaceRuntime["extractor"],
  assertFact: (...arguments_: readonly unknown[]) => Promise<unknown>,
): ComposedSpaceRuntime {
  return {
    profile,
    extractor,
    ledger: { assertFact } as never,
  } as unknown as ComposedSpaceRuntime;
}

function interactiveSpace(): SpaceContext {
  return createSpaceContext({
    spaceId: `spc-v1:${"f".repeat(64)}`,
    principalId: "interactive",
    authority: "interactive",
    capabilities: ["memory:read", "memory:write"],
  });
}
