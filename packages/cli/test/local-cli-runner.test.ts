import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalSnapshotService } from "@memory-cortex/local-backup";
import { afterEach, describe, expect, it } from "vitest";

import {
  executeLocalCommand,
  type LocalDurableRuntimePort,
  type LocalSchedulerPort,
} from "../src/local-cli-runner.js";
import type { InstalledLocalRuntimeConfig } from "../src/local-runtime-config.js";
import {
  composeConfiguredLocalRuntime,
  reconcileConfiguredLocalRestore,
} from "../src/local-runtime-node.js";
import type {
  ChildProcessRequest,
  ChildProcessResult,
  ChildProcessRunner,
} from "../src/os-credentials.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("local CLI lifecycle", () => {
  it("installs, verifies, backs up, restores, repairs, and safely uninstalls exact-only", async () => {
    const fixture = await createFixture();
    const init = await fixture.execute([
      "init",
      "local",
      "--profile",
      "exact-only",
      "--space",
      "Personal",
      "--space",
      "Work",
      "--client",
      "generic-mcp",
      "--yes",
    ]);
    expect(init.exitCode, init.stdout).toBe(0);
    const installed = JSON.parse(init.stdout) as Record<string, unknown>;
    expect(installed).toMatchObject({
      ok: true,
      command: "init",
      mode: "local",
      status: "installed",
      profile: "exact-only",
    });
    expect(installed["manualMcpRegistrations"]).toEqual([
      expect.objectContaining({ name: "memory-cortex-local-space-1" }),
      expect.objectContaining({ name: "memory-cortex-local-space-2" }),
    ]);
    expect(fixture.durable.installs).toBe(1);

    const configPath = join(fixture.state, "local.local.json");
    const serialized = await readFile(configPath, "utf8");
    expect(serialized).not.toMatch(/password|secret|bearer|credential/i);
    const config = JSON.parse(serialized) as InstalledLocalRuntimeConfig;
    expect((await stat(config.dataRoot)).mode & 0o777).toBe(0o700);
    for (const space of config.spaces) {
      const runtime = await composeConfiguredLocalRuntime(
        config,
        space.key,
        "interactive",
      );
      try {
        expect((await runtime.runtime.inspection.summary()).counts).toEqual({
          factVersions: 0,
          currentMemories: 0,
          pendingReview: 0,
          retractedMemories: 0,
        });
      } finally {
        await runtime.close();
      }
    }

    const verify = await fixture.execute([
      "verify",
      "local",
      "--install-id",
      "local",
    ]);
    expect(verify.exitCode).toBe(0);
    expect(JSON.parse(verify.stdout)).toMatchObject({
      ok: true,
      status: "healthy",
    });

    const backupRoot = join(fixture.root, "portable-snapshot");
    const backup = await fixture.execute([
      "backup",
      "local",
      "--install-id",
      "local",
      "--to",
      backupRoot,
    ]);
    expect(backup.exitCode).toBe(0);
    expect(JSON.parse(backup.stdout)).toMatchObject({
      status: "created-and-verified",
    });

    const restoreRoot = join(fixture.root, "restored-data");
    const restore = await fixture.execute([
      "restore",
      "local",
      "--from",
      backupRoot,
      "--to",
      restoreRoot,
    ]);
    expect(restore.exitCode).toBe(0);
    expect(JSON.parse(restore.stdout)).toMatchObject({
      status: "restored-to-new-root",
      activeDataModified: false,
      requiresProjectionReconcile: true,
    });

    const repair = await fixture.execute([
      "repair",
      "local",
      "--install-id",
      "local",
    ]);
    expect(repair.exitCode).toBe(0);
    expect(fixture.durable.repairs).toBe(1);

    const update = await fixture.execute([
      "update",
      "local",
      "--install-id",
      "local",
    ]);
    expect(update.exitCode, update.stdout).toBe(0);
    expect(fixture.durable.updates).toBe(1);
    expect(fixture.durable.repairs).toBe(1);

    const uninstallWithoutConfirmation = await fixture.execute([
      "uninstall",
      "local",
      "--install-id",
      "local",
    ]);
    expect(uninstallWithoutConfirmation.exitCode).toBe(1);
    expect(JSON.parse(uninstallWithoutConfirmation.stdout)).toMatchObject({
      code: "confirmation-required",
    });

    const uninstall = await fixture.execute([
      "uninstall",
      "local",
      "--install-id",
      "local",
      "--yes",
    ]);
    expect(uninstall.exitCode).toBe(0);
    expect(JSON.parse(uninstall.stdout)).toMatchObject({
      dataPreserved: true,
      configPreserved: true,
    });
    await expect(stat(config.dataRoot)).resolves.toBeDefined();
    await expect(stat(configPath)).resolves.toBeDefined();
  });

  it("rejects unsupported update launchers before durable or client mutation", async () => {
    const fixture = await createFixture();
    const init = await fixture.execute([
      "init",
      "local",
      "--profile",
      "exact-only",
      "--client",
      "generic-mcp",
      "--yes",
    ]);
    expect(init.exitCode, init.stdout).toBe(0);
    const receiptPath = join(fixture.state, "local.clients.json");
    const receiptBefore = await readFile(receiptPath, "utf8");
    const requestsBefore = fixture.clientRunner.requests.length;

    for (const version of ["22.12.99", "23.0.0", "26.0.0", "invalid"]) {
      const result = await fixture.execute(
        ["update", "local", "--install-id", "local"],
        version,
      );
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        code: "deployment-unavailable",
      });
    }
    expect(fixture.durable.updates).toBe(0);
    expect(fixture.scheduler.repairs).toBe(0);
    expect(fixture.clientRunner.requests).toHaveLength(requestsBefore);
    expect(await readFile(receiptPath, "utf8")).toBe(receiptBefore);

    const boundary = await fixture.execute(
      ["update", "local", "--install-id", "local"],
      "22.13.0",
    );
    expect(boundary.exitCode, boundary.stdout).toBe(0);
    expect(fixture.durable.updates).toBe(1);
  });

  it("holds the install lifecycle lease across backup config and database capture", async () => {
    const snapshots = new BlockingSnapshotService();
    const fixture = await createFixture({ snapshots });
    expect(
      (
        await fixture.execute([
          "init",
          "local",
          "--profile",
          "exact-only",
          "--client",
          "generic-mcp",
          "--yes",
        ])
      ).exitCode,
    ).toBe(0);
    const source = join(fixture.root, "backup-lock-source");
    await mkdir(source);
    await writeFile(join(source, "note.md"), "backup lock marker");
    const proposal = [
      "--install-id",
      "local",
      "--space",
      "space-1",
      "--connector",
      "backup-lock-folder",
      "--source",
      "backup-lock-source",
      "--root",
      source,
    ] as const;
    const preview = JSON.parse(
      (await fixture.execute(["folder", "local", "preview", ...proposal]))
        .stdout,
    ) as { preview: { bindingDigest: string } };
    expect(
      (
        await fixture.execute([
          "folder",
          "local",
          "add",
          ...proposal,
          "--approve",
          preview.preview.bindingDigest,
        ])
      ).exitCode,
    ).toBe(0);

    snapshots.arm();
    const backup = fixture.execute([
      "backup",
      "local",
      "--install-id",
      "local",
      "--to",
      join(fixture.root, "locked-snapshot"),
    ]);
    await snapshots.entered;
    const overlappingPause = await fixture.execute([
      "folder",
      "local",
      "pause",
      "--install-id",
      "local",
      "--connector",
      "backup-lock-folder",
    ]);
    expect(JSON.parse(overlappingPause.stdout)).toMatchObject({
      ok: false,
      code: "state-busy",
    });
    snapshots.release();
    expect((await backup).exitCode).toBe(0);
    expect(
      (
        await fixture.execute([
          "folder",
          "local",
          "pause",
          "--install-id",
          "local",
          "--connector",
          "backup-lock-folder",
        ])
      ).exitCode,
    ).toBe(0);
  });

  it("is resumable, accepts legitimate secret words, and rejects secret options", async () => {
    const fixture = await createFixture();
    const command = [
      "init",
      "local",
      "--profile",
      "exact-only",
      "--client",
      "generic-mcp",
      "--yes",
    ] as const;
    const initial = await fixture.execute(command);
    expect(initial.exitCode, initial.stdout).toBe(0);
    const rerun = await fixture.execute(command);
    expect(rerun.exitCode).toBe(0);
    expect(JSON.parse(rerun.stdout)).toMatchObject({ status: "repaired" });

    const unknown = await fixture.execute([
      "doctor",
      "local",
      "--install-id",
      "local",
      "--unexpected",
      "value",
    ]);
    expect(JSON.parse(unknown.stdout)).toMatchObject({
      code: "command-invalid",
    });

    const legitimate = await fixture.execute([
      "init",
      "local",
      "--install-id",
      "contains-token",
      "--profile",
      "exact-only",
      "--client",
      "generic-mcp",
      "--yes",
    ]);
    expect(legitimate.exitCode, legitimate.stdout).toBe(0);

    const secretValue = "must-not-be-echoed-provider-value";
    const rejectedSecretOption = await fixture.execute([
      "init",
      "local",
      "--profile",
      "exact-only",
      "--api-key",
      secretValue,
      "--yes",
    ]);
    expect(JSON.parse(rejectedSecretOption.stdout)).toMatchObject({
      code: "command-invalid",
    });
    expect(rejectedSecretOption.stdout).not.toContain(secretValue);
    expect(rejectedSecretOption.stderr).not.toContain(secretValue);
  });

  it("previews and explicitly activates a lost installation from backup metadata", async () => {
    const fixture = await createFixture();
    const initialized = await fixture.execute([
      "init",
      "local",
      "--profile",
      "exact-only",
      "--space",
      "Personal",
      "--space",
      "Research",
      "--client",
      "generic-mcp",
      "--yes",
    ]);
    expect(initialized.exitCode, initialized.stdout).toBe(0);
    const configPath = join(fixture.state, "local.local.json");
    const original = JSON.parse(
      await readFile(configPath, "utf8"),
    ) as InstalledLocalRuntimeConfig;
    const configured = await composeConfiguredLocalRuntime(
      original,
      "space-2",
      "interactive",
    );
    try {
      const asserted = await configured.runtime.ledger.assertFact(
        {
          entityId: "restore-acceptance",
          path: "/decision",
          attribute: "marker",
          value: { type: "string", value: "Recovered exact memory marker" },
        },
        {
          kind: "interactive",
          sourceId: "restore-acceptance",
          observedAt: "2026-07-18T12:00:00.000Z",
        },
      );
      expect(asserted.status).toBe("applied");
    } finally {
      await configured.close();
    }

    const snapshot = join(fixture.root, "lost-install-snapshot");
    expect(
      (
        await fixture.execute([
          "backup",
          "local",
          "--install-id",
          "local",
          "--to",
          snapshot,
        ])
      ).exitCode,
    ).toBe(0);
    await unlink(configPath);
    const target = join(fixture.root, "recovered-active-data");
    const preview = await fixture.execute([
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      target,
      "--activate",
    ]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    const previewed = JSON.parse(preview.stdout) as {
      status: string;
      activeDataModified: boolean;
      targetRoot: string;
      activation: {
        approveWith: string;
        spaces: readonly { spaceId: string }[];
      };
    };
    expect(previewed).toMatchObject({
      status: "activation-approval-required",
      activeDataModified: false,
    });
    expect(previewed.activation.approveWith).toMatch(/^[a-f0-9]{64}$/u);
    expect(previewed.activation.spaces.map(({ spaceId }) => spaceId)).toEqual(
      original.spaces.map(({ spaceId }) => spaceId),
    );
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });

    // A newly-created snapshot at the same path has a different verified
    // identity, even when it contains the same data and recovery descriptor.
    await rm(snapshot, { recursive: true, force: true });
    await new LocalSnapshotService().create({
      sourceRoot: original.dataRoot,
      snapshotRoot: snapshot,
      recoveryMetadata: original,
    });

    const drifted = await fixture.execute([
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      target,
      "--activate",
      "--approve",
      previewed.activation.approveWith,
      "--yes",
    ]);
    expect(JSON.parse(drifted.stdout)).toMatchObject({
      ok: false,
      code: "restore-consent-drift",
    });
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });

    const refreshedPreview = await fixture.execute([
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      target,
      "--activate",
    ]);
    expect(refreshedPreview.exitCode, refreshedPreview.stdout).toBe(0);
    const refreshed = JSON.parse(refreshedPreview.stdout) as {
      activation: { approveWith: string };
    };
    expect(refreshed.activation.approveWith).not.toBe(
      previewed.activation.approveWith,
    );

    const activated = await fixture.execute([
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      target,
      "--activate",
      "--approve",
      refreshed.activation.approveWith,
      "--yes",
    ]);
    expect(activated.exitCode, activated.stdout).toBe(0);
    expect(JSON.parse(activated.stdout)).toMatchObject({
      status: "activated",
      installId: "local",
      profile: "exact-only",
      projectionReconciled: true,
      providerCredentialsRestored: false,
    });
    const recovered = JSON.parse(await readFile(configPath, "utf8")) as {
      dataRoot: string;
      spaces: readonly { spaceId: string }[];
    };
    expect(recovered.dataRoot).toBe(previewed.targetRoot);
    expect(recovered.spaces.map(({ spaceId }) => spaceId)).toEqual(
      original.spaces.map(({ spaceId }) => spaceId),
    );
    const reader = await composeConfiguredLocalRuntime(
      JSON.parse(await readFile(configPath, "utf8")),
      "space-2",
      "interactive",
    );
    try {
      const search = await reader.runtime.search.search(reader.runtime.space, {
        protocolVersion: 1,
        query: "Recovered exact memory marker",
        limit: 10,
        includeProvenance: false,
      });
      expect(
        search.exact.some(({ document }) =>
          document.excerpt.includes("Recovered exact memory marker"),
        ),
      ).toBe(true);
    } finally {
      await reader.close();
    }
    expect(fixture.durable.installs).toBe(2);
    await expect(stat(original.dataRoot)).resolves.toBeDefined();
  });

  it("refuses activation while the recovered install is still configured", async () => {
    const fixture = await createFixture();
    expect(
      (
        await fixture.execute([
          "init",
          "local",
          "--profile",
          "exact-only",
          "--client",
          "generic-mcp",
          "--yes",
        ])
      ).exitCode,
    ).toBe(0);
    const snapshot = join(fixture.root, "configured-install-snapshot");
    expect(
      (
        await fixture.execute([
          "backup",
          "local",
          "--install-id",
          "local",
          "--to",
          snapshot,
        ])
      ).exitCode,
    ).toBe(0);
    const target = join(fixture.root, "must-remain-absent");
    const result = await fixture.execute([
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      target,
      "--activate",
    ]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      code: "client-config-conflict",
    });
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses activation when a snapshot has no recovery descriptor", async () => {
    const fixture = await createFixture();
    expect(
      (
        await fixture.execute([
          "init",
          "local",
          "--profile",
          "exact-only",
          "--client",
          "generic-mcp",
          "--yes",
        ])
      ).exitCode,
    ).toBe(0);
    const configPath = join(fixture.state, "local.local.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as {
      dataRoot: string;
    };
    const snapshot = join(fixture.root, "legacy-snapshot");
    await new LocalSnapshotService().create({
      sourceRoot: config.dataRoot,
      snapshotRoot: snapshot,
    });
    await unlink(configPath);
    const target = join(fixture.root, "must-remain-absent");
    const result = await fixture.execute([
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      target,
      "--activate",
    ]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      code: "snapshot-recovery-unavailable",
    });
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("previews, explicitly approves, syncs, and schedules a root-fenced folder", async () => {
    const fixture = await createFixture();
    expect(
      (
        await fixture.execute([
          "init",
          "local",
          "--profile",
          "exact-only",
          "--client",
          "generic-mcp",
          "--yes",
        ])
      ).exitCode,
    ).toBe(0);
    const source = join(fixture.root, "approved-notes");
    await mkdir(source);
    await writeFile(join(source, "memory.md"), "folder-citrine-token");
    const proposal = [
      "--install-id",
      "local",
      "--space",
      "space-1",
      "--connector",
      "notes",
      "--source",
      "local-notes",
      "--root",
      source,
    ] as const;
    const configPath = join(fixture.state, "local.local.json");
    const before = await readFile(configPath, "utf8");
    const previewResult = await fixture.execute([
      "folder",
      "local",
      "preview",
      ...proposal,
    ]);
    expect(previewResult.exitCode, previewResult.stdout).toBe(0);
    const preview = JSON.parse(previewResult.stdout) as {
      preview: { bindingDigest: string; roots: unknown[] };
    };
    expect(preview.preview.bindingDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(preview.preview.roots).toHaveLength(1);
    expect(await readFile(configPath, "utf8")).toBe(before);

    const rejected = await fixture.execute([
      "folder",
      "local",
      "add",
      ...proposal,
      "--approve",
      "0".repeat(64),
    ]);
    expect(JSON.parse(rejected.stdout)).toMatchObject({
      ok: false,
      code: "folder-consent-drift",
    });
    expect(
      (JSON.parse(await readFile(configPath, "utf8")) as { folders: unknown[] })
        .folders,
    ).toHaveLength(0);

    const added = await fixture.execute([
      "folder",
      "local",
      "add",
      ...proposal,
      "--approve",
      preview.preview.bindingDigest,
    ]);
    expect(added.exitCode, added.stdout).toBe(0);
    expect(JSON.parse(added.stdout)).toMatchObject({
      command: "folder",
      action: "add",
      status: "configured",
      initialSync: { outcome: "synced" },
    });
    expect(fixture.scheduler.installs).toBe(1);

    const configured = JSON.parse(await readFile(configPath, "utf8")) as {
      folders: { schedule: { enabled: boolean; revision: number } }[];
    };
    expect(configured.folders[0]?.schedule).toMatchObject({
      enabled: true,
      revision: 1,
    });
    const status = await fixture.execute([
      "folder",
      "local",
      "status",
      "--install-id",
      "local",
      "--connector",
      "notes",
    ]);
    expect(status.exitCode, status.stdout).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      folders: [{ status: { state: "active" } }],
    });

    const paused = await fixture.execute([
      "folder",
      "local",
      "pause",
      "--install-id",
      "local",
      "--connector",
      "notes",
    ]);
    expect(paused.exitCode, paused.stdout).toBe(0);
    expect(JSON.parse(paused.stdout)).toMatchObject({
      schedule: { enabled: false, revision: 2 },
    });
    const resumed = await fixture.execute([
      "folder",
      "local",
      "resume",
      "--install-id",
      "local",
      "--connector",
      "notes",
      "--interval-minutes",
      "30",
    ]);
    expect(resumed.exitCode, resumed.stdout).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({
      schedule: { enabled: true, intervalMs: 1_800_000, revision: 3 },
    });

    await writeFile(join(source, "memory.md"), "folder-amber-token");
    const synced = await fixture.execute([
      "folder",
      "local",
      "sync",
      "--install-id",
      "local",
      "--connector",
      "notes",
    ]);
    expect(synced.exitCode, synced.stdout).toBe(0);
    expect(JSON.parse(synced.stdout)).toMatchObject({
      folders: [{ result: { outcome: "synced", eventsCommitted: 1 } }],
    });

    const unsupported = await fixture.execute([
      "folder",
      "local",
      "remove",
      "--install-id",
      "local",
      "--connector",
      "notes",
    ]);
    expect(JSON.parse(unsupported.stdout)).toMatchObject({
      code: "command-invalid",
    });
  });

  it("durably retires a disconnected folder and permanently fences its identity", async () => {
    const fixture = await createFixture();
    expect(
      (
        await fixture.execute([
          "init",
          "local",
          "--profile",
          "exact-only",
          "--space",
          "Personal",
          "--space",
          "Research",
          "--client",
          "generic-mcp",
          "--yes",
        ])
      ).exitCode,
    ).toBe(0);
    const source = join(fixture.root, "retired-notes");
    await mkdir(source);
    await writeFile(join(source, "memory.md"), "folder-retirement-citrine");
    const proposal = [
      "--install-id",
      "local",
      "--space",
      "space-1",
      "--connector",
      "retired-notes",
      "--source",
      "local-notes",
      "--root",
      source,
    ] as const;
    const preview = JSON.parse(
      (await fixture.execute(["folder", "local", "preview", ...proposal]))
        .stdout,
    ) as { preview: { bindingDigest: string } };
    expect(
      (
        await fixture.execute([
          "folder",
          "local",
          "add",
          ...proposal,
          "--approve",
          preview.preview.bindingDigest,
        ])
      ).exitCode,
    ).toBe(0);

    const configPath = join(fixture.state, "local.local.json");
    const before = JSON.parse(
      await readFile(configPath, "utf8"),
    ) as InstalledLocalRuntimeConfig;
    const beforeReader = await composeConfiguredLocalRuntime(
      before,
      "space-1",
      "interactive",
    );
    try {
      const search = await beforeReader.runtime.search.search(
        beforeReader.runtime.space,
        {
          protocolVersion: 1,
          query: "folder-retirement-citrine",
          limit: 10,
          includeProvenance: false,
        },
      );
      expect(search.exact).toHaveLength(1);
    } finally {
      await beforeReader.close();
    }

    const unconfirmed = await fixture.execute([
      "folder",
      "local",
      "disconnect",
      "--install-id",
      "local",
      "--connector",
      "retired-notes",
    ]);
    expect(JSON.parse(unconfirmed.stdout)).toMatchObject({
      ok: false,
      code: "confirmation-required",
    });
    expect(
      (
        JSON.parse(await readFile(configPath, "utf8")) as {
          folders: unknown[];
        }
      ).folders,
    ).toHaveLength(1);

    fixture.scheduler.failNextUninstall = true;
    const interrupted = await fixture.execute([
      "folder",
      "local",
      "disconnect",
      "--install-id",
      "local",
      "--connector",
      "retired-notes",
      "--yes",
    ]);
    expect(interrupted.exitCode).toBe(1);
    expect(JSON.parse(interrupted.stdout)).toMatchObject({
      ok: false,
      code: "operation-failed",
    });
    expect(
      (
        JSON.parse(await readFile(configPath, "utf8")) as {
          folders: unknown[];
        }
      ).folders,
    ).toHaveLength(1);

    const disconnected = await fixture.execute([
      "folder",
      "local",
      "disconnect",
      "--install-id",
      "local",
      "--connector",
      "retired-notes",
      "--yes",
    ]);
    expect(disconnected.exitCode, disconnected.stdout).toBe(0);
    const disconnectedResult = JSON.parse(disconnected.stdout) as {
      fence: { retirement: { retirementId: string } };
    };
    expect(disconnectedResult).toMatchObject({
      action: "disconnect",
      status: "retired",
      connectorInstanceId: "retired-notes",
      retirement: {
        currentDocuments: 0,
        immutableLedgerHistoryRetained: true,
      },
      fence: { state: "retired" },
      immutableLedgerHistoryRetained: true,
      connectorIdentityReusable: false,
    });
    expect(fixture.scheduler.uninstalls).toBe(1);
    const after = JSON.parse(
      await readFile(configPath, "utf8"),
    ) as InstalledLocalRuntimeConfig;
    expect(after.folders).toEqual([]);

    const confirmedAgain = await fixture.execute([
      "folder",
      "local",
      "disconnect",
      "--install-id",
      "local",
      "--connector",
      "retired-notes",
      "--yes",
    ]);
    expect(confirmedAgain.exitCode, confirmedAgain.stdout).toBe(0);
    expect(JSON.parse(confirmedAgain.stdout)).toMatchObject({
      action: "disconnect",
      status: "retired",
      connectorInstanceId: "retired-notes",
      retirement: { currentDocuments: 0 },
      fence: {
        state: "retired",
        retirement: {
          retirementId: disconnectedResult.fence.retirement.retirementId,
        },
      },
    });
    expect(fixture.scheduler.uninstalls).toBe(2);
    await expect(readFile(join(source, "memory.md"), "utf8")).resolves.toBe(
      "folder-retirement-citrine",
    );

    const afterReader = await composeConfiguredLocalRuntime(
      after,
      "space-1",
      "interactive",
    );
    try {
      const search = await afterReader.runtime.search.search(
        afterReader.runtime.space,
        {
          protocolVersion: 1,
          query: "folder-retirement-citrine",
          limit: 10,
          includeProvenance: false,
        },
      );
      expect(search.exact).toEqual([]);
    } finally {
      await afterReader.close();
    }

    const snapshot = join(fixture.root, "retired-snapshot");
    expect(
      (
        await fixture.execute([
          "backup",
          "local",
          "--install-id",
          "local",
          "--to",
          snapshot,
        ])
      ).exitCode,
    ).toBe(0);
    const restoredRoot = join(fixture.root, "retired-restore");
    expect(
      (
        await fixture.execute([
          "restore",
          "local",
          "--from",
          snapshot,
          "--to",
          restoredRoot,
        ])
      ).exitCode,
    ).toBe(0);
    const restored = { ...after, dataRoot: restoredRoot };
    await reconcileConfiguredLocalRestore(restored);
    const restoredReader = await composeConfiguredLocalRuntime(
      restored,
      "space-1",
      "interactive",
    );
    try {
      const search = await restoredReader.runtime.search.search(
        restoredReader.runtime.space,
        {
          protocolVersion: 1,
          query: "folder-retirement-citrine",
          limit: 10,
          includeProvenance: false,
        },
      );
      expect(search.exact).toEqual([]);
    } finally {
      await restoredReader.close();
    }

    const reuse = await fixture.execute([
      "folder",
      "local",
      "preview",
      ...proposal,
    ]);
    expect(JSON.parse(reuse.stdout)).toMatchObject({
      ok: false,
      code: "folder-identity-retired",
    });
    const crossSpaceReuse = await fixture.execute([
      "folder",
      "local",
      "preview",
      "--install-id",
      "local",
      "--space",
      "space-2",
      "--connector",
      "retired-notes",
      "--source",
      "local-notes",
      "--root",
      source,
    ]);
    expect(JSON.parse(crossSpaceReuse.stdout)).toMatchObject({
      ok: false,
      code: "folder-identity-retired",
    });
    expect(
      (
        JSON.parse(await readFile(configPath, "utf8")) as {
          folders: unknown[];
        }
      ).folders,
    ).toEqual([]);
  });

  it("previews and consumes an exact one-shot destructive folder change", async () => {
    const fixture = await createFixture();
    expect(
      (
        await fixture.execute([
          "init",
          "local",
          "--profile",
          "exact-only",
          "--client",
          "generic-mcp",
          "--yes",
        ])
      ).exitCode,
    ).toBe(0);
    const source = join(fixture.root, "change-approval-notes");
    await mkdir(source);
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
      await writeFile(join(source, name), `cli-${name}`);
    }
    const proposal = [
      "--install-id",
      "local",
      "--space",
      "space-1",
      "--connector",
      "change-notes",
      "--root",
      source,
      "--circuit-breaker-minimum-files",
      "4",
      "--max-delete-fraction",
      "0.25",
    ] as const;
    const previewResult = await fixture.execute([
      "folder",
      "local",
      "preview",
      ...proposal,
    ]);
    const bindingDigest = (
      JSON.parse(previewResult.stdout) as {
        preview: { bindingDigest: string };
      }
    ).preview.bindingDigest;
    expect(
      (
        await fixture.execute([
          "folder",
          "local",
          "add",
          ...proposal,
          "--approve",
          bindingDigest,
        ])
      ).exitCode,
    ).toBe(0);
    await rm(join(source, "a.md"));
    await rm(join(source, "b.md"));

    const blocked = await fixture.execute([
      "folder",
      "local",
      "sync",
      "--install-id",
      "local",
      "--connector",
      "change-notes",
    ]);
    const pending = (
      JSON.parse(blocked.stdout) as {
        folders: {
          result: {
            pendingChange: { approvalDigest: string; pathSamples?: unknown };
          };
        }[];
      }
    ).folders[0]?.result.pendingChange;
    expect(pending?.approvalDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(pending).not.toHaveProperty("pathSamples");

    const changes = await fixture.execute([
      "folder",
      "local",
      "changes",
      "--install-id",
      "local",
      "--connector",
      "change-notes",
      "--max-path-samples",
      "1",
    ]);
    expect(JSON.parse(changes.stdout)).toMatchObject({
      action: "changes",
      proposal: {
        approvalDigest: pending?.approvalDigest,
        pathSamples: { deleted: ["0:a.md"] },
      },
      approveWith: pending?.approvalDigest,
    });

    const stale = await fixture.execute([
      "folder",
      "local",
      "approve",
      "--install-id",
      "local",
      "--connector",
      "change-notes",
      "--approve",
      "0".repeat(64),
    ]);
    expect(JSON.parse(stale.stdout)).toMatchObject({
      code: "folder-change-approval-drift",
    });
    const approved = await fixture.execute([
      "folder",
      "local",
      "approve",
      "--install-id",
      "local",
      "--connector",
      "change-notes",
      "--approve",
      pending?.approvalDigest ?? "",
    ]);
    expect(approved.exitCode, approved.stdout).toBe(0);
    expect(JSON.parse(approved.stdout)).toMatchObject({
      action: "approve",
      status: "consumed",
      result: { outcome: "synced", eventsCommitted: 2 },
    });
    const replay = await fixture.execute([
      "folder",
      "local",
      "approve",
      "--install-id",
      "local",
      "--connector",
      "change-notes",
      "--approve",
      pending?.approvalDigest ?? "",
    ]);
    expect(JSON.parse(replay.stdout)).toMatchObject({
      code: "folder-change-approval-reused",
    });
  });
});

