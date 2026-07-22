import { describe, expect, it } from "vitest";

import {
  ContractError,
  createSpaceContext,
  type FactQueryStore,
  type FactRecord,
  type HealthProvider,
  type SearchIndexStatusProvider,
  type SpaceContext,
} from "@memory-cortex/contracts";

import {
  HealthService,
  MemoryQueryService,
  SearchIndexStatusService,
} from "../src/index.js";

const OBSERVED_AT = "2033-04-05T06:07:08.000Z";

function space(
  capabilities: readonly ("memory:read" | "operations:read")[],
): SpaceContext {
  return createSpaceContext({
    spaceId: "space:synthetic",
    principalId: "principal:synthetic",
    authority: "interactive",
    capabilities,
  });
}

function pendingFact(
  authority: FactRecord["authority"] = "connector",
): FactRecord {
  return {
    factId: "fact:pending",
    factUuid: "uuid:pending",
    entityId: "entity:pending",
    path: "/synthetic",
    attribute: "value",
    value: { type: "string", value: "synthetic" },
    valueHash: "sha256:value",
    authority,
    confidence: 0.7,
    assertedAt: OBSERVED_AT,
    provenance: {
      kind: authority === "connector" ? "connector" : "session",
      sourceId: "source:synthetic",
      observedAt: OBSERVED_AT,
    },
    tombstone: false,
    chainSequence: 2,
    chainHash: "sha256:chain",
  };
}

describe("portable memory query and operations services", () => {
  it("lists only source-of-truth lower-authority pending facts", async () => {
    const facts: FactQueryStore = {
      async listPending(context, request) {
        expect(context.spaceId).toBe("space:synthetic");
        expect(request).toEqual({ limit: 20 });
        return {
          protocolVersion: 1,
          facts: [pendingFact()],
          nextCursor: "next:opaque",
        };
      },
    };
    const result = await new MemoryQueryService(
      space(["memory:read"]),
      facts,
    ).pending({ limit: 20 });
    expect(result.facts[0]?.authority).toBe("connector");
    expect(result.nextCursor).toBe("next:opaque");
  });

  it("rejects unauthorized reads and invalid repository claims", async () => {
    const facts: FactQueryStore = {
      async listPending() {
        return { protocolVersion: 1, facts: [pendingFact("interactive")] };
      },
    };
    await expect(
      new MemoryQueryService(space([]), facts).pending({ limit: 10 }),
    ).rejects.toMatchObject({
      constructor: ContractError,
      error: { code: "forbidden" },
    });
    await expect(
      new MemoryQueryService(space(["memory:read"]), facts).pending({
        limit: 10,
      }),
    ).rejects.toThrow("FactQueryStore returned a non-pending fact");
  });

  it("returns sanitized health and index status only with operations access", async () => {
    const health: HealthProvider = {
      async health(context) {
        expect(context.spaceId).toBe("space:synthetic");
        return {
          protocolVersion: 1,
          status: "healthy",
          components: [{ name: "ledger", status: "healthy", code: "ok" }],
        };
      },
    };
    const indexes: SearchIndexStatusProvider = {
      async indexStatus() {
        return {
          protocolVersion: 1,
          status: "ready",
          lexical: { status: "ready", code: "ok" },
          vector: null,
          code: "ok",
        };
      },
    };
    const context = space(["operations:read"]);
    await expect(
      new HealthService(context, health).health(),
    ).resolves.toMatchObject({
      status: "healthy",
    });
    await expect(
      new SearchIndexStatusService(context, indexes).indexStatus(),
    ).resolves.toMatchObject({ status: "ready" });
    await expect(
      new HealthService(space(["memory:read"]), health).health(),
    ).rejects.toMatchObject({ error: { code: "forbidden" } });
  });
});
