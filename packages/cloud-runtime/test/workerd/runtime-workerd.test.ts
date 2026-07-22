import { env, runInDurableObject, SELF } from "cloudflare:test";
import {
  D1_ACCESS_REGISTRY_SCHEMA_STATEMENTS,
  D1LexicalStore,
  MAX_D1_SERIALIZED_SOURCE_ROW_BYTES,
  accessCredentialKey,
  createCloudflareD1LedgerTransactionRunner,
  initializeD1LedgerCommandSchema,
  type AccessRole,
  type D1DatabaseLike,
} from "@memory-cortex/adapters-cloudflare";
import {
  FactRecordSchema,
  LedgerCommandEnvelopeSchema,
  createSpaceContext,
  type FactRecord,
  type LedgerCommandEnvelope,
  type SpaceContext,
  type VectorRecord,
} from "@memory-cortex/contracts";
import { beforeAll, describe, expect, it } from "vitest";

import {
  BACKUP_EXECUTE_PATH,
  MAX_BACKUP_COMMAND_BYTES,
  type CloudBackupCommand,
} from "../../src/backup-runtime.js";
import {
  CloudflareSpaceBudgetClient,
  type BudgetDurableNamespaceLike,
} from "../../src/budget.js";
import { ProjectionReconciler } from "../../src/compose.js";
import { sourceProjectionDocumentId } from "../../src/compose.js";
import { WebCryptoHasher } from "../../src/platform.js";
import {
  CLOUD_RUNTIME_D1_SCHEMA_STATEMENTS,
  D1InternalNoncePersistence,
  D1RuntimeQueryProvider,
} from "../../src/providers.js";
import {
  HOOK_EXECUTE_PATH,
  MAX_HOOK_REQUEST_BYTES,
} from "../../src/hook-runtime.js";
import {
  DurableSqlMcpSessionPersistence,
  encodeTrustedSpace,
} from "../../src/runtime-objects.js";

const spaceOne = createSpaceContext({
  spaceId: `spc-v1:${"1".repeat(64)}`,
  principalId: "workerd-one",
  authority: "interactive",
  capabilities: ["memory:read", "memory:write"],
});
const spaceTwo = createSpaceContext({
  spaceId: `spc-v1:${"2".repeat(64)}`,
  principalId: "workerd-two",
  authority: "interactive",
  capabilities: ["memory:read", "memory:write"],
});

beforeAll(async () => {
  await initializeD1LedgerCommandSchema(env.DB);
  await env.DB.exec(
    "CREATE TABLE IF NOT EXISTS mc_lexical_documents (space_id TEXT NOT NULL, document_id TEXT NOT NULL, title TEXT, body TEXT NOT NULL, metadata_json TEXT NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY (space_id, document_id))",
  );
  await env.DB.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS mc_lexical_fts USING fts5(space_id UNINDEXED, document_id UNINDEXED, title, body, tokenize = 'unicode61')",
  );
  for (const statement of CLOUD_RUNTIME_D1_SCHEMA_STATEMENTS)
    await env.DB.exec(statement);
  for (const statement of D1_ACCESS_REGISTRY_SCHEMA_STATEMENTS)
    await env.DB.exec(statement);
});

