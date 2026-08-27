import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const fileRace = vi.hoisted(() => ({
  targetPath: "",
  targetReads: 0,
  mutateFromRead: Number.POSITIVE_INFINITY,
  replacements: [] as (string | null)[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args);
      if (String(args[0]) !== fileRace.targetPath) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "read") {
            return async (
              buffer: Buffer,
              offset: number,
              length: number,
              position: number,
            ) => {
              const result = await target.read(
                buffer,
                offset,
                length,
                position,
              );
              fileRace.targetReads += 1;
              if (
                fileRace.targetReads >= fileRace.mutateFromRead &&
                fileRace.replacements.length > 0
              ) {
                const replacement = fileRace.replacements.shift();
                if (replacement === null) await actual.rm(fileRace.targetPath);
                else if (replacement !== undefined)
                  await actual.writeFile(fileRace.targetPath, replacement, {
                    mode: 0o600,
                  });
              }
              return result;
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
});

import { convergeClaudeHooksIfDrifted } from "../src/client-config.js";

const INSTALL_ID = "settings-race";
const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreCompact",
  "SessionEnd",
] as const;
const roots: string[] = [];

afterEach(async () => {
  fileRace.targetPath = "";
  fileRace.targetReads = 0;
  fileRace.mutateFromRead = Number.POSITIVE_INFINITY;
  fileRace.replacements = [];
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("Claude settings stale-snapshot guard", () => {
  it("recomputes the hook merge from a concurrent external update", async () => {
    const fixture = await raceFixture();
    fileRace.targetPath = fixture.settingsPath;
    fileRace.mutateFromRead = 3;
    fileRace.replacements = [staleSettings("external-update")];

    await convergeClaudeHooksIfDrifted(fixture.options);

    const settings = JSON.parse(
      await readFile(fixture.settingsPath, "utf8"),
    ) as {
      marker: string;
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    expect(settings.marker).toBe("external-update");
    expectCurrentHooks(settings.hooks, fixture);
  });

  it("fails with a conflict instead of overwriting a file that keeps changing", async () => {
    const fixture = await raceFixture();
    fileRace.targetPath = fixture.settingsPath;
    fileRace.mutateFromRead = 3;
    fileRace.replacements = [
      staleSettings("external-1"),
      staleSettings("external-2"),
      staleSettings("external-3"),
      staleSettings("external-4"),
    ];

    await expect(
      convergeClaudeHooksIfDrifted(fixture.options),
    ).rejects.toMatchObject({ code: "client-config-conflict" });
    expect(
      JSON.parse(await readFile(fixture.settingsPath, "utf8")),
    ).toMatchObject({ marker: "external-4" });
  });

  it("does not recreate required settings deleted after the locked existence check", async () => {
    const fixture = await raceFixture();
    fileRace.targetPath = fixture.settingsPath;
    fileRace.mutateFromRead = 2;
    fileRace.replacements = [null];

    await convergeClaudeHooksIfDrifted({
      ...fixture.options,
      requireSettingsFile: true,
    });

    await expect(readFile(fixture.settingsPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

async function raceFixture(): Promise<{
  readonly runtimeCommand: string;
  readonly runtimeScript: string;
  readonly settingsPath: string;
  readonly options: {
    readonly installId: string;
    readonly receiptPath: string;
    readonly claudeSettingsPath: string;
  };
}> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-settings-race-"));
  roots.push(root);
  await chmod(root, 0o700);
  const stateDirectory = join(root, "state");
  await mkdir(stateDirectory, { mode: 0o700 });
  const runtimeCommand = "/usr/bin/node";
  const runtimeScript = "/opt/memory-cortex/runtime/bin.js";
  const receiptPath = join(stateDirectory, `${INSTALL_ID}.clients.json`);
  const settingsPath = join(root, "settings.json");
  await writeFile(
    receiptPath,
    `${JSON.stringify({
      format: "memory-cortex/client-registration",
      version: 3,
      installId: INSTALL_ID,
      codex: [],
      claude: [`memory-cortex-${INSTALL_ID}-space-1`],
      hookSpaceKey: "space-1",
      runtimeCommand,
      runtimeScript,
    })}\n`,
    { mode: 0o600 },
  );
  await writeFile(settingsPath, staleSettings("initial"), { mode: 0o600 });
  return {
    runtimeCommand,
    runtimeScript,
    settingsPath,
    options: {
      installId: INSTALL_ID,
      receiptPath,
      claudeSettingsPath: settingsPath,
    },
  };
}

function staleSettings(marker: string): string {
  return `${JSON.stringify({
    marker,
    hooks: Object.fromEntries(
      HOOK_EVENTS.map((event) => [
        event,
        [
          {
            hooks: [
              {
                type: "command",
                command:
                  '"/usr/bin/node" "/opt/memory-cortex/runtime/bin.js" hook --install-id settings-race --space space-1',
                timeout: event === "SessionEnd" ? 1 : 5,
              },
            ],
          },
        ],
      ]),
    ),
  })}\n`;
}

function expectCurrentHooks(
  hooks: Record<string, { hooks: Record<string, unknown>[] }[]>,
  runtime: { readonly runtimeCommand: string; readonly runtimeScript: string },
): void {
  for (const event of HOOK_EVENTS) {
    expect(hooks[event]).toEqual([
      {
        hooks: [
          {
            type: "command",
            command: `"${runtime.runtimeCommand}" "${runtime.runtimeScript}" hook --install-id ${INSTALL_ID} --space space-1`,
            timeout: 5,
          },
        ],
      },
    ]);
  }
}
