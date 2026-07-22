import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import {
  LocalSnapshotService,
  readLocalReconciliationMarker,
} from "@memory-cortex/local-backup";
import { afterEach, describe, expect, it } from "vitest";

import { runLocalHookNode } from "../src/local-hook-node.js";
import { claudeHookInstallFixture } from "./claude-hook-install-fixture.js";
import { runLocalMaintenanceNode } from "../src/local-maintenance-node.js";
import type { InstalledLocalRuntimeConfig } from "../src/local-runtime-config.js";
import {
  composeConfiguredLocalRuntime,
  reconcileConfiguredLocalRestore,
  runLocalMcpNode,
} from "../src/local-runtime-node.js";

const OBSERVED_AT = "2035-06-07T08:09:10.000Z";
const roots: string[] = [];
const installFixtureRoots = new Set<string>();

afterEach(async () => {
  await Promise.all([
    ...roots
      .splice(0)
      .map((root) => rm(root, { force: true, recursive: true })),
    ...[...installFixtureRoots].map((root) =>
      rm(root, { force: true, recursive: true }),
    ),
  ]);
  installFixtureRoots.clear();
});

describe("local restore reconciliation preflight", () => {
  it("rebuilds every configured space and is idempotent", async () => {
    const fixture = await snapshotFixture(["alpha", "beta"]);
    const config = await fixture.restore("direct");

    const concurrent = await Promise.all([
      reconcileConfiguredLocalRestore(config),
      reconcileConfiguredLocalRestore(config),
    ]);
    expect(concurrent.every(({ status }) => status !== "incomplete")).toBe(
      true,
    );
    const completed = concurrent.find(({ status }) => status === "complete");
    expect(completed).toMatchObject({
      spaces: [
        { spaceId: config.spaces[0]!.spaceId },
        { spaceId: config.spaces[1]!.spaceId },
      ],
    });
    await expect(readLocalReconciliationMarker(config.dataRoot)).resolves.toBe(
      null,
    );
    await expect(
      reconcileConfiguredLocalRestore(config),
    ).resolves.toMatchObject({
      status: "not-required",
      spaces: [],
    });
    await expectSearch(config, "alpha", "Restored alpha decision");
    await expectSearch(config, "beta", "Restored beta decision");
  });

  it("completes reconciliation before serving MCP input", async () => {
    const fixture = await snapshotFixture(["alpha", "beta"]);
    const config = await fixture.restore("mcp");
    const output = new CollectingWritable();
    const error = new CollectingWritable();

    await runLocalMcpNode({
      config,
      spaceKey: "alpha",
      input: Readable.from([
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: "initialize-1",
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "restore-test", version: "1.0.0" },
          },
        })}\n`,
      ]),
      output,
      error,
    });

    expect(JSON.parse(output.text())).toMatchObject({
      id: "initialize-1",
      result: { protocolVersion: "2025-11-25" },
    });
    expect(error.text()).toBe("");
    await expect(readLocalReconciliationMarker(config.dataRoot)).resolves.toBe(
      null,
    );
    await expectSearch(config, "beta", "Restored beta decision");
  });

  it("completes reconciliation before executing a hook", async () => {
    const fixture = await snapshotFixture(["alpha"]);
    const config = await fixture.restore("hook");
    const output = new CollectingWritable();
    const error = new CollectingWritable();
    // The hook entrypoint is realm-guarded. This install is the sole owner of
    // Claude hook registrations, which is the only condition under which the
    // unrouted legacy path is admitted.
    const installs = await claudeHookInstallFixture(installFixtureRoots);
    await installs.install("restore-test");

    await runLocalHookNode({
      config,
      spaceKey: "alpha",
      input: Readable.from([
        JSON.stringify({
          session_id: "restore-hook-session",
          transcript_path: "/private/transcript.jsonl",
          cwd: "/private/workspace",
          hook_event_name: "SessionStart",
          source: "startup",
        }),
      ]),
      output,
      error,
      stateDirectory: installs.stateDirectory,
      claudeSettingsPath: installs.claudeSettingsPath,
      installId: "restore-test",
    });

    const parsed = JSON.parse(output.text()) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(parsed.hookSpecificOutput.additionalContext).toContain(
      "Restored alpha decision",
    );
    expect(error.text()).toBe("");
    await expect(readLocalReconciliationMarker(config.dataRoot)).resolves.toBe(
      null,
    );
  });

  it("completes reconciliation before scheduled maintenance", async () => {
    const fixture = await snapshotFixture(["alpha", "beta"]);
    const config = await fixture.restore("maintenance");

    await expect(runLocalMaintenanceNode({ config })).resolves.toMatchObject({
      sessions: [
        { spaceKey: "alpha", result: { exactOnly: true } },
        { spaceKey: "beta", result: { exactOnly: true } },
      ],
      folders: [],
    });
    await expect(readLocalReconciliationMarker(config.dataRoot)).resolves.toBe(
      null,
    );
    await expectSearch(config, "alpha", "Restored alpha decision");
    await expectSearch(config, "beta", "Restored beta decision");
  });
});

async function snapshotFixture(spaceKeys: readonly string[]): Promise<{
  restore(suffix: string): Promise<InstalledLocalRuntimeConfig>;
}> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-cli-restore-"));
  roots.push(root);
  const source = join(root, "source");
  const snapshot = join(root, "snapshot");
  await mkdir(source, { mode: 0o700 });
  const config = exactConfig(source, spaceKeys);
  for (const spaceKey of spaceKeys) {
    const configured = await composeConfiguredLocalRuntime(
      config,
      spaceKey,
      "interactive",
    );
    try {
      const result = await configured.runtime.ledger.assertFact(
        {
          entityId: `entity:${spaceKey}`,
          path: "/decision",
          attribute: "value",
          value: {
            type: "string",
            value: `Restored ${spaceKey} decision`,
          },
          confidence: 1,
        },
        {
          kind: "interactive",
          sourceId: `source:${spaceKey}`,
          observedAt: OBSERVED_AT,
        },
      );
      expect(result.status).toBe("applied");
    } finally {
      await configured.close();
    }
  }
  const snapshots = new LocalSnapshotService({
    now: () => new Date(OBSERVED_AT),
  });
  await snapshots.create({ sourceRoot: source, snapshotRoot: snapshot });
  return {
    async restore(suffix) {
      const target = join(root, `restored-${suffix}`);
      await snapshots.restore({ snapshotRoot: snapshot, targetRoot: target });
      return { ...config, dataRoot: target };
    },
  };
}

function exactConfig(
  dataRoot: string,
  spaceKeys: readonly string[],
): InstalledLocalRuntimeConfig {
  return {
    format: "memory-cortex/local-runtime-config",
    version: 1,
    installId: "restore-test",
    profile: "exact-only",
    dataRoot,
    createdAt: OBSERVED_AT,
    spaces: spaceKeys.map((key, index) => ({
      key,
      displayName: key,
      spaceId: `spc-v1:${String(index + 1).repeat(64)}`,
    })),
    clients: ["generic-mcp"],
    transcriptRoots: [],
    folders: [],
  };
}

async function expectSearch(
  config: InstalledLocalRuntimeConfig,
  spaceKey: string,
  expected: string,
): Promise<void> {
  const configured = await composeConfiguredLocalRuntime(
    config,
    spaceKey,
    "interactive",
  );
  try {
    const result = await configured.runtime.search.search(
      configured.runtime.space,
      {
        protocolVersion: 1,
        query: expected,
        limit: 10,
        includeProvenance: false,
      },
    );
    expect(result.exact.map(({ document }) => document.excerpt)).toContain(
      expected,
    );
  } finally {
    await configured.close();
  }
}

class CollectingWritable extends Writable {
  readonly #chunks: Buffer[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.#chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    callback();
  }

  text(): string {
    return Buffer.concat(this.#chunks).toString("utf8");
  }
}
