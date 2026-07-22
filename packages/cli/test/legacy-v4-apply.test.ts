import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";

import { getLoadablePath } from "sqlite-vec";
import { afterEach, describe, expect, it } from "vitest";

import type {
  LegacyV4ApplyDependencies,
  LegacyV4LedgerPort,
  LegacyV4MigrationTarget,
} from "../src/legacy-v4-apply.js";
import { openLocalLegacyV4MigrationTarget } from "../src/legacy-v4-local-target.js";
import { executeLegacyV4MigrationCommand } from "../src/legacy-v4-migration.js";
import {
  LEGACY_V4_EXPORT_TABLES,
  canonicalLegacyV4Fact,
  type ChainableLegacyFact,
} from "../src/legacy-v4-preflight.js";
import { preflightLegacyV4Source } from "../src/legacy-v4-source.js";
import { writeLocalRuntimeConfig } from "../src/local-runtime-config.js";

const roots: string[] = [];
const PRIVATE_VALUE = "private-migration-value-canary";
const CREATED_AT = "2035-06-07T08:09:10.000Z";

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("legacy v4 fact-history apply", () => {
  it("uses public ledger commands, preserves a gapped supersession, and is resumable", async () => {
    const fixture = await migrationFixture([
      fact({ id: 1, value: PRIVATE_VALUE }),
      fact({ id: 3, value: `${PRIVATE_VALUE}-updated`, replaces: 1 }),
    ]);
    const argv = applyArguments(fixture);

    const first = await executeLegacyV4MigrationCommand(argv, {
      withTargetLock: (_installId, operation) => operation(),
      openTarget: ({ installId, spaceKey }) =>
        openLocalLegacyV4MigrationTarget({
          stateDirectory: fixture.state,
          installId,
          spaceKey,
        }),
    });

    expect(first.exitCode, first.stdout).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.stdout).not.toContain(PRIVATE_VALUE);
    expect(first.stdout).not.toContain(fixture.root);
    const firstPayload = JSON.parse(first.stdout) as {
      result: {
        status: string;
        mappedFacts: number;
        mappingArtifact: string;
        reportArtifact: string;
      };
    };
    expect(firstPayload.result).toMatchObject({
      status: "completed",
      mappedFacts: 2,
    });

    const mappingPath = join(
      fixture.output,
      firstPayload.result.mappingArtifact,
    );
    const mappingText = await readFile(mappingPath, "utf8");
    expect(mappingText).not.toContain(PRIVATE_VALUE);
    const mappingLines = mappingText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)) as Array<Record<string, unknown>>;
    expect(mappingLines).toHaveLength(3);
    expect(mappingLines[1]?.["legacyFactId"]).toBe(1);
    expect(mappingLines[2]?.["legacyFactId"]).toBe(3);
    expect(mappingLines[2]?.["action"]).toBe("supersede");

    const reportText = await readFile(
      join(fixture.output, firstPayload.result.reportArtifact),
      "utf8",
    );
    expect(reportText).not.toContain(PRIVATE_VALUE);
    expect(JSON.parse(reportText)).toMatchObject({
      status: "complete",
      source: { facts: 2 },
      excluded: { cutoverPerformed: false, clientsRegistered: false },
    });

    const target = await openLocalLegacyV4MigrationTarget({
      stateDirectory: fixture.state,
      installId: "migration-target",
      spaceKey: "personal",
    });
    try {
      const ledger = await target.ledger("interactive");
      const firstTargetId = String(mappingLines[1]?.["targetFactId"]);
      const secondTargetId = String(mappingLines[2]?.["targetFactId"]);
      const migratedFirst = await ledger.getFact(firstTargetId);
      const migratedSecond = await ledger.getFact(secondTargetId);
      expect(migratedFirst?.value).toEqual({
        type: "string",
        value: PRIVATE_VALUE,
      });
      expect(migratedSecond).toMatchObject({
        replacesFactId: firstTargetId,
        authority: "interactive",
        chainSequence: 2,
      });
    } finally {
      await target.close();
    }

    const replay = await executeLegacyV4MigrationCommand(argv, {
      withTargetLock: (_installId, operation) => operation(),
      openTarget: ({ installId, spaceKey }) =>
        openLocalLegacyV4MigrationTarget({
          stateDirectory: fixture.state,
          installId,
          spaceKey,
        }),
    });
    expect(JSON.parse(replay.stdout)).toMatchObject({
      ok: true,
      command: "migrate-apply",
      result: {
        status: "already-complete",
        mappedFacts: 2,
        appliedThisRun: 0,
      },
    });
  });

  it("fails before opening the target on unsupported authority", async () => {
    const fixture = await migrationFixture([
      fact({ id: 1, value: PRIVATE_VALUE, authority: "admin" }),
    ]);
    let targetOpened = false;
    const result = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      {
        withTargetLock: (_installId, operation) => operation(),
        openTarget: async () => {
          targetOpened = true;
          throw new Error("must not open");
        },
      },
    );

    expect(targetOpened).toBe(false);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      command: "migrate-apply",
      code: "mapping-blocked",
    });
  });

  it("rejects a non-empty target that has no matching mapping artifact", async () => {
    const fixture = await migrationFixture([
      fact({ id: 1, value: PRIVATE_VALUE }),
    ]);
    const target = await openLocalLegacyV4MigrationTarget({
      stateDirectory: fixture.state,
      installId: "migration-target",
      spaceKey: "personal",
    });
    try {
      const ledger = await target.ledger("interactive");
      const result = await ledger.assertFact(
        {
          entityId: "unrelated",
          path: "/unrelated",
          attribute: "content",
          value: { type: "string", value: "unrelated" },
        },
        {
          kind: "interactive",
          sourceId: "fixture-unrelated",
          observedAt: CREATED_AT,
        },
      );
      expect(result.status).toBe("applied");
    } finally {
      await target.close();
    }

    const result = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      {
        withTargetLock: (_installId, operation) => operation(),
        openTarget: ({ installId, spaceKey }) =>
          openLocalLegacyV4MigrationTarget({
            stateDirectory: fixture.state,
            installId,
            spaceKey,
          }),
      },
    );
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      command: "migrate-apply",
      code: "target-not-empty",
    });
  });

  it("recovers the commit-before-mapping crash window deterministically", async () => {
    const fixture = await migrationFixture([
      fact({ id: 1, value: PRIVATE_VALUE }),
    ]);
    let injectFailure = true;
    const interrupted = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      {
        withTargetLock: (_installId, operation) => operation(),
        openTarget: async ({ installId, spaceKey }) => {
          const target = await openLocalLegacyV4MigrationTarget({
            stateDirectory: fixture.state,
            installId,
            spaceKey,
          });
          return wrapTarget(target, async (ledger, args) => {
            const result = await ledger.assertFact(...args);
            if (injectFailure) {
              injectFailure = false;
              throw new Error("injected-after-ledger-commit");
            }
            return result;
          });
        },
      },
    );
    expect(JSON.parse(interrupted.stdout)).toEqual({
      ok: false,
      command: "migrate-apply",
      code: "migration-apply-failed",
    });

    const resumed = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      {
        withTargetLock: (_installId, operation) => operation(),
        openTarget: ({ installId, spaceKey }) =>
          openLocalLegacyV4MigrationTarget({
            stateDirectory: fixture.state,
            installId,
            spaceKey,
          }),
      },
    );
    expect(JSON.parse(resumed.stdout)).toMatchObject({
      ok: true,
      result: {
        status: "resumed",
        mappedFacts: 1,
        appliedThisRun: 0,
      },
    });
  });

  it("maps mixed authorities and verifies a canonical tombstone", async () => {
    const fixture = await migrationFixture([
      fact({
        id: 1,
        value: PRIVATE_VALUE,
        authority: "session-miner",
        entity: "session-entity",
      }),
      fact({
        id: 2,
        value: `${PRIVATE_VALUE}-interactive`,
        authority: "interactive",
        entity: "interactive-entity",
      }),
      fact({
        id: 4,
        value: `${PRIVATE_VALUE}-connector`,
        authority: "email-miner",
        entity: "connector-entity",
      }),
      fact({
        id: 6,
        value: "legacy-tombstone-payload",
        authority: "session-miner",
        entity: "session-entity",
        replaces: 1,
        tombstone: true,
      }),
    ]);
    const result = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      {
        withTargetLock: (_installId, operation) => operation(),
        openTarget: ({ installId, spaceKey }) =>
          openLocalLegacyV4MigrationTarget({
            stateDirectory: fixture.state,
            installId,
            spaceKey,
          }),
      },
    );
    expect(result.exitCode, result.stdout).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      result: { mappingArtifact: string; reportArtifact: string };
    };
    const mappings = (
      await readFile(
        join(fixture.output, payload.result.mappingArtifact),
        "utf8",
      )
    )
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => JSON.parse(line)) as Array<Record<string, unknown>>;
    expect(mappings.map(({ targetAuthority }) => targetAuthority)).toEqual([
      "session-miner",
      "interactive",
      "connector",
      "session-miner",
    ]);
    expect(mappings.at(-1)?.["action"]).toBe("retract");
    const report = JSON.parse(
      await readFile(
        join(fixture.output, payload.result.reportArtifact),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(report).toMatchObject({
      completionScope: "canonical-fact-ledger-history",
      source: {
        facts: 4,
        currentFacts: 3,
        currentRetractions: 1,
      },
      transformations: {
        valueTypes: {
          "text-to-string": 3,
          "tombstone-to-retraction": 1,
        },
        authorities: {
          "interactive-to-interactive": 1,
          "session-miner-to-session-miner": 2,
          "email-miner-to-connector": 1,
        },
      },
    });

    const target = await openLocalLegacyV4MigrationTarget({
      stateDirectory: fixture.state,
      installId: "migration-target",
      spaceKey: "personal",
    });
    try {
      const ledger = await target.ledger("interactive");
      const firstId = String(mappings[0]?.["targetFactId"]);
      const tombstoneId = String(mappings[3]?.["targetFactId"]);
      const tombstone = await ledger.getFact(tombstoneId);
      expect(tombstone).toMatchObject({
        authority: "session-miner",
        replacesFactId: firstId,
        tombstone: true,
        value: null,
        assertedAt: CREATED_AT,
        provenance: {
          kind: "session",
          observedAt: CREATED_AT,
        },
      });
      expect(tombstone?.validAt).toBeUndefined();
    } finally {
      await target.close();
    }
  });

  it("requires the operator-approved preflight digest before opening target", async () => {
    const fixture = await migrationFixture([
      fact({ id: 1, value: PRIVATE_VALUE }),
    ]);
    const argv = applyArguments(fixture);
    const digestIndex = argv.indexOf("--approve-preflight-digest") + 1;
    argv[digestIndex] = "f".repeat(64);
    let targetOpened = false;
    const result = await executeLegacyV4MigrationCommand(argv, {
      withTargetLock: (_installId, operation) => operation(),
      openTarget: async () => {
        targetOpened = true;
        throw new Error("must-not-open");
      },
    });
    expect(targetOpened).toBe(false);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      command: "migrate-apply",
      code: "preflight-digest-mismatch",
    });
  });

  it("rejects target-incompatible facts and duplicate UUIDs before opening target", async () => {
    const invalidContract = fact({ id: 1, value: PRIVATE_VALUE });
    const invalidFixture = await migrationFixture([
      { ...invalidContract, source_ref: "" },
    ]);
    let targetOpened = false;
    const invalidResult = await executeLegacyV4MigrationCommand(
      applyArguments(invalidFixture),
      {
        withTargetLock: (_installId, operation) => operation(),
        openTarget: async () => {
          targetOpened = true;
          throw new Error("must-not-open");
        },
      },
    );
    expect(targetOpened).toBe(false);
    expect(JSON.parse(invalidResult.stdout)).toMatchObject({
      ok: false,
      code: "mapping-blocked",
    });

    const first = fact({ id: 1, value: PRIVATE_VALUE, entity: "first" });
    const duplicateFixture = await migrationFixture([
      first,
      {
        ...fact({ id: 2, value: `${PRIVATE_VALUE}-second`, entity: "second" }),
        fact_uuid: first.fact_uuid,
      },
    ]);
    const duplicateResult = await executeLegacyV4MigrationCommand(
      applyArguments(duplicateFixture),
      {
        withTargetLock: (_installId, operation) => operation(),
        openTarget: async () => {
          targetOpened = true;
          throw new Error("must-not-open");
        },
      },
    );
    expect(targetOpened).toBe(false);
    expect(JSON.parse(duplicateResult.stdout)).toMatchObject({
      ok: false,
      code: "mapping-blocked",
    });
  });

  it("rejects an empty ledger with residual target object state", async () => {
    const fixture = await migrationFixture([
      fact({ id: 1, value: PRIVATE_VALUE }),
    ]);
    const objects = join(fixture.data, "objects");
    await mkdir(objects, { mode: 0o700 });
    await writeFile(join(objects, "orphaned-state"), "stale", { mode: 0o600 });

    const result = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      {
        withTargetLock: (_installId, operation) => operation(),
        openTarget: ({ installId, spaceKey }) =>
          openLocalLegacyV4MigrationTarget({
            stateDirectory: fixture.state,
            installId,
            spaceKey,
          }),
      },
    );
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      command: "migrate-apply",
      code: "target-not-empty",
    });
  });

  it("rejects a stale derived row even when the canonical ledger is empty", async () => {
    const fixture = await migrationFixture([
      fact({ id: 1, value: PRIVATE_VALUE }),
    ]);
    const target = await openLocalLegacyV4MigrationTarget({
      stateDirectory: fixture.state,
      installId: "migration-target",
      spaceKey: "personal",
    });
    await target.ledger("interactive");
    await target.close();
    const database = new DatabaseSync(join(fixture.data, "cortex.sqlite"));
    try {
      database
        .prepare(
          `INSERT INTO local_projection_state(
             space_key, resource_id, generation, status, code, attempt_count,
             next_attempt_at, lease_token, lease_expires_at, rebuild_id,
             updated_at
           ) VALUES (?, ?, 0, 'ready', 'projection-ready', 0, 0, NULL, NULL,
                     NULL, 0)`,
        )
        .run("space-personal-migration", "stale-derived-resource");
    } finally {
      database.close();
    }

    const result = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      {
        withTargetLock: (_installId, operation) => operation(),
        openTarget: ({ installId, spaceKey }) =>
          openLocalLegacyV4MigrationTarget({
            stateDirectory: fixture.state,
            installId,
            spaceKey,
          }),
      },
    );
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      code: "target-not-empty",
    });
  });

  it.each([
    [
      "repair initialization",
      `INSERT INTO local_projection_repairs(repair_id, initialized_at)
       VALUES ('semantic-input-v1', 1)`,
    ],
    [
      "revival audit",
      `INSERT INTO local_projection_revival_audit(
         space_key, resource_id, repair_id, generation,
         previous_attempt_count, revived_at
       ) VALUES (
         'space-personal-migration', 'fact:stale', 'semantic-input-v1',
         0, 8, 1
       )`,
    ],
  ])(
    "rejects maintenance-touched semantic target metadata: %s",
    async (_label, statement) => {
      const fixture = await migrationFixture([
        fact({ id: 1, value: PRIVATE_VALUE }),
      ]);
      const target = await openLocalLegacyV4MigrationTarget({
        stateDirectory: fixture.state,
        installId: "migration-target",
        spaceKey: "personal",
      });
      await target.ledger("interactive");
      await target.close();
      const database = new DatabaseSync(join(fixture.data, "cortex.sqlite"));
      try {
        database.exec(statement);
      } finally {
        database.close();
      }

      const result = await executeLegacyV4MigrationCommand(
        applyArguments(fixture),
        {
          withTargetLock: (_installId, operation) => operation(),
          openTarget: ({ installId, spaceKey }) =>
            openLocalLegacyV4MigrationTarget({
              stateDirectory: fixture.state,
              installId,
              spaceKey,
            }),
        },
      );
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        code: "target-not-empty",
      });
    },
  );

  it("rejects a raw canonical command owned by a foreign space", async () => {
    const fixture = await migrationFixture([
      fact({ id: 1, value: PRIVATE_VALUE }),
    ]);
    const emptyTarget = await openLocalLegacyV4MigrationTarget({
      stateDirectory: fixture.state,
      installId: "migration-target",
      spaceKey: "personal",
    });
    await emptyTarget.ledger("interactive");
    await emptyTarget.close();

    const seed = await migrationFixture([
      fact({ id: 1, value: PRIVATE_VALUE }),
    ]);
    const seedTarget = await openLocalLegacyV4MigrationTarget({
      stateDirectory: seed.state,
      installId: "migration-target",
      spaceKey: "personal",
    });
    try {
      const ledger = await seedTarget.ledger("interactive");
      const result = await ledger.assertFact(
        {
          entityId: "orphaned",
          path: "/orphaned",
          attribute: "content",
          value: { type: "string", value: "orphaned" },
        },
        {
          kind: "interactive",
          sourceId: "fixture-orphaned",
          observedAt: CREATED_AT,
        },
      );
      expect(result.status).toBe("applied");
    } finally {
      await seedTarget.close();
    }

    const seedDatabase = new DatabaseSync(join(seed.data, "cortex.sqlite"));
    const targetDatabase = new DatabaseSync(
      join(fixture.data, "cortex.sqlite"),
    );
    try {
      const row = seedDatabase
        .prepare(
          `SELECT space_key, ordinal, idempotency_key, context_json,
                  envelope_json, result_json
           FROM local_ledger_commands`,
        )
        .get() as
        | {
            space_key: string;
            ordinal: number;
            idempotency_key: string;
            context_json: string;
            envelope_json: string;
            result_json: string;
          }
        | undefined;
      expect(row).toBeDefined();
      if (row === undefined) throw new TypeError("seed row unavailable");
      targetDatabase
        .prepare(
          `INSERT INTO local_ledger_commands(
             space_key, ordinal, idempotency_key, context_json,
             envelope_json, result_json
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.space_key,
          row.ordinal,
          row.idempotency_key,
          row.context_json,
          row.envelope_json,
          row.result_json,
        );
      expect(
        targetDatabase
          .prepare("SELECT COUNT(*) AS count FROM local_ledger_commands")
          .get(),
      ).toEqual({ count: 1 });
    } finally {
      targetDatabase.close();
      seedDatabase.close();
    }

    const configPath = join(fixture.state, "migration-target.local.json");
    await rm(configPath);
    await writeLocalRuntimeConfig(configPath, {
      format: "memory-cortex/local-runtime-config",
      version: 1,
      installId: "migration-target",
      profile: "exact-only",
      dataRoot: fixture.data,
      createdAt: CREATED_AT,
      spaces: [
        {
          key: "personal",
          displayName: "Replacement migration rehearsal",
          spaceId: "space-replacement-migration",
        },
      ],
      clients: ["generic-mcp"],
      transcriptRoots: [],
      folders: [],
    });

    const result = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      {
        withTargetLock: (_installId, operation) => operation(),
        openTarget: ({ installId, spaceKey }) =>
          openLocalLegacyV4MigrationTarget({
            stateDirectory: fixture.state,
            installId,
            spaceKey,
          }),
      },
    );
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      code: "target-not-empty",
    });
  });

  it("accepts pristine semantic bootstrap rows without treating them as migrated state", async () => {
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        readonly input?: readonly string[];
      };
      if (request.url !== "/v1/embeddings" || !Array.isArray(body.input)) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: body.input.map((_text, index) => ({
            index,
            embedding: [1, 0, 0],
          })),
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new TypeError("semantic fixture server unavailable");
      const baseUrl = `http://127.0.0.1:${address.port}/v1/`;
      const root = await mkdtemp(join(tmpdir(), "memory-cortex-v4-semantic-"));
      roots.push(root);
      const state = join(root, "state");
      const data = join(root, "data");
      await Promise.all([
        mkdir(state, { mode: 0o700 }),
        mkdir(data, { mode: 0o700 }),
      ]);
      await writeLocalRuntimeConfig(join(state, "semantic-target.local.json"), {
        format: "memory-cortex/local-runtime-config",
        version: 1,
        installId: "semantic-target",
        profile: "openai-compatible",
        dataRoot: data,
        createdAt: CREATED_AT,
        spaces: [
          {
            key: "personal",
            displayName: "Semantic migration rehearsal",
            spaceId: "space-semantic-migration",
          },
        ],
        clients: ["generic-mcp"],
        embedding: {
          provider: "openai-compatible",
          baseUrl,
          model: "fixture-embedding",
          dimensions: 3,
          generation: 0,
        },
        extraction: {
          provider: "openai-compatible",
          baseUrl,
          model: "fixture-extraction",
        },
        transcriptRoots: [],
        folders: [],
      });
      const target = await openLocalLegacyV4MigrationTarget({
        stateDirectory: state,
        installId: "semantic-target",
        spaceKey: "personal",
        vectorExtensionPath: getLoadablePath(),
      });
      try {
        await expect(target.assertPristine()).resolves.toBeUndefined();
      } finally {
        await target.close();
      }
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error === undefined ? resolve() : reject(error),
        ),
      );
    }
  });

  it("recovers deterministic report staging and a partial mapping tail", async () => {
    const fixture = await migrationFixture([
      fact({ id: 1, value: PRIVATE_VALUE }),
    ]);
    const dependencies: LegacyV4ApplyDependencies = {
      withTargetLock: (_installId, operation) => operation(),
      openTarget: ({ installId, spaceKey }) =>
        openLocalLegacyV4MigrationTarget({
          stateDirectory: fixture.state,
          installId,
          spaceKey,
        }),
    };
    const first = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      dependencies,
    );
    const payload = JSON.parse(first.stdout) as {
      result: {
        mappingArtifact: string;
        reportArtifact: string;
        reportDigest: string;
      };
    };
    const mappingPath = join(fixture.output, payload.result.mappingArtifact);
    const reportPath = join(fixture.output, payload.result.reportArtifact);
    const stagedPath = `${reportPath}.${sha256(payload.result.reportDigest).slice(0, 16)}.tmp`;
    await rename(reportPath, stagedPath);

    const stagedRecovery = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      dependencies,
    );
    expect(JSON.parse(stagedRecovery.stdout)).toMatchObject({
      ok: true,
      result: { status: "already-complete", appliedThisRun: 0 },
    });

    await rm(reportPath);
    await writeFile(mappingPath, '{"type":', { flag: "a" });
    const tailRecovery = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      dependencies,
    );
    expect(JSON.parse(tailRecovery.stdout)).toMatchObject({
      ok: true,
      result: { status: "already-complete", appliedThisRun: 0 },
    });
    expect((await readFile(mappingPath, "utf8")).endsWith("\n")).toBe(true);

    await rm(reportPath);
    await writeFile(stagedPath, '{"format":', { mode: 0o600 });
    const partialStageRecovery = await executeLegacyV4MigrationCommand(
      applyArguments(fixture),
      dependencies,
    );
    expect(JSON.parse(partialStageRecovery.stdout)).toMatchObject({
      ok: true,
      result: { status: "already-complete", appliedThisRun: 0 },
    });
  });
});