describe("cloud runtime under real workerd storage", () => {
  it("atomically rejects nonce replay and permits expiry cleanup", async () => {
    const store = new D1InternalNoncePersistence(env.DB);
    const nonce = `nonce-v1:${"a".repeat(64)}`;
    expect(await store.consume(nonce, 2_000, 1_000)).toBe(true);
    expect(await store.consume(nonce, 2_000, 1_001)).toBe(false);
    const next = `nonce-v1:${"b".repeat(64)}`;
    expect(await store.consume(next, 3_000, 2_001)).toBe(true);
    const expired = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM mc_internal_nonces WHERE nonce = ?",
    )
      .bind(nonce)
      .first<{ readonly count: number }>();
    expect(expired?.count).toBe(0);
  });

  it("creates and verifies a backup through the real exact-only edge/core route", async () => {
    const space = sourceSpace("a");
    const subject = "workerd-backup-create";
    await bindAccess(subject, space.spaceId, "backup");
    await commitDesiredWork(
      space,
      sourceEnvelope({
        command: "backup-route-create",
        connector: "backup-route",
        external: "backup-message",
        generation: 1,
        text: "backup route source",
      }),
    );
    const created = await backupRoute(subject, "create");
    expect(created.status).toBe(200);
    const createResult = (await created.json()) as Record<string, unknown>;
    expect(createResult).toMatchObject({
      format: "memory-cortex/backup-result",
      version: 1,
      action: "create",
      records: expect.any(Number),
      storedBytes: expect.any(Number),
    });
    expect(Number(createResult["records"])).toBeGreaterThan(0);
    expect(Number(createResult["storedBytes"])).toBeGreaterThan(0);

    const verified = await backupRoute(subject, "verify-latest");
    expect(verified.status).toBe(200);
    await expect(verified.json()).resolves.toMatchObject({
      format: "memory-cortex/backup-result",
      version: 1,
      action: "verify-latest",
      backupId: createResult["backupId"],
      records: createResult["records"],
      chainHead: createResult["chainHead"],
      connectorAuthState: "reauth-required",
    });
    const receipt = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM mc_restore_receipts WHERE space_id = ?",
    )
      .bind(space.spaceId)
      .first<{ readonly count: number }>();
    const scratch = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM mc_restore_scratch WHERE space_id = ?",
    )
      .bind(space.spaceId)
      .first<{ readonly count: number }>();
    expect(receipt?.count).toBe(1);
    expect(scratch?.count).toBe(0);
  });

  it("denies wrong roles and cross-space input with bounded fixed route errors", async () => {
    const first = sourceSpace("b");
    const second = sourceSpace("c");
    const empty = sourceSpace("d");
    const interactiveSpace = sourceSpace("e");
    await bindAccess("workerd-backup-first", first.spaceId, "backup");
    await bindAccess("workerd-backup-second", second.spaceId, "backup");
    await bindAccess(
      "workerd-backup-interactive",
      interactiveSpace.spaceId,
      "interactive",
    );
    await bindAccess("workerd-backup-empty", empty.spaceId, "backup");
    await commitDesiredWork(
      first,
      sourceEnvelope({
        command: "backup-cross-first",
        connector: "backup-cross",
        external: "first",
        generation: 1,
        text: "first backup space",
      }),
    );
    await commitDesiredWork(
      second,
      sourceEnvelope({
        command: "backup-cross-second",
        connector: "backup-cross",
        external: "second",
        generation: 1,
        text: "second backup space",
      }),
    );
    const firstCreated = (await (
      await backupRoute("workerd-backup-first", "create")
    ).json()) as Record<string, unknown>;
    const secondCreated = (await (
      await backupRoute("workerd-backup-second", "create")
    ).json()) as Record<string, unknown>;
    expect(firstCreated["backupId"]).not.toBe(secondCreated["backupId"]);
    await expect(
      (await backupRoute("workerd-backup-first", "verify-latest")).json(),
    ).resolves.toMatchObject({ backupId: firstCreated["backupId"] });
    await expect(
      (await backupRoute("workerd-backup-second", "verify-latest")).json(),
    ).resolves.toMatchObject({ backupId: secondCreated["backupId"] });

    const forbidden = await backupRoute("workerd-backup-interactive", "create");
    expect(forbidden.status).toBe(403);
    await expect(forbidden.json()).resolves.toMatchObject({
      error: { data: { code: "backup-forbidden" } },
    });
    const injected = await SELF.fetch(
      `https://edge.invalid${BACKUP_EXECUTE_PATH}`,
      {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "workerd-backup-first",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          format: "memory-cortex/backup-command",
          version: 1,
          action: "verify-latest",
          spaceId: second.spaceId,
        }),
      },
    );
    expect(injected.status).toBe(400);
    await expect(injected.json()).resolves.toMatchObject({
      error: { data: { code: "backup-invalid" } },
    });

    const canary = `api_key_${"r".repeat(32)}`;
    const missing = await backupRoute("workerd-backup-empty", "verify-latest");
    expect(missing.status).toBe(500);
    const missingText = await missing.text();
    expect(missingText).toContain("backup-operation-failed");
    expect(missingText).not.toContain(canary);
    expect(missingText).not.toContain(empty.spaceId);
    expect(missingText).not.toContain("workerd-backup-empty");
    const wrongContentType = await SELF.fetch(
      `https://edge.invalid${BACKUP_EXECUTE_PATH}`,
      {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "workerd-backup-second",
          "content-type": "text/plain",
        },
        body: JSON.stringify(backupCommand("create")),
      },
    );
    expect(wrongContentType.status).toBe(400);
    const oversized = await SELF.fetch(
      `https://edge.invalid${BACKUP_EXECUTE_PATH}`,
      {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "workerd-backup-first",
          "content-type": "application/json",
        },
        body: "x".repeat(MAX_BACKUP_COMMAND_BYTES + 1),
      },
    );
    expect(oversized.status).toBe(413);
  });

  it("keeps identical document IDs isolated by canonical space", async () => {
    const provider = new D1RuntimeQueryProvider(env.DB);
    await provider.upsertFact(spaceOne, fact("shared-fact", "one"), 1);
    await provider.upsertFact(spaceTwo, fact("shared-fact", "two"), 1);
    expect(
      (await provider.open(spaceOne, "shared-fact"))?.document.excerpt,
    ).toBe("one");
    expect(
      (await provider.open(spaceTwo, "shared-fact"))?.document.excerpt,
    ).toBe("two");
    await provider.retireLogicalFact(
      spaceOne,
      fact("tombstone-one", "retired", {
        tombstone: true,
        value: null,
      }),
    );
    expect((await provider.open(spaceOne, "shared-fact"))?.current).toBe(false);
    expect((await provider.open(spaceTwo, "shared-fact"))?.current).toBe(true);
  });

  it("enforces independent fixed windows per space in a Durable Object", async () => {
    const client = new CloudflareSpaceBudgetClient(
      env.SPACE_BUDGET as unknown as BudgetDurableNamespaceLike,
      { now: () => new Date(60_000) },
    );
    await client.consume(spaceOne, "request");
    await client.consume(spaceOne, "request");
    await client.consume(spaceOne, "request");
    await expect(client.consume(spaceOne, "request")).rejects.toMatchObject({
      error: { code: "rate_limited" },
    });
    await expect(client.consume(spaceTwo, "request")).resolves.toBeUndefined();
  });

  it("rehydrates an initialized MCP engine from durable session metadata", async () => {
    const stub = env.MCP_SESSION.getByName("mcp-owner-eviction");
    const initialized = await stub.fetch(
      mcpRequest(spaceOne, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "synthetic-client", version: "1.0.0" },
        },
      }),
    );
    expect(initialized.status).toBe(200);
    const sessionId = initialized.headers.get("Mcp-Session-Id");
    expect(sessionId).toMatch(/^[a-f0-9]{64}$/u);
    if (sessionId === null) throw new TypeError("Session was not created");

    // Eviction before the initialized notification must preserve the protocol
    // barrier instead of silently restoring a ready engine.
    const premature = await stub.fetch(
      mcpRequest(
        spaceOne,
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        sessionId,
      ),
    );
    expect(premature.status).toBe(200);
    await expect(premature.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32002 },
    });

    const acknowledged = await stub.fetch(
      mcpRequest(
        spaceOne,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        sessionId,
      ),
    );
    expect(acknowledged.status).toBe(202);

    // A second eviction now restores the durable ready lifecycle.
    const listed = await stub.fetch(
      mcpRequest(
        spaceOne,
        { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
        sessionId,
      ),
    );
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: 3,
      result: { tools: expect.any(Array) },
    });

    const substituted = await stub.fetch(
      mcpRequest(
        spaceTwo,
        { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
        sessionId,
      ),
    );
    expect(substituted.status).toBe(401);
    const original = await stub.fetch(
      mcpRequest(
        spaceOne,
        { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
        sessionId,
      ),
    );
    expect(original.status).toBe(200);
  });

  it("enforces durable MCP session capacity, binding, touch, and expiry", async () => {
    const stub = env.MCP_SESSION.getByName("mcp-owner-persistence");
    await runInDurableObject(stub, async (_instance, state) => {
      const persistence = new DurableSqlMcpSessionPersistence(state as never);
      persistence.initialize();
      const first = {
        id: "a".repeat(64),
        protocolVersion: "2025-11-25",
        binding: `sha256:${"b".repeat(64)}`,
        lifecycle: "awaiting-initialized" as const,
        expiresAt: 2_000,
      };
      expect(await persistence.create(first, 1_000, 1)).toBe("created");
      expect(
        await persistence.create({ ...first, id: "c".repeat(64) }, 1_000, 1),
      ).toBe("capacity");
      expect(
        await persistence.touch(
          first.id,
          `sha256:${"d".repeat(64)}`,
          "ready",
          3_000,
        ),
      ).toBe(false);
      expect(
        await persistence.touch(first.id, first.binding, "ready", 3_000),
      ).toBe(true);
      await expect(persistence.load(first.id, 2_500)).resolves.toMatchObject({
        lifecycle: "ready",
      });
      expect(await persistence.load(first.id, 2_500)).toMatchObject({
        expiresAt: 3_000,
      });
      await persistence.pruneExpired(3_000, 10);
      expect(await persistence.load(first.id, 3_000)).toBeNull();
    });
  });

  it("leases projection retries per space and converges after backoff", async () => {
    const provider = new D1RuntimeQueryProvider(env.DB);
    const projected = fact(`fact:${"b".repeat(64)}:8001`, "retry value");
    let now = 10_000;
    let embedAttempts = 0;
    let vectorUpserts = 0;
    let idSequence = 0;
    await provider.markPending(spaceOne, projected.factId, 1, now);
    const reconciler = new ProjectionReconciler({
      space: spaceOne,
      ledger: {
        async read() {
          return { type: "fact", fact: projected };
        },
      } as never,
      projections: provider,
      lexical: { apply: async () => undefined } as never,
      vector: {
        deleteExact: async () => ({
          accepted: 1,
          generation: 1,
          visibility: "eventual",
        }),
        upsert: async () => {
          vectorUpserts += 1;
          return { accepted: 1, generation: 1, visibility: "eventual" };
        },
      } as never,
      embedder: {
        async embed() {
          embedAttempts += 1;
          if (embedAttempts === 1) throw new Error("synthetic outage");
          return [new Float32Array([1, 0])];
        },
      } as never,
      semantic: true,
      model: "synthetic-embedding-model",
      generation: 1,
      ids: {
        generate: () => `projection-lease:${String(++idSequence)}`,
      },
      now: () => now,
    });

    expect(await reconciler.reconcileSpace()).toBe(0);
    now += 500;
    expect(await reconciler.reconcileSpace()).toBe(0);
    expect(embedAttempts).toBe(1);
    now += 500;
    const concurrent = await Promise.all([
      reconciler.reconcileSpace(),
      reconciler.reconcileSpace(),
    ]);
    expect(concurrent.reduce((sum, value) => sum + value, 0)).toBe(1);
    expect(embedAttempts).toBe(2);
    expect(vectorUpserts).toBe(1);
    expect((await provider.open(spaceOne, projected.factId))?.current).toBe(
      true,
    );
    const state = await env.DB.prepare(
      "SELECT status, attempt_count FROM mc_projection_state WHERE space_id = ? AND fact_id = ?",
    )
      .bind(spaceOne.spaceId, projected.factId)
      .first<{ readonly status: string; readonly attempt_count: number }>();
    expect(state).toEqual({ status: "ready", attempt_count: 2 });
  });

  it("recovers a ledger commit whose projection enqueue was interrupted", async () => {
    await env.DB.exec(
      "CREATE TABLE IF NOT EXISTS mc_facts (space_id TEXT NOT NULL, fact_id TEXT NOT NULL, fact_json TEXT NOT NULL, PRIMARY KEY(space_id, fact_id))",
    );
    const legacy = fact("fact:9001", "legacy orphan value");
    const namespaced = fact(
      `fact:${"a".repeat(64)}:9002`,
      "namespaced orphan value",
    );
    const malformed = fact(
      `fact:${"g".repeat(64)}:9003`,
      "malformed namespace poison",
    );
    for (const orphan of [legacy, namespaced, malformed]) {
      await env.DB.prepare(
        "INSERT OR REPLACE INTO mc_facts(space_id, fact_id, fact_json) VALUES (?, ?, ?)",
      )
        .bind(spaceTwo.spaceId, orphan.factId, JSON.stringify(orphan))
        .run();
    }
    await env.DB.prepare(
      "INSERT OR REPLACE INTO mc_facts(space_id, fact_id, fact_json) VALUES (?, ?, ?)",
    )
      .bind(spaceOne.spaceId, namespaced.factId, JSON.stringify(namespaced))
      .run();
    const provider = new D1RuntimeQueryProvider(env.DB);
    await expect(
      provider.seedMissingProjections(0, 20_000, 10),
    ).resolves.toBeGreaterThanOrEqual(0);
    expect(await provider.listDueProjectionSpaces(20_000, 10)).toContain(
      spaceTwo.spaceId,
    );
    const states = await env.DB.prepare(
      "SELECT fact_id, status, code FROM mc_projection_state WHERE space_id = ? AND fact_id IN (?, ?, ?) ORDER BY fact_id",
    )
      .bind(
        spaceTwo.spaceId,
        legacy.factId,
        namespaced.factId,
        malformed.factId,
      )
      .all<{
        readonly fact_id: string;
        readonly status: string;
        readonly code: string;
      }>();
    expect(states.results).toEqual([
      {
        fact_id: legacy.factId,
        status: "pending",
        code: "projection-recovered",
      },
      {
        fact_id: namespaced.factId,
        status: "pending",
        code: "projection-recovered",
      },
    ]);
    await expect(
      env.DB.prepare(
        "SELECT status, code FROM mc_projection_state WHERE space_id = ? AND fact_id = ?",
      )
        .bind(spaceOne.spaceId, namespaced.factId)
        .first<{ readonly status: string; readonly code: string }>(),
    ).resolves.toEqual({
      status: "pending",
      code: "projection-recovered",
    });
  });

  it("projects connector chunks into isolated lexical and semantic search records", async () => {
    const first = sourceSpace("3");
    const second = sourceSpace("4");
    const firstEnvelope = sourceEnvelope({
      command: "projection-source-one",
      connector: "connector-projection",
      external: "message-one",
      generation: 1,
      text: "alpha searchable source",
    });
    const secondEnvelope = sourceEnvelope({
      command: "projection-source-two",
      connector: "connector-projection",
      external: "message-one",
      generation: 1,
      text: "beta isolated source",
    });
    const firstWork = await commitDesiredWork(first, firstEnvelope);
    const secondWork = await commitDesiredWork(second, secondEnvelope);
    const firstHarness = projectionHarness(first, true, 7);
    const secondHarness = projectionHarness(second, true, 7);
    await firstHarness.provider.markPending(first, firstWork, 7, 30_000);
    await secondHarness.provider.markPending(second, secondWork, 7, 30_000);
    expect(await firstHarness.reconciler.reconcileSpace()).toBe(1);
    expect(await secondHarness.reconciler.reconcileSpace()).toBe(1);

    const documentId = sourceProjectionDocumentId(
      "connector-projection",
      1,
      "chunk-one",
    );
    expect(
      (await firstHarness.provider.open(first, documentId))?.document.excerpt,
    ).toBe("alpha searchable source");
    expect(
      (await secondHarness.provider.open(second, documentId))?.document.excerpt,
    ).toBe("beta isolated source");
    await expect(
      firstHarness.lexical.search(first, { query: "alpha", limit: 10 }),
    ).resolves.toHaveLength(1);
    await expect(
      firstHarness.lexical.search(first, { query: "beta", limit: 10 }),
    ).resolves.toHaveLength(0);
    expect(firstHarness.vectorRecords).toEqual([
      expect.objectContaining({ id: documentId, generation: 7 }),
    ]);
    expect(secondHarness.vectorRecords).toEqual([
      expect.objectContaining({ id: documentId, generation: 7 }),
    ]);
  });

  it("retires prior connector chunks from every search index on delete", async () => {
    const space = sourceSpace("5");
    const upsert = sourceEnvelope({
      command: "projection-delete-upsert",
      connector: "connector-delete",
      external: "message-delete",
      generation: 1,
      text: "retire this searchable source",
    });
    const harness = projectionHarness(space, true, 8);
    const upsertWork = await commitDesiredWork(space, upsert);
    await harness.provider.markPending(space, upsertWork, 8, 40_000);
    expect(await harness.reconciler.reconcileSpace()).toBe(1);
    const documentId = sourceProjectionDocumentId(
      "connector-delete",
      1,
      "chunk-one",
    );

    const deletion = sourceEnvelope({
      command: "projection-delete-final",
      connector: "connector-delete",
      external: "message-delete",
      generation: 2,
      type: "delete",
    });
    const deleteWork = await commitDesiredWork(space, deletion);
    await harness.provider.markPending(space, deleteWork, 8, 41_000);
    expect(await harness.reconciler.reconcileSpace()).toBe(1);
    expect((await harness.provider.open(space, documentId))?.current).toBe(
      false,
    );
    await expect(
      harness.lexical.search(space, { query: "retire", limit: 10 }),
    ).resolves.toHaveLength(0);
    expect(harness.vectorDeletes).toContain(documentId);
  });

  it("does not allow a stale source generation to overwrite newer work", async () => {
    const space = sourceSpace("6");
    const newer = await commitDesiredWork(
      space,
      sourceEnvelope({
        command: "projection-newer",
        connector: "connector-generation",
        external: "message-generation",
        generation: 3,
        text: "newer generation remains",
      }),
    );
    const stale = await commitDesiredWork(
      space,
      sourceEnvelope({
        command: "projection-stale",
        connector: "connector-generation",
        external: "message-generation",
        generation: 2,
        text: "stale generation rejected",
      }),
    );
    const harness = projectionHarness(space, true, 9);
    await harness.provider.markPending(space, newer, 9, 50_000);
    await harness.provider.markPending(space, stale, 9, 50_000);
    expect(await harness.reconciler.reconcileSpace(2)).toBe(2);
    const documentId = sourceProjectionDocumentId(
      "connector-generation",
      3,
      "chunk-one",
    );
    expect(
      (await harness.provider.open(space, documentId))?.document.excerpt,
    ).toBe("newer generation remains");
    expect(harness.vectorRecords).toHaveLength(1);
  });

  it("projects exact-only connector work without invoking AI or vectors", async () => {
    const space = sourceSpace("7");
    const work = await commitDesiredWork(
      space,
      sourceEnvelope({
        command: "projection-exact-only",
        connector: "connector-exact",
        external: "message-exact",
        generation: 1,
        text: "lexical only source",
      }),
    );
    const harness = projectionHarness(space, false, 0);
    await harness.provider.markPending(space, work, 0, 60_000);
    expect(await harness.reconciler.reconcileSpace()).toBe(1);
    await expect(
      harness.lexical.search(space, { query: "lexical", limit: 10 }),
    ).resolves.toHaveLength(1);
    expect(harness.vectorCalls).toBe(0);
    expect(harness.embedCalls).toBe(0);
  });

  it("repairs legacy desired-work enqueue crashes without seeding manifests or audits", async () => {
    const space = sourceSpace("8");
    const work = await commitDesiredWork(
      space,
      sourceEnvelope({
        command: "projection-crash-repair",
        connector: "connector-repair",
        external: "message-repair",
        generation: 1,
        text: "recovered source",
      }),
    );
    const sequence = /:([1-9][0-9]*)$/u.exec(work)?.[1];
    if (sequence === undefined)
      throw new TypeError("Synthetic source sequence was not generated");
    const legacyWork = `desired-work:${sequence}`;
    await env.DB.prepare(
      "UPDATE mc_ledger_rows SET payload_json = json_set(payload_json, '$.workId', ?) WHERE space_id = ? AND sequence = ? AND kind = 'desired-work'",
    )
      .bind(legacyWork, space.spaceId, Number(sequence))
      .run();
    const provider = new D1RuntimeQueryProvider(env.DB);
    await provider.seedMissingProjections(0, 70_000, 100);
    const rows = await env.DB.prepare(
      "SELECT fact_id FROM mc_projection_state WHERE space_id = ? ORDER BY fact_id",
    )
      .bind(space.spaceId)
      .all<{ readonly fact_id: string }>();
    expect(rows.results?.map(({ fact_id }) => fact_id)).toEqual([legacyWork]);
    await expect(provider.loadDesiredWork(space, legacyWork)).resolves.toEqual(
      expect.objectContaining({ workId: legacyWork }),
    );
  });

  it("fails oversized source rows before any durable ledger mutation", async () => {
    const space = sourceSpace("9");
    const oversized = sourceEnvelope({
      command: "projection-oversized",
      connector: "connector-oversized",
      external: "message-oversized",
      generation: 1,
      text: "x".repeat(MAX_D1_SERIALIZED_SOURCE_ROW_BYTES + 1),
    });
    const runner = createCloudflareD1LedgerTransactionRunner(
      new WebCryptoHasher(),
    );
    let batchCalls = 0;
    const baseDatabase = env.DB as unknown as D1DatabaseLike;
    const countedDatabase: D1DatabaseLike = {
      prepare: (query) => baseDatabase.prepare(query),
      batch: async (statements) => {
        batchCalls += 1;
        return baseDatabase.batch(statements);
      },
      exec: (query) => baseDatabase.exec(query),
    };
    await expect(
      runner.transact(countedDatabase, space, {
        type: "apply-command",
        envelope: oversized,
      }),
    ).rejects.toMatchObject({
      name: "D1LedgerTransactionError",
      message: "D1 ledger transaction failed",
    });
    expect(batchCalls).toBe(1);
    const head = await env.DB.prepare(
      "SELECT sequence FROM mc_chain_state WHERE space_id = ?",
    )
      .bind(space.spaceId)
      .first<{ readonly sequence: number }>();
    expect(head).toBeNull();
  });
});

