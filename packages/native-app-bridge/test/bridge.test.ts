import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  Capability,
  Provenance,
  SearchResult,
} from "@memory-cortex/contracts";
import { composeLocalRuntime } from "@memory-cortex/local-runtime";
import { afterEach, describe, expect, it } from "vitest";

import {
  NativeAppBridge,
  type NativeAppDispatch,
  type NativeAppSpaceRuntime,
  type NativeAppSpaceRuntimeHandle,
} from "../src/index.js";

const roots: string[] = [];
const SESSION = /^[A-Za-z0-9_-]{32,256}$/u;
const NOW = "2031-03-04T05:06:07.000Z";

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("NativeAppBridge", () => {
  it("enforces hello before opening an opaque, immutable space session", async () => {
    const fixture = await createFixture();
    const beforeHello = await fixture.bridge.handle(
      request("before", "spaces.open", { spaceHandle: "space-1" }),
    );
    expect(errorCode(beforeHello)).toBe("handshake_required");

    const hello = await fixture.bridge.handle(
      request("hello", "hello", { supportedVersions: [1] }),
    );
    expect(result(hello)).toMatchObject({
      protocol: "memory-cortex/native-app",
      spaces: [
        { spaceHandle: "space-1", displayName: "Personal" },
        { spaceHandle: "space-2", displayName: "Studio" },
      ],
      limitations: ["live-processing-unavailable", "atomic-merge-unavailable"],
    });
    expect(JSON.stringify(hello)).not.toContain("space:personal-internal");

    const opened = await fixture.bridge.handle(
      request("open", "spaces.open", { spaceHandle: "space-1" }),
    );
    const session = object(result(opened))["spaceSession"];
    expect(session).toEqual(expect.stringMatching(SESSION));
    const reused = await fixture.bridge.handle(
      request("open-again", "spaces.open", { spaceHandle: "space-1" }),
    );
    expect(object(result(reused))["spaceSession"]).toBe(session);
    await fixture.close();
  });

  it("retries session-token collisions boundedly without replacing a live session", async () => {
    const first = "A".repeat(43);
    const second = "B".repeat(43);
    const retryTokens = [first, first, second];
    const retried = await createFixture({
      randomToken: () => retryTokens.shift() ?? second,
    });
    await hello(retried.bridge);
    expect(await open(retried.bridge, "space-1", "open-personal")).toBe(first);
    expect(await open(retried.bridge, "space-2", "open-studio")).toBe(second);
    expect(retried.metrics.openedHandles).toBe(2);
    expect(retried.metrics.closedHandles).toBe(0);
    await retried.close();

    const collision = "C".repeat(43);
    const refused = await createFixture({ randomToken: () => collision });
    await refused.seed("space-1", "entity:survivor", "Still bound");
    await hello(refused.bridge);
    expect(await open(refused.bridge, "space-1", "open-survivor")).toBe(
      collision,
    );
    const rejected = await refused.bridge.handle(
      request("collision", "spaces.open", { spaceHandle: "space-2" }),
    );
    expect(errorCode(rejected)).toBe("temporarily_unavailable");
    expect(refused.metrics).toMatchObject({
      openedHandles: 2,
      closedHandles: 1,
    });
    const survivor = result(
      await refused.bridge.handle(
        scoped("survivor", "memory.list", collision, { limit: 20 }),
      ),
    );
    expect(JSON.stringify(survivor)).toContain("Still bound");
    await refused.close();
  });

  it("isolates two spaces and returns truthful canonical summaries and activity", async () => {
    const fixture = await createFixture();
    await fixture.seed("space-1", "entity:alpha", "Alpha decision");
    await fixture.seed("space-2", "entity:beta", "Beta decision");
    await hello(fixture.bridge);
    const alpha = await open(fixture.bridge, "space-1", "open-alpha");
    const beta = await open(fixture.bridge, "space-2", "open-beta");

    const alphaList = result(
      await fixture.bridge.handle(
        scoped("alpha-list", "memory.list", alpha, { limit: 20 }),
      ),
    );
    const betaList = result(
      await fixture.bridge.handle(
        scoped("beta-list", "memory.list", beta, { limit: 20 }),
      ),
    );
    expect(JSON.stringify(alphaList)).toContain("Alpha decision");
    expect(JSON.stringify(alphaList)).not.toContain("Beta decision");
    expect(JSON.stringify(betaList)).toContain("Beta decision");
    expect(JSON.stringify(betaList)).not.toContain("Alpha decision");

    const summary = object(
      result(
        await fixture.bridge.handle(
          scoped("summary", "system.summary", alpha, {}),
        ),
      ),
    );
    expect(summary["observation"]).toEqual({
      mode: "recent-ledger-only",
      liveProcessingAvailable: false,
      activeMcpSessions: null,
    });
    expect(object(object(summary["ledger"])["counts"])["currentMemories"]).toBe(
      1,
    );
    const activity = object(
      result(
        await fixture.bridge.handle(
          scoped("activity", "activity.recent", alpha, { limit: 10 }),
        ),
      ),
    );
    expect(activity["events"]).toEqual([
      expect.objectContaining({
        kind: "memory.asserted",
        entityId: "entity:alpha",
        occurredAt: expect.any(String),
      }),
    ]);
    await fixture.close();
  });

  it("observes canonical writes from another runtime on the next summary and activity request", async () => {
    const fixture = await createFixture();
    await hello(fixture.bridge);
    const session = await open(fixture.bridge, "space-1", "open-live-space");

    const before = object(
      result(
        await fixture.bridge.handle(
          scoped(
            "summary-before-external-write",
            "system.summary",
            session,
            {},
          ),
        ),
      ),
    );
    expect(object(object(before["ledger"])["head"])["sequence"]).toBe(0);
    expect(object(object(before["ledger"])["counts"])["currentMemories"]).toBe(
      0,
    );

    // seed() composes and closes an independent runtime over the same durable
    // store. This models an MCP client or hook process committing while the
    // native app bridge keeps its own space session open.
    await fixture.seed(
      "space-1",
      "entity:external-live-write",
      "Committed outside the app bridge",
    );
    const after = object(
      result(
        await fixture.bridge.handle(
          scoped("summary-after-external-write", "system.summary", session, {}),
        ),
      ),
    );
    expect(object(object(after["ledger"])["head"])["sequence"]).toBe(1);
    expect(object(object(after["ledger"])["counts"])["currentMemories"]).toBe(
      1,
    );

    const activity = object(
      result(
        await fixture.bridge.handle(
          scoped("activity-after-external-write", "activity.recent", session, {
            limit: 10,
          }),
        ),
      ),
    );
    expect(activity["events"]).toEqual([
      expect.objectContaining({
        sequence: 1,
        kind: "memory.asserted",
        entityId: "entity:external-live-write",
      }),
    ]);
    await fixture.close();
  });

  it("returns only ledger-backed search hits that memory.detail can open", async () => {
    let factId = "";
    const fixture = await createFixture({
      searchResult: () => ({
        protocolVersion: 1,
        exact: [
          exactHit("source-chunk:project:1", "Matching source chunk", 1),
          exactHit(factId, "Canonical memory", 2),
        ],
        semantic: [],
        partial: false,
        warnings: [],
      }),
    });
    factId = await fixture.seed(
      "space-1",
      "entity:canonical",
      "Canonical memory",
    );
    await hello(fixture.bridge);
    const session = await open(fixture.bridge, "space-1", "open");
    const searched = object(
      result(
        await fixture.bridge.handle(
          scoped("search", "memory.search", session, {
            query: "canonical memory",
            limit: 20,
          }),
        ),
      ),
    );
    const items = searched["items"] as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]?.["documentId"]).toBe(factId);
    expect(JSON.stringify(items)).not.toContain("Matching source chunk");
    expect(searched).toMatchObject({
      partial: true,
      warnings: ["non_fact_search_hits_omitted"],
    });
    const detail = result(
      await fixture.bridge.handle(
        scoped("detail-search-hit", "memory.detail", session, { factId }),
      ),
    );
    expect(object(detail)["selectedFactId"]).toBe(factId);
    await fixture.close();
  });

  it("corrects and retracts with required optimistic revisions and emits real changes", async () => {
    const fixture = await createFixture();
    await fixture.seed("space-1", "entity:alpha", "Original");
    await hello(fixture.bridge);
    const session = await open(fixture.bridge, "space-1", "open");
    const listed = object(
      result(
        await fixture.bridge.handle(
          scoped("list", "memory.list", session, { limit: 20 }),
        ),
      ),
    );
    const memory = object((listed["memories"] as unknown[])[0]);
    const factId = memory["factId"] as string;
    const headRevision = listed["headRevision"] as string;

    const missingGuard = await fixture.bridge.handle(
      scoped("unsafe", "memory.correct", session, {
        factId,
        value: { type: "string", value: "Unsafe" },
      }),
    );
    expect(errorCode(missingGuard)).toBe("invalid_request");

    const corrected = await fixture.bridge.handle(
      scoped("correct", "memory.correct", session, {
        factId,
        expectedRevision: headRevision,
        value: { type: "string", value: "Corrected" },
        confidence: 0.95,
      }),
    );
    expect(result(corrected)).toMatchObject({
      operation: "correct",
      status: "applied",
      previousFactId: factId,
      chainSequence: expect.any(Number),
    });
    expect(corrected.events).toEqual([
      expect.objectContaining({
        event: "memory.changed",
        spaceSession: session,
        payload: expect.objectContaining({ operation: "correct" }),
      }),
    ]);
    const correctedResult = object(result(corrected));
    const currentFactId = correctedResult["currentFactId"] as string;
    const currentRevision = correctedResult["headRevision"] as string;
    const detail = result(
      await fixture.bridge.handle(
        scoped("detail", "memory.detail", session, {
          factId: currentFactId,
        }),
      ),
    );
    expect(JSON.stringify(detail)).toContain("Corrected");
    expect(object(detail)["historyComplete"]).toBe(true);

    const retracted = await fixture.bridge.handle(
      scoped("retract", "memory.retract", session, {
        factId: currentFactId,
        expectedRevision: currentRevision,
        reason: "Superseded by a later decision",
      }),
    );
    expect(result(retracted)).toMatchObject({
      operation: "retract",
      status: "applied",
      currentFactId: expect.any(String),
    });
    await fixture.close();
  });

  it("promotes a real lower-authority pending fact", async () => {
    const fixture = await createFixture();
    await fixture.seed(
      "space-1",
      "entity:pending",
      "Connector observation",
      "connector",
    );
    await hello(fixture.bridge);
    const session = await open(fixture.bridge, "space-1", "open");
    const pending = object(
      result(
        await fixture.bridge.handle(
          scoped("pending", "review.pending", session, { limit: 20 }),
        ),
      ),
    );
    const candidate = object((pending["candidates"] as unknown[])[0]);
    const promoted = await fixture.bridge.handle(
      scoped("promote", "memory.promote", session, {
        factId: candidate["factId"],
        expectedRevision: pending["headRevision"],
      }),
    );
    expect(result(promoted)).toMatchObject({
      operation: "promote",
      status: "applied",
    });
    await fixture.close();
  });

  it("scopes exact duplicates to one entity field and refuses a non-atomic merge commit", async () => {
    const fixture = await createFixture();
    await fixture.seed(
      "space-1",
      "entity:project",
      "Same durable value",
      "interactive",
      {
        path: "/imports/one",
        attribute: "status",
      },
    );
    await fixture.seed(
      "space-1",
      "entity:project",
      "Same durable value",
      "interactive",
      {
        path: "/imports/two",
        attribute: "status",
      },
    );
    await hello(fixture.bridge);
    const session = await open(fixture.bridge, "space-1", "open");
    const scan = object(
      result(
        await fixture.bridge.handle(
          scoped("scan", "hygiene.propose", session, {
            action: "scan",
            limit: 20,
          }),
        ),
      ),
    );
    const proposal = object((scan["proposals"] as unknown[])[0]);
    expect(proposal).toMatchObject({
      action: "merge",
      commitSupported: false,
      commitBlockCode: "merge-requires-atomic-ledger-command",
    });
    const preview = object(
      result(
        await fixture.bridge.handle(
          scoped("preview", "hygiene.preview", session, {
            proposalId: proposal["proposalId"],
          }),
        ),
      ),
    );
    const commit = await fixture.bridge.handle(
      scoped("commit", "hygiene.commit", session, {
        proposalId: proposal["proposalId"],
        confirmationToken: preview["confirmationToken"],
      }),
    );
    expect(errorCode(commit)).toBe("operation_not_supported");
    const after = object(
      result(
        await fixture.bridge.handle(
          scoped("after", "memory.list", session, { limit: 20 }),
        ),
      ),
    );
    expect(after["memories"] as unknown[]).toHaveLength(2);
    await fixture.close();
  });

  it("does not flag equal values on unrelated entities or fields", async () => {
    const fixture = await createFixture();
    await fixture.seed("space-1", "entity:door", "Open", "interactive", {
      path: "/state",
      attribute: "status",
    });
    await fixture.seed("space-1", "entity:task", "Open", "interactive", {
      path: "/state",
      attribute: "status",
    });
    await fixture.seed("space-1", "entity:door", "Open", "interactive", {
      path: "/workflow",
      attribute: "review-state",
    });
    await hello(fixture.bridge);
    const session = await open(fixture.bridge, "space-1", "open");
    const scan = object(
      result(
        await fixture.bridge.handle(
          scoped("scan", "hygiene.propose", session, {
            action: "scan",
            limit: 20,
          }),
        ),
      ),
    );
    expect(scan["proposals"]).toEqual([]);
    await fixture.close();
  });

  it("does not treat equal 512-character previews as equal complete values", async () => {
    const fixture = await createFixture();
    const prefix = "x".repeat(512);
    await fixture.seed(
      "space-1",
      "entity:long-value",
      `${prefix}A`,
      "interactive",
      {
        path: "/imports/one",
        attribute: "status",
      },
    );
    await fixture.seed(
      "space-1",
      "entity:long-value",
      `${prefix}B`,
      "interactive",
      {
        path: "/imports/two",
        attribute: "status",
      },
    );
    await hello(fixture.bridge);
    const session = await open(fixture.bridge, "space-1", "open-long-values");
    const listed = object(
      result(
        await fixture.bridge.handle(
          scoped("list-long-values", "memory.list", session, { limit: 20 }),
        ),
      ),
    );
    const memories = listed["memories"] as Record<string, unknown>[];
    expect(memories).toHaveLength(2);
    expect(memories[0]?.["valuePreview"]).toBe(prefix);
    expect(memories[1]?.["valuePreview"]).toBe(prefix);
    expect(memories[0]?.["valuePreviewTruncated"]).toBe(true);
    expect(memories[1]?.["valuePreviewTruncated"]).toBe(true);
    expect(memories[0]?.["valueHash"]).not.toBe(memories[1]?.["valueHash"]);

    const scan = object(
      result(
        await fixture.bridge.handle(
          scoped("scan-long-values", "hygiene.propose", session, {
            action: "scan",
            limit: 20,
          }),
        ),
      ),
    );
    expect(scan["proposals"]).toEqual([]);
    await fixture.close();
  });

  it("revalidates both duplicate facts when another runtime changes the retained fact", async () => {
    const fixture = await createFixture();
    await fixture.seed(
      "space-1",
      "entity:interleaving",
      "Same durable value",
      "interactive",
      { path: "/imports/one", attribute: "status" },
    );
    await fixture.seed(
      "space-1",
      "entity:interleaving",
      "Same durable value",
      "interactive",
      { path: "/imports/two", attribute: "status" },
    );
    await hello(fixture.bridge);
    const session = await open(fixture.bridge, "space-1", "open-interleaving");
    const scan = object(
      result(
        await fixture.bridge.handle(
          scoped("scan-interleaving", "hygiene.propose", session, {
            action: "scan",
            limit: 20,
          }),
        ),
      ),
    );
    const mergeProposal = object((scan["proposals"] as unknown[])[0]);
    const mergePreview = object(
      result(
        await fixture.bridge.handle(
          scoped("preview-interleaving", "hygiene.preview", session, {
            proposalId: mergeProposal["proposalId"],
          }),
        ),
      ),
    );
    const pair = mergePreview["before"] as Record<string, unknown>[];
    const retracted = object(pair[0]);
    const retained = object(pair[1]);
    const duplicateProof = {
      retained: factBinding(retained),
      retracted: factBinding(retracted),
    };
    const retractProposal = object(
      result(
        await fixture.bridge.handle(
          scoped("propose-bound-retraction", "hygiene.propose", session, {
            action: "retract",
            factId: retracted["factId"],
            reason: "Exact duplicate selected in Clean Up",
            duplicateProof,
          }),
        ),
      ),
    );
    expect(retractProposal).toMatchObject({
      action: "retract",
      affectedFactIds: [retracted["factId"], retained["factId"]],
      duplicateProof,
    });
    const retractPreview = object(
      result(
        await fixture.bridge.handle(
          scoped("preview-bound-retraction", "hygiene.preview", session, {
            proposalId: retractProposal["proposalId"],
          }),
        ),
      ),
    );
    expect(retractPreview["stale"]).toBe(false);

    // This write uses a separately composed runtime over the same durable
    // ledger, matching an MCP client racing the already-open app bridge.
    await fixture.correctExternally(
      "space-1",
      retained["factId"] as string,
      "Changed by another runtime",
    );
    const commit = await fixture.bridge.handle(
      scoped("commit-stale-bound-retraction", "hygiene.commit", session, {
        proposalId: retractProposal["proposalId"],
        confirmationToken: retractPreview["confirmationToken"],
      }),
    );
    expect(errorCode(commit)).toBe("stale_precondition");
    const sourceDetail = object(
      result(
        await fixture.bridge.handle(
          scoped("detail-unretracted-source", "memory.detail", session, {
            factId: retracted["factId"],
          }),
        ),
      ),
    );
    expect(sourceDetail["isCurrent"]).toBe(true);
    expect(sourceDetail["currentFactId"]).toBe(retracted["factId"]);
    await fixture.close();
  });

  it("refuses a bound retraction proposal after another runtime changes the retained fact", async () => {
    const fixture = await createFixture();
    await fixture.seed(
      "space-1",
      "entity:proposal-interleaving",
      "Same durable value",
      "interactive",
      { path: "/imports/one", attribute: "status" },
    );
    await fixture.seed(
      "space-1",
      "entity:proposal-interleaving",
      "Same durable value",
      "interactive",
      { path: "/imports/two", attribute: "status" },
    );
    await hello(fixture.bridge);
    const session = await open(
      fixture.bridge,
      "space-1",
      "open-proposal-interleaving",
    );
    const scan = object(
      result(
        await fixture.bridge.handle(
          scoped("scan-proposal-interleaving", "hygiene.propose", session, {
            action: "scan",
            limit: 20,
          }),
        ),
      ),
    );
    const mergeProposal = object((scan["proposals"] as unknown[])[0]);
    const mergePreview = object(
      result(
        await fixture.bridge.handle(
          scoped("preview-proposal-interleaving", "hygiene.preview", session, {
            proposalId: mergeProposal["proposalId"],
          }),
        ),
      ),
    );
    const pair = mergePreview["before"] as Record<string, unknown>[];
    const retracted = object(pair[0]);
    const retained = object(pair[1]);
    const duplicateProof = {
      retained: factBinding(retained),
      retracted: factBinding(retracted),
    };

    await fixture.correctExternally(
      "space-1",
      retained["factId"] as string,
      "Changed before proposal creation",
    );
    const proposal = await fixture.bridge.handle(
      scoped("propose-after-external-change", "hygiene.propose", session, {
        action: "retract",
        factId: retracted["factId"],
        reason: "Exact duplicate selected in Clean Up",
        duplicateProof,
      }),
    );
    expect(errorCode(proposal)).toBe("stale_precondition");
    await fixture.close();
  });

  it("returns a refreshable stale preview and refuses its commit", async () => {
    const fixture = await createFixture();
    await fixture.seed("space-1", "entity:stale", "Original");
    await hello(fixture.bridge);
    const session = await open(fixture.bridge, "space-1", "open");
    const listed = object(
      result(
        await fixture.bridge.handle(
          scoped("list", "memory.list", session, { limit: 20 }),
        ),
      ),
    );
    const fact = object((listed["memories"] as unknown[])[0]);
    const proposal = object(
      result(
        await fixture.bridge.handle(
          scoped("propose", "hygiene.propose", session, {
            action: "correct",
            factId: fact["factId"],
            value: { type: "string", value: "Proposed" },
          }),
        ),
      ),
    );
    const corrected = object(
      result(
        await fixture.bridge.handle(
          scoped("intervening", "memory.correct", session, {
            factId: fact["factId"],
            expectedRevision: listed["headRevision"],
            value: { type: "string", value: "Intervening" },
          }),
        ),
      ),
    );
    expect(corrected["status"]).toBe("applied");

    const preview = object(
      result(
        await fixture.bridge.handle(
          scoped("preview-stale", "hygiene.preview", session, {
            proposalId: proposal["proposalId"],
          }),
        ),
      ),
    );
    expect(preview["stale"]).toBe(true);
    expect(JSON.stringify(preview["before"])).toContain("Intervening");
    const commit = await fixture.bridge.handle(
      scoped("commit-stale", "hygiene.commit", session, {
        proposalId: proposal["proposalId"],
        confirmationToken: preview["confirmationToken"],
      }),
    );
    expect(errorCode(commit)).toBe("stale_precondition");
    await fixture.close();
  });
});