function wrapTarget(
  target: LegacyV4MigrationTarget,
  assertFact: (
    ledger: LegacyV4LedgerPort,
    args: Parameters<LegacyV4LedgerPort["assertFact"]>,
  ) => ReturnType<LegacyV4LedgerPort["assertFact"]>,
): LegacyV4MigrationTarget {
  return {
    binding: target.binding,
    async ledger(authority) {
      const ledger = await target.ledger(authority);
      return {
        assertFact: (...args) => assertFact(ledger, args),
        supersedeFact: (...args) => ledger.supersedeFact(...args),
        retractFact: (...args) => ledger.retractFact(...args),
        getFact: (factId) => ledger.getFact(factId),
        getChainHead: () => ledger.getChainHead(),
        getCommandResult: (idempotencyKey) =>
          ledger.getCommandResult(idempotencyKey),
      };
    },
    assertPristine: () => target.assertPristine(),
    close: () => target.close(),
  };
}

async function migrationFixture(facts: readonly ChainableLegacyFact[]) {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-v4-apply-"));
  roots.push(root);
  const state = join(root, "state");
  const data = join(root, "data");
  const output = join(root, "output");
  await Promise.all([
    mkdir(state, { mode: 0o700 }),
    mkdir(data, { mode: 0o700 }),
  ]);
  await writeLocalRuntimeConfig(join(state, "migration-target.local.json"), {
    format: "memory-cortex/local-runtime-config",
    version: 1,
    installId: "migration-target",
    profile: "exact-only",
    dataRoot: data,
    createdAt: CREATED_AT,
    spaces: [
      {
        key: "personal",
        displayName: "Personal migration rehearsal",
        spaceId: "space-personal-migration",
      },
    ],
    clients: ["generic-mcp"],
    transcriptRoots: [],
    folders: [],
  });
  const source = await writeExportFixture(root, facts);
  const preflight = await preflightLegacyV4Source({
    ...source,
    realm: "source-a",
  });
  return {
    root,
    state,
    data,
    output,
    preflightDigest: preflight.preflightDigest,
    ...source,
  };
}

