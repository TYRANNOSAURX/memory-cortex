import {
  FactRecordSchema,
  createSpaceContext,
  type FactRecord,
  type JsonValue,
  type LedgerRead,
  type LedgerReadResult,
  type LedgerRow,
  type LedgerScan,
  type SpaceContext,
} from "@memory-cortex/contracts";
import { describe, expect, it } from "vitest";

import { MemoryInspectionService } from "../src/memory/inspection-service.js";

const NOW = "2031-03-04T00:00:00.000Z";

describe("MemoryInspectionService", () => {
  it("browses canonical facts with current-state filtering and page facets", async () => {
    const first = fact(1, "fact:one", "old");
    const second = fact(3, "fact:two", "new", {
      replacesFactId: first.factId,
    });
    const pending = fact(5, "fact:pending", "review me", {
      entityId: "entity:pending",
      authority: "connector",
      provenanceKind: "connector",
    });
    const service = inspection([first, second, pending]);

    const page = await service.list({ limit: 10 });

    expect(page.facts.map(({ fact: item }) => item.factId)).toEqual([
      "fact:two",
      "fact:pending",
    ]);
    expect(page.facets).toMatchObject({
      scope: "page",
      authorities: { interactive: 1, connector: 1 },
      provenanceKinds: { interactive: 1, connector: 1 },
      statuses: { current: 2 },
      valueTypes: { string: 2 },
    });

    const history = await service.list({
      limit: 10,
      filters: { status: "superseded", authorities: ["interactive"] },
    });
    expect(history.facts).toEqual([{ fact: first, status: "superseded" }]);
  });

  it("returns a bounded newest-first history and real ledger activity", async () => {
    const first = fact(1, "fact:one", "old");
    const second = fact(3, "fact:two", "new", {
      replacesFactId: first.factId,
    });
    const tombstone = fact(5, "fact:three", null, {
      replacesFactId: second.factId,
      tombstone: true,
    });
    const service = inspection([first, second, tombstone]);

    await expect(service.history(second.factId)).resolves.toEqual({
      selected: second,
      current: tombstone,
      history: [tombstone, second, first],
      complete: true,
    });
    const activity = await service.recentActivity(2);
    expect(activity.events.map(({ kind }) => kind)).toEqual([
      "memory.retracted",
      "memory.corrected",
    ]);
  });

  it("summarizes content-free counts without trusting search projections", async () => {
    const first = fact(1, "fact:one", "old");
    const second = fact(3, "fact:two", "new", {
      replacesFactId: first.factId,
    });
    const pending = fact(5, "fact:pending", "review me", {
      entityId: "entity:pending",
      authority: "session-miner",
      provenanceKind: "session",
    });
    const retracted = fact(7, "fact:retracted", null, {
      entityId: "entity:gone",
      tombstone: true,
    });
    const summary = await inspection([
      first,
      second,
      pending,
      retracted,
    ]).summary();

    expect(summary).toEqual({
      chain: { sequence: 7, revision: "revision:7", hash: "hash:7" },
      counts: {
        factVersions: 4,
        currentMemories: 2,
        pendingReview: 1,
        retractedMemories: 1,
      },
      scanTruncated: false,
    });
  });

  it("keeps installation probes out of operator views without hiding other paths", async () => {
    const systemFact = fact(1, "fact:probe", "probe-token", {
      entityId: "entity:probe",
      path: "/_system/install-probe",
    });
    const systemRetraction = fact(2, "fact:probe-retracted", null, {
      entityId: "entity:probe",
      path: "/_system/install-probe",
      replacesFactId: systemFact.factId,
      tombstone: true,
    });
    const userFact = fact(3, "fact:user", "Visible memory", {
      entityId: "entity:user",
    });
    const namespacedUserFact = fact(
      4,
      "fact:namespaced-user",
      "Still visible",
      {
        entityId: "entity:namespaced-user",
        path: "/_system/user-note",
      },
    );
    const service = inspection([
      systemFact,
      systemRetraction,
      userFact,
      namespacedUserFact,
    ]);

    await expect(service.list({ limit: 10 })).resolves.toMatchObject({
      facts: [
        { fact: { factId: "fact:user" }, status: "current" },
        { fact: { factId: "fact:namespaced-user" }, status: "current" },
      ],
    });
    await expect(service.recentActivity(10)).resolves.toMatchObject({
      events: [{ factId: "fact:namespaced-user" }, { factId: "fact:user" }],
    });
    await expect(service.summary()).resolves.toEqual({
      chain: { sequence: 4, revision: "revision:4", hash: "hash:4" },
      counts: {
        factVersions: 2,
        currentMemories: 2,
        pendingReview: 0,
        retractedMemories: 0,
      },
      scanTruncated: false,
    });
  });

  it("requires memory read capability", async () => {
    const denied = createSpaceContext({
      spaceId: "space:denied",
      principalId: "principal:denied",
      authority: "interactive",
      capabilities: [],
    });
    const service = new MemoryInspectionService(denied, new FactLedger([]));

    await expect(service.list({ limit: 1 })).rejects.toMatchObject({
      error: { code: "forbidden" },
    });
  });
});

