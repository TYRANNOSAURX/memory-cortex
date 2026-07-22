import {
  chmod,
  link,
  lstat,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { InstallJournal } from "@memory-cortex/installer";

import {
  InProcessCredentialVault,
  NodeInstallerStateStore,
  runDoctor,
} from "../src/index.js";
import { acquireNonceLeaseLock } from "../src/state-store.js";

const roots: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

function journal(revision: number): InstallJournal {
  return {
    format: "memory-cortex/install-journal",
    version: 1,
    installId: "install-test",
    planHash: `sha256:${"a".repeat(64)}`,
    ownershipTag: "memory-cortex:install-test",
    status: "applying",
    revision,
    completedStepIds: [],
    resources: [],
    providerReceipts: [],
    operation: {
      operationId: "operation-test",
      kind: "apply",
      expiresAt: "2099-01-01T00:00:00.000Z",
    },
  };
}

async function root(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), "memory-cortex-cli-test-"));
  roots.push(created);
  await chmod(created, 0o700);
  return created;
}

function lockRecord(nonce: string, expiresAtMs: number): string {
  const acquiredAtMs = Math.max(0, expiresAtMs - 1_000);
  return JSON.stringify({
    format: "memory-cortex/state-lock",
    version: 1,
    nonce,
    pid: process.pid,
    processStartedAtMs: Math.max(
      0,
      Math.floor(Date.now() - process.uptime() * 1_000),
    ),
    acquiredAtMs,
    expiresAtMs,
  });
}