describe("durable cloud hook endpoint", () => {
  it("executes all four events with exact bounded wire output", async () => {
    const stub = env.HOOK_SESSION.getByName("hook-owner-one");
    const common = {
      session_id: "opaque-session-one",
      transcript_path: "/local/transcript-one.jsonl",
      cwd: "/local/workspace-one",
    };
    const events = [
      { ...common, hook_event_name: "SessionStart", source: "startup" },
      {
        ...common,
        hook_event_name: "UserPromptSubmit",
        prompt: "find the current decision",
      },
      { ...common, hook_event_name: "PreCompact", trigger: "auto" },
      { ...common, hook_event_name: "SessionEnd", reason: "other" },
    ];
    for (const event of events) {
      const response = await stub.fetch(hookRequest(spaceOne, event));
      expect(response.status).toBe(200);
      const body = (await response.json()) as Readonly<Record<string, unknown>>;
      expect(Object.keys(body).sort()).toEqual(["format", "stdout", "version"]);
      expect(body["format"]).toBe("memory-cortex/hook-result");
      expect(body["version"]).toBe(1);
      expect(typeof body["stdout"]).toBe("string");
      expect(
        new TextEncoder().encode(String(body["stdout"])).byteLength,
      ).toBeLessThanOrEqual(8_192);
    }
  });

  it("fails closed for malformed/oversized input and context substitution", async () => {
    const stub = env.HOOK_SESSION.getByName("hook-owner-adversarial");
    const malformed = await stub.fetch(hookRequest(spaceOne, { wrong: true }));
    expect(malformed.status).toBe(400);
    const missingCache = await env.HOOK_SESSION.getByName(
      "empty-hook-owner",
    ).fetch(
      hookRequest(spaceOne, {
        session_id: "missing-cache",
        transcript_path: "/local/missing",
        cwd: "/local/workspace",
        hook_event_name: "PreCompact",
        trigger: "auto",
      }),
    );
    expect(missingCache.status).toBe(503);
    const oversized = await stub.fetch(
      new Request(`https://core.invalid${HOOK_EXECUTE_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(MAX_HOOK_REQUEST_BYTES + 1),
          "x-memory-cortex-trusted-context": encodeTrustedSpace(spaceOne),
        },
        body: "{}",
      }),
    );
    expect(oversized.status).toBe(503);

    const valid = {
      session_id: "context-pin",
      transcript_path: "/local/a",
      cwd: "/local/b",
      hook_event_name: "SessionStart",
      source: "startup",
    };
    expect((await stub.fetch(hookRequest(spaceOne, valid))).status).toBe(200);
    expect((await stub.fetch(hookRequest(spaceTwo, valid))).status).toBe(503);
  });
});

async function bindAccess(
  subject: string,
  spaceId: string,
  role: AccessRole,
): Promise<void> {
  const credentialKey = await accessCredentialKey({
    kind: "service-token",
    id: subject,
  });
  await env.DB.prepare(
    "INSERT INTO mc_spaces(space_id, display_name, status, revision, created_at, updated_at) VALUES (?, ?, 'active', 1, 0, 0) ON CONFLICT(space_id) DO UPDATE SET display_name=excluded.display_name, status='active', revision=mc_spaces.revision+1, updated_at=excluded.updated_at",
  )
    .bind(spaceId, `Synthetic ${subject}`)
    .run();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO mc_access_bindings(credential_key, credential_kind, space_id, role, status, revision, created_at, updated_at) VALUES (?, 'service-token', ?, ?, 'active', 1, 0, 0)",
  )
    .bind(credentialKey, spaceId, role)
    .run();
}

function backupCommand(
  action: CloudBackupCommand["action"],
): CloudBackupCommand {
  return {
    format: "memory-cortex/backup-command",
    version: 1,
    action,
  };
}

function backupRoute(
  subject: string,
  action: CloudBackupCommand["action"],
): Promise<Response> {
  return SELF.fetch(`https://edge.invalid${BACKUP_EXECUTE_PATH}`, {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": subject,
      "content-type": "application/json",
    },
    body: JSON.stringify(backupCommand(action)),
  });
}

function sourceSpace(digit: string): SpaceContext {
  return createSpaceContext({
    spaceId: `spc-v1:${digit.repeat(64)}`,
    principalId: `connector-principal-${digit}`,
    authority: "connector",
    capabilities: ["memory:read", "memory:write", "source:manage"],
  });
}

async function commitDesiredWork(
  space: SpaceContext,
  envelope: LedgerCommandEnvelope,
): Promise<string> {
  const runner = createCloudflareD1LedgerTransactionRunner(
    new WebCryptoHasher(),
  );
  const result = await runner.transact(env.DB, space, {
    type: "apply-command",
    envelope,
  });
  if (result.status !== "applied")
    throw new TypeError("Synthetic source commit was not applied");
  const workId = result.generatedResourceIds.find((id) =>
    /^(?:desired-work:[a-f0-9]{64}:|desired-work:)[1-9][0-9]*$/u.test(id),
  );
  if (workId === undefined)
    throw new TypeError("Synthetic source work was not generated");
  return workId;
}

function sourceEnvelope(input: {
  readonly command: string;
  readonly connector: string;
  readonly external: string;
  readonly generation: number;
  readonly text?: string;
  readonly type?: "delete" | "upsert";
}): LedgerCommandEnvelope {
  const observedAt = "2030-01-01T00:00:00.000Z";
  const type = input.type ?? "upsert";
  const change =
    type === "delete"
      ? {
          type: "delete" as const,
          externalId: input.external,
          revision: `revision-${input.command}`,
          observedAt,
          generation: input.generation,
        }
      : {
          type: "upsert" as const,
          manifest: {
            externalId: input.external,
            source: "synthetic-message",
            revision: `revision-${input.command}`,
            sourceTimestamp: observedAt,
            observedAt,
            contentHash: "sha256:synthetic-source",
            generation: input.generation,
            metadata: { label: "Synthetic message" },
            chunkIds: ["chunk-one"],
          },
          chunks: [
            {
              chunkId: "chunk-one",
              ordinal: 0,
              contentHash: "sha256:synthetic-chunk",
              storedText: input.text ?? "synthetic source",
              embeddingText: `Synthetic context\n\n${input.text ?? "synthetic source"}`,
              location: {
                kind: "prose",
                start: 0,
                endExclusive: (input.text ?? "synthetic source").length,
              },
              metadata: {},
            },
          ],
        };
  return LedgerCommandEnvelopeSchema.parse({
    protocolVersion: 1,
    commandId: input.command,
    idempotencyKey: `idempotency-${input.command}`,
    issuedAt: observedAt,
    command: {
      type: "ingest-source-page",
      connectorInstanceId: input.connector,
      commit: {
        formatVersion: 1,
        changes: [change],
        candidateCheckpoint: {
          connectorId: input.connector,
          cursor: {
            connectorId: input.connector,
            position: { offset: input.generation },
            sequence: input.generation,
          },
          pageId: `page-${input.command}`,
          eventCount: 1,
          observedAt,
        },
      },
    },
  });
}

function projectionHarness(
  space: SpaceContext,
  semantic: boolean,
  generation: number,
): {
  readonly provider: D1RuntimeQueryProvider;
  readonly lexical: D1LexicalStore;
  readonly reconciler: ProjectionReconciler;
  readonly vectorRecords: readonly VectorRecord[];
  readonly vectorDeletes: readonly string[];
  readonly vectorCalls: number;
  readonly embedCalls: number;
} {
  const provider = new D1RuntimeQueryProvider(env.DB);
  const lexical = new D1LexicalStore(env.DB);
  const vectorRecords: VectorRecord[] = [];
  const vectorDeletes: string[] = [];
  let vectorCalls = 0;
  let embedCalls = 0;
  let leaseSequence = 0;
  const reconciler = new ProjectionReconciler({
    space,
    ledger: {
      async read() {
        throw new Error("Fact ledger reads are not expected for source work");
      },
    } as never,
    projections: provider,
    lexical,
    vector: {
      async upsert(_space: SpaceContext, records: readonly VectorRecord[]) {
        vectorCalls += 1;
        vectorRecords.push(...records);
        return { accepted: records.length, generation, visibility: "eventual" };
      },
      async deleteExact(_space: SpaceContext, ids: readonly string[]) {
        vectorCalls += 1;
        vectorDeletes.push(...ids);
        return { accepted: ids.length, generation, visibility: "eventual" };
      },
    } as never,
    embedder: {
      async embed(texts: readonly string[]) {
        embedCalls += 1;
        return texts.map(() => new Float32Array([1, 0]));
      },
    } as never,
    semantic,
    model: semantic ? "synthetic-embedding-model" : "exact-only",
    generation,
    ids: {
      generate: () => `projection-lease:${String(++leaseSequence)}`,
    },
    now: () => 100_000,
  });
  return {
    provider,
    lexical,
    reconciler,
    vectorRecords,
    vectorDeletes,
    get vectorCalls() {
      return vectorCalls;
    },
    get embedCalls() {
      return embedCalls;
    },
  };
}

function hookRequest(space: typeof spaceOne, body: unknown): Request {
  return new Request(`https://core.invalid${HOOK_EXECUTE_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-memory-cortex-trusted-context": encodeTrustedSpace(space),
    },
    body: JSON.stringify(body),
  });
}

function mcpRequest(
  space: typeof spaceOne,
  body: unknown,
  sessionId?: string,
): Request {
  return new Request("https://core.invalid/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      origin: "https://client.invalid",
      "mcp-protocol-version": "2025-11-25",
      ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
      "x-memory-cortex-trusted-context": encodeTrustedSpace(space),
      "x-memory-cortex-trusted-invocation": `invocation-${crypto.randomUUID()}`,
    },
    body: JSON.stringify(body),
  });
}

function fact(
  factId: string,
  text: string,
  override: Partial<FactRecord> = {},
): FactRecord {
  return FactRecordSchema.parse({
    factId,
    factUuid: `uuid-${factId}`,
    entityId: "same-entity",
    path: "/profile",
    attribute: "label",
    value: { type: "string", value: text },
    valueHash: `sha256:${"a".repeat(64)}`,
    authority: "interactive",
    confidence: 1,
    assertedAt: "2030-01-01T00:00:00.000Z",
    provenance: {
      kind: "interactive",
      sourceId: "workerd",
      observedAt: "2030-01-01T00:00:00.000Z",
    },
    tombstone: false,
    chainSequence: 1,
    chainHash: `sha256:${"b".repeat(64)}`,
    ...override,
  });
}
