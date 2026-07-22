import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  cp,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SqliteVecVectorStore } from "@memory-cortex/adapters-local-vector";
import { getLoadablePath } from "sqlite-vec";
import { afterEach, describe, expect, it } from "vitest";

import {
  LocalDurableRuntimeInstaller,
  vectorAssetName,
  withLocalLifecycleLock,
} from "../src/local-durable-runtime.js";

const roots: string[] = [];
const MUTATION_LOCK_DATABASE = ".local-test.mutation-lock.sqlite";

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("local durable runtime ownership", () => {
  it("survives source-cache eviction and loads its copied native extension", async () => {
    const fixture = await createFixture();
    const installer = fixture.installer();
    const launch = await installer.install();

    expect(launch.argsPrefix[0]).not.toContain("evictable-cache");
    expect(await installer.verify()).toBe(true);
    await rm(fixture.sourceDirectory, { recursive: true });

    const vector = new SqliteVecVectorStore({
      root: join(fixture.root, "data"),
      model: "test-embedding",
      dimensions: 3,
      extensionPath: installer.vectorExtensionPath(),
    });
    vector.close();
    expect(await installer.verify()).toBe(true);
  });

  it("verifies owned semantic assets independently of the app launcher path", async () => {
    const fixture = await createFixture();
    await fixture.installer().install();
    const appRuntime = new LocalDurableRuntimeInstaller({
      installId: "local-test",
      stateDirectory: fixture.stateDirectory,
      sourceScript: join(fixture.sourceDirectory, "bin.js"),
      executablePath: "/Applications/Memory Cortex.app/Contents/Resources/node",
      sourceVectorExtension: join(
        fixture.sourceDirectory,
        vectorAssetName(process.platform, process.arch),
      ),
    });

    expect(await appRuntime.verify()).toBe(false);
    expect(await appRuntime.verifyOwnedAssets()).toBe(true);
    await writeFile(appRuntime.vectorExtensionPath(), "tampered\n", {
      mode: 0o600,
    });
    expect(await appRuntime.verifyOwnedAssets()).toBe(false);
  });

  it("rebinds an exact owned runtime launcher only through explicit update", async () => {
    const fixture = await createFixture();
    const oldCommand =
      "/Applications/Memory Cortex.app/Contents/Resources/node/bin/node";
    const nextCommand = "/opt/homebrew/opt/node@22/bin/node";
    const shared = {
      installId: "local-test",
      stateDirectory: fixture.stateDirectory,
      sourceScript: join(fixture.sourceDirectory, "bin.js"),
      sourceVectorExtension: join(
        fixture.sourceDirectory,
        vectorAssetName(process.platform, process.arch),
      ),
    };
    const installed = new LocalDurableRuntimeInstaller({
      ...shared,
      executablePath: oldCommand,
    });
    await installed.install();
    const updated = new LocalDurableRuntimeInstaller({
      ...shared,
      executablePath: nextCommand,
    });

    await expect(updated.repair()).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    await expect(updated.update()).resolves.toMatchObject({
      command: nextCommand,
    });
    await expect(updated.verify()).resolves.toBe(true);
    await expect(updated.update()).resolves.toMatchObject({
      command: nextCommand,
    });
    const receipt = JSON.parse(
      await readFile(
        join(
          fixture.stateDirectory,
          "local-runtime",
          "local-test",
          "receipt.json",
        ),
        "utf8",
      ),
    ) as { executablePath: string };
    expect(receipt.executablePath).toBe(nextCommand);
  });

  it("recovers an interrupted old-launcher update but rejects tree drift", async () => {
    const recoverable = await createFixture();
    const oldCommand =
      "/Applications/Memory Cortex.app/Contents/Resources/node/bin/node";
    const nextCommand = "/opt/homebrew/opt/node@22/bin/node";
    const make = (
      fixture: Awaited<ReturnType<typeof createFixture>>,
      executablePath: string,
    ) =>
      new LocalDurableRuntimeInstaller({
        installId: "local-test",
        stateDirectory: fixture.stateDirectory,
        sourceScript: join(fixture.sourceDirectory, "bin.js"),
        executablePath,
        sourceVectorExtension: join(
          fixture.sourceDirectory,
          vectorAssetName(process.platform, process.arch),
        ),
      });
    await make(recoverable, oldCommand).install();
    const parent = join(recoverable.stateDirectory, "local-runtime");
    await rename(
      join(parent, "local-test"),
      join(parent, ".local-test.repair-previous"),
    );
    const recovered = make(recoverable, nextCommand);
    await expect(recovered.update()).resolves.toMatchObject({
      command: nextCommand,
    });
    await expect(recovered.verify()).resolves.toBe(true);

    const drifted = await createFixture();
    await make(drifted, oldCommand).install();
    const driftedScript = join(
      drifted.stateDirectory,
      "local-runtime",
      "local-test",
      "bin.js",
    );
    await writeFile(driftedScript, "foreign modification\n", { mode: 0o700 });
    await expect(make(drifted, nextCommand).update()).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    expect(await readFile(driftedScript, "utf8")).toBe(
      "foreign modification\n",
    );
  });

  it("accepts old-launcher receipts in each owned update recovery tree", async () => {
    const oldCommand =
      "/Applications/Memory Cortex.app/Contents/Resources/node/bin/node";
    const nextCommand = "/opt/homebrew/opt/node@22/bin/node";
    const make = (
      fixture: Awaited<ReturnType<typeof createFixture>>,
      executablePath: string,
    ) =>
      new LocalDurableRuntimeInstaller({
        installId: "local-test",
        stateDirectory: fixture.stateDirectory,
        sourceScript: join(fixture.sourceDirectory, "bin.js"),
        executablePath,
        sourceVectorExtension: join(
          fixture.sourceDirectory,
          vectorAssetName(process.platform, process.arch),
        ),
      });

    const staged = await createFixture();
    await make(staged, oldCommand).install();
    const stagedParent = join(staged.stateDirectory, "local-runtime");
    await rename(
      runtimeDirectory(staged, "local-test"),
      join(stagedParent, ".local-test.staging"),
    );
    const stagedUpdate = make(staged, nextCommand);
    await expect(stagedUpdate.update()).resolves.toBeDefined();
    await expect(stagedUpdate.verify()).resolves.toBe(true);

    const backup = await createFixture();
    await make(backup, oldCommand).install();
    const backupParent = join(backup.stateDirectory, "local-runtime");
    await cp(
      runtimeDirectory(backup, "local-test"),
      join(backupParent, ".local-test.repair-previous"),
      { recursive: true, preserveTimestamps: true },
    );
    const backupUpdate = make(backup, nextCommand);
    await expect(backupUpdate.update()).resolves.toBeDefined();
    await expect(backupUpdate.verify()).resolves.toBe(true);

    const uninstalling = await createFixture();
    await make(uninstalling, oldCommand).install();
    const uninstallingParent = join(
      uninstalling.stateDirectory,
      "local-runtime",
    );
    await rename(
      runtimeDirectory(uninstalling, "local-test"),
      join(uninstallingParent, ".local-test.uninstalling"),
    );
    const uninstallingUpdate = make(uninstalling, nextCommand);
    await expect(uninstallingUpdate.update()).resolves.toBeDefined();
    await expect(uninstallingUpdate.verify()).resolves.toBe(true);
  });

  it("repairs a missing owned file but refuses modified or foreign files", async () => {
    const fixture = await createFixture();
    const installer = fixture.installer();
    const launch = await installer.install();
    await rm(launch.argsPrefix[0]);
    expect(await installer.verify()).toBe(false);
    await installer.repair();
    expect(await installer.verify()).toBe(true);
    expect(
      (await readdir(join(fixture.stateDirectory, "local-runtime"))).sort(),
    ).toEqual([MUTATION_LOCK_DATABASE, "local-test"]);

    await writeFile(launch.argsPrefix[0], "modified\n", { mode: 0o700 });
    await expect(installer.repair()).rejects.toMatchObject({
      code: "client-config-conflict",
    });

    await installer.repair().catch(() => undefined);
    await rm(launch.argsPrefix[0]);
    await installer.repair();
    const runtimeDirectory = join(
      fixture.stateDirectory,
      "local-runtime",
      "local-test",
    );
    await writeFile(join(runtimeDirectory, "foreign.txt"), "preserve\n", {
      mode: 0o600,
    });
    await expect(installer.repair()).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    await expect(installer.uninstall()).rejects.toMatchObject({
      code: "client-config-conflict",
    });
  });

  it("uninstalls an intact owned runtime and validates platform assets", async () => {
    const fixture = await createFixture();
    const installer = fixture.installer();
    await installer.install();
    const runtimeDirectory = join(
      fixture.stateDirectory,
      "local-runtime",
      "local-test",
    );
    await installer.uninstall();
    await expect(stat(runtimeDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });

    expect(vectorAssetName("darwin", "arm64")).toBe("vec0.dylib");
    expect(vectorAssetName("linux", "x64")).toBe("vec0.so");
    expect(vectorAssetName("win32", "x64")).toBe("vec0.dll");
    expect(() => vectorAssetName("freebsd", "x64")).toThrowError(
      expect.objectContaining({ code: "deployment-unavailable" }),
    );
  });

  it("installs exact-only without resolving or copying a native extension", async () => {
    const fixture = await createFixture();
    const installer = new LocalDurableRuntimeInstaller({
      installId: "exact-test",
      stateDirectory: fixture.stateDirectory,
      sourceScript: join(fixture.sourceDirectory, "bin.js"),
      executablePath: process.execPath,
      platform: "freebsd",
      architecture: "x64",
      includeVectorExtension: false,
      sourceVectorExtension: join(fixture.root, "does-not-exist.so"),
    });
    await installer.install();
    expect(await installer.verify()).toBe(true);
    expect(() => installer.vectorExtensionPath()).toThrowError(
      expect.objectContaining({ code: "deployment-unavailable" }),
    );
  });

  it("refuses receipt-less final trees and foreign interrupted staging", async () => {
    const receiptless = await createFixture();
    const final = runtimeDirectory(receiptless, "local-test");
    await mkdir(final, { recursive: true, mode: 0o700 });
    await chmod(receiptless.stateDirectory, 0o700);
    await chmod(join(receiptless.stateDirectory, "local-runtime"), 0o700);
    await chmod(final, 0o700);
    await expect(receiptless.installer().install()).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    expect(await readdir(final)).toEqual([]);

    const interrupted = await createFixture();
    const parent = join(interrupted.stateDirectory, "local-runtime");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await chmod(interrupted.stateDirectory, 0o700);
    await chmod(parent, 0o700);
    const staging = join(parent, ".local-test.staging");
    await mkdir(staging, { mode: 0o700 });
    await writeOwnedMarker(staging, "local-test", "staging");
    await writeFile(join(staging, "foreign.txt"), "preserve\n", {
      mode: 0o600,
    });
    await expect(interrupted.installer().install()).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    expect(await stat(join(staging, "foreign.txt"))).toBeDefined();
  });

  it("recovers complete staging and an interrupted missing-file repair", async () => {
    const staged = await createFixture();
    const stagedInstaller = staged.installer();
    await stagedInstaller.install();
    const stagedParent = join(staged.stateDirectory, "local-runtime");
    await rename(
      runtimeDirectory(staged, "local-test"),
      join(stagedParent, ".local-test.staging"),
    );
    await stagedInstaller.install();
    expect(await stagedInstaller.verify()).toBe(true);
    expect((await readdir(stagedParent)).sort()).toEqual([
      MUTATION_LOCK_DATABASE,
      "local-test",
    ]);

    const repaired = await createFixture();
    const repairInstaller = repaired.installer();
    const launch = await repairInstaller.install();
    await rm(launch.argsPrefix[0]);
    const repairParent = join(repaired.stateDirectory, "local-runtime");
    await rename(
      runtimeDirectory(repaired, "local-test"),
      join(repairParent, ".local-test.repair-previous"),
    );
    await repairInstaller.repair();
    expect(await repairInstaller.verify()).toBe(true);
    expect((await readdir(repairParent)).sort()).toEqual([
      MUTATION_LOCK_DATABASE,
      "local-test",
    ]);

    const cleanup = await createFixture();
    const cleanupInstaller = cleanup.installer();
    await cleanupInstaller.install();
    const cleanupParent = join(cleanup.stateDirectory, "local-runtime");
    const cleanupBackup = join(cleanupParent, ".local-test.repair-previous");
    await cp(runtimeDirectory(cleanup, "local-test"), cleanupBackup, {
      recursive: true,
      preserveTimestamps: true,
    });
    await writeOwnedMarker(cleanupBackup, "local-test", "repair-delete");
    await rm(join(cleanupBackup, "bin.js"));
    await rm(join(cleanupBackup, "receipt.json"));
    await cleanupInstaller.repair();
    expect(await cleanupInstaller.verify()).toBe(true);
    expect((await readdir(cleanupParent)).sort()).toEqual([
      MUTATION_LOCK_DATABASE,
      "local-test",
    ]);
    await mkdir(cleanupBackup, { mode: 0o700 });
    await cleanupInstaller.repair();
    expect(await cleanupInstaller.verify()).toBe(true);
    expect((await readdir(cleanupParent)).sort()).toEqual([
      MUTATION_LOCK_DATABASE,
      "local-test",
    ]);
  });

  it("finishes an interrupted atomic uninstall, including partial tombstones", async () => {
    const complete = await createFixture();
    const completeInstaller = complete.installer();
    await completeInstaller.install();
    const completeParent = join(complete.stateDirectory, "local-runtime");
    await rename(
      runtimeDirectory(complete, "local-test"),
      join(completeParent, ".local-test.uninstalling"),
    );
    await completeInstaller.uninstall();
    expect(await readdir(completeParent)).toEqual([MUTATION_LOCK_DATABASE]);

    const partial = await createFixture();
    const partialInstaller = partial.installer();
    await partialInstaller.install();
    const partialParent = join(partial.stateDirectory, "local-runtime");
    const tombstone = join(partialParent, ".local-test.uninstalling");
    await rename(runtimeDirectory(partial, "local-test"), tombstone);
    await writeOwnedMarker(tombstone, "local-test", "uninstall-delete");
    await rm(join(tombstone, "bin.js"));
    await rm(join(tombstone, "receipt.json"));
    await partialInstaller.uninstall();
    expect(await readdir(partialParent)).toEqual([MUTATION_LOCK_DATABASE]);
  });

  it("serializes three- and four-contender mutations with one winner", async () => {
    const concurrent = await createFixture();
    const contenders = Array.from({ length: 4 }, () => concurrent.installer());
    const outcomes = await Promise.allSettled(
      contenders.map((installer) => installer.install()),
    );
    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      outcomes.filter((outcome) => outcome.status === "rejected"),
    ).toHaveLength(3);
    for (const rejected of outcomes.filter(
      (outcome) => outcome.status === "rejected",
    )) {
      expect(rejected).toMatchObject({
        reason: { code: "state-busy" },
      });
    }
    expect(await contenders[0]!.verify()).toBe(true);

    await rm(contenders[0]!.launch().argsPrefix[0]);
    const repairContenders = Array.from({ length: 3 }, () =>
      concurrent.installer(),
    );
    const repairOutcomes = await Promise.allSettled(
      repairContenders.map((installer) => installer.repair()),
    );
    expect(
      repairOutcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      repairOutcomes.filter((outcome) => outcome.status === "rejected"),
    ).toHaveLength(2);
    for (const rejected of repairOutcomes.filter(
      (outcome) => outcome.status === "rejected",
    )) {
      expect(rejected).toMatchObject({
        reason: { code: "state-busy" },
      });
    }
    expect(await repairContenders[0]!.verify()).toBe(true);
  });

  it("holds one reusable lifecycle lease across wider workflow work", async () => {
    const fixture = await createFixture();
    let expiredLease:
      Parameters<LocalDurableRuntimeInstaller["repair"]>[0] | undefined;
    await withLocalLifecycleLock(
      {
        installId: "local-test",
        stateDirectory: fixture.stateDirectory,
      },
      async (lock) => {
        expiredLease = lock;
        await fixture.installer().install(lock);
        const externalContenders = Array.from({ length: 3 }, () =>
          fixture.installer(),
        );
        const outcomes = await Promise.allSettled(
          externalContenders.map((installer) => installer.repair()),
        );
        expect(
          outcomes.filter((outcome) => outcome.status === "rejected"),
        ).toHaveLength(3);
        for (const rejected of outcomes) {
          expect(rejected).toMatchObject({
            status: "rejected",
            reason: { code: "state-busy" },
          });
        }
        await fixture.installer().repair(lock);
      },
    );
    expect(await fixture.installer().verify()).toBe(true);
    await expect(
      fixture.installer().repair(expiredLease),
    ).rejects.toMatchObject({ code: "client-config-conflict" });
    await fixture.installer().repair();
    expect(await fixture.installer().verify()).toBe(true);
  });

  it.runIf(process.platform === "darwin" || process.platform === "linux")(
    "reopens the persistent lock database after its holder crashes",
    async () => {
      const fixture = await createFixture();
      const installer = fixture.installer();
      await installer.install();
      const lockPath = join(
        fixture.stateDirectory,
        "local-runtime",
        MUTATION_LOCK_DATABASE,
      );
      const initialLock = await stat(lockPath);
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
            import { DatabaseSync } from "node:sqlite";
            const database = new DatabaseSync(process.argv[1], {
              open: true,
              readOnly: false,
              allowExtension: false,
            });
            database.exec("PRAGMA busy_timeout = 25; BEGIN EXCLUSIVE;");
            process.stdout.write("LOCKED\\n");
            setInterval(() => undefined, 1_000);
          `,
          lockPath,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      try {
        const ready = await Promise.race([
          once(child.stdout, "data").then(([chunk]) => String(chunk)),
          once(child, "exit").then(([code]) => {
            throw new Error(`lock holder exited before ready: ${String(code)}`);
          }),
        ]);
        expect(ready).toContain("LOCKED");
        await expect(fixture.installer().repair()).rejects.toMatchObject({
          code: "state-busy",
        });
      } finally {
        child.kill("SIGKILL");
        if (child.exitCode === null && child.signalCode === null)
          await once(child, "exit");
      }

      const reopened = fixture.installer();
      await reopened.repair();
      expect(await reopened.verify()).toBe(true);
      expect((await stat(lockPath)).ino).toBe(initialLock.ino);
      expect(
        (await readdir(join(fixture.stateDirectory, "local-runtime"))).sort(),
      ).toEqual([MUTATION_LOCK_DATABASE, "local-test"]);
    },
  );

  it.runIf(process.platform === "darwin" || process.platform === "linux")(
    "allows a bounded scheduler wait for a finishing lifecycle command",
    async () => {
      const fixture = await createFixture();
      await fixture.installer().install();
      const lockPath = join(
        fixture.stateDirectory,
        "local-runtime",
        MUTATION_LOCK_DATABASE,
      );
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
            import { DatabaseSync } from "node:sqlite";
            const database = new DatabaseSync(process.argv[1], {
              open: true,
              readOnly: false,
              allowExtension: false,
            });
            database.exec("PRAGMA busy_timeout = 25; BEGIN EXCLUSIVE;");
            process.stdout.write("LOCKED\\n");
            setTimeout(() => {
              database.exec("COMMIT");
              database.close();
            }, 150);
          `,
          lockPath,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      try {
        const ready = await Promise.race([
          once(child.stdout, "data").then(([chunk]) => String(chunk)),
          once(child, "exit").then(([code]) => {
            throw new Error(`lock holder exited before ready: ${String(code)}`);
          }),
        ]);
        expect(ready).toContain("LOCKED");

        let entered = false;
        await withLocalLifecycleLock(
          {
            installId: "local-test",
            stateDirectory: fixture.stateDirectory,
            busyTimeoutMs: 5_000,
          },
          async () => {
            entered = true;
          },
        );
        expect(entered).toBe(true);
      } finally {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
        if (child.exitCode === null && child.signalCode === null)
          await once(child, "exit");
      }
    },
  );

  it("rejects an unbounded lifecycle-lock wait", async () => {
    const fixture = await createFixture();
    await expect(
      withLocalLifecycleLock(
        {
          installId: "local-test",
          stateDirectory: fixture.stateDirectory,
          busyTimeoutMs: 5_001,
        },
        async () => undefined,
      ),
    ).rejects.toMatchObject({ code: "client-config-invalid" });
  });

  it.runIf(process.platform === "darwin" || process.platform === "linux")(
    "rejects symlinked, redirected, and unsafe state parents",
    async () => {
      const unsafe = await createFixture();
      await mkdir(unsafe.stateDirectory, { mode: 0o755 });
      await expect(unsafe.installer().install()).rejects.toMatchObject({
        code: "client-config-conflict",
      });

      const linked = await createFixture();
      const redirected = join(linked.root, "redirected-state");
      await mkdir(redirected, { mode: 0o700 });
      await symlink(redirected, linked.stateDirectory);
      await expect(linked.installer().install()).rejects.toMatchObject({
        code: "client-config-conflict",
      });

      const parentRedirect = await createFixture();
      const realParent = join(parentRedirect.root, "real-parent");
      const state = join(realParent, "state");
      const alias = join(parentRedirect.root, "state-alias");
      await mkdir(state, { recursive: true, mode: 0o700 });
      await chmod(realParent, 0o700);
      await chmod(state, 0o700);
      await symlink(realParent, alias);
      const redirectedInstaller = new LocalDurableRuntimeInstaller({
        installId: "redirect-test",
        stateDirectory: join(alias, "state"),
        sourceScript: join(parentRedirect.sourceDirectory, "bin.js"),
        executablePath: process.execPath,
        includeVectorExtension: false,
      });
      await expect(redirectedInstaller.install()).rejects.toMatchObject({
        code: "client-config-conflict",
      });

      const runtimeLink = await createFixture();
      await mkdir(runtimeLink.stateDirectory, { mode: 0o700 });
      const runtimeTarget = join(runtimeLink.root, "runtime-target");
      await mkdir(runtimeTarget, { mode: 0o700 });
      await symlink(
        runtimeTarget,
        join(runtimeLink.stateDirectory, "local-runtime"),
      );
      await expect(runtimeLink.installer().install()).rejects.toMatchObject({
        code: "client-config-conflict",
      });
    },
  );
});