describe("Node installer runtime", () => {
  it("writes owner-only journals and enforces compare-and-swap revisions", async () => {
    const directory = await root();
    const store = new NodeInstallerStateStore({ directory });

    await expect(
      store.compareAndSwap("install-test", null, journal(0)),
    ).resolves.toBe(true);
    await expect(
      store.compareAndSwap("install-test", null, journal(1)),
    ).resolves.toBe(false);
    await expect(
      store.compareAndSwap("install-test", 0, journal(2)),
    ).rejects.toMatchObject({ code: "state-invalid" });
    await expect(
      store.compareAndSwap("install-test", 0, journal(1)),
    ).resolves.toBe(true);
    await expect(store.load("install-test")).resolves.toMatchObject({
      revision: 1,
    });

    const path = join(directory, "install-test.json");
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path, "utf8")).not.toContain("credential");
  });

  it("rejects mismatched journal/resource cross-invariants", async () => {
    const directory = await root();
    const store = new NodeInstallerStateStore({ directory });
    const invalid = {
      ...journal(0),
      completedStepIds: ["worker"],
      resources: [],
    } as InstallJournal;

    await expect(
      store.compareAndSwap("install-test", null, invalid),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it("reclaims a valid expired lease after a crashed writer", async () => {
    const directory = await root();
    const lockPath = join(directory, ".install-test.lock");
    await writeFile(lockPath, lockRecord("a".repeat(64), Date.now() - 10), {
      mode: 0o600,
    });
    const store = new NodeInstallerStateStore({
      directory,
      lockAttempts: 2,
      lockDelayMs: 1,
      lockLeaseMs: 100,
    });

    await expect(
      store.compareAndSwap("install-test", null, journal(0)),
    ).resolves.toBe(true);
    await expect(lstat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not unlink a replacement lock during release", async () => {
    const directory = await root();
    const lockPath = join(directory, ".replacement.lock");
    const acquired = await acquireNonceLeaseLock({
      path: lockPath,
      attempts: 1,
      delayMs: 1,
      leaseMs: 1_000,
    });
    await rm(lockPath);
    const replacement = lockRecord("b".repeat(64), Date.now() + 10_000);
    await writeFile(lockPath, replacement, { mode: 0o600 });

    await acquired.release();

    expect(await readFile(lockPath, "utf8")).toBe(replacement);
  });

  it("cleans up a newly created lock when its mode validation fails", async () => {
    const directory = await root();
    const lockPath = join(directory, ".invalid-created.lock");
    const priorUmask = process.umask(0o777);
    try {
      await expect(
        acquireNonceLeaseLock({
          path: lockPath,
          attempts: 1,
          delayMs: 1,
          leaseMs: 1_000,
        }),
      ).rejects.toMatchObject({ code: "state-permissions" });
    } finally {
      process.umask(priorUmask);
    }

    await expect(lstat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects traversal, symlinks, hard links, and unsafe file modes", async () => {
    const directory = await root();
    const store = new NodeInstallerStateStore({ directory });
    await expect(store.load("../escape")).rejects.toMatchObject({
      code: "state-invalid",
    });

    const statePath = join(directory, "install-test.json");
    await symlink(join(directory, "missing"), statePath);
    await expect(store.load("install-test")).rejects.toMatchObject({
      code: "state-permissions",
    });
    await rm(statePath);

    await writeFile(statePath, JSON.stringify(journal(0)), { mode: 0o644 });
    await expect(store.load("install-test")).rejects.toMatchObject({
      code: "state-permissions",
    });
    await chmod(statePath, 0o600);
    await link(statePath, join(directory, "journal-hard-link"));
    await expect(store.load("install-test")).rejects.toMatchObject({
      code: "state-permissions",
    });
  });

  it("rejects unsafe state-directory permissions", async () => {
    const directory = await root();
    await chmod(directory, 0o755);
    const store = new NodeInstallerStateStore({ directory });

    await expect(store.load("install-test")).rejects.toMatchObject({
      code: "state-permissions",
    });
  });

  it("bounds state reads even when a file exceeds its inspected size", async () => {
    const directory = await root();
    const store = new NodeInstallerStateStore({ directory });
    await writeFile(
      join(directory, "install-test.json"),
      Buffer.alloc(2 * 1_024 * 1_024 + 1, 0x61),
      { mode: 0o600 },
    );

    await expect(store.load("install-test")).rejects.toMatchObject({
      code: "state-permissions",
    });
  });
});

describe("In-process provisioning credentials", () => {
  it("zeroes the exact callback copy on success and never serializes bytes", async () => {
    const vault = new InProcessCredentialVault();
    const secret = new TextEncoder().encode("synthetic-secret-value");
    const ref = vault.store("synthetic-cloud", secret);
    secret.fill(0);
    let callbackValue: Uint8Array | undefined;

    await expect(
      vault.withCredential(ref, (value) => {
        callbackValue = value;
        expect(new TextDecoder().decode(value)).toBe("synthetic-secret-value");
        return "used";
      }),
    ).resolves.toBe("used");

    expect(callbackValue).toBeDefined();
    expect([...callbackValue!]).toEqual(
      Array.from({ length: callbackValue!.byteLength }, () => 0),
    );
    expect(JSON.stringify(ref)).not.toContain("synthetic-secret-value");
    await vault.releaseCredential(ref);
    await expect(
      vault.withCredential(ref, () => undefined),
    ).rejects.toMatchObject({ code: "credential-unavailable" });
  });

  it("zeroes callback bytes after failure and supports flow cancellation", async () => {
    const vault = new InProcessCredentialVault();
    const ref = vault.store(
      "synthetic-cloud",
      new TextEncoder().encode("another-synthetic-secret"),
    );
    let callbackValue: Uint8Array | undefined;

    await expect(
      vault.withCredential(ref, (value) => {
        callbackValue = value;
        throw new Error("synthetic callback failure");
      }),
    ).rejects.toThrow("synthetic callback failure");
    expect(callbackValue?.every((byte) => byte === 0)).toBe(true);

    vault.cancel(ref);
    await expect(
      vault.withCredential(ref, () => undefined),
    ).rejects.toMatchObject({ code: "credential-unavailable" });
  });

  it("does not accept a handle under a forged provider", async () => {
    const vault = new InProcessCredentialVault();
    const ref = vault.store(
      "synthetic-cloud",
      new TextEncoder().encode("provider-bound-secret"),
    );

    await expect(
      vault.withCredential(
        { ...ref, provider: "other-cloud" },
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "credential-unavailable" });
    vault.clear();
  });
});

describe("doctor", () => {
  it("projects exact public fields and strips successful-check extras", async () => {
    const canary = "provider-diagnostic-private";
    const report = await runDoctor(
      [
        {
          id: "ledger",
          allowedCodes: ["chain-valid"],
          async run() {
            return {
              id: "ledger",
              status: "healthy" as const,
              code: "chain-valid",
              secret: canary,
            };
          },
        },
      ],
      { requiredCheckIds: ["ledger"] },
    );

    expect(report).toEqual({
      status: "healthy",
      checks: [{ id: "ledger", status: "healthy", code: "chain-valid" }],
    });
    expect(JSON.stringify(report)).not.toContain(canary);
  });

  it("maps arbitrary provider codes and thrown canaries to fixed codes", async () => {
    const canary = "provider-diagnostic-private";
    const report = await runDoctor(
      [
        {
          id: "ledger",
          allowedCodes: ["chain-valid"],
          async run() {
            return { id: "ledger", status: "healthy", code: canary };
          },
        },
        {
          id: "vector",
          allowedCodes: ["index-ready"],
          async run() {
            throw new Error(canary);
          },
        },
      ],
      { requiredCheckIds: ["ledger", "vector"] },
    );

    expect(report).toEqual({
      status: "unavailable",
      checks: [
        { id: "ledger", status: "unavailable", code: "check-failed" },
        { id: "vector", status: "unavailable", code: "check-failed" },
      ],
    });
    expect(JSON.stringify(report)).not.toContain(canary);
  });

  it("rejects empty, oversized, and incomplete required registrations", async () => {
    await expect(
      runDoctor([], { requiredCheckIds: ["ledger"] }),
    ).rejects.toMatchObject({
      code: "doctor-failed",
    });
    await expect(
      runDoctor(
        [
          {
            id: "optional",
            allowedCodes: ["ready"],
            async run() {
              return { id: "optional", status: "healthy", code: "ready" };
            },
          },
        ],
        { requiredCheckIds: ["ledger"] },
      ),
    ).rejects.toMatchObject({ code: "doctor-failed" });

    const tooMany = Array.from({ length: 65 }, (_, index) => ({
      id: `check-${index}`,
      allowedCodes: ["ready"],
      async run() {
        return {
          id: `check-${index}`,
          status: "healthy" as const,
          code: "ready",
        };
      },
    }));
    await expect(
      runDoctor(tooMany, { requiredCheckIds: ["check-0"] }),
    ).rejects.toMatchObject({
      code: "doctor-failed",
    });
  });

  it("bounds hung checks, aborts them, and returns a fixed timeout", async () => {
    let signal: AbortSignal | undefined;
    const startedAt = Date.now();
    const report = await runDoctor(
      [
        {
          id: "ledger",
          allowedCodes: ["chain-valid"],
          run(receivedSignal) {
            signal = receivedSignal;
            return new Promise(() => undefined);
          },
        },
      ],
      { requiredCheckIds: ["ledger"], timeoutMs: 5 },
    );

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(signal?.aborted).toBe(true);
    expect(report).toEqual({
      status: "unavailable",
      checks: [{ id: "ledger", status: "unavailable", code: "check-timeout" }],
    });
  });
});
