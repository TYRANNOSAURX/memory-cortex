import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  localRuntimeConfigPath,
  writeLocalRuntimeConfig,
  type InstalledLocalRuntimeConfig,
} from "../src/local-runtime-config.js";
import { executeSessionsCommand } from "../src/sessions-cli.js";

const fixtureRoots = new Set<string>();

afterEach(async () => {
  const roots = [...fixtureRoots];
  fixtureRoots.clear();
  await Promise.all(
    roots.map((root) =>
      rm(root, { force: true, recursive: true }).catch(() => undefined),
    ),
  );
});

describe("sessions command family", () => {
  it("reports mining enabled by default for every discovered install", async () => {
    const state = await sessionsFixture(["personal", "work"]);

    const result = await executeSessionsCommand(["sessions", "show"], {
      stateDirectory: state,
    });

    expect(result.exitCode).toBe(0);
    expect(payload(result)).toEqual({
      ok: true,
      command: "sessions-show",
      installs: [
        { installId: "personal", enabled: true, explicit: false },
        { installId: "work", enabled: true, explicit: false },
      ],
    });
  });

  it("round-trips a disable and a re-enable through the on-disk config", async () => {
    const state = await sessionsFixture(["personal", "work"]);

    const disabled = await executeSessionsCommand(
      ["sessions", "disable", "--install-id", "work"],
      { stateDirectory: state },
    );
    expect(disabled.exitCode).toBe(0);
    expect(payload(disabled)).toEqual({
      ok: true,
      command: "sessions-disable",
      installId: "work",
      enabled: false,
    });

    // Assert the persisted bytes, not just the command's own report.
    expect(await readSessions(state, "work")).toEqual({ enabled: false });
    // The switch is per-install: disabling one realm must not touch the other.
    expect(await readSessions(state, "personal")).toBeUndefined();

    expect(
      payload(
        await executeSessionsCommand(["sessions", "show"], {
          stateDirectory: state,
        }),
      ),
    ).toMatchObject({
      installs: [
        { installId: "personal", enabled: true, explicit: false },
        { installId: "work", enabled: false, explicit: true },
      ],
    });

    const enabled = await executeSessionsCommand(
      ["sessions", "enable", "--install-id", "work"],
      { stateDirectory: state },
    );
    expect(enabled.exitCode).toBe(0);
    expect(await readSessions(state, "work")).toEqual({ enabled: true });
  });

  it("preserves the drain bounds across a disable", async () => {
    const state = await sessionsFixture([]);
    await writeLocalRuntimeConfig(localRuntimeConfigPath(state, "personal"), {
      ...localConfig("personal", join(state, "data-personal")),
      sessions: { maxItems: 8, leaseMilliseconds: 20 * 60_000 },
    });

    await executeSessionsCommand(
      ["sessions", "disable", "--install-id", "personal"],
      { stateDirectory: state },
    );

    expect(await readSessions(state, "personal")).toEqual({
      enabled: false,
      maxItems: 8,
      leaseMilliseconds: 20 * 60_000,
    });
  });

  it("reports a single named install without touching the others", async () => {
    const state = await sessionsFixture(["personal", "work"]);

    const result = await executeSessionsCommand(
      ["sessions", "show", "--install-id", "work"],
      { stateDirectory: state },
    );

    expect(payload(result)).toMatchObject({
      installs: [{ installId: "work", enabled: true }],
    });
  });

  it("rejects malformed invocations without writing anything", async () => {
    const state = await sessionsFixture(["personal"]);
    const invalid: readonly (readonly string[])[] = [
      ["sessions"],
      ["sessions", "toggle"],
      ["sessions", "disable"], // A mutation must name its target.
      ["sessions", "enable"],
      ["sessions", "disable", "--install-id"],
      ["sessions", "disable", "--install-id", "../escape"],
      ["sessions", "disable", "--install-id", "personal", "--install-id", "x"],
      ["sessions", "disable", "--install-id", "personal", "--force", "yes"],
      ["sessions", "show", "--unknown", "value"],
      ["routing", "show"],
    ];

    for (const argv of invalid) {
      const result = await executeSessionsCommand(argv, {
        stateDirectory: state,
      });
      expect(result.exitCode, argv.join(" ")).toBe(1);
      expect(payload(result), argv.join(" ")).toEqual({
        ok: false,
        code: "command-invalid",
      });
    }

    // Every rejection above must have been a no-op on disk.
    expect(await readSessions(state, "personal")).toBeUndefined();
  });

  it("fails cleanly for an install that does not exist", async () => {
    const state = await sessionsFixture(["personal"]);

    const result = await executeSessionsCommand(
      ["sessions", "disable", "--install-id", "absent"],
      { stateDirectory: state },
    );

    expect(result.exitCode).toBe(1);
    expect(payload(result)["ok"]).toBe(false);
    expect(await readSessions(state, "personal")).toBeUndefined();
  });
});

async function sessionsFixture(installIds: readonly string[]): Promise<string> {
  const root = await mkdtemp(
    join(await realpath(process.cwd()), ".memory-cortex-sessions-cli-"),
  );
  fixtureRoots.add(root);
  const state = join(root, "state");
  await mkdir(state, { mode: 0o700 });
  for (const installId of installIds) {
    await writeLocalRuntimeConfig(
      localRuntimeConfigPath(state, installId),
      localConfig(installId, join(state, `data-${installId}`)),
    );
  }
  return state;
}

function localConfig(
  installId: string,
  dataRoot: string,
): InstalledLocalRuntimeConfig {
  return {
    format: "memory-cortex/local-runtime-config",
    version: 1,
    installId,
    profile: "exact-only",
    dataRoot,
    createdAt: "2035-06-07T08:09:10.000Z",
    spaces: [
      {
        key: "space-1",
        displayName: "Space 1",
        spaceId: `spc-v1:${"1".repeat(64)}`,
      },
    ],
    clients: ["claude-code"],
    transcriptRoots: [],
    folders: [],
  };
}

async function readSessions(
  stateDirectory: string,
  installId: string,
): Promise<unknown> {
  const raw = await readFile(
    localRuntimeConfigPath(stateDirectory, installId),
    "utf8",
  );
  return (JSON.parse(raw) as Record<string, unknown>)["sessions"];
}

function payload(result: { readonly stdout: string }): Record<string, unknown> {
  return JSON.parse(result.stdout) as Record<string, unknown>;
}