async function createFixture(): Promise<{
  readonly root: string;
  readonly sourceDirectory: string;
  readonly stateDirectory: string;
  installer(): LocalDurableRuntimeInstaller;
}> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "memory-cortex-local-durable-")),
  );
  roots.push(root);
  const sourceDirectory = join(root, "evictable-cache");
  const stateDirectory = join(root, "state");
  await mkdir(sourceDirectory, { recursive: true, mode: 0o700 });
  const script = join(sourceDirectory, "bin.js");
  const extension = join(
    sourceDirectory,
    vectorAssetName(process.platform, process.arch),
  );
  await writeFile(script, "#!/usr/bin/env node\n", { mode: 0o700 });
  await copyFile(getLoadablePath(), extension);
  return {
    root,
    sourceDirectory,
    stateDirectory,
    installer: () =>
      new LocalDurableRuntimeInstaller({
        installId: "local-test",
        stateDirectory,
        sourceScript: script,
        executablePath: process.execPath,
        sourceVectorExtension: extension,
      }),
  };
}

function runtimeDirectory(
  fixture: { readonly stateDirectory: string },
  installId: string,
): string {
  return join(fixture.stateDirectory, "local-runtime", installId);
}

async function writeOwnedMarker(
  root: string,
  installId: string,
  purpose: "staging" | "repair-delete" | "uninstall-delete",
): Promise<void> {
  await writeFile(
    join(root, ".mutation-owner.json"),
    `${JSON.stringify(
      {
        format: "memory-cortex/local-runtime-owned-tree",
        version: 1,
        installId,
        purpose,
        nonce: "11111111-2222-4333-8444-555555555555",
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
}
