import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const INSTALL_ID = "startup-converge";
const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreCompact",
  "SessionEnd",
] as const;
const roots: string[] = [];
let bundleRoot = "";
let runtimeScript = "";

beforeAll(async () => {
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  bundleRoot = await mkdtemp(join(tmpdir(), "memory-cortex-startup-bin-"));
  runtimeScript = join(bundleRoot, "bin.mjs");
  await build({
    absWorkingDir: packageRoot,
    entryPoints: ["src/bin.ts"],
    outfile: runtimeScript,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22.13",
    conditions: ["node", "import"],
    alias: { pino: resolve(packageRoot, "src/pino-stub.cjs") },
    banner: {
      js: 'import { createRequire as __memoryCortexCreateRequire } from "node:module"; const require = __memoryCortexCreateRequire(import.meta.url);',
    },
    legalComments: "none",
    logLevel: "silent",
  });
});

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

afterAll(async () => {
  if (bundleRoot.length > 0)
    await rm(bundleRoot, { force: true, recursive: true });
});

describe("runtime startup hook convergence", () => {
  it("app-bridge repairs the field-observed current commands with a stale SessionEnd timeout", async () => {
    const fixture = await startupFixture("current-stale");

    const result = await runCli(
      fixture.home,
      ["app-bridge", "--protocol", "1", "--install-id", INSTALL_ID],
      `${JSON.stringify({
        id: "hello-current-stale",
        version: 1,
        method: "hello",
        params: { supportedVersions: [1] },
      })}\n`,
    );

    expect(result.stderr).toBe("");
    expect(result).toMatchObject({ exitCode: 0 });
    await expectCurrentHooks(fixture.settingsPath);
  });

  it("app-bridge repairs missing and zombie hooks, then leaves clean settings byte-identical", async () => {
    const fixture = await startupFixture("zombie");
    const seeded = JSON.parse(await readFile(fixture.settingsPath, "utf8")) as {
      hooks: Record<string, unknown>;
    };
    delete seeded.hooks["PreCompact"];
    await writeFile(fixture.settingsPath, `${JSON.stringify(seeded)}\n`, {
      mode: 0o600,
    });

    const first = await runCli(
      fixture.home,
      ["app-bridge", "--protocol", "1", "--install-id", INSTALL_ID],
      `${JSON.stringify({
        id: "hello-1",
        version: 1,
        method: "hello",
        params: { supportedVersions: [1] },
      })}\n`,
    );

    expect(first.stderr).toBe("");
    expect(first).toMatchObject({ exitCode: 0 });
    expect(JSON.parse(first.stdout)).toMatchObject({
      id: "hello-1",
      result: {
        protocol: "memory-cortex/native-app",
        protocolVersion: 1,
      },
    });
    await expectCurrentHooks(fixture.settingsPath);
    const cleanBytes = await readFile(fixture.settingsPath, "utf8");

    const second = await runCli(
      fixture.home,
      ["app-bridge", "--protocol", "1", "--install-id", INSTALL_ID],
      "",
    );

    expect(second.exitCode).toBe(0);
    expect(second.stderr).toBe("");
    expect(await readFile(fixture.settingsPath, "utf8")).toBe(cleanBytes);
  });

  it("app-bridge still serves and emits one diagnostic when convergence fails", async () => {
    const fixture = await startupFixture("invalid");

    const result = await runCli(
      fixture.home,
      ["app-bridge", "--protocol", "1", "--install-id", INSTALL_ID],
      `${JSON.stringify({
        id: "hello-after-failure",
        version: 1,
        method: "hello",
        params: { supportedVersions: [1] },
      })}\n`,
    );

    expect(result.stderr).toBe(
      "[memory-cortex] hook_converge_failed client-config-invalid\n",
    );
    expect(result).toMatchObject({ exitCode: 0 });
    expect(JSON.parse(result.stdout)).toMatchObject({
      id: "hello-after-failure",
      result: { protocol: "memory-cortex/native-app" },
    });
    expect(await readFile(fixture.settingsPath, "utf8")).toBe("{");
  });

  it("mcp-proxy converges existing settings before serving", async () => {
    const fixture = await startupFixture("zombie");

    const result = await runCli(fixture.home, [
      "mcp-proxy",
      "--install-id",
      INSTALL_ID,
      "--space",
      "space-1",
    ]);

    expect(result.stderr).toBe("");
    expect(result).toMatchObject({ exitCode: 0 });
    await expectCurrentHooks(fixture.settingsPath);
  });

  it("mcp-proxy does not create a missing Claude settings file", async () => {
    const fixture = await startupFixture("zombie");
    await rm(fixture.settingsPath);

    const result = await runCli(fixture.home, [
      "mcp-proxy",
      "--install-id",
      INSTALL_ID,
      "--space",
      "space-1",
    ]);

    expect(result.stderr).toBe("");
    expect(result).toMatchObject({ exitCode: 0 });
    await expect(readFile(fixture.settingsPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

async function startupFixture(
  settings: "current" | "current-stale" | "invalid" | "zombie",
): Promise<{
  readonly home: string;
  readonly settingsPath: string;
}> {
  const home = await mkdtemp(join(tmpdir(), "memory-cortex-startup-home-"));
  roots.push(home);
  await chmod(home, 0o700);
  const stateDirectory = join(home, ".memory-cortex");
  const claudeDirectory = join(home, ".claude");
  const dataRoot = join(home, "data");
  await mkdir(stateDirectory, { mode: 0o700 });
  await mkdir(claudeDirectory, { mode: 0o700 });
  await mkdir(dataRoot, { mode: 0o700 });
  await writeFile(
    join(stateDirectory, `${INSTALL_ID}.local.json`),
    `${JSON.stringify({
      format: "memory-cortex/local-runtime-config",
      version: 1,
      installId: INSTALL_ID,
      profile: "exact-only",
      dataRoot,
      createdAt: "2031-03-04T05:06:07.000Z",
      spaces: [
        {
          key: "space-1",
          displayName: "Primary",
          spaceId: `spc-v1:${"a".repeat(64)}`,
        },
      ],
      clients: ["claude-code"],
      transcriptRoots: [],
      folders: [],
    })}\n`,
    { mode: 0o600 },
  );
  await writeFile(
    join(stateDirectory, `${INSTALL_ID}.clients.json`),
    `${JSON.stringify({
      format: "memory-cortex/client-registration",
      version: 3,
      installId: INSTALL_ID,
      codex: [],
      claude: [`memory-cortex-${INSTALL_ID}-space-1`],
      hookSpaceKey: "space-1",
      runtimeCommand: process.execPath,
      runtimeScript,
    })}\n`,
    { mode: 0o600 },
  );
  const settingsPath = join(claudeDirectory, "settings.json");
  await writeFile(
    settingsPath,
    settings === "invalid"
      ? "{"
      : `${JSON.stringify({
          theme: "dark",
          hooks: Object.fromEntries(
            HOOK_EVENTS.map((event) => [
              event,
              [
                {
                  hooks: [
                    settings === "zombie"
                      ? {
                          type: "command",
                          command: process.execPath,
                          timeout: event === "SessionEnd" ? 1 : 5,
                        }
                      : settings === "current-stale"
                        ? {
                            ...currentHook(),
                            timeout: event === "SessionEnd" ? 1 : 5,
                          }
                        : currentHook(),
                  ],
                },
              ],
            ]),
          ),
        })}\n`,
    { mode: 0o600 },
  );
  return { home, settingsPath };
}

async function expectCurrentHooks(path: string): Promise<void> {
  const settings = JSON.parse(await readFile(path, "utf8")) as {
    theme: string;
    hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
  };
  expect(settings.theme).toBe("dark");
  for (const event of HOOK_EVENTS) {
    expect(settings.hooks[event]).toEqual([{ hooks: [currentHook()] }]);
  }
}

function currentHook(): Record<string, unknown> {
  return {
    type: "command",
    command: `"${process.execPath}" "${runtimeScript}" hook --install-id ${INSTALL_ID} --space space-1`,
    timeout: 5,
  };
}

async function runCli(
  home: string,
  args: readonly string[],
  input = "",
): Promise<{
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const child = spawn(process.execPath, [runtimeScript, ...args], {
    env: {
      ...process.env,
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      NODE_NO_WARNINGS: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.end(input);
  const exitCode = await new Promise<number | null>((resolveExit, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("startup process did not exit"));
    }, 10_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolveExit(code);
    });
  });
  return { exitCode, stdout, stderr };
}