function inspection(facts: readonly FactRecord[]): MemoryInspectionService {
  const context = createSpaceContext({
    spaceId: "space:test",
    principalId: "principal:test",
    authority: "interactive",
    capabilities: ["memory:read"],
  });
  return new MemoryInspectionService(context, new FactLedger(facts));
}

class FactLedger {
  readonly #facts: readonly FactRecord[];

  constructor(facts: readonly FactRecord[]) {
    this.#facts = [...facts].sort(
      (left, right) => left.chainSequence - right.chainSequence,
    );
  }

  async read(
    _space: SpaceContext,
    operation: LedgerRead,
  ): Promise<LedgerReadResult> {
    if (operation.type === "get-chain-head") {
      const sequence = this.#facts.at(-1)?.chainSequence ?? 0;
      return {
        type: "chain-head",
        sequence,
        revision: sequence === 0 ? null : `revision:${sequence}`,
        hash: sequence === 0 ? null : `hash:${sequence}`,
      };
    }
    if (operation.type === "get-command-result") {
      return { type: "command-result", result: null };
    }
    if (operation.type === "get-fact") {
      return {
        type: "fact",
        fact:
          this.#facts.find(({ factId }) => factId === operation.factId) ?? null,
      };
    }
    return {
      type: "fact",
      fact:
        [...this.#facts]
          .reverse()
          .find(
            (item) =>
              item.entityId === operation.entityId &&
              item.path === operation.path &&
              item.attribute === operation.attribute,
          ) ?? null,
    };
  }

  async *scan(
    _space: SpaceContext,
    request: LedgerScan,
  ): AsyncIterable<LedgerRow> {
    let count = 0;
    for (const item of this.#facts) {
      if (item.chainSequence <= (request.afterSequence ?? 0)) continue;
      if (request.kinds !== undefined && !request.kinds.includes("fact")) {
        continue;
      }
      yield {
        sequence: item.chainSequence,
        kind: "fact",
        payload: JSON.parse(JSON.stringify(item)) as JsonValue,
        previousChainHash: null,
        payloadHash: `payload:${item.chainSequence}`,
        chainHash: item.chainHash,
      };
      count += 1;
      if (count >= request.limit) return;
    }
  }
}

function fact(
  sequence: number,
  factId: string,
  value: string | null,
  overrides: {
    readonly entityId?: string;
    readonly path?: string;
    readonly replacesFactId?: string;
    readonly authority?: FactRecord["authority"];
    readonly provenanceKind?: FactRecord["provenance"]["kind"];
    readonly tombstone?: boolean;
  } = {},
): FactRecord {
  return FactRecordSchema.parse({
    factId,
    factUuid: `uuid:${factId}`,
    entityId: overrides.entityId ?? "entity:one",
    path: overrides.path ?? "/profile",
    attribute: "label",
    value: value === null ? null : { type: "string", value },
    valueHash: `value:${sequence}`,
    authority: overrides.authority ?? "interactive",
    confidence: 1,
    assertedAt: NOW,
    provenance: {
      kind: overrides.provenanceKind ?? "interactive",
      sourceId: `source:${sequence}`,
      observedAt: NOW,
    },
    ...(overrides.replacesFactId === undefined
      ? {}
      : { replacesFactId: overrides.replacesFactId }),
    tombstone: overrides.tombstone ?? false,
    chainSequence: sequence,
    chainHash: `hash:${sequence}`,
  });
}