function applyArguments(fixture: Awaited<ReturnType<typeof migrationFixture>>) {
  return [
    "migrate",
    "apply",
    "--export",
    fixture.exportPath,
    "--sidecar",
    fixture.sidecarPath,
    "--realm",
    "source-a",
    "--approve-preflight-digest",
    fixture.preflightDigest,
    "--target-install",
    "migration-target",
    "--target-space",
    "personal",
    "--output",
    fixture.output,
  ];
}

async function writeExportFixture(
  root: string,
  facts: readonly ChainableLegacyFact[],
): Promise<{ exportPath: string; sidecarPath: string }> {
  let chainHead = "genesis";
  for (const item of facts) {
    chainHead = sha256(`v1|${chainHead}|${canonicalLegacyV4Fact(item)}`);
  }
  const rows = [
    ...facts.map((row) => ({ type: "row", table: "facts", row })),
    {
      type: "row",
      table: "db_meta",
      row: {
        key: "ledger_chain_head",
        value: chainHead,
        updated_at: CREATED_AT,
      },
    },
  ];
  const body = Buffer.from(
    rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
    "utf8",
  );
  const counts = Object.fromEntries(
    LEGACY_V4_EXPORT_TABLES.map((table) => [
      table,
      table === "facts" ? facts.length : table === "db_meta" ? 1 : 0,
    ]),
  );
  const rowidBounds = { ...counts, facts: facts.at(-1)?.id ?? 0 };
  const manifest = {
    type: "manifest",
    format: "cortex-ledger-export",
    version: 2,
    created_at: CREATED_AT,
    schema_version: 2,
    chain_version: 1,
    tables: [...LEGACY_V4_EXPORT_TABLES],
    counts,
    max_fact_id: facts.at(-1)?.id ?? 0,
    chain_head: chainHead,
    chain_rows: facts.length,
    body_sha256: sha256Bytes(body),
    body_bytes: body.byteLength,
    body_rows: rows.length,
    consistency: "rowid-bounded-watermark-fenced",
    rowid_bounds: rowidBounds,
    generation_watermarks: {
      facts: `${facts.at(-1)?.id ?? 0}:${facts.length}`,
      audit: "0:0",
      jobs: "0:0",
      scans: "0:0",
      discovery: "0:0",
      vectors: "0:0",
      files: ":0",
      mining: ":0",
    },
    regenerable: regenerableTables(),
  };
  const archive = gzipSync(
    Buffer.concat([Buffer.from(`${JSON.stringify(manifest)}\n`), body]),
  );
  const sidecar = {
    ...manifest,
    object_key: "backups/daily/cortex-ledger-export-fixture.ndjson.gz",
    object_bytes: archive.byteLength,
    object_sha256: sha256Bytes(archive),
  };
  const exportPath = join(root, "source.ndjson.gz");
  const sidecarPath = join(root, "source.manifest.json");
  await writeFile(exportPath, archive, { mode: 0o600 });
  await writeFile(sidecarPath, JSON.stringify(sidecar), { mode: 0o600 });
  return { exportPath, sidecarPath };
}

