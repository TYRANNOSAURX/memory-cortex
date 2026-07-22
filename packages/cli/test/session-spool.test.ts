import {
  chmod,
  link,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CodexCliExtractorError } from "@memory-cortex/adapters-codex-cli";
import { afterEach, describe, expect, it } from "vitest";

import {
  runSessionMaintenance,
  NodeSessionSpool,
  type InstalledRuntimeConfig,
  type PersistentCredentialPort,
  type SessionExtractionPort,
  type SessionMaintenanceResult,
} from "../src/index.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("durable SessionEnd spool", () => {
  it("stores one private opaque scrubbed item for duplicate delivery", async () => {
    const root = await temporaryRoot();
    const spool = await installed(root);
    const sessionId = "raw-session-identifier-canary";
    const sourceSecret = "Authorization: Bearer durable-secret-canary-123456";
    const input = {
      spaceKey: "space-1",
      sessionId,
      observedAt: "2030-01-02T03:04:05.000Z",
      sourceText: `User: durable fact ${sourceSecret}`,
    } as const;

    await expect(spool.enqueue(input)).resolves.toBe("created");
    await expect(spool.enqueue(input)).resolves.toBe("duplicate");
    await expect(spool.verify()).resolves.toBe(true);

    const directory = join(root, "session-spool", "install-test", "pending");
    const names = await readdir(directory);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^session_[a-f0-9]{64}\.json$/);
    const path = join(directory, names[0] ?? "");
    const serialized = await readFile(path, "utf8");
    expect(serialized).not.toContain(sessionId);
    expect(serialized).not.toContain(sourceSecret);
    expect(serialized).toContain("[REDACTED:authorization]");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    const claim = await spool.claimNext(new Date(input.observedAt));
    expect(claim).not.toBeNull();
    await spool.complete(claim!);
    await expect(spool.enqueue(input)).resolves.toBe("duplicate");
    expect(await readdir(directory)).toHaveLength(0);
    expect(
      await readdir(join(root, "session-spool", "install-test", "completed")),
    ).toHaveLength(1);
  });

  it("claims once across concurrent drainers and recovers an expired lease", async () => {
    const root = await temporaryRoot();
    const spool = await installed(root);
    await spool.enqueue(item("session-one"));
    const claimedAt = new Date("2030-01-02T03:05:00.000Z");
    const claims = await Promise.all([
      spool.claimNext(claimedAt),
      spool.claimNext(claimedAt),
    ]);
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
    await expect(
      spool.recoverExpired(new Date("2030-01-02T03:09:59.000Z")),
    ).resolves.toBe(0);
    await expect(
      spool.recoverExpired(new Date("2030-01-02T03:10:01.000Z")),
    ).resolves.toBe(1);
    await expect(
      spool.claimNext(new Date("2030-01-02T03:10:01.000Z")),
    ).resolves.not.toBeNull();
  });

  it("backs off transient failures and dead-letters after bounded attempts", async () => {
    const root = await temporaryRoot();
    const spool = await installed(root);
    await spool.enqueue(item("session-retry"));
    let now = new Date("2030-01-02T03:05:00.000Z");
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const claim = await spool.claimNext(now);
      expect(claim).not.toBeNull();
      const outcome = await spool.fail(claim!, { permanent: false, now });
      expect(outcome).toBe(attempt === 8 ? "dead-letter" : "retry");
      now = new Date(now.getTime() + 25 * 60 * 60_000);
    }
    await expect(spool.claimNext(now)).resolves.toBeNull();
    await expect(spool.verify()).resolves.toBe(true);
    expect(
      await readdir(join(root, "session-spool", "install-test", "dead-letter")),
    ).toHaveLength(1);
  });

  it("preserves live enqueue, complete, and fail staging across concurrent maintenance, then reclaims stale crashes", async () => {
    const root = await temporaryRoot();
    const spool = await installed(root);
    const spoolRoot = join(root, "session-spool", "install-test");
    const completed = join(spoolRoot, "completed");
    const pending = join(spoolRoot, "pending");
    const staging = join(spoolRoot, "staging");
    const staged: string[] = [];

    for (const [index, operation] of [
      "enqueue",
      "complete",
      "fail",
    ].entries()) {
      await spool.enqueue(item(`session-${operation}`));
      const [pendingName] = await readdir(pending);
      expect(pendingName).toBeDefined();
      const pendingPath = join(pending, pendingName!);
      const serialized = await readFile(pendingPath, "utf8");
      const itemValue = JSON.parse(serialized) as Record<string, unknown>;
      const spoolId = String(itemValue["spoolId"]);
      await rm(pendingPath);
      const payload =
        operation === "complete"
          ? `${JSON.stringify({
              format: "memory-cortex/session-spool-completion",
              version: 1,
              spoolId,
              completedAt: "2030-01-02T03:05:00.000Z",
            })}\n`
          : operation === "fail"
            ? `${JSON.stringify({
                ...itemValue,
                attempts: 1,
                nextAttemptAt: "2030-01-02T03:06:00.000Z",
              })}\n`
            : serialized;
      const stagingName = `${spoolId}.${process.pid}.${String(index + 1).padStart(16, "0")}.tmp`;
      const stagingPath = join(staging, stagingName);
      await writeFile(stagingPath, payload, { mode: 0o600 });
      if (operation === "enqueue")
        await link(stagingPath, join(pending, `${spoolId}.json`));
      if (operation === "complete")
        await link(stagingPath, join(completed, `${spoolId}.done`));
      staged.push(stagingName);
    }

    // These files model peer processes paused after their private fsync and
    // before the final atomic handoff. Maintenance must leave them alone.
    const result = await runSessionMaintenance({
      config: semanticRuntime(),
      stateDirectory: root,
      credentials: noReadCredentials(),
      fetch: async () => {
        throw new Error("no submission expected");
      },
      now: () => new Date("2025-01-02T03:04:05.000Z"),
    });
    expect(result).toEqual({
      claimed: 0,
      completed: 0,
      retried: 0,
      deadLettered: 0,
      recovered: 0,
      failureReasons: {},
      deadLetterReasons: {},
    });
    expect((await readdir(staging)).sort()).toEqual(staged.sort());

    const crashedAt = new Date("2000-01-02T03:04:05.000Z");
    await Promise.all(
      staged.map((name) => utimes(join(staging, name), crashedAt, crashedAt)),
    );
    const partialName = `session_${"f".repeat(64)}.${process.pid}.ffffffffffffffff.tmp`;
    const partialPath = join(staging, partialName);
    await writeFile(
      partialPath,
      '{"format":"memory-cortex/session-spool-item"',
      {
        mode: 0o600,
      },
    );
    await utimes(partialPath, crashedAt, crashedAt);
    await spool.repair();
    expect(await readdir(staging)).toEqual([]);
    await expect(spool.verify()).resolves.toBe(true);
  });

  it("retains and rejects a fresh staging file with unsafe permissions", async () => {
    const root = await temporaryRoot();
    const spool = await installed(root);
    const staging = join(root, "session-spool", "install-test", "staging");
    const name = `session_${"0".repeat(64)}.${process.pid}.0000000000000001.tmp`;
    const path = join(staging, name);
    await writeFile(path, "partial", { mode: 0o600 });
    await chmod(path, 0o644);

    await expect(spool.ensureOperational()).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    await expect(readFile(path, "utf8")).resolves.toBe("partial");
  });

  it("refuses to verify or uninstall a spool with foreign contents", async () => {
    const root = await temporaryRoot();
    const spool = await installed(root);
    const foreign = join(
      root,
      "session-spool",
      "install-test",
      "foreign-canary.txt",
    );
    await writeFile(foreign, "foreign", { mode: 0o600 });
    await expect(spool.verify()).resolves.toBe(false);
    await expect(spool.uninstall()).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    await expect(readFile(foreign, "utf8")).resolves.toBe("foreign");
  });
});

