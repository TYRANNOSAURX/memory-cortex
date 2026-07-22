import {
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  Clock,
  LedgerCommandEnvelope,
  SingleWriter,
  SpaceContext,
} from "@memory-cortex/contracts";
import {
  composeLocalRuntime,
  type ComposedLocalRuntime,
  type LocalRuntimeIdentity,
} from "@memory-cortex/local-runtime";

import {
  approveLocalFolderPreview,
  beginLocalFolderRetirement,
  completeLocalFolderRetirement,
  LocalFolderRuntimeError,
  openLocalFolderRuntime,
  previewLocalFolder,
  type LocalFolderApprovalToken,
  type LocalFolderConfig,
  type LocalFolderRuntime,
} from "../src/index.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("local folder execution runtime", () => {
  it("ingests and searches a first scan without opening denied files or making network calls", async () => {
    const layout = await temporaryLayout();
    await writeFile(join(layout.source, "allowed.md"), "orchid-memory safe");
    const denied = join(layout.source, ".env.md");
    await writeFile(denied, "forbidden-secret-value");
    await chmod(denied, 0o000);
    const fetchSpy = vi.fn(() => {
      throw new Error("network access is forbidden");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const clock = new MutableClock();
    const runtime = await localRuntime(layout.data, "alpha");
    const config = folderConfig(layout.source);
    const folder = await approvedFolder(runtime, layout.data, config, clock, {
      enabled: true,
      intervalMs: 60_000,
    });
    const result = await folder.syncIfDue();

    expect(result).toMatchObject({
      outcome: "synced",
      pagesCommitted: 1,
      eventsCommitted: 1,
      sourcesQuarantined: 0,
    });
    expect(await excerpts(runtime, "orchid-memory")).toEqual([
      "orchid-memory safe",
    ]);
    expect(await excerpts(runtime, "forbidden-secret-value")).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await folder.syncIfDue()).toMatchObject({ outcome: "not-due" });
    expect(folder.status()).toMatchObject({
      state: "active",
      reapprovalRequired: false,
      schedule: { enabled: true, intervalMs: 60_000 },
    });

    await folder.close();
    await runtime.close();
  });

  it("projects incremental update, delete, and atomic rename changes", async () => {
    const layout = await temporaryLayout();
    await writeFile(join(layout.source, "update.md"), "old-update-token");
    await writeFile(join(layout.source, "delete.md"), "vanished-token");
    await writeFile(join(layout.source, "before.md"), "renamed-token");
    const runtime = await localRuntime(layout.data, "incremental");
    const folder = await approvedFolder(
      runtime,
      layout.data,
      folderConfig(layout.source, { maxEventsPerPage: 2 }),
      new MutableClock(),
    );
    expect(await folder.sync()).toMatchObject({
      outcome: "synced",
      eventsCommitted: 3,
    });

    await writeFile(join(layout.source, "update.md"), "new-update-token");
    await rm(join(layout.source, "delete.md"));
    await rename(
      join(layout.source, "before.md"),
      join(layout.source, "after.md"),
    );
    const changed = await folder.sync();

    expect(changed).toMatchObject({
      outcome: "synced",
      eventsCommitted: 4,
    });
    expect(await excerpts(runtime, "old-update-token")).toEqual([]);
    expect(await excerpts(runtime, "new-update-token")).toEqual([
      "new-update-token",
    ]);
    expect(await excerpts(runtime, "vanished-token")).toEqual([]);
    const renamed = await search(runtime, "renamed-token");
    expect(renamed.exact).toHaveLength(1);
    expect(renamed.exact[0]?.document.title).toBe("after.md");

    await folder.close();
    await runtime.close();
  });

  it("keeps checkpoints, projections, and searches isolated by space", async () => {
    const layout = await temporaryLayout();
    const config = folderConfig(layout.source);
    await writeFile(join(layout.source, "note.md"), "alpha-only-token");

    const alpha = await localRuntime(layout.data, "space-alpha");
    const alphaFolder = await approvedFolder(
      alpha,
      layout.data,
      config,
      new MutableClock(),
    );
    await alphaFolder.sync();
    await alphaFolder.close();
    await alpha.close();

    await writeFile(join(layout.source, "note.md"), "beta-only-token");
    const beta = await localRuntime(layout.data, "space-beta");
    const betaFolder = await approvedFolder(
      beta,
      layout.data,
      config,
      new MutableClock(),
    );
    await betaFolder.sync();
    expect(await excerpts(beta, "alpha-only-token")).toEqual([]);
    expect(await excerpts(beta, "beta-only-token")).toEqual([
      "beta-only-token",
    ]);
    await betaFolder.close();
    await beta.close();

    const reopenedAlpha = await localRuntime(layout.data, "space-alpha");
    expect(await excerpts(reopenedAlpha, "alpha-only-token")).toEqual([
      "alpha-only-token",
    ]);
    expect(await excerpts(reopenedAlpha, "beta-only-token")).toEqual([]);
    await reopenedAlpha.close();
  });

  it("refuses tokens from another space or effective configuration", async () => {
    const layout = await temporaryLayout();
    await writeFile(join(layout.source, "note.md"), "consent-token");
    const alpha = await localRuntime(layout.data, "consent-alpha");
    const beta = await localRuntime(layout.data, "consent-beta");
    const config = folderConfig(layout.source);
    const preview = await previewLocalFolder(alpha.space, config);
    const token = approveLocalFolderPreview(preview);

    await expect(
      openLocalFolderRuntime({
        root: layout.data,
        target: beta,
        config,
        approval: token,
      }),
    ).rejects.toMatchObject({ code: "consent-drift" });
    await expect(
      openLocalFolderRuntime({
        root: layout.data,
        target: alpha,
        config: { ...config, extensions: [".txt"] },
        approval: token,
      }),
    ).rejects.toMatchObject({ code: "consent-drift" });

    const tampered: LocalFolderApprovalToken = {
      ...token,
      bindingDigest: "0".repeat(64),
    };
    await expect(
      openLocalFolderRuntime({
        root: layout.data,
        target: alpha,
        config,
        approval: tampered,
      }),
    ).rejects.toBeInstanceOf(LocalFolderRuntimeError);

    await alpha.close();
    await beta.close();
  });

  it("pauses when a canonical root drifts after approval", async () => {
    const layout = await temporaryLayout();
    const alternate = join(layout.parent, "alternate");
    const linked = join(layout.parent, "approved-root");
    await mkdir(alternate);
    await writeFile(join(layout.source, "original.md"), "original-root");
    await writeFile(join(alternate, "alternate.md"), "alternate-root");
    await symlink(layout.source, linked);
    const runtime = await localRuntime(layout.data, "root-drift");
    const folder = await approvedFolder(
      runtime,
      layout.data,
      folderConfig(linked),
      new MutableClock(),
    );
    await folder.sync();

    await unlink(linked);
    await symlink(alternate, linked);
    const refused = await folder.sync();
    expect(refused).toEqual({
      formatVersion: 1,
      outcome: "paused",
      connectorInstanceId: "filesystem-test",
      reason: "consent-drift",
      reapprovalRequired: true,
    });
    expect(folder.status()).toMatchObject({
      state: "paused",
      pauseReason: "consent-drift",
      reapprovalRequired: true,
    });
    expect(await excerpts(runtime, "alternate-root")).toEqual([]);

    await folder.close();
    await runtime.close();
  });

  it("resumes from the last committed page after interruption and reopen", async () => {
    const layout = await temporaryLayout();
    for (const [name, body] of [
      ["a.md", "resume-alpha"],
      ["b.md", "resume-beta"],
      ["c.md", "resume-gamma"],
    ] as const) {
      await writeFile(join(layout.source, name), body);
    }
    const runtime = await localRuntime(layout.data, "resume");
    const config = folderConfig(layout.source, { maxEventsPerPage: 2 });
    const preview = await previewLocalFolder(runtime.space, config);
    const approval = approveLocalFolderPreview(preview);
    const interrupted = await openLocalFolderRuntime({
      root: layout.data,
      target: {
        space: runtime.space,
        writer: new FailAfterWriter(runtime.writer, 1),
      },
      config,
      approval,
      clock: new MutableClock(),
    });

    expect(await interrupted.sync()).toMatchObject({
      outcome: "failed",
      code: "commit-ambiguous",
    });
    await interrupted.close();

    const resumed = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      clock: new MutableClock(),
    });
    expect(await resumed.sync()).toMatchObject({
      outcome: "synced",
      eventsCommitted: 1,
    });
    for (const token of ["resume-alpha", "resume-beta", "resume-gamma"]) {
      expect(await excerpts(runtime, token)).toEqual([token]);
    }

    await resumed.close();
    await runtime.close();
  });

  it("persists and consumes one exact mass-delete approval", async () => {
    const layout = await temporaryLayout();
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
      await writeFile(join(layout.source, name), `${name}-content`);
    }
    const runtime = await localRuntime(layout.data, "breaker");
    const config = folderConfig(layout.source, {
      circuitBreakerMinimumFiles: 4,
      maxDeleteFraction: 0.25,
    });
    const preview = await previewLocalFolder(runtime.space, config);
    const approval = approveLocalFolderPreview(preview);
    const folder = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      clock: new MutableClock(),
    });
    await folder.sync();
    await rm(join(layout.source, "a.md"));
    await rm(join(layout.source, "b.md"));

    const paused = await folder.sync();
    expect(paused).toMatchObject({
      outcome: "paused",
      reason: "source-change-safety",
      reapprovalRequired: true,
      pendingChange: {
        approvalState: "pending",
        reasons: ["delete-circuit-breaker"],
        counts: { beforeFiles: 4, afterFiles: 2, deletedFiles: 2 },
      },
    });
    const pending =
      paused.outcome === "paused" ? paused.pendingChange : undefined;
    expect(pending?.approvalDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(pending)).not.toContain("a.md");
    expect(folder.status()).toMatchObject({
      state: "paused",
      pendingChange: { approvalDigest: pending?.approvalDigest },
    });

    const explicit = await folder.changes({
      includePathSamples: true,
      maxPathSamples: 1,
    });
    expect(explicit).toMatchObject({
      approvalDigest: pending?.approvalDigest,
      pathSamples: { deleted: ["0:a.md"] },
    });
    await expect(folder.reapprove(approval)).rejects.toMatchObject({
      code: "change-approval-required",
    });
    await folder.approveChange(pending?.approvalDigest ?? "");
    expect(await folder.sync()).toMatchObject({
      outcome: "synced",
      eventsCommitted: 2,
    });
    expect(folder.status()).toMatchObject({
      state: "active",
      reapprovalRequired: false,
    });
    expect(folder.status()).not.toHaveProperty("pendingChange");
    await expect(
      folder.approveChange(pending?.approvalDigest ?? ""),
    ).rejects.toMatchObject({ code: "change-approval-reused" });

    await folder.close();
    await runtime.close();
  });

  it("rejects an approved mass rewrite when the source changes and issues a new digest", async () => {
    const layout = await temporaryLayout();
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
      await writeFile(join(layout.source, name), `original-${name}`);
    }
    const runtime = await localRuntime(layout.data, "rewrite-approval");
    const config = folderConfig(layout.source, {
      circuitBreakerMinimumFiles: 4,
      maxRewriteFraction: 0.25,
    });
    const folder = await approvedFolder(
      runtime,
      layout.data,
      config,
      new MutableClock(),
    );
    await folder.sync();
    await writeFile(join(layout.source, "a.md"), "rewrite-a");
    await writeFile(join(layout.source, "b.md"), "rewrite-b");
    const first = await folder.sync();
    const firstProposal =
      first.outcome === "paused" ? first.pendingChange : undefined;
    expect(firstProposal).toMatchObject({
      reasons: ["rewrite-circuit-breaker"],
      counts: { rewrittenFiles: 2 },
    });
    await folder.approveChange(firstProposal?.approvalDigest ?? "");

    await writeFile(join(layout.source, "c.md"), "rewrite-after-preview");
    const changed = await folder.sync();
    const replacement =
      changed.outcome === "paused" ? changed.pendingChange : undefined;
    expect(replacement?.approvalDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(replacement?.approvalDigest).not.toBe(firstProposal?.approvalDigest);
    expect(replacement).toMatchObject({
      approvalState: "pending",
      counts: { rewrittenFiles: 3 },
    });
    expect(await excerpts(runtime, "rewrite-a")).toEqual([]);
    expect(await excerpts(runtime, "original-a.md")).toContain("original-a.md");
    await expect(
      folder.approveChange(firstProposal?.approvalDigest ?? ""),
    ).rejects.toMatchObject({ code: "change-approval-drift" });

    await folder.approveChange(replacement?.approvalDigest ?? "");
    expect(await folder.sync()).toMatchObject({
      outcome: "synced",
      eventsCommitted: 3,
    });
    expect(await excerpts(runtime, "rewrite-after-preview")).toEqual([
      "rewrite-after-preview",
    ]);
    await folder.close();
    await runtime.close();
  });

  it("resumes an approved multi-page rewrite after an ambiguous crash boundary", async () => {
    const layout = await temporaryLayout();
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
      await writeFile(join(layout.source, name), `before-${name}`);
    }
    const runtime = await localRuntime(layout.data, "rewrite-crash");
    const config = folderConfig(layout.source, {
      circuitBreakerMinimumFiles: 4,
      maxRewriteFraction: 0.25,
      maxEventsPerPage: 2,
    });
    const preview = await previewLocalFolder(runtime.space, config);
    const approval = approveLocalFolderPreview(preview);
    const initial = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      clock: new MutableClock(),
    });
    await initial.sync();
    await initial.close();
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
      await writeFile(join(layout.source, name), `after-${name}`);
    }
    const interrupted = await openLocalFolderRuntime({
      root: layout.data,
      target: {
        space: runtime.space,
        writer: new FailAfterWriter(runtime.writer, 1),
      },
      config,
      approval,
      clock: new MutableClock(),
    });
    const staged = await interrupted.sync();
    const digest =
      staged.outcome === "paused"
        ? staged.pendingChange?.approvalDigest
        : undefined;
    await interrupted.approveChange(digest ?? "");
    expect(await interrupted.sync()).toMatchObject({
      outcome: "failed",
      code: "commit-ambiguous",
    });
    expect(interrupted.status()).toMatchObject({
      pendingChange: { approvalState: "approved" },
    });
    await interrupted.close();

    const resumed = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      clock: new MutableClock(),
    });
    expect(await resumed.sync()).toMatchObject({
      outcome: "synced",
      eventsCommitted: 2,
    });
    expect(resumed.status()).not.toHaveProperty("pendingChange");
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
      expect(await excerpts(runtime, `after-${name}`)).toContain(
        `after-${name}`,
      );
    }
    await resumed.close();
    await runtime.close();
  });

  it("persists scheduled rescan timing across executor reopen", async () => {
    const layout = await temporaryLayout();
    await writeFile(join(layout.source, "note.md"), "scheduled-one");
    const clock = new MutableClock();
    const runtime = await localRuntime(layout.data, "schedule");
    const config = folderConfig(layout.source);
    const preview = await previewLocalFolder(runtime.space, config);
    const approval = approveLocalFolderPreview(preview);
    const first = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      clock,
      schedule: { enabled: true, intervalMs: 10_000 },
    });
    await first.syncIfDue();
    const scheduledFor = first.status().schedule.nextRunAt;
    await first.close();

    const reopened = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      clock,
    });
    expect(reopened.status().schedule).toMatchObject({
      enabled: true,
      intervalMs: 10_000,
      nextRunAt: scheduledFor,
    });
    expect(await reopened.syncIfDue()).toMatchObject({ outcome: "not-due" });
    await writeFile(join(layout.source, "note.md"), "scheduled-two");
    clock.advance(10_000);
    expect(await reopened.syncIfDue()).toMatchObject({
      outcome: "synced",
      eventsCommitted: 1,
    });
    expect(await excerpts(runtime, "scheduled-two")).toEqual(["scheduled-two"]);

    await reopened.close();
    await runtime.close();
  });

  it("rejects an older or replacement approval token while consent is active", async () => {
    const layout = await temporaryLayout();
    await writeFile(join(layout.source, "note.md"), "token-monotonicity");
    const runtime = await localRuntime(layout.data, "approval-monotonic");
    const config = folderConfig(layout.source);
    const preview = await previewLocalFolder(runtime.space, config);
    const approval = approveLocalFolderPreview(preview);
    const first = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
    });
    await first.close();

    const replacement = approveLocalFolderPreview(preview);
    await expect(
      openLocalFolderRuntime({
        root: layout.data,
        target: runtime,
        config,
        approval: replacement,
      }),
    ).rejects.toMatchObject({ code: "consent-drift" });
    const reopened = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
    });
    expect(reopened.status()).toMatchObject({ state: "active" });
    await reopened.close();
    await runtime.close();
  });

  it("applies monotonic schedule revisions and ignores stale config reopen", async () => {
    const layout = await temporaryLayout();
    await writeFile(join(layout.source, "note.md"), "schedule-revision");
    const runtime = await localRuntime(layout.data, "schedule-revision");
    const config = folderConfig(layout.source);
    const approval = approveLocalFolderPreview(
      await previewLocalFolder(runtime.space, config),
    );
    const first = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      schedule: { enabled: true, intervalMs: 10_000, revision: 1 },
    });
    await first.close();
    const disabled = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      schedule: { enabled: false, intervalMs: 10_000, revision: 2 },
    });
    expect(disabled.status().schedule).toMatchObject({ enabled: false });
    await disabled.close();

    const stale = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      schedule: { enabled: true, intervalMs: 10_000, revision: 1 },
    });
    expect(stale.status().schedule).toMatchObject({ enabled: false });
    await stale.close();
    await expect(
      openLocalFolderRuntime({
        root: layout.data,
        target: runtime,
        config,
        approval,
        schedule: { enabled: true, intervalMs: 10_000, revision: 2 },
      }),
    ).rejects.toMatchObject({ code: "configuration-invalid" });
    await runtime.close();
  });

  it("does not enumerate disabled or not-due roots during open and status", async () => {
    const layout = await temporaryLayout();
    await writeFile(join(layout.source, "note.md"), "lazy-root-scan");
    const runtime = await localRuntime(layout.data, "lazy-scan");
    const config = folderConfig(layout.source);
    const approval = approveLocalFolderPreview(
      await previewLocalFolder(runtime.space, config),
    );
    const disabled = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      schedule: { enabled: false, intervalMs: 60_000, revision: 1 },
    });
    await disabled.close();
    await chmod(layout.source, 0o000);
    try {
      const reopened = await openLocalFolderRuntime({
        root: layout.data,
        target: runtime,
        config,
        approval,
        schedule: { enabled: false, intervalMs: 60_000, revision: 1 },
      });
      expect(reopened.status()).toMatchObject({ state: "active" });
      expect(await reopened.syncIfDue()).toMatchObject({
        outcome: "schedule-disabled",
      });
      await reopened.close();
    } finally {
      await chmod(layout.source, 0o700);
    }

    const due = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      schedule: { enabled: true, intervalMs: 60_000, revision: 2 },
    });
    expect(await due.syncIfDue()).toMatchObject({ outcome: "synced" });
    await due.close();
    await chmod(layout.source, 0o000);
    try {
      const notDue = await openLocalFolderRuntime({
        root: layout.data,
        target: runtime,
        config,
        approval,
        schedule: { enabled: true, intervalMs: 60_000, revision: 2 },
      });
      expect(await notDue.syncIfDue()).toMatchObject({ outcome: "not-due" });
      await notDue.close();
    } finally {
      await chmod(layout.source, 0o700);
    }
    await runtime.close();
  });

  it("durably pauses a missing previously-synced root across process reopen", async () => {
    const layout = await temporaryLayout();
    await writeFile(join(layout.source, "note.md"), "source-disappears");
    const runtime = await localRuntime(layout.data, "missing-root");
    const config = folderConfig(layout.source);
    const approval = approveLocalFolderPreview(
      await previewLocalFolder(runtime.space, config),
    );
    const first = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
    });
    expect(await first.sync()).toMatchObject({ outcome: "synced" });
    await first.close();
    const moved = `${layout.source}-offline`;
    await rename(layout.source, moved);
    try {
      const missing = await openLocalFolderRuntime({
        root: layout.data,
        target: runtime,
        config,
        approval,
      });
      expect(await missing.sync()).toMatchObject({
        outcome: "paused",
        reason: "source-disappeared",
      });
      await missing.close();
      const reopened = await openLocalFolderRuntime({
        root: layout.data,
        target: runtime,
        config,
        approval,
      });
      expect(reopened.status()).toMatchObject({
        state: "paused",
        pauseReason: "source-disappeared",
      });
      await reopened.close();
    } finally {
      await rename(moved, layout.source);
    }
    await runtime.close();
  });

  it("never reuses a historical approval token after multiple pauses", async () => {
    const layout = await temporaryLayout();
    for (const name of ["a.md", "b.md", "c.md", "d.md"])
      await writeFile(join(layout.source, name), name);
    const runtime = await localRuntime(layout.data, "approval-history");
    const config = folderConfig(layout.source, {
      circuitBreakerMinimumFiles: 4,
      maxDeleteFraction: 0.25,
    });
    const preview = await previewLocalFolder(runtime.space, config);
    const approvalA = approveLocalFolderPreview(preview);
    const first = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval: approvalA,
    });
    await first.sync();
    const offline = `${layout.source}-history-offline`;
    await rename(layout.source, offline);
    expect(await first.sync()).toMatchObject({
      outcome: "paused",
      reason: "source-disappeared",
    });
    await rename(offline, layout.source);
    const approvalB = approveLocalFolderPreview(
      await previewLocalFolder(runtime.space, config),
    );
    await first.reapprove(approvalB);
    await first.sync();
    await rename(layout.source, offline);
    expect(await first.sync()).toMatchObject({
      outcome: "paused",
      reason: "source-disappeared",
    });
    await first.close();
    await rename(offline, layout.source);

    await expect(
      openLocalFolderRuntime({
        root: layout.data,
        target: runtime,
        config,
        approval: approvalA,
      }),
    ).rejects.toMatchObject({ code: "reapproval-token-reused" });
    const current = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval: approvalB,
    });
    await expect(current.reapprove(approvalB)).rejects.toMatchObject({
      code: "reapproval-token-reused",
    });
    const approvalC = approveLocalFolderPreview(
      await previewLocalFolder(runtime.space, config),
    );
    await current.reapprove(approvalC);
    await current.close();
    await runtime.close();
  });

  it("durably fences sync and permanently burns a connector identity through retirement", async () => {
    const layout = await temporaryLayout();
    await writeFile(join(layout.source, "note.md"), "retirement-lifecycle");
    const runtime = await localRuntime(layout.data, "retirement-lifecycle");
    const config = folderConfig(layout.source);
    const approval = approveLocalFolderPreview(
      await previewLocalFolder(runtime.space, config),
    );
    const folder = await openLocalFolderRuntime({
      root: layout.data,
      target: runtime,
      config,
      approval,
      schedule: { enabled: true, intervalMs: 60_000 },
    });
    await folder.sync();
    const lifecycle = {
      root: layout.data,
      spaceId: runtime.space.spaceId,
      connectorInstanceId: config.connectorInstanceId,
      retirementId: "retirement-lifecycle-id",
      observedAt: "2030-03-01T00:00:00.000Z",
    };
    expect(beginLocalFolderRetirement(lifecycle)).toMatchObject({
      state: "retiring",
      schedule: { enabled: false, nextRunAt: null },
      retirement: {
        retirementId: "retirement-lifecycle-id",
        startedAt: "2030-03-01T00:00:00.000Z",
        completedAt: null,
      },
    });
    expect(beginLocalFolderRetirement(lifecycle)).toMatchObject({
      state: "retiring",
    });
    await expect(folder.sync()).rejects.toMatchObject({
      code: "connector-retiring",
    });
    expect(() =>
      folder.setSchedule({ enabled: true, intervalMs: 60_000 }),
    ).toThrow(expect.objectContaining({ code: "connector-retiring" }));
    await expect(folder.reapprove(approval)).rejects.toMatchObject({
      code: "connector-retiring",
    });
    await folder.close();
    await expect(
      openLocalFolderRuntime({
        root: layout.data,
        target: runtime,
        config,
        approval,
      }),
    ).rejects.toMatchObject({ code: "connector-retiring" });

    const retired = completeLocalFolderRetirement({
      ...lifecycle,
      observedAt: "2030-03-01T00:01:00.000Z",
    });
    expect(retired).toMatchObject({
      state: "retired",
      retirement: {
        retirementId: "retirement-lifecycle-id",
        completedAt: "2030-03-01T00:01:00.000Z",
      },
    });
    expect(
      completeLocalFolderRetirement({
        ...lifecycle,
        observedAt: "2030-03-01T00:02:00.000Z",
      }),
    ).toMatchObject({ state: "retired" });
    await expect(
      openLocalFolderRuntime({
        root: layout.data,
        target: runtime,
        config,
        approval,
      }),
    ).rejects.toMatchObject({ code: "connector-retired" });
    expect(() =>
      beginLocalFolderRetirement({
        ...lifecycle,
        retirementId: "identity-reuse-attempt",
      }),
    ).toThrow(expect.objectContaining({ code: "connector-retired" }));
    await runtime.close();
  });

  it("initializes retirement from configured consent without opening a missing source", async () => {
    const layout = await temporaryLayout();
    await writeFile(join(layout.source, "never-scanned.md"), "configured-only");
    const runtime = await localRuntime(layout.data, "retire-before-first-scan");
    const config = folderConfig(layout.source);
    const approval = approveLocalFolderPreview(
      await previewLocalFolder(runtime.space, config),
    );
    const offline = `${layout.source}-offline-before-retire`;
    await rename(layout.source, offline);
    const lifecycle = {
      root: layout.data,
      spaceId: runtime.space.spaceId,
      connectorInstanceId: config.connectorInstanceId,
      retirementId: "retire-configured-before-state",
      observedAt: "2030-03-01T00:00:00.000Z",
      initialize: {
        approval,
        schedule: { enabled: true, intervalMs: 60_000 },
      },
    } as const;
    expect(beginLocalFolderRetirement(lifecycle)).toMatchObject({
      state: "retiring",
      schedule: { enabled: false, nextRunAt: null },
    });
    expect(
      completeLocalFolderRetirement({
        ...lifecycle,
        observedAt: "2030-03-01T00:00:01.000Z",
      }),
    ).toMatchObject({ state: "retired" });
    await expect(
      openLocalFolderRuntime({
        root: layout.data,
        target: runtime,
        config,
        approval,
      }),
    ).rejects.toMatchObject({ code: "connector-retired" });
    await rename(offline, layout.source);
    await runtime.close();
  });

  it("upgrades legacy execution rows before beginning retirement", async () => {
    const layout = await temporaryLayout();
    const databasePath = join(layout.data, "cortex.sqlite");
    const database = new DatabaseSync(databasePath);
    database.exec(`
      CREATE TABLE local_folder_execution_state (
        space_key TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        binding_digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active','paused')),
        pause_reason TEXT,
        schedule_enabled INTEGER NOT NULL,
        interval_ms INTEGER NOT NULL,
        next_scan_ms INTEGER,
        last_run_ms INTEGER,
        last_success_ms INTEGER,
        last_checkpoint_sequence INTEGER,
        PRIMARY KEY (space_key, connector_id)
      ) STRICT;
      INSERT INTO local_folder_execution_state(
        space_key, connector_id, approval_id, binding_digest, state,
        pause_reason, schedule_enabled, interval_ms, next_scan_ms,
        last_run_ms, last_success_ms, last_checkpoint_sequence
      ) VALUES (
        'legacy-space', 'legacy-connector', 'legacy-approval',
        'legacy-binding', 'active', NULL, 1, 60000, 100, NULL, NULL, NULL
      );
    `);
    database.close();
    await chmod(databasePath, 0o600);

    const options = {
      root: layout.data,
      spaceId: "legacy-space",
      connectorInstanceId: "legacy-connector",
      retirementId: "legacy-retirement",
      observedAt: "2030-04-01T00:00:00.000Z",
    };
    expect(beginLocalFolderRetirement(options)).toMatchObject({
      state: "retiring",
      schedule: { enabled: false },
    });
    expect(
      completeLocalFolderRetirement({
        ...options,
        observedAt: "2030-04-01T00:01:00.000Z",
      }),
    ).toMatchObject({ state: "retired" });
  });
});