function fact(options: {
  id: number;
  value: string;
  replaces?: number;
  authority?: string;
  entity?: string;
  tombstone?: boolean;
}): ChainableLegacyFact {
  return {
    id: options.id,
    fact_uuid: `00000000-0000-7000-8000-${String(options.id).padStart(12, "0")}`,
    entity_id: options.entity ?? "fixture-entity",
    entity_type: "project",
    path: `/fixture/${options.entity ?? "fixture-entity"}`,
    attribute: "content",
    value: options.value,
    value_type: "text",
    value_hash: sha256(options.value),
    kind: "semantic",
    confidence: 0.95,
    valid_from: CREATED_AT,
    valid_until: null,
    asserted_at: CREATED_AT,
    replaces: options.replaces ?? null,
    is_tombstone: options.tombstone === true ? 1 : 0,
    source_type: "interactive",
    source_ref: null,
    asserted_by: "fixture-principal",
    authority_class: options.authority ?? "interactive",
    schema_version: 2,
    archived: 0,
    archived_at: null,
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function regenerableTables(): string[] {
  return [
    "sqlite_sequence",
    "facts_fts",
    "facts_fts_data",
    "facts_fts_idx",
    "facts_fts_content",
    "facts_fts_docsize",
    "facts_fts_config",
    "chunks_fts",
    "chunks_fts_data",
    "chunks_fts_idx",
    "chunks_fts_content",
    "chunks_fts_docsize",
    "chunks_fts_config",
    "files_fts",
    "files_fts_data",
    "files_fts_idx",
    "files_fts_content",
    "files_fts_docsize",
    "files_fts_config",
    "ws_chunks",
    "ws_chunks_fts",
    "ws_chunks_fts_data",
    "ws_chunks_fts_idx",
    "ws_chunks_fts_config",
    "ws_chunks_fts_docsize",
    "ws_chunks_fts_content",
    "ident_postings",
    "lex_meta",
  ];
}