describe("session maintenance failure diagnostics", () => {
  it("surfaces the extractor's real reason instead of collapsing it", async () => {
    const root = await temporaryRoot();
    const spool = await installed(root);
    await spool.enqueue(item("session-reason"));

    const result = await drainWithExtractionErrors(root, ["provider-failed"]);

    expect(result.claimed).toBe(1);
    // The concrete provider code reaches the operator log rather than a bare
    // "other" bucket — the whole point of carrying the reason through fail().
    expect(result.failureReasons).toEqual({ "provider-failed": 1 });
    expect(result.deadLettered).toBe(0);
    expect(result.retried).toBe(1);
    await expect(spool.verify()).resolves.toBe(true);
  });

  it("dead-letters a size-driven response-too-large on the first attempt", async () => {
    const root = await temporaryRoot();
    const spool = await installed(root);
    await spool.enqueue(item("session-oversized"));

    const result = await drainWithExtractionErrors(root, [
      "response-too-large",
    ]);

    // One pass, one claim, straight to dead-letter — not eight retries that
    // silently burn the immutable, un-shrinkable transcript.
    expect(result.claimed).toBe(1);
    expect(result.deadLettered).toBe(1);
    expect(result.retried).toBe(0);
    expect(result.deadLetterReasons).toEqual({ "response-too-large": 1 });
    expect(result.failureReasons).toEqual({ "response-too-large": 1 });
    expect(
      await readdir(join(root, "session-spool", "install-test", "dead-letter")),
    ).toHaveLength(1);
    expect(
      await readdir(join(root, "session-spool", "install-test", "pending")),
    ).toHaveLength(0);
  });

  it("keeps a time-driven timed-out failure retryable", async () => {
    const root = await temporaryRoot();
    const spool = await installed(root);
    await spool.enqueue(item("session-timeout"));

    const result = await drainWithExtractionErrors(root, ["timed-out"]);

    expect(result.claimed).toBe(1);
    expect(result.retried).toBe(1);
    expect(result.deadLettered).toBe(0);
    expect(result.deadLetterReasons).toEqual({});
    expect(
      await readdir(join(root, "session-spool", "install-test", "dead-letter")),
    ).toHaveLength(0);
    expect(
      await readdir(join(root, "session-spool", "install-test", "pending")),
    ).toHaveLength(1);
  });

  it("bounds the reason summary in keys and size and never leaks a secret", async () => {
    const root = await temporaryRoot();
    const spool = await installed(root);
    const secret = "sk-live-0123456789abcdef";
    // More distinct reasons than the key budget, plus an unknown code and a
    // secret-shaped code that a regex shape filter would have admitted.
    const codes = [
      "response-too-large",
      "timed-out",
      "provider-unavailable",
      "provider-failed",
      "cancelled",
      "cleanup-failed",
      "response-invalid",
      "input-invalid",
      "input-too-large",
      "unknown-code-not-allowlisted",
      secret,
      secret,
    ];
    for (let index = 0; index < codes.length; index += 1)
      await spool.enqueue(item(`session-bound-${index}`));

    const result = await drainWithExtractionErrors(root, codes, codes.length);

    expect(result.claimed).toBe(codes.length);
    const keys = Object.keys(result.failureReasons);
    // Distinct keys are capped, so the log size is bounded by construction.
    expect(keys.length).toBeLessThanOrEqual(8);
    // Overflow + unrecognized + secret-shaped codes all fold into "other".
    expect(keys).toContain("other");
    const serialized = JSON.stringify(result.failureReasons);
    expect(serialized.length).toBeLessThan(256);
    // No user-derived text, no path, no secret ever reaches the code.
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("sk-live");
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain("unknown-code-not-allowlisted");
    // Every failure is still counted even after folding.
    const total = Object.values(result.failureReasons).reduce(
      (sum, count) => sum + count,
      0,
    );
    expect(total).toBe(codes.length);
  });
});