async function createFixture(
  options: {
    readonly randomToken?: (() => string) | undefined;
    readonly searchResult?: (() => SearchResult) | undefined;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-app-bridge-"));
  roots.push(root);
  const openHandles = new Set<NativeAppSpaceRuntimeHandle>();
  const metrics = { openedHandles: 0, closedHandles: 0 };
  let token = 0;
  const runtime = async (
    spaceKey: string,
    authority: "connector" | "interactive",
  ) =>
    composeLocalRuntime({
      root,
      profile: "exact-only",
      identity: {
        spaceId:
          spaceKey === "space-1"
            ? "space:personal-internal"
            : "space:studio-internal",
        principalId: `test:${spaceKey}:${authority}`,
        authority,
        capabilities:
          authority === "interactive"
            ? capabilities([
                "memory:read",
                "memory:write",
                "memory:promote",
                "operations:read",
              ])
            : capabilities(["memory:read", "memory:write"]),
      },
    });
  const bridge = new NativeAppBridge({
    install: {
      installId: "test-install",
      profile: "exact-only",
      serverVersion: "1.0.0",
    },
    spaces: [
      { key: "space-1", displayName: "Personal" },
      { key: "space-2", displayName: "Studio" },
    ],
    async openSpace(spaceKey) {
      const composed = await runtime(spaceKey, "interactive");
      metrics.openedHandles += 1;
      let closed = false;
      const bridgeRuntime: NativeAppSpaceRuntime =
        options.searchResult === undefined
          ? composed
          : {
              space: composed.space,
              profile: composed.profile,
              semantic: composed.semantic,
              ledger: composed.ledger,
              inspection: composed.inspection,
              memoryQueries: composed.memoryQueries,
              search: { search: async () => options.searchResult!() },
              health: composed.health,
              indexStatus: composed.indexStatus,
              reconciliationRequired: () => composed.reconciliationRequired(),
            };
      const handle: NativeAppSpaceRuntimeHandle = {
        runtime: bridgeRuntime,
        async close() {
          if (closed) return;
          closed = true;
          metrics.closedHandles += 1;
          openHandles.delete(handle);
          await composed.close();
        },
      };
      openHandles.add(handle);
      return handle;
    },
    randomToken:
      options.randomToken ??
      (() => {
        token += 1;
        return String.fromCharCode(64 + ((token - 1) % 26) + 1).repeat(43);
      }),
    now: () => new Date(NOW),
  });
  return {
    bridge,
    metrics,
    async seed(
      spaceKey: string,
      entityId: string,
      content: string,
      authority: "connector" | "interactive" = "interactive",
      location: {
        readonly path?: string;
        readonly attribute?: string;
      } = {},
    ) {
      const composed = await runtime(spaceKey, authority);
      try {
        const provenance: Provenance = {
          kind: authority,
          sourceId: `seed:${entityId}`,
          observedAt: NOW,
        };
        const result = await composed.ledger.assertFact(
          {
            entityId,
            path: location.path ?? "/decisions",
            attribute: location.attribute ?? "value",
            value: { type: "string", value: content },
            confidence: authority === "interactive" ? 1 : 0.8,
          },
          provenance,
        );
        expect(result.status).toBe("applied");
        if (result.status !== "applied") {
          throw new Error("Fixture fact was not applied");
        }
        const factId = result.generatedResourceIds[0];
        if (factId === undefined) {
          throw new Error("Fixture fact ID is unavailable");
        }
        return factId;
      } finally {
        await composed.close();
      }
    },
    async correctExternally(spaceKey: string, factId: string, content: string) {
      const composed = await runtime(spaceKey, "interactive");
      try {
        const selected = await composed.ledger.getFact(factId);
        if (selected === null) throw new Error("Fixture fact is unavailable");
        const head = await composed.ledger.getChainHead();
        if (head.revision === null)
          throw new Error("Fixture revision is unavailable");
        const result = await composed.ledger.supersedeFact(
          factId,
          {
            entityId: selected.entityId,
            path: selected.path,
            attribute: selected.attribute,
            value: { type: "string", value: content },
            confidence: selected.confidence,
            ...(selected.validAt === undefined
              ? {}
              : { validAt: selected.validAt }),
          },
          {
            kind: "interactive",
            sourceId: `external-correction:${factId}`,
            observedAt: NOW,
          },
          { expectedRevision: head.revision },
        );
        expect(result.status).toBe("applied");
      } finally {
        await composed.close();
      }
    },
    async close() {
      await bridge.close();
      openHandles.clear();
    },
  };
}

function exactHit(
  documentId: string,
  excerpt: string,
  rank: number,
): SearchResult["exact"][number] {
  return {
    kind: "exact",
    document: {
      documentId,
      entityId: "entity:canonical",
      title: "value",
      excerpt,
      sourceKind: documentId.startsWith("source-chunk:")
        ? "source-chunk"
        : "memory-fact",
      metadata: {},
      provenance: [
        {
          kind: "interactive",
          sourceId: "fixture:search",
          observedAt: NOW,
        },
      ],
    },
    rank,
    lexicalScore: 1 / rank,
    matchedTerms: ["canonical", "memory"],
  };
}

function capabilities(value: readonly Capability[]): readonly Capability[] {
  return value;
}

function request(id: string, method: string, params: unknown) {
  return { id, version: 1, method, params };
}

function scoped(
  id: string,
  method: string,
  spaceSession: string,
  params: unknown,
) {
  return { id, version: 1, method, spaceSession, params };
}

async function hello(bridge: NativeAppBridge): Promise<void> {
  const dispatched = await bridge.handle(
    request("hello", "hello", { supportedVersions: [1] }),
  );
  expect("result" in dispatched.response).toBe(true);
}

async function open(
  bridge: NativeAppBridge,
  spaceHandle: string,
  id: string,
): Promise<string> {
  const dispatched = await bridge.handle(
    request(id, "spaces.open", { spaceHandle }),
  );
  return object(result(dispatched))["spaceSession"] as string;
}

function result(dispatch: NativeAppDispatch): unknown {
  if (!("result" in dispatch.response)) {
    throw new Error(`Bridge failed: ${dispatch.response.error.code}`);
  }
  return dispatch.response.result;
}

function errorCode(dispatch: NativeAppDispatch): string | null {
  return "error" in dispatch.response ? dispatch.response.error.code : null;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Expected object");
  }
  return value as Record<string, unknown>;
}

function factBinding(fact: Record<string, unknown>) {
  return {
    factId: fact["factId"],
    revision: fact["revision"],
    valueHash: fact["valueHash"],
  };
}
