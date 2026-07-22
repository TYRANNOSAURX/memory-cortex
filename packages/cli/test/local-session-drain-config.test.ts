import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CliRuntimeError } from "../src/errors.js";
import {
  localSessionMiningEnabled,
  readLocalRuntimeConfig,
  writeLocalRuntimeConfig,
  type InstalledLocalRuntimeConfig,
} from "../src/local-runtime-config.js";

/** Mirrors the extractor timeout the drain invariant is derived from. */
const ITEM_TIMEOUT_MS = 120_000;

describe("session drain bounds in the installed local runtime config", () => {
  it("parses a configuration that omits the sessions field", async () => {
    const path = await configPath();
    const input = codexConfig(join(await temporaryRoot(), "data"));
    expect(input).not.toHaveProperty("sessions");

    await writeLocalRuntimeConfig(path, input);

    const loaded = await readLocalRuntimeConfig(path);
    expect(loaded.sessions).toBeUndefined();
    expect(JSON.parse(await readFile(path, "utf8"))).not.toHaveProperty(
      "sessions",
    );
  });

  it("round-trips explicit drain bounds", async () => {
    const path = await configPath();
    const input = {
      ...codexConfig(join(await temporaryRoot(), "data")),
      sessions: { maxItems: 8, leaseMilliseconds: 20 * 60_000 },
    } satisfies InstalledLocalRuntimeConfig;

    await writeLocalRuntimeConfig(path, input);

    const loaded = await readLocalRuntimeConfig(path);
    expect(loaded.sessions).toEqual({
      maxItems: 8,
      leaseMilliseconds: 20 * 60_000,
    });
    expect(Object.isFrozen(loaded.sessions)).toBe(true);
  });

  it("accepts each bound independently of the other", async () => {
    for (const sessions of [
      { maxItems: 4 },
      { leaseMilliseconds: 45 * 60_000 },
    ] as const) {
      const path = await configPath();
      await writeLocalRuntimeConfig(path, {
        ...codexConfig(join(await temporaryRoot(), "data")),
        sessions,
      });
      await expect(readLocalRuntimeConfig(path)).resolves.toMatchObject({
        sessions,
      });
    }
  });

  it("rejects bounds that are zero, negative, fractional, or over cap", async () => {
    const invalid: readonly Record<string, unknown>[] = [
      { maxItems: 0 },
      { maxItems: -1 },
      { maxItems: 1.5 },
      { maxItems: 101 },
      { maxItems: Number.NaN },
      { maxItems: "4" },
      { leaseMilliseconds: 0 },
      { leaseMilliseconds: -1_000 },
      { leaseMilliseconds: 1_000.5 },
      { leaseMilliseconds: 60 * 60_000 + 1 },
      { maxItems: 4, leaseMilliseconds: 999 },
      { maxItems: 4, unexpected: 1 },
    ];
    for (const sessions of invalid) {
      const path = await configPath();
      await expect(
        writeLocalRuntimeConfig(path, {
          ...codexConfig(join(await temporaryRoot(), "data")),
          sessions,
        } as unknown as InstalledLocalRuntimeConfig),
      ).rejects.toBeInstanceOf(CliRuntimeError);
    }
  });

  it("rejects a batch that could outlive its lease", async () => {
    // 20 * 120_000 = 2_400_000 ms of worst-case work against a 15 min lease.
    const path = await configPath();
    await expect(
      writeLocalRuntimeConfig(path, {
        ...codexConfig(join(await temporaryRoot(), "data")),
        sessions: { maxItems: 20, leaseMilliseconds: 15 * 60_000 },
      }),
    ).rejects.toBeInstanceOf(CliRuntimeError);
  });

  it("holds the invariant for every accepted pair", async () => {
    const accepted: readonly {
      readonly maxItems: number;
      readonly leaseMilliseconds: number;
    }[] = [
      { maxItems: 1, leaseMilliseconds: 120_000 },
      { maxItems: 12, leaseMilliseconds: 30 * 60_000 },
      { maxItems: 30, leaseMilliseconds: 60 * 60_000 },
    ];
    for (const sessions of accepted) {
      expect(sessions.maxItems * ITEM_TIMEOUT_MS).toBeLessThanOrEqual(
        sessions.leaseMilliseconds,
      );
      const path = await configPath();
      await writeLocalRuntimeConfig(path, {
        ...codexConfig(join(await temporaryRoot(), "data")),
        sessions,
      });
      await expect(readLocalRuntimeConfig(path)).resolves.toMatchObject({
        sessions,
      });
    }
  });

  it("defaults the mining switch to enabled when it is absent", async () => {
    const path = await configPath();
    const input = codexConfig(join(await temporaryRoot(), "data"));
    await writeLocalRuntimeConfig(path, input);
    const loaded = await readLocalRuntimeConfig(path);

    expect(loaded.sessions?.enabled).toBeUndefined();
    // Absence must never read as "off": that would be a silent capture outage
    // for every config written before this flag existed.
    expect(localSessionMiningEnabled(loaded)).toBe(true);
    expect(localSessionMiningEnabled({ ...loaded, sessions: {} })).toBe(true);
  });

  it("round-trips the mining switch in both positions", async () => {
    for (const enabled of [true, false] as const) {
      const path = await configPath();
      await writeLocalRuntimeConfig(path, {
        ...codexConfig(join(await temporaryRoot(), "data")),
        sessions: { enabled },
      });
      const loaded = await readLocalRuntimeConfig(path);
      expect(loaded.sessions).toEqual({ enabled });
      expect(localSessionMiningEnabled(loaded)).toBe(enabled);
    }
  });

  it("carries the mining switch alongside the drain bounds", async () => {
    const path = await configPath();
    const sessions = {
      enabled: false,
      maxItems: 8,
      leaseMilliseconds: 20 * 60_000,
    } as const;
    await writeLocalRuntimeConfig(path, {
      ...codexConfig(join(await temporaryRoot(), "data")),
      sessions,
    });
    // Bounds survive a disable, so re-enabling restores the operator's tuning
    // rather than silently reverting to defaults.
    await expect(readLocalRuntimeConfig(path)).resolves.toMatchObject({
      sessions,
    });
  });

  it("rejects a non-boolean mining switch", async () => {
    for (const enabled of ["false", 0, 1, null, {}]) {
      const path = await configPath();
      await expect(
        writeLocalRuntimeConfig(path, {
          ...codexConfig(join(await temporaryRoot(), "data")),
          sessions: { enabled },
        } as unknown as InstalledLocalRuntimeConfig),
      ).rejects.toBeInstanceOf(CliRuntimeError);
    }
  });

  it("keeps both live installed configurations parseable", async () => {
    // The shipped personal.local.json / work.local.json predate the sessions
    // field; adding an optional key must not invalidate them.
    for (const installId of ["personal", "work"] as const) {
      const path = await configPath();
      const live = {
        ...codexConfig(join(await temporaryRoot(), "data")),
        installId,
      } satisfies InstalledLocalRuntimeConfig;
      await writeLocalRuntimeConfig(path, live);
      const loaded = await readLocalRuntimeConfig(path);
      expect(loaded.installId).toBe(installId);
      expect(loaded.sessions).toBeUndefined();
    }
  });
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-drain-config-"));
  await mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}

async function configPath(): Promise<string> {
  return join(await temporaryRoot(), "state", "personal.local.json");
}

function codexConfig(dataRoot: string): InstalledLocalRuntimeConfig {
  return {
    format: "memory-cortex/local-runtime-config",
    version: 1,
    installId: "personal",
    profile: "codex-hybrid",
    dataRoot,
    createdAt: "2030-01-02T03:04:05.000Z",
    spaces: [
      {
        key: "space-1",
        displayName: "Personal Cortex",
        spaceId: "local:personal:space-1",
      },
    ],
    clients: ["claude-code", "codex", "generic-mcp"],
    transcriptRoots: [],
    embedding: {
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434/",
      model: "embeddinggemma:latest",
      dimensions: 768,
      generation: 0,
    },
    extraction: {
      provider: "codex-cli",
      model: "gpt-5.4-mini",
      reasoningEffort: "low",
    },
    folders: [],
  };
}