async function drainWithExtractionErrors(
  root: string,
  codes: readonly string[],
  maxItems?: number,
): Promise<SessionMaintenanceResult> {
  let call = 0;
  const extraction: SessionExtractionPort = {
    async extract() {
      const code = codes[Math.min(call, codes.length - 1)];
      call += 1;
      throw extractionError(code ?? "provider-failed");
    },
  };
  return runSessionMaintenance({
    config: codexHybridRuntime(),
    stateDirectory: root,
    credentials: noReadCredentials(),
    fetch: async () => {
      throw new Error("no submission expected: extraction fails first");
    },
    extraction,
    now: () => new Date("2030-01-02T03:04:05.000Z"),
    ...(maxItems === undefined ? {} : { maxItems }),
  });
}

function extractionError(code: string): Error {
  // Valid extractor codes use the real frozen error the extractor throws; the
  // unknown/secret-shaped codes model a rogue error carrying an attacker-shaped
  // `code` to prove the allowlist — not a shape filter — is what protects the log.
  if (isExtractorCode(code)) return new CodexCliExtractorError(code);
  return Object.assign(new Error("rogue failure"), { code });
}

function isExtractorCode(
  code: string,
): code is ConstructorParameters<typeof CodexCliExtractorError>[0] {
  return [
    "cancelled",
    "cleanup-failed",
    "input-invalid",
    "input-too-large",
    "provider-failed",
    "provider-unavailable",
    "response-invalid",
    "response-too-large",
    "timed-out",
  ].includes(code);
}

function codexHybridRuntime(): InstalledRuntimeConfig {
  return { ...semanticRuntime(), profile: "codex-hybrid" };
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-spool-"));
  roots.push(root);
  await chmod(root, 0o700);
  return root;
}

async function installed(root: string): Promise<NodeSessionSpool> {
  const spool = new NodeSessionSpool({
    stateDirectory: root,
    installId: "install-test",
  });
  await spool.install();
  return spool;
}

function item(sessionId: string) {
  return {
    spaceKey: "space-1",
    sessionId,
    observedAt: "2030-01-02T03:04:05.000Z",
    sourceText: "User: an ordinary durable fact",
  } as const;
}

function semanticRuntime(): InstalledRuntimeConfig {
  return {
    format: "memory-cortex/runtime-config",
    version: 2,
    accessDomain: "memory.example.com",
    installId: "install-test",
    endpoint: "https://memory.example.com/mcp",
    profile: "cloud-native",
    extractionModel: "@cf/meta/llama-3.2-3b-instruct",
    spaces: [
      {
        key: "space-1",
        displayName: "Primary",
        credentialKeys: {
          interactive: "credential.interactive",
          sessionMiner: "credential.session-miner",
          backup: "credential.backup",
          installAdmin: "credential.install-admin",
        },
      },
    ],
  };
}

function noReadCredentials(): PersistentCredentialPort {
  return {
    async put() {},
    async get() {
      throw new Error("credential read was not expected");
    },
    async delete() {},
  };
}
