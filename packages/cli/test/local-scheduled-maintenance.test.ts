import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { withLocalLifecycleLock } from "../src/local-durable-runtime.js";
import type { LocalMaintenanceResult } from "../src/local-maintenance-node.js";
import type { InstalledLocalRuntimeConfig } from "../src/local-runtime-config.js";
import { runLockedLocalMaintenance } from "../src/local-scheduled-maintenance.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("scheduled local lifecycle serialization", () => {
  it("reloads config only after acquiring the lifecycle lock", async () => {
    const stateDirectory = await temporaryState();
    const run = vi.fn(async ({ config: observed }) => {
      expect(observed.folders[0]?.schedule.enabled).toBe(false);
      return emptyResult();
    });
    const queued = runLockedLocalMaintenance({
      installId: "local",
      stateDirectory,
      readConfig: async () => {
        await expect(
          withLocalLifecycleLock(
            { installId: "local", stateDirectory },
            async () => undefined,
          ),
        ).rejects.toMatchObject({ code: "state-busy" });
        return config(false);
      },
      durableRuntime: () => ({
        verify: async () => true,
        vectorExtensionPath: () => "/unused",
      }),
      run,
    });
    await queued;
    expect(run).toHaveBeenCalledOnce();
  });

  it("does not run queued maintenance after durable uninstall", async () => {
    const stateDirectory = await temporaryState();
    const run = vi.fn(async () => emptyResult());
    await expect(
      runLockedLocalMaintenance({
        installId: "local",
        stateDirectory,
        readConfig: async () => config(true),
        durableRuntime: () => ({
          verify: async () => false,
          vectorExtensionPath: () => "/unused",
        }),
        run,
      }),
    ).rejects.toMatchObject({ code: "verification-failed" });
    expect(run).not.toHaveBeenCalled();
  });
});

async function temporaryState(): Promise<string> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "memory-cortex-scheduled-")),
  );
  roots.push(root);
  return join(root, "state");
}

function config(enabled: boolean): InstalledLocalRuntimeConfig {
  return {
    format: "memory-cortex/local-runtime-config",
    version: 1,
    installId: "local",
    profile: "exact-only",
    dataRoot: "/private/tmp/memory-cortex-data",
    createdAt: "2026-07-18T00:00:00.000Z",
    spaces: [
      {
        key: "space-1",
        displayName: "Personal",
        spaceId: `spc-v1:${"a".repeat(64)}`,
      },
    ],
    clients: [],
    transcriptRoots: [],
    folders: [
      {
        spaceKey: "space-1",
        config: {
          connectorInstanceId: "folder-one",
          source: "folder:one",
          allowedRoots: ["/private/tmp/source"],
          extensions: [".txt"],
          maxFileBytes: 1_024,
          maxFiles: 100,
          maxTotalBytes: 10_000,
          deniedPathSegments: [],
          deniedFileNames: [],
          maxEventsPerPage: 100,
          maxPreviewSamples: 10,
          allowInitiallyEmptyRoots: false,
          circuitBreakerMinimumFiles: 10,
          maxDeleteFraction: 0.25,
          maxRewriteFraction: 0.5,
        },
        approval: {
          formatVersion: 1,
          approved: true,
          approvalId: "approval-one",
          spaceId: `spc-v1:${"a".repeat(64)}`,
          connectorInstanceId: "folder-one",
          source: "folder:one",
          policyFingerprint: "b".repeat(64),
          bindingDigest: "c".repeat(64),
        },
        schedule: { enabled, intervalMs: 60_000, revision: enabled ? 1 : 2 },
      },
    ],
  };
}

function emptyResult(): LocalMaintenanceResult {
  return {
    format: "memory-cortex/local-maintenance-result",
    version: 1,
    sessions: [],
    folders: [],
  };
}