class MutableClock implements Clock {
  #time = Date.parse("2026-07-18T12:00:00.000Z");

  now(): Date {
    return new Date(this.#time);
  }

  sleep(milliseconds: number): Promise<void> {
    void milliseconds;
    return new Promise<void>(() => undefined);
  }

  advance(milliseconds: number): void {
    this.#time += milliseconds;
  }
}

class FailAfterWriter implements SingleWriter {
  #submitted = 0;

  constructor(
    private readonly base: SingleWriter,
    private readonly successes: number,
  ) {}

  submit(space: SpaceContext, envelope: LedgerCommandEnvelope) {
    this.#submitted += 1;
    if (this.#submitted > this.successes) {
      return Promise.reject(new Error("synthetic process interruption"));
    }
    return this.base.submit(space, envelope);
  }
}

async function approvedFolder(
  runtime: ComposedLocalRuntime,
  root: string,
  config: LocalFolderConfig,
  clock: Clock,
  schedule?: { readonly enabled: boolean; readonly intervalMs: number },
): Promise<LocalFolderRuntime> {
  const preview = await previewLocalFolder(runtime.space, config);
  return openLocalFolderRuntime({
    root,
    target: runtime,
    config,
    approval: approveLocalFolderPreview(preview),
    clock,
    ...(schedule === undefined ? {} : { schedule }),
  });
}

async function localRuntime(
  root: string,
  seed: string,
): Promise<ComposedLocalRuntime> {
  return composeLocalRuntime({
    root,
    profile: "exact-only",
    identity: connectorIdentity(seed),
  });
}

function connectorIdentity(seed: string): LocalRuntimeIdentity {
  return {
    spaceId: `spc-v1:${seed.padEnd(64, "x").slice(0, 64)}`,
    principalId: `folder-${seed}`,
    authority: "connector",
    capabilities: [
      "memory:read",
      "memory:write",
      "source:read",
      "source:manage",
      "operations:read",
    ],
  };
}

function folderConfig(
  sourceRoot: string,
  overrides: Partial<LocalFolderConfig> = {},
): LocalFolderConfig {
  return {
    connectorInstanceId: "filesystem-test",
    source: "local-files-test",
    allowedRoots: [sourceRoot],
    ...overrides,
  };
}

async function search(runtime: ComposedLocalRuntime, query: string) {
  return runtime.search.search(runtime.space, {
    protocolVersion: 1,
    query,
    limit: 20,
    includeProvenance: true,
  });
}

async function excerpts(
  runtime: ComposedLocalRuntime,
  query: string,
): Promise<string[]> {
  return (await search(runtime, query)).exact.map(
    (hit) => hit.document.excerpt,
  );
}

async function temporaryLayout(): Promise<{
  readonly parent: string;
  readonly data: string;
  readonly source: string;
}> {
  const parent = await mkdtemp(join(tmpdir(), "memory-cortex-folder-runtime-"));
  temporaryRoots.push(parent);
  const data = join(parent, "data");
  const source = join(parent, "source");
  await mkdir(data, { mode: 0o700 });
  await chmod(data, 0o700);
  await mkdir(source);
  return { parent, data, source };
}
