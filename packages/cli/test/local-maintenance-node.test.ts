import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createSpaceContext } from "@memory-cortex/contracts";
import {
  approveLocalFolderPreview,
  previewLocalFolder,
  type LocalFolderConfig,
} from "@memory-cortex/local-connector-runtime";
import { LocalHookStateStore } from "@memory-cortex/local-hooks";
import { LocalHasher } from "@memory-cortex/local-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLoadablePath } from "sqlite-vec";

import { runLocalMaintenanceNode } from "../src/local-maintenance-node.js";
import type { InstalledLocalRuntimeConfig } from "../src/local-runtime-config.js";
import { composeConfiguredLocalRuntime } from "../src/local-runtime-node.js";

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("local projection maintenance", () => {
  it("retries a due semantic projection to ready and reports only completed claims", async () => {
    const parent = await realpath(
      await mkdtemp(join(tmpdir(), "memory-cortex-projection-maintenance-")),
    );
    roots.push(parent);
    const dataRoot = join(parent, "data");
    await mkdir(dataRoot, { mode: 0o700 });
    const installed = semanticConfig(dataRoot);
    let embeddingCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          readonly input?: readonly string[];
        };
        if (!Array.isArray(body.input)) {
          return new Response("", { status: 404 });
        }
        embeddingCalls += 1;
        if (embeddingCalls === 2) {
          return new Response("", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            data: body.input.map((_text, index) => ({
              index,
              embedding: [1, 0, 0],
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const extensionPath = getLoadablePath();
    const writer = await composeConfiguredLocalRuntime(
      installed,
      "space-1",
      "interactive",
      extensionPath,
    );
    const asserted = await writer.runtime.ledger.assertFact(
      {
        entityId: "entity:projection-retry",
        path: "/decision",
        attribute: "value",
        value: { type: "string", value: "Retry this semantic projection" },
        confidence: 1,
      },
      {
        kind: "interactive",
        sourceId: "source:projection-retry",
        observedAt: "2031-02-03T04:05:06.000Z",
      },
    );
    expect(asserted.status).toBe("applied");
    await expect(
      writer.runtime.indexStatus.indexStatus(),
    ).resolves.toMatchObject({
      status: "degraded",
      code: "indexes-not-fully-ready",
    });
    await writer.close();

    const database = new DatabaseSync(join(dataRoot, "cortex.sqlite"));
    database
      .prepare(
        `UPDATE local_projection_state SET next_attempt_at = 0
         WHERE status = 'failed'`,
      )
      .run();
    database.close();

    const result = await runLocalMaintenanceNode({
      config: installed,
      vectorExtensionPath: extensionPath,
      maxProjectionsPerSpace: 1,
    });

    expect(result.projections).toEqual([
      {
        spaceKey: "space-1",
        result: {
          formatVersion: 1,
          limit: 1,
          completed: 1,
          revived: 0,
          indexStatus: expect.objectContaining({
            status: "ready",
            code: "indexes-ready",
          }),
        },
      },
    ]);
    expect(embeddingCalls).toBeGreaterThanOrEqual(5);
  });

  it("runs a bounded lexical projection pass for exact-only spaces", async () => {
    const parent = await realpath(
      await mkdtemp(join(tmpdir(), "memory-cortex-exact-maintenance-")),
    );
    roots.push(parent);
    const dataRoot = join(parent, "data");
    await mkdir(dataRoot, { mode: 0o700 });

    const result = await runLocalMaintenanceNode({
      config: config(dataRoot),
      maxProjectionsPerSpace: 7,
    });

    expect(result.projections).toEqual([
      {
        spaceKey: "space-1",
        result: {
          formatVersion: 1,
          limit: 7,
          completed: 0,
          revived: 0,
          indexStatus: expect.objectContaining({
            status: "ready",
            code: "indexes-ready-exact",
            vector: null,
          }),
        },
      },
    ]);
  });

  it("revives each dead semantic projection once per auditable product repair", async () => {
    const parent = await realpath(
      await mkdtemp(join(tmpdir(), "memory-cortex-projection-revival-")),
    );
    roots.push(parent);
    const dataRoot = join(parent, "data");
    await mkdir(dataRoot, { mode: 0o700 });
    const installed = semanticConfig(dataRoot);
    const targetSpaceId = installed.spaces[0]?.spaceId;
    if (targetSpaceId === undefined) throw new Error("Missing fixture space");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          readonly input?: readonly string[];
        };
        if (!Array.isArray(body.input))
          return new Response("", { status: 404 });
        return new Response(
          JSON.stringify({
            data: body.input.map((_text, index) => ({
              index,
              embedding: [1, 0, 0],
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const extensionPath = getLoadablePath();
    const writer = await composeConfiguredLocalRuntime(
      installed,
      "space-1",
      "interactive",
      extensionPath,
    );
    await writer.runtime.ledger.assertFact(
      {
        entityId: "entity:dead-projection",
        path: "/decision",
        attribute: "value",
        value: { type: "string", value: "Previously exhausted projection" },
        confidence: 1,
      },
      {
        kind: "interactive",
        sourceId: "source:dead-projection",
        observedAt: "2031-02-03T04:05:06.000Z",
      },
    );
    await writer.close();

    const databasePath = join(dataRoot, "cortex.sqlite");
    const database = new DatabaseSync(databasePath);
    database
      .prepare(
        `UPDATE local_projection_state
         SET status = 'dead', code = 'projection-dead', attempt_count = 8,
             lease_token = NULL, lease_expires_at = NULL, updated_at = 0`,
      )
      .run();
    database
      .prepare(
        `INSERT INTO local_projection_state(
           space_key, resource_id, generation, status, code, attempt_count,
           next_attempt_at, lease_token, lease_expires_at, updated_at
         ) VALUES (?, 'fact:1', 0, 'pending', 'projection-pending', 0, 0,
                   NULL, NULL, 0)`,
      )
      .run(targetSpaceId);
    database.close();

    const repaired = await runLocalMaintenanceNode({
      config: installed,
      vectorExtensionPath: extensionPath,
      maxProjectionsPerSpace: 1,
    });
    expect(repaired.projections?.[0]?.result).toMatchObject({
      revived: 1,
      completed: 1,
      indexStatus: {
        status: "degraded",
        code: "indexes-not-fully-ready",
      },
    });

    const auditDatabase = new DatabaseSync(databasePath);
    const audit = auditDatabase
      .prepare(
        `SELECT repair_id, previous_attempt_count
         FROM local_projection_revival_audit`,
      )
      .get() as Record<string, unknown>;
    expect(audit).toEqual({
      repair_id: "semantic-input-bound-v1",
      previous_attempt_count: 8,
    });
    expect(
      auditDatabase
        .prepare(
          `SELECT status FROM local_projection_state
           WHERE resource_id = 'fact:1'`,
        )
        .get(),
    ).toEqual({ status: "pending" });
    auditDatabase
      .prepare(
        `DELETE FROM local_projection_state WHERE resource_id = 'fact:1'`,
      )
      .run();
    const repair = auditDatabase
      .prepare(
        `SELECT initialized_at FROM local_projection_repairs
         WHERE repair_id = 'semantic-input-bound-v1'`,
      )
      .get() as { initialized_at: number };
    auditDatabase
      .prepare(
        `INSERT INTO local_projection_state(
           space_key, resource_id, generation, status, code, attempt_count,
           next_attempt_at, lease_token, lease_expires_at, updated_at
         ) VALUES (?, 'fact:999', 0, 'dead', 'projection-dead', 8, 0,
                   NULL, NULL, ?)`,
      )
      .run(targetSpaceId, repair.initialized_at + 1);
    auditDatabase
      .prepare(
        `UPDATE local_projection_state
         SET status = 'dead', code = 'projection-dead', attempt_count = 8,
             lease_token = NULL, lease_expires_at = NULL`,
      )
      .run();
    auditDatabase.close();

    const repeated = await runLocalMaintenanceNode({
      config: installed,
      vectorExtensionPath: extensionPath,
      maxProjectionsPerSpace: 1,
    });
    expect(repeated.projections?.[0]?.result).toMatchObject({
      revived: 0,
      completed: 0,
    });
    const finalDatabase = new DatabaseSync(databasePath);
    const future = finalDatabase
      .prepare(
        `SELECT status FROM local_projection_state
         WHERE resource_id = 'fact:999'`,
      )
      .get() as Record<string, unknown>;
    expect(future).toEqual({ status: "dead" });
    expect(
      (
        finalDatabase
          .prepare(
            `SELECT COUNT(*) AS count FROM local_projection_revival_audit`,
          )
          .get() as { count: number }
      ).count,
    ).toBe(1);
    finalDatabase.close();
  });

  it("rejects an unbounded projection pass before opening local state", async () => {
    await expect(
      runLocalMaintenanceNode({
        config: config("/private/tmp/not-opened"),
        maxProjectionsPerSpace: 101,
      }),
    ).rejects.toThrow("Projection maintenance limit is invalid");
  });
});

describe("local folder maintenance isolation", () => {
  it("reports one missing pre-state source and continues later folders", async () => {
    const parent = await realpath(
      await mkdtemp(join(tmpdir(), "memory-cortex-maintenance-")),
    );
    roots.push(parent);
    const dataRoot = join(parent, "data");
    const missingRoot = join(parent, "missing-after-consent");
    const healthyRoot = join(parent, "healthy");
    await mkdir(dataRoot, { mode: 0o700 });
    await mkdir(missingRoot);
    await mkdir(healthyRoot);
    await writeFile(join(healthyRoot, "memory.txt"), "second folder survives");

    const base = config(dataRoot);
    const missing = folder("folder-missing", missingRoot);
    const healthy = folder("folder-healthy", healthyRoot);
    const target = await composeConfiguredLocalRuntime(
      base,
      "space-1",
      "connector",
    );
    const missingApproval = approveLocalFolderPreview(
      await previewLocalFolder(target.runtime.space, missing),
    );
    const healthyApproval = approveLocalFolderPreview(
      await previewLocalFolder(target.runtime.space, healthy),
    );
    await target.close();
    await rm(missingRoot, { recursive: true });

    const installed: InstalledLocalRuntimeConfig = {
      ...base,
      folders: [
        {
          spaceKey: "space-1",
          config: missing,
          approval: missingApproval,
          schedule: { enabled: true, intervalMs: 60_000, revision: 1 },
        },
        {
          spaceKey: "space-1",
          config: healthy,
          approval: healthyApproval,
          schedule: { enabled: true, intervalMs: 60_000, revision: 1 },
        },
      ],
    };
    const result = await runLocalMaintenanceNode({
      config: installed,
      forceFolders: true,
    });

    expect(result.folders).toEqual([
      {
        spaceKey: "space-1",
        result: {
          formatVersion: 1,
          outcome: "failed",
          connectorInstanceId: "folder-missing",
          code: "source-unavailable",
          retryable: true,
        },
      },
      {
        spaceKey: "space-1",
        result: expect.objectContaining({
          outcome: "synced",
          connectorInstanceId: "folder-healthy",
          eventsCommitted: 1,
        }),
      },
    ]);
  });
});

/**
 * Seeds one queued row directly into the same `local_hook_spool` table (same
 * `{dataRoot}/cortex.sqlite` file) that `LocalSessionSpoolDrainer` drains, so
 * tests can prove a drain did or did not touch it without depending on the
 * drainer or a composed runtime at all.
 *
 * `observedAt` seeds the row's `next_attempt_at` directly (unlike a ledger
 * fact's `validAt`, which is unrelated to draining), so it must be in the past
 * relative to the drainer's real wall-clock `now()` or the row will never be
 * considered due.
 */
async function seedSessionSpoolRow(
  dataRoot: string,
  spaceId: string,
  sourceText: string,
): Promise<void> {
  const store = new LocalHookStateStore({
    root: dataRoot,
    space: createSpaceContext({
      spaceId,
      principalId: "test:session-spool-seed",
      authority: "session-miner",
      capabilities: ["memory:read", "memory:write"],
    }),
    hasher: new LocalHasher(),
  });
  try {
    await expect(
      store.enqueueSanitizedSession({
        sessionId: "session-under-test",
        sourceText,
        observedAt: "2020-01-01T00:00:00.000Z",
      }),
    ).resolves.toBe("created");
  } finally {
    store.close();
  }
}

describe("local session mining switch", () => {
  it("skips the session drain but still runs projection maintenance, leaving a queued spool row untouched, when sessions.enabled is false", async () => {
    const parent = await realpath(
      await mkdtemp(join(tmpdir(), "memory-cortex-mining-disabled-")),
    );
    roots.push(parent);
    const dataRoot = join(parent, "data");
    await mkdir(dataRoot, { mode: 0o700 });
    const base = config(dataRoot);
    const spaceId = base.spaces[0]?.spaceId;
    if (spaceId === undefined) throw new Error("Missing fixture space");
    await seedSessionSpoolRow(
      dataRoot,
      spaceId,
      "Queued session content that must not drain while mining is off.",
    );

    const installed: InstalledLocalRuntimeConfig = {
      ...base,
      sessions: { enabled: false },
    };
    const result = await runLocalMaintenanceNode({
      config: installed,
      maxProjectionsPerSpace: 3,
    });

    expect(result.sessions).toEqual([]);
    expect(result.projections).toEqual([
      {
        spaceKey: "space-1",
        result: expect.objectContaining({
          formatVersion: 1,
          limit: 3,
          indexStatus: expect.objectContaining({ status: "ready" }),
        }),
      },
    ]);

    const database = new DatabaseSync(join(dataRoot, "cortex.sqlite"));
    const row = database
      .prepare(
        `SELECT status, source_text FROM local_hook_spool WHERE space_key = ?`,
      )
      .get(spaceId) as Record<string, unknown>;
    database.close();
    expect(row["status"]).toBe("pending");
    expect(typeof row["source_text"]).toBe("string");
    expect((row["source_text"] as string).length).toBeGreaterThan(0);
  });

  it("still runs the session drain per space when sessions is absent from the config", async () => {
    const parent = await realpath(
      await mkdtemp(join(tmpdir(), "memory-cortex-mining-absent-")),
    );
    roots.push(parent);
    const dataRoot = join(parent, "data");
    await mkdir(dataRoot, { mode: 0o700 });

    const result = await runLocalMaintenanceNode({
      config: config(dataRoot),
      maxProjectionsPerSpace: 3,
    });

    expect(result.sessions).toEqual([
      {
        spaceKey: "space-1",
        result: expect.objectContaining({
          format: "memory-cortex/local-session-drain-result",
          exactOnly: true,
          claimed: 0,
        }),
      },
    ]);
  });

  it("still runs the session drain per space when sessions.enabled is explicitly true", async () => {
    const parent = await realpath(
      await mkdtemp(join(tmpdir(), "memory-cortex-mining-explicit-")),
    );
    roots.push(parent);
    const dataRoot = join(parent, "data");
    await mkdir(dataRoot, { mode: 0o700 });

    const installed: InstalledLocalRuntimeConfig = {
      ...config(dataRoot),
      sessions: { enabled: true },
    };
    const result = await runLocalMaintenanceNode({
      config: installed,
      maxProjectionsPerSpace: 3,
    });

    expect(result.sessions).toEqual([
      {
        spaceKey: "space-1",
        result: expect.objectContaining({
          format: "memory-cortex/local-session-drain-result",
          exactOnly: true,
          claimed: 0,
        }),
      },
    ]);
  });

  it("leaves a queued spool row untouched while mining is disabled, then drains it once mining is re-enabled", async () => {
    const parent = await realpath(
      await mkdtemp(join(tmpdir(), "memory-cortex-mining-resume-")),
    );
    roots.push(parent);
    const dataRoot = join(parent, "data");
    await mkdir(dataRoot, { mode: 0o700 });
    const installed = semanticConfig(dataRoot);
    const spaceId = installed.spaces[0]?.spaceId;
    if (spaceId === undefined) throw new Error("Missing fixture space");
    await seedSessionSpoolRow(
      dataRoot,
      spaceId,
      "Resume-after-disable session content for the drainer to ingest.",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          readonly input?: readonly string[];
          readonly messages?: readonly unknown[];
        };
        if (Array.isArray(body.input)) {
          return new Response(
            JSON.stringify({
              data: body.input.map((_text, index) => ({
                index,
                embedding: [1, 0, 0],
              })),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (Array.isArray(body.messages)) {
          return new Response(
            JSON.stringify({
              choices: [
                { message: { content: JSON.stringify({ facts: [] }) } },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("", { status: 404 });
      }),
    );
    const extensionPath = getLoadablePath();

    const disabled: InstalledLocalRuntimeConfig = {
      ...installed,
      sessions: { enabled: false },
    };
    const whileDisabled = await runLocalMaintenanceNode({
      config: disabled,
      vectorExtensionPath: extensionPath,
      maxProjectionsPerSpace: 1,
    });
    expect(whileDisabled.sessions).toEqual([]);

    const beforeReEnable = new DatabaseSync(join(dataRoot, "cortex.sqlite"));
    const stillQueued = beforeReEnable
      .prepare(`SELECT status FROM local_hook_spool WHERE space_key = ?`)
      .get(spaceId) as Record<string, unknown>;
    beforeReEnable.close();
    expect(stillQueued).toEqual({ status: "pending" });

    const reEnabled: InstalledLocalRuntimeConfig = {
      ...installed,
      sessions: { enabled: true },
    };
    const afterReEnable = await runLocalMaintenanceNode({
      config: reEnabled,
      vectorExtensionPath: extensionPath,
      maxProjectionsPerSpace: 1,
    });
    expect(afterReEnable.sessions).toEqual([
      {
        spaceKey: "space-1",
        result: expect.objectContaining({
          exactOnly: false,
          claimed: 1,
          completed: 1,
        }),
      },
    ]);

    const finalDatabase = new DatabaseSync(join(dataRoot, "cortex.sqlite"));
    const drained = finalDatabase
      .prepare(
        `SELECT status, source_text FROM local_hook_spool WHERE space_key = ?`,
      )
      .get(spaceId) as Record<string, unknown>;
    finalDatabase.close();
    expect(drained).toEqual({ status: "completed", source_text: "" });
  });
});

function config(dataRoot: string): InstalledLocalRuntimeConfig {
  return {
    format: "memory-cortex/local-runtime-config",
    version: 1,
    installId: "maintenance-test",
    profile: "exact-only",
    dataRoot,
    createdAt: "2026-07-18T00:00:00.000Z",
    spaces: [
      {
        key: "space-1",
        displayName: "Personal",
        spaceId: `spc-v1:${"d".repeat(64)}`,
      },
    ],
    clients: [],
    transcriptRoots: [],
    folders: [],
  };
}

function semanticConfig(dataRoot: string): InstalledLocalRuntimeConfig {
  return {
    ...config(dataRoot),
    installId: "semantic-maintenance-test",
    profile: "openai-compatible",
    embedding: {
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:53682/v1/",
      model: "fixture-embedding",
      dimensions: 3,
      generation: 0,
    },
    extraction: {
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:53682/v1/",
      model: "fixture-extraction",
    },
  };
}

function folder(connectorInstanceId: string, root: string): LocalFolderConfig {
  return {
    connectorInstanceId,
    source: `local:${connectorInstanceId}`,
    allowedRoots: [root],
    extensions: [".txt"],
  };
}