class UnavailableClientRunner implements ChildProcessRunner {
  readonly requests: ChildProcessRequest[] = [];

  async run(request: ChildProcessRequest): Promise<ChildProcessResult> {
    this.requests.push(request);
    return { exitCode: 1, stdout: new Uint8Array(), stderr: new Uint8Array() };
  }
}

class FakeDurable implements LocalDurableRuntimePort {
  installs = 0;
  repairs = 0;
  updates = 0;
  uninstalls = 0;

  constructor(private readonly script: string) {}

  async install() {
    this.installs += 1;
    return this.launch();
  }

  async repair() {
    this.repairs += 1;
    return this.launch();
  }

  async update() {
    this.updates += 1;
    return this.launch();
  }

  async verify() {
    return this.uninstalls === 0;
  }

  async uninstall() {
    this.uninstalls += 1;
  }

  launch() {
    return { command: process.execPath, argsPrefix: [this.script] as const };
  }

  vectorExtensionPath(): string {
    throw new Error("Exact-only must not resolve a vector extension");
  }
}

class FakeScheduler implements LocalSchedulerPort {
  installs = 0;
  repairs = 0;
  uninstalls = 0;
  failNextUninstall = false;

  async install() {
    this.installs += 1;
  }

  async repair() {
    this.repairs += 1;
  }

  async verify() {
    return this.installs > this.uninstalls || this.repairs > 0;
  }

  async uninstall() {
    if (this.failNextUninstall) {
      this.failNextUninstall = false;
      throw new Error("injected scheduler interruption");
    }
    this.uninstalls += 1;
  }
}

class BlockingSnapshotService extends LocalSnapshotService {
  readonly entered: Promise<void>;
  #enter!: () => void;
  #release!: () => void;
  #released: Promise<void>;
  #armed = false;

  constructor() {
    super();
    this.entered = new Promise((resolve) => {
      this.#enter = resolve;
    });
    this.#released = new Promise((resolve) => {
      this.#release = resolve;
    });
  }

  arm(): void {
    this.#armed = true;
  }

  release(): void {
    this.#release();
  }

  override async create(
    options: Parameters<LocalSnapshotService["create"]>[0],
  ): ReturnType<LocalSnapshotService["create"]> {
    if (this.#armed) {
      this.#enter();
      await this.#released;
      this.#armed = false;
    }
    return await super.create(options);
  }
}

async function createFixture(
  options: { readonly snapshots?: LocalSnapshotService } = {},
): Promise<{
  readonly root: string;
  readonly home: string;
  readonly state: string;
  readonly durable: FakeDurable;
  readonly scheduler: FakeScheduler;
  readonly clientRunner: UnavailableClientRunner;
  execute(
    argv: readonly string[],
    runtimeNodeVersion?: string,
  ): ReturnType<typeof executeLocalCommand>;
}> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-local-cli-"));
  roots.push(root);
  await chmod(root, 0o700);
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  const state = join(home, ".memory-cortex");
  const durable = new FakeDurable(join(state, "runtime", "bin.js"));
  const scheduler = new FakeScheduler();
  const clientRunner = new UnavailableClientRunner();
  return {
    root,
    home,
    state,
    durable,
    scheduler,
    clientRunner,
    execute: (argv, runtimeNodeVersion = "22.13.0") =>
      executeLocalCommand(argv, {
        stateDirectory: state,
        homeDirectory: home,
        platform: "linux",
        processRunner: clientRunner,
        runtimeNodeVersion,
        durableRuntime: () => durable,
        compose: composeConfiguredLocalRuntime,
        scheduler: () => scheduler,
        ...(options.snapshots === undefined
          ? {}
          : { snapshots: options.snapshots }),
        now: () => new Date("2026-07-18T12:00:00.000Z"),
      }),
  };
}
