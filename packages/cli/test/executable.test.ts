import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  LinuxSecretServiceCredentialStore,
  MacOsKeychainCredentialStore,
  DurableRuntimeInstaller,
  NodeChildProcessRunner,
  claudeUserConfigPaths,
  parseCliInstallConfig,
  rebindClients,
  registerClients,
  unregisterClients,
  verifyClientRegistrations,
  type ChildProcessRequest,
  type ChildProcessResult,
  type ChildProcessRunner,
} from "../src/index.js";

const roots: string[] = [];
const TEST_RUNTIME = Object.freeze({
  runtimeCommand: "/usr/bin/node",
  runtimeScript: "/opt/memory-cortex/runtime/bin.js",
});
const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreCompact",
  "SessionEnd",
] as const;
type HookEvent = (typeof HOOK_EVENTS)[number];

function currentHook(
  runtimeCommand: string,
  installId: string = "install-test",
  runtimeScript: string = TEST_RUNTIME.runtimeScript,
  spaceKey: string = "space-1",
): Record<string, unknown> {
  return {
    type: "command",
    command: `"${runtimeCommand}" "${runtimeScript}" hook --install-id ${installId} --space ${spaceKey}`,
    timeout: 5,
  };
}

function legacyHook(
  runtimeCommand: string,
  event: HookEvent,
  installId = "install-test",
  runtimeScript = TEST_RUNTIME.runtimeScript,
  spaceKey = "space-1",
): Record<string, unknown> {
  return {
    type: "command",
    command: runtimeCommand,
    args: [
      runtimeScript,
      "hook",
      "--install-id",
      installId,
      "--space",
      spaceKey,
    ],
    ...(event === "SessionEnd" ? { async: true } : {}),
    timeout: event === "SessionEnd" ? 1 : 5,
  };
}

function zombieHook(
  runtimeCommand: string,
  timeout: number,
): Record<string, unknown> {
  return { type: "command", command: runtimeCommand, timeout };
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "memory-cortex-executable-"));
  roots.push(value);
  await chmod(value, 0o700);
  return value;
}

class SecretRunner implements ChildProcessRunner {
  readonly requests: ChildProcessRequest[] = [];
  readonly observedSecrets: string[] = [];
  output = new Uint8Array();
  errorOutput = new Uint8Array();
  exitCode = 0;
  fail = false;
  truncated = false;

  async run(request: ChildProcessRequest): Promise<ChildProcessResult> {
    if (this.fail) throw new Error("unavailable-private-detail");
    this.requests.push(request);
    if (request.stdin !== undefined) {
      this.observedSecrets.push(new TextDecoder().decode(request.stdin));
    }
    if (
      request.command === "/usr/bin/security" &&
      request.args[0] === "find-generic-password" &&
      this.output.byteLength === 0
    ) {
      return {
        exitCode: 44,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
      };
    }
    return {
      exitCode: this.exitCode,
      stdout: this.output,
      stderr: this.errorOutput,
      stdoutTruncated: this.truncated,
    };
  }
}

class KeychainMemoryRunner implements ChildProcessRunner {
  readonly values = new Map<string, Uint8Array>();
  readonly requests: ChildProcessRequest[] = [];

  async run(request: ChildProcessRequest): Promise<ChildProcessResult> {
    this.requests.push(request);
    const account = request.args[request.args.indexOf("-a") + 1];
    if (account === undefined) return encoded(1, {});
    if (request.args[0] === "add-generic-password") {
      const input = request.stdin ?? new Uint8Array();
      const newline = input.indexOf(10);
      if (newline < 1) return encoded(1, {});
      this.values.set(account, input.slice(0, newline));
      return encoded(0, {});
    }
    if (request.args[0] === "find-generic-password") {
      const value = this.values.get(account);
      if (value === undefined) return encoded(44, {});
      const output = new Uint8Array(value.byteLength + 1);
      output.set(value);
      output[output.length - 1] = 10;
      return {
        exitCode: 0,
        stdout: output,
        stderr: new Uint8Array(),
      };
    }
    if (request.args[0] === "delete-generic-password") {
      const found = this.values.delete(account);
      return encoded(found ? 0 : 44, {});
    }
    return encoded(1, {});
  }
}

describe("native credential stores", () => {
  it("feeds Keychain and Secret Service only through child stdin", async () => {
    const canary = "credential-canary-never-argv";
    for (const [Store, expectedStdin] of [
      [MacOsKeychainCredentialStore, `${canary}\n${canary}\n`],
      [LinuxSecretServiceCredentialStore, canary],
    ] as const) {
      const runner = new SecretRunner();
      const store = new Store(runner);
      await store.put("install.test.access", new TextEncoder().encode(canary));
      expect(runner.observedSecrets).toEqual([expectedStdin]);
      expect(
        JSON.stringify(
          runner.requests.map(({ command, args }) => ({ command, args })),
        ),
      ).not.toContain(canary);
      expect(
        runner.requests
          .find((request) => request.stdin !== undefined)
          ?.stdin?.every((byte) => byte === 0),
      ).toBe(true);
    }
  });

  it("returns fixed unavailable errors and zeroes captured output", async () => {
    const runner = new SecretRunner();
    runner.fail = true;
    const store = new MacOsKeychainCredentialStore(runner);
    await expect(store.get("install.test.access")).rejects.toMatchObject({
      code: "credential-unavailable",
    });

    runner.fail = false;
    runner.output = new TextEncoder().encode("stored-secret-value\n");
    const secret = await store.get("install.test.access");
    expect(new TextDecoder().decode(secret)).toBe("stored-secret-value");
    expect(runner.output.every((byte) => byte === 0)).toBe(true);
    secret.fill(0);
  });

  it("round-trips Keychain values above the interactive prompt limit", async () => {
    const runner = new KeychainMemoryRunner();
    const store = new MacOsKeychainCredentialStore(runner);
    const value = new Uint8Array(513).fill(65);
    await store.put("install.test.large", value);
    const restored = await store.get("install.test.large");
    expect(restored).toEqual(value);
    expect(
      runner.requests.every((request) =>
        request.args.every((argument) => !argument.includes("QUFBQUFB")),
      ),
    ).toBe(true);
    await store.delete("install.test.large");
    await expect(store.get("install.test.large")).rejects.toMatchObject({
      code: "credential-unavailable",
    });
    restored.fill(0);
    value.fill(0);
  });

  it("sends exact child stdin and surfaces bounded stderr and truncation", async () => {
    const runner = new NodeChildProcessRunner();
    const result = await runner.run({
      command: process.execPath,
      args: [
        "-e",
        "const c=[];process.stdin.on('data',x=>c.push(x));process.stdin.on('end',()=>{process.stdout.write(Buffer.concat(c).toString('base64'));process.stderr.write('bounded-error')})",
      ],
      stdin: new TextEncoder().encode("exact-secret-without-newline"),
    });
    expect(new TextDecoder().decode(result.stdout)).toBe(
      Buffer.from("exact-secret-without-newline").toString("base64"),
    );
    expect(new TextDecoder().decode(result.stderr)).toBe("bounded-error");
    expect(result.stdoutTruncated).toBe(false);
    expect(result.stderrTruncated).toBe(false);
    result.stdout.fill(0);
    result.stderr?.fill(0);

    const secretRunner = new SecretRunner();
    secretRunner.output = new TextEncoder().encode("private-output-value");
    secretRunner.errorOutput = new TextEncoder().encode("private-error-value");
    secretRunner.truncated = true;
    await expect(
      new LinuxSecretServiceCredentialStore(secretRunner).get(
        "install.test.access",
      ),
    ).rejects.toMatchObject({ code: "credential-unavailable" });
    expect(secretRunner.output.every((byte) => byte === 0)).toBe(true);
    expect(secretRunner.errorOutput.every((byte) => byte === 0)).toBe(true);
  });

  it("enforces Secret Service's sub-8-KiB payload boundary", async () => {
    const runner = new SecretRunner();
    const store = new LinuxSecretServiceCredentialStore(runner);
    await expect(store.put("maximum", new Uint8Array(8_191).fill(65))).resolves
      .toBeUndefined;
    await expect(
      store.put("too-large", new Uint8Array(8_192).fill(65)),
    ).rejects.toMatchObject({ code: "credential-unavailable" });
    expect(runner.requests).toHaveLength(1);
  });
});

class ClientRunner implements ChildProcessRunner {
  readonly requests: ChildProcessRequest[] = [];
  readonly codex = new Map<string, readonly string[]>();
  readonly codexCommands = new Map<string, string>();
  readonly claude = new Map<string, readonly string[]>();
  readonly claudeCommands = new Map<string, string>();
  collision = false;
  codexListExitCode = 0;
  mutationExitCode = 0;
  throwAfterMutation = false;
  failNextAdd = false;
  omitTransport = false;
  afterMutation?: ((request: ChildProcessRequest) => Promise<void>) | undefined;

  constructor(readonly claudeConfigPath?: string) {}

  async syncClaudeConfig(): Promise<void> {
    await this.#writeClaudeConfig();
  }

  async run(request: ChildProcessRequest): Promise<ChildProcessResult> {
    this.requests.push(request);
    const args = request.args;
    if (request.command === "codex" && args[1] === "list") {
      if (this.codexListExitCode !== 0)
        return encoded(this.codexListExitCode, {});
      return encoded(
        0,
        [...this.codex].map(([name, registered]) => ({
          name,
          ...(this.omitTransport
            ? {}
            : {
                transport: this.collision
                  ? { type: "stdio", command: "other-command", args: [] }
                  : {
                      type: "stdio",
                      command:
                        this.codexCommands.get(name) ??
                        TEST_RUNTIME.runtimeCommand,
                      args: registered,
                    },
              }),
        })),
      );
    }
    if (this.mutationExitCode !== 0) return encoded(this.mutationExitCode, {});
    if (
      this.failNextAdd &&
      (request.command === "codex" || request.command === "claude") &&
      args[1] === "add"
    ) {
      this.failNextAdd = false;
      return encoded(9, {});
    }
    if (request.command === "codex" && args[1] === "add") {
      this.codex.set(args[2] ?? "", args.slice(5));
      this.codexCommands.set(
        args[2] ?? "",
        args[4] ?? TEST_RUNTIME.runtimeCommand,
      );
      await this.afterMutation?.(request);
      if (this.throwAfterMutation) throw new Error("lost process result");
    }
    if (request.command === "claude" && args[1] === "add") {
      this.claude.set(args[4] ?? "", args.slice(7));
      this.claudeCommands.set(
        args[4] ?? "",
        args[6] ?? TEST_RUNTIME.runtimeCommand,
      );
      await this.#writeClaudeConfig();
      await this.afterMutation?.(request);
      if (this.throwAfterMutation) throw new Error("lost process result");
    }
    if (request.command === "codex" && args[1] === "remove") {
      this.codex.delete(args[2] ?? "");
      this.codexCommands.delete(args[2] ?? "");
    }
    if (request.command === "claude" && args[1] === "remove") {
      this.claude.delete(args[4] ?? "");
      this.claudeCommands.delete(args[4] ?? "");
      await this.#writeClaudeConfig();
    }
    return encoded(0, {});
  }

  async #writeClaudeConfig(): Promise<void> {
    if (this.claudeConfigPath === undefined) throw new Error("claude path");
    await writeFile(
      this.claudeConfigPath,
      JSON.stringify({
        mcpServers: Object.fromEntries(
          [...this.claude].map(([name, args]) => [
            name,
            {
              type: "stdio",
              command:
                this.claudeCommands.get(name) ?? TEST_RUNTIME.runtimeCommand,
              args,
              env: {},
            },
          ]),
        ),
      }),
      { mode: 0o600 },
    );
  }
}

describe("structural client registration", () => {
  it("resolves Claude 2.1 user-scope registry paths", () => {
    expect(claudeUserConfigPaths("/tmp/test-user")).toEqual({
      mcpConfigPath: "/tmp/test-user/.claude.json",
      settingsPath: "/tmp/test-user/.claude/settings.json",
    });
    expect(
      claudeUserConfigPaths("/tmp/test-user", "/private/claude-config"),
    ).toEqual({
      mcpConfigPath: "/private/claude-config/.claude.json",
      settingsPath: "/private/claude-config/settings.json",
    });
    expect(
      claudeUserConfigPaths("/tmp/test-user", "isolated", "/private/run"),
    ).toEqual({
      mcpConfigPath: "/private/run/isolated/.claude.json",
      settingsPath: "/private/run/isolated/settings.json",
    });
  });

  it("is idempotent, preserves partial config, and uninstalls only owned entries", async () => {
    const directory = await root();
    const settings = join(directory, "settings.json");
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const instructions = join(directory, "CLAUDE.md");
    const receipt = join(directory, "clients.json");
    await writeFile(
      settings,
      JSON.stringify({
        theme: "dark",
        hooks: {
          SessionStart: [
            {
              matcher: "startup",
              hooks: [{ type: "command", command: "other-hook" }],
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
    await writeFile(instructions, "# Existing instructions\n\nKeep this.\n", {
      mode: 0o644,
    });
    const runner = new ClientRunner(claudeMcpConfigPath);
    const options = {
      installId: "install-test",
      clients: ["codex", "claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath: receipt,
      claudeMcpConfigPath,
      claudeSettingsPath: settings,
      instructionPath: instructions,
      ...TEST_RUNTIME,
    };

    await registerClients(options);
    await registerClients(options);
    expect(
      runner.requests.filter(({ args }) => args[1] === "add"),
    ).toHaveLength(2);
    const installed = JSON.parse(await readFile(settings, "utf8")) as Record<
      string,
      unknown
    >;
    expect(installed["theme"]).toBe("dark");
    expect(JSON.stringify(installed)).toContain("other-hook");
    const installedHooks = installed["hooks"] as Record<
      string,
      { hooks: Record<string, unknown>[] }[]
    >;
    for (const event of [
      "SessionStart",
      "UserPromptSubmit",
      "PreCompact",
      "SessionEnd",
    ]) {
      const ownedHook = installedHooks[event]?.find(
        (entry) =>
          entry.hooks[0]?.["command"] ===
          '"/usr/bin/node" "/opt/memory-cortex/runtime/bin.js" hook --install-id install-test --space space-1',
      )?.hooks[0];
      expect(ownedHook).toEqual({
        type: "command",
        command:
          '"/usr/bin/node" "/opt/memory-cortex/runtime/bin.js" hook --install-id install-test --space space-1',
        timeout: 5,
      });
      expect(Object.keys(ownedHook ?? {}).sort()).toEqual([
        "command",
        "timeout",
        "type",
      ]);
    }
    expect(await readFile(instructions, "utf8")).toContain(
      "# Existing instructions",
    );
    expect(await readFile(instructions, "utf8")).toContain(
      "memory-cortex:instructions:v1:start",
    );
    const healthOptions = {
      installId: options.installId,
      clients: options.clients,
      spaces: options.spaces.map(({ key }) => ({ key })),
      runner,
      receiptPath: receipt,
      claudeMcpConfigPath,
      claudeSettingsPath: settings,
      instructionPath: instructions,
      ...TEST_RUNTIME,
    };
    await expect(verifyClientRegistrations(healthOptions)).resolves.toBe(true);
    const tampered = structuredClone(installed) as {
      hooks: { SessionEnd: { hooks: Record<string, unknown>[] }[] };
    };
    const sessionEnd = tampered.hooks.SessionEnd.find(
      (entry) => entry.hooks[0]?.["timeout"] === 5,
    )?.hooks[0];
    if (sessionEnd === undefined) throw new Error("missing SessionEnd hook");
    sessionEnd["async"] = true;
    await writeFile(settings, JSON.stringify(tampered), { mode: 0o600 });
    await expect(verifyClientRegistrations(healthOptions)).resolves.toBe(false);
    await writeFile(settings, JSON.stringify(installed), { mode: 0o600 });
    await writeFile(
      instructions,
      (await readFile(instructions, "utf8")).replace(
        "memory-cortex:instructions:v1:end",
        "memory-cortex:instructions:v1:changed",
      ),
      { mode: 0o644 },
    );
    await expect(verifyClientRegistrations(healthOptions)).resolves.toBe(false);
    await writeFile(instructions, "# Existing instructions\n\nKeep this.\n", {
      mode: 0o644,
    });
    await registerClients(options);

    await unregisterClients(options);
    const removed = JSON.parse(await readFile(settings, "utf8")) as Record<
      string,
      unknown
    >;
    expect(removed["theme"]).toBe("dark");
    expect(JSON.stringify(removed)).toContain("other-hook");
    expect(JSON.stringify(removed)).not.toContain(
      `"command":"${TEST_RUNTIME.runtimeCommand}"`,
    );
    expect(await readFile(instructions, "utf8")).toBe(
      "# Existing instructions\n\nKeep this.\n",
    );
  });

  it("sweeps receipt-corroborated stripped zombies without touching foreign hooks", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const options = {
      installId: "install-test",
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath: join(directory, "install-test.clients.json"),
      claudeMcpConfigPath,
      claudeSettingsPath,
      ...TEST_RUNTIME,
    };
    await registerClients(options);
    const settings = JSON.parse(await readFile(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    settings.hooks["SessionStart"]?.unshift({
      hooks: [{ type: "command", command: "/usr/bin/foreign-hook" }],
    });
    for (const event of HOOK_EVENTS) {
      const entries = settings.hooks[event];
      const index = entries?.findIndex((entry) =>
        String(entry.hooks[0]?.["command"]).includes(
          "--install-id install-test",
        ),
      );
      if (entries === undefined || index === undefined || index < 0)
        throw new Error(`missing ${event} hook`);
      entries[index] = {
        hooks: [
          zombieHook(
            TEST_RUNTIME.runtimeCommand,
            event === "SessionEnd" ? 1 : 5,
          ),
        ],
      };
    }
    await writeFile(claudeSettingsPath, JSON.stringify(settings), {
      mode: 0o600,
    });

    await registerClients(options);

    const converged = JSON.parse(
      await readFile(claudeSettingsPath, "utf8"),
    ) as typeof settings;
    for (const event of HOOK_EVENTS) {
      const commands =
        converged.hooks[event]?.map((entry) => entry.hooks[0]?.["command"]) ??
        [];
      expect(
        commands.filter(
          (command) =>
            command === currentHook(TEST_RUNTIME.runtimeCommand)["command"],
        ),
      ).toHaveLength(1);
      expect(commands).not.toContain(TEST_RUNTIME.runtimeCommand);
    }
    expect(JSON.stringify(converged)).toContain("/usr/bin/foreign-hook");
  });

  it("migrates exact legacy hooks to one current entry per event", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const options = {
      installId: "install-test",
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath: join(directory, "install-test.clients.json"),
      claudeMcpConfigPath,
      claudeSettingsPath,
      ...TEST_RUNTIME,
    };
    await registerClients(options);
    const settings = JSON.parse(await readFile(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    for (const event of HOOK_EVENTS) {
      settings.hooks[event] = [
        { hooks: [legacyHook(TEST_RUNTIME.runtimeCommand, event)] },
      ];
    }
    await writeFile(claudeSettingsPath, JSON.stringify(settings), {
      mode: 0o600,
    });

    await expect(registerClients(options)).resolves.toBeUndefined();

    const converged = JSON.parse(
      await readFile(claudeSettingsPath, "utf8"),
    ) as typeof settings;
    for (const event of HOOK_EVENTS) {
      expect(converged.hooks[event]).toEqual([
        { hooks: [currentHook(TEST_RUNTIME.runtimeCommand)] },
      ]);
    }
  });

  it("repairs current-format hooks with the field-observed stale SessionEnd timeout", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const options = {
      installId: "install-test",
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath: join(directory, "install-test.clients.json"),
      claudeMcpConfigPath,
      claudeSettingsPath,
      ...TEST_RUNTIME,
    };
    await registerClients(options);
    const settings = JSON.parse(await readFile(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    for (const event of HOOK_EVENTS) {
      settings.hooks[event] = [
        {
          hooks: [
            {
              ...currentHook(TEST_RUNTIME.runtimeCommand),
              timeout: event === "SessionEnd" ? 1 : 5,
            },
          ],
        },
      ];
    }
    await writeFile(claudeSettingsPath, JSON.stringify(settings), {
      mode: 0o600,
    });

    await expect(registerClients(options)).resolves.toBeUndefined();

    const converged = JSON.parse(
      await readFile(claudeSettingsPath, "utf8"),
    ) as typeof settings;
    for (const event of HOOK_EVENTS) {
      expect(converged.hooks[event]).toEqual([
        { hooks: [currentHook(TEST_RUNTIME.runtimeCommand)] },
      ]);
    }
  });

  it("conflicts on a current-format command claimed by this install but a different runtime", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const instructionPath = join(directory, "CLAUDE.md");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const options = {
      installId: "install-test",
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath: join(directory, "install-test.clients.json"),
      claudeMcpConfigPath,
      claudeSettingsPath,
      instructionPath,
      ...TEST_RUNTIME,
    };
    const healthOptions = {
      ...options,
      spaces: [{ key: "space-1" }] as const,
    };
    await registerClients(options);
    await expect(verifyClientRegistrations(healthOptions)).resolves.toBe(true);
    const settings = JSON.parse(await readFile(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    settings.hooks["SessionStart"] = [
      {
        hooks: [
          currentHook(
            "/other/node",
            "install-test",
            "/other/script",
            "space-2",
          ),
        ],
      },
    ];
    const before = `${JSON.stringify(settings)}\n`;
    await writeFile(claudeSettingsPath, before, { mode: 0o600 });

    await expect(verifyClientRegistrations(healthOptions)).resolves.toBe(false);
    await expect(registerClients(options)).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    expect(await readFile(claudeSettingsPath, "utf8")).toBe(before);
  });

  it("preserves a peer install's current-format command without treating it as our claim", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const options = {
      installId: "install-test",
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath: join(directory, "install-test.clients.json"),
      claudeMcpConfigPath,
      claudeSettingsPath,
      ...TEST_RUNTIME,
    };
    await registerClients(options);
    const settings = JSON.parse(await readFile(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    const peer = {
      hooks: [currentHook("/other/node", "peer-install", "/other/script")],
    };
    settings.hooks["SessionStart"]?.unshift(peer);
    await writeFile(claudeSettingsPath, JSON.stringify(settings), {
      mode: 0o600,
    });

    await expect(registerClients(options)).resolves.toBeUndefined();

    const converged = JSON.parse(
      await readFile(claudeSettingsPath, "utf8"),
    ) as typeof settings;
    expect(converged.hooks["SessionStart"]).toContainEqual(peer);
    expect(
      converged.hooks["SessionStart"]?.filter(
        (entry) =>
          entry.hooks[0]?.["command"] ===
          currentHook(TEST_RUNTIME.runtimeCommand)["command"],
      ),
    ).toHaveLength(1);
  });

  it("preserves a peer hook whose quoted runtime path contains our install argument", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const options = {
      installId: "install-test",
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath: join(directory, "install-test.clients.json"),
      claudeMcpConfigPath,
      claudeSettingsPath,
      ...TEST_RUNTIME,
    };
    await registerClients(options);
    const settings = JSON.parse(await readFile(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    const peer = {
      hooks: [
        currentHook(
          "/other/node --install-id install-test runtime",
          "peer-install",
          "/other/script",
        ),
      ],
    };
    settings.hooks["SessionStart"]?.unshift(peer);
    await writeFile(claudeSettingsPath, JSON.stringify(settings), {
      mode: 0o600,
    });

    await expect(registerClients(options)).resolves.toBeUndefined();

    const converged = JSON.parse(
      await readFile(claudeSettingsPath, "utf8"),
    ) as typeof settings;
    expect(converged.hooks["SessionStart"]).toContainEqual(peer);
    expect(
      converged.hooks["SessionStart"]?.filter(
        (entry) =>
          entry.hooks[0]?.["command"] ===
          currentHook(TEST_RUNTIME.runtimeCommand)["command"],
      ),
    ).toHaveLength(1);
  });

  it("rejects an uncorroborated foreign bare-runtime hook without deleting it", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const original = `${JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [zombieHook(TEST_RUNTIME.runtimeCommand, 5)] }],
      },
    })}\n`;
    await writeFile(claudeSettingsPath, original, { mode: 0o600 });

    await expect(
      registerClients({
        installId: "install-test",
        clients: ["claude-code"],
        spaces: [{ key: "space-1", displayName: "Primary" }],
        runner: new ClientRunner(claudeMcpConfigPath),
        receiptPath: join(directory, "install-test.clients.json"),
        claudeMcpConfigPath,
        claudeSettingsPath,
        ...TEST_RUNTIME,
      }),
    ).rejects.toMatchObject({ code: "client-config-conflict" });
    expect(await readFile(claudeSettingsPath, "utf8")).toBe(original);
  });

  it.each([
    [
      "wrong space",
      [
        TEST_RUNTIME.runtimeScript,
        "hook",
        "--install-id",
        "install-test",
        "--space",
        "space-2",
      ],
    ],
    [
      "extra argument",
      [
        TEST_RUNTIME.runtimeScript,
        "hook",
        "--install-id",
        "install-test",
        "--space",
        "space-1",
        "--extra",
      ],
    ],
    [
      "reordered",
      [
        TEST_RUNTIME.runtimeScript,
        "hook",
        "--space",
        "space-1",
        "--install-id",
        "install-test",
      ],
    ],
  ])(
    "conflicts on a loose legacy claim with %s and preserves bytes",
    async (_name, args) => {
      const directory = await root();
      const claudeMcpConfigPath = join(directory, ".claude.json");
      const claudeSettingsPath = join(directory, "settings.json");
      const runner = new ClientRunner(claudeMcpConfigPath);
      const options = {
        installId: "install-test",
        clients: ["claude-code"] as const,
        spaces: [{ key: "space-1", displayName: "Primary" }] as const,
        runner,
        receiptPath: join(directory, "install-test.clients.json"),
        claudeMcpConfigPath,
        claudeSettingsPath,
        ...TEST_RUNTIME,
      };
      await registerClients(options);
      const settings = JSON.parse(
        await readFile(claudeSettingsPath, "utf8"),
      ) as {
        hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
      };
      settings.hooks["SessionStart"] = [
        {
          hooks: [
            {
              type: "command",
              command: TEST_RUNTIME.runtimeCommand,
              args,
              timeout: 5,
            },
          ],
        },
      ];
      const before = `${JSON.stringify(settings)}\n`;
      await writeFile(claudeSettingsPath, before, { mode: 0o600 });

      await expect(registerClients(options)).rejects.toMatchObject({
        code: "client-config-conflict",
      });
      expect(await readFile(claudeSettingsPath, "utf8")).toBe(before);
    },
  );

  it("quotes space-bearing runtime paths through a real shell and rejects hostile paths", async () => {
    const directory = await root();
    const runtimeCommand = join(directory, "node runtime");
    const runtimeScript = join(directory, "hook runtime.mjs");
    const argvPath = join(directory, "observed argv.json");
    await symlink(process.execPath, runtimeCommand);
    await writeFile(
      runtimeScript,
      'import { writeFile } from "node:fs/promises"; await writeFile(process.env["MC_ARGV_PATH"], JSON.stringify(process.argv.slice(2)));\n',
      { mode: 0o700 },
    );
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const runner = new ClientRunner(claudeMcpConfigPath);
    await registerClients({
      installId: "install-test",
      clients: ["claude-code"],
      spaces: [{ key: "space-1", displayName: "Primary" }],
      runner,
      receiptPath: join(directory, "install-test.clients.json"),
      claudeMcpConfigPath,
      claudeSettingsPath,
      runtimeCommand,
      runtimeScript,
    });
    const settings = JSON.parse(await readFile(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    const command = settings.hooks["SessionStart"]?.[0]?.hooks[0]?.command;
    if (command === undefined) throw new Error("missing installed hook");
    const result = await runShell(command, { MC_ARGV_PATH: argvPath });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(await readFile(argvPath, "utf8"))).toEqual([
      "hook",
      "--install-id",
      "install-test",
      "--space",
      "space-1",
    ]);

    for (const hostile of ['"', "\\", "`", "$", "\n"]) {
      const hostileRunner = new ClientRunner(claudeMcpConfigPath);
      await expect(
        registerClients({
          installId: `hostile-${hostile.charCodeAt(0)}`,
          clients: ["claude-code"],
          spaces: [{ key: "space-1", displayName: "Primary" }],
          runner: hostileRunner,
          receiptPath: join(
            directory,
            `hostile-${hostile.charCodeAt(0)}.clients.json`,
          ),
          claudeMcpConfigPath,
          claudeSettingsPath,
          runtimeCommand: join(directory, `node${hostile}runtime`),
          runtimeScript,
        }),
      ).rejects.toMatchObject({ code: "client-config-invalid" });
      expect(hostileRunner.requests).toHaveLength(0);
    }
  });

  it("waits for a spawned-shell SessionEnd durable spool write within five seconds", async () => {
    const directory = await root();
    const runtimeScript = join(directory, "durable hook runtime.mjs");
    const spoolPath = join(directory, "session spool.jsonl");
    await writeFile(
      runtimeScript,
      [
        'import { open } from "node:fs/promises";',
        "let input = '';",
        "for await (const chunk of process.stdin) input += chunk.toString();",
        'const spool = await open(process.env["MC_SPOOL_PATH"], "a", 0o600);',
        "await spool.writeFile(`${input.trim()}\\n`);",
        "await spool.sync();",
        "await spool.close();",
      ].join("\n"),
      { mode: 0o700 },
    );
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    await registerClients({
      installId: "install-test",
      clients: ["claude-code"],
      spaces: [{ key: "space-1", displayName: "Primary" }],
      runner: new ClientRunner(claudeMcpConfigPath),
      receiptPath: join(directory, "install-test.clients.json"),
      claudeMcpConfigPath,
      claudeSettingsPath,
      runtimeCommand: process.execPath,
      runtimeScript,
    });
    const settings = JSON.parse(await readFile(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    const command = settings.hooks["SessionEnd"]?.[0]?.hooks[0]?.command;
    if (command === undefined) throw new Error("missing SessionEnd hook");

    const payload = JSON.stringify({
      session_id: "durable-session",
      hook_event_name: "SessionEnd",
    });
    const result = await runShell(
      command,
      { MC_SPOOL_PATH: spoolPath },
      payload,
    );

    expect(result.exitCode).toBe(0);
    expect(result.elapsedMilliseconds).toBeLessThan(5_000);
    expect((await readFile(spoolPath, "utf8")).trim()).toBe(payload);
  });

  it("rebinds only receipt-owned client commands and Claude hooks", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const instructionPath = join(directory, "CLAUDE.md");
    const receiptPath = join(directory, "clients.json");
    await writeFile(
      claudeSettingsPath,
      JSON.stringify({
        theme: "dark",
        hooks: {
          SessionStart: [
            {
              matcher: "foreign",
              hooks: [{ type: "command", command: "/usr/bin/foreign-hook" }],
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
    const runner = new ClientRunner(claudeMcpConfigPath);
    runner.codex.set("unrelated-codex", ["unrelated-script"]);
    runner.claude.set("unrelated-claude", ["unrelated-script"]);
    const owned = {
      installId: "install-test",
      clients: ["codex", "claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath,
      claudeMcpConfigPath,
      claudeSettingsPath,
      instructionPath,
      ...TEST_RUNTIME,
    };
    await registerClients(owned);
    const nextCommand = "/opt/homebrew/opt/node@22/bin/node";

    await rebindClients({ ...owned, runtimeCommand: nextCommand });

    const serverName = "memory-cortex-install-test-space-1";
    expect(runner.codexCommands.get(serverName)).toBe(nextCommand);
    expect(runner.claudeCommands.get(serverName)).toBe(nextCommand);
    expect(runner.codex.get("unrelated-codex")).toEqual(["unrelated-script"]);
    expect(runner.claude.get("unrelated-claude")).toEqual(["unrelated-script"]);
    const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as {
      runtimeCommand: string;
      runtimeScript: string;
    };
    expect(receipt).toMatchObject({
      runtimeCommand: nextCommand,
      runtimeScript: TEST_RUNTIME.runtimeScript,
    });
    const settings = await readFile(claudeSettingsPath, "utf8");
    expect(settings.match(new RegExp(nextCommand, "g"))).toHaveLength(4);
    expect(settings).toContain("/usr/bin/foreign-hook");
    await expect(
      verifyClientRegistrations({
        ...owned,
        runtimeCommand: nextCommand,
        spaces: [{ key: "space-1" }],
      }),
    ).resolves.toBe(true);
  });

  it("rolls a failed command migration back and safely retries", async () => {
    const directory = await root();
    const runner = new ClientRunner();
    const receiptPath = join(directory, "clients.json");
    const owned = {
      installId: "install-test",
      clients: ["codex"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath,
      ...TEST_RUNTIME,
    };
    await registerClients(owned);
    const serverName = "memory-cortex-install-test-space-1";
    const next = {
      ...owned,
      runtimeCommand: "/opt/homebrew/opt/node@22/bin/node",
    };
    runner.failNextAdd = true;

    await expect(rebindClients(next)).rejects.toMatchObject({
      code: "client-config-invalid",
    });
    expect(runner.codexCommands.get(serverName)).toBe(
      TEST_RUNTIME.runtimeCommand,
    );
    expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
      runtimeCommand: TEST_RUNTIME.runtimeCommand,
    });

    await expect(rebindClients(next)).resolves.toBeUndefined();
    expect(runner.codexCommands.get(serverName)).toBe(next.runtimeCommand);
    expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
      runtimeCommand: next.runtimeCommand,
    });
  });

  it("converges a process-loss journal containing old, new, and absent registrations", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const instructionPath = join(directory, "CLAUDE.md");
    const receiptPath = join(directory, "clients.json");
    await writeFile(
      claudeSettingsPath,
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              matcher: "foreign",
              hooks: [{ type: "command", command: "/usr/bin/foreign-hook" }],
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
    const runner = new ClientRunner(claudeMcpConfigPath);
    runner.codex.set("unrelated-codex", ["unrelated-codex-script"]);
    runner.codexCommands.set("unrelated-codex", "/usr/bin/foreign-node");
    runner.claude.set("unrelated-claude", ["unrelated-claude-script"]);
    runner.claudeCommands.set("unrelated-claude", "/usr/bin/foreign-node");
    const owned = {
      installId: "install-test",
      clients: ["codex", "claude-code"] as const,
      spaces: [
        { key: "space-1", displayName: "Primary" },
        { key: "space-2", displayName: "Secondary" },
      ] as const,
      runner,
      receiptPath,
      claudeMcpConfigPath,
      claudeSettingsPath,
      instructionPath,
      ...TEST_RUNTIME,
    };
    await registerClients(owned);
    const nextCommand = "/opt/homebrew/opt/node@22/bin/node";
    const first = "memory-cortex-install-test-space-1";
    const second = "memory-cortex-install-test-space-2";

    // Model SIGKILL after external mutations but before the old-command
    // receipt could be committed: no catch/rollback code gets to run.
    runner.codexCommands.set(first, nextCommand); // exact new
    // The second Codex registration remains exact old.
    runner.claudeCommands.set(first, nextCommand); // exact new
    runner.claude.delete(second); // exact absent
    runner.claudeCommands.delete(second);
    await runner.syncClaudeConfig();
    expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
      runtimeCommand: TEST_RUNTIME.runtimeCommand,
    });

    await expect(
      rebindClients({ ...owned, runtimeCommand: nextCommand }),
    ).resolves.toBeUndefined();

    for (const serverName of [first, second]) {
      expect(runner.codexCommands.get(serverName)).toBe(nextCommand);
      expect(runner.claudeCommands.get(serverName)).toBe(nextCommand);
    }
    expect(runner.codex.get("unrelated-codex")).toEqual([
      "unrelated-codex-script",
    ]);
    expect(runner.codexCommands.get("unrelated-codex")).toBe(
      "/usr/bin/foreign-node",
    );
    expect(runner.claude.get("unrelated-claude")).toEqual([
      "unrelated-claude-script",
    ]);
    expect(runner.claudeCommands.get("unrelated-claude")).toBe(
      "/usr/bin/foreign-node",
    );
    expect(await readFile(claudeSettingsPath, "utf8")).toContain(
      "/usr/bin/foreign-hook",
    );
    expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
      runtimeCommand: nextCommand,
    });
    await expect(
      verifyClientRegistrations({
        ...owned,
        runtimeCommand: nextCommand,
        spaces: [{ key: "space-1" }, { key: "space-2" }],
      }),
    ).resolves.toBe(true);
  });

  it("converges mixed legacy, zombie, and current Claude hooks after process loss", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const instructionPath = join(directory, "CLAUDE.md");
    const receiptPath = join(directory, "clients.json");
    await writeFile(
      claudeSettingsPath,
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              matcher: "foreign",
              hooks: [{ type: "command", command: "/usr/bin/foreign-hook" }],
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
    const runner = new ClientRunner(claudeMcpConfigPath);
    const owned = {
      installId: "install-test",
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath,
      claudeMcpConfigPath,
      claudeSettingsPath,
      instructionPath,
      ...TEST_RUNTIME,
    };
    await registerClients(owned);
    const serverName = "memory-cortex-install-test-space-1";
    const nextCommand = "/opt/homebrew/opt/node@22/bin/node";
    runner.claudeCommands.set(serverName, nextCommand);
    await runner.syncClaudeConfig();
    const settings = JSON.parse(await readFile(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    const generations = {
      SessionStart: legacyHook(TEST_RUNTIME.runtimeCommand, "SessionStart"),
      UserPromptSubmit: zombieHook(TEST_RUNTIME.runtimeCommand, 5),
      PreCompact: zombieHook(nextCommand, 5),
      SessionEnd: currentHook(nextCommand),
    } as const;
    for (const [event, handler] of Object.entries(generations)) {
      const entries = settings.hooks[event];
      const index = entries?.findIndex((entry) =>
        String(entry.hooks[0]?.["command"]).includes("install-test"),
      );
      if (entries === undefined || index === undefined || index < 0)
        throw new Error(`missing ${event} hook`);
      entries[index] = { hooks: [handler] };
    }
    await writeFile(claudeSettingsPath, JSON.stringify(settings), {
      mode: 0o600,
    });
    expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
      runtimeCommand: TEST_RUNTIME.runtimeCommand,
    });

    await expect(
      rebindClients({ ...owned, runtimeCommand: nextCommand }),
    ).resolves.toBeUndefined();

    const converged = await readFile(claudeSettingsPath, "utf8");
    expect(converged.match(new RegExp(nextCommand, "g"))).toHaveLength(4);
    expect(converged).toContain("/usr/bin/foreign-hook");
    await expect(
      verifyClientRegistrations({
        ...owned,
        runtimeCommand: nextCommand,
        spaces: [{ key: "space-1" }],
      }),
    ).resolves.toBe(true);
  });

  it("rolls hook commands back when receipt commit fails after hooks were written", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const receiptPath = join(directory, "install-test.clients.json");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const owned = {
      installId: "install-test",
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath,
      claudeMcpConfigPath,
      claudeSettingsPath,
      ...TEST_RUNTIME,
    };
    await registerClients(owned);
    const nextCommand = "/opt/homebrew/opt/node@22/bin/node";
    runner.afterMutation = async (request) => {
      if (request.args[1] !== "add" || request.args[6] !== nextCommand) return;
      runner.afterMutation = undefined;
      await rm(receiptPath);
      await mkdir(receiptPath, { mode: 0o700 });
    };

    await expect(
      rebindClients({ ...owned, runtimeCommand: nextCommand }),
    ).rejects.toMatchObject({ code: "client-config-invalid" });

    expect(
      runner.claudeCommands.get("memory-cortex-install-test-space-1"),
    ).toBe(TEST_RUNTIME.runtimeCommand);
    const rolledBack = JSON.parse(
      await readFile(claudeSettingsPath, "utf8"),
    ) as {
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    for (const event of HOOK_EVENTS) {
      expect(rolledBack.hooks[event]).toEqual([
        { hooks: [currentHook(TEST_RUNTIME.runtimeCommand)] },
      ]);
    }
  });

  it("rejects a competing install hook claim before client mutation", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const instructionPath = join(directory, "CLAUDE.md");
    const receiptPath = join(directory, "clients.json");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const owned = {
      installId: "install-test",
      clients: ["codex", "claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath,
      claudeMcpConfigPath,
      claudeSettingsPath,
      instructionPath,
      ...TEST_RUNTIME,
    };
    await registerClients(owned);
    const settings = JSON.parse(await readFile(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, unknown[]>;
    };
    settings.hooks["SessionStart"]?.push({
      hooks: [
        {
          type: "command",
          command: "/usr/bin/competing-node",
          args: [
            "/usr/bin/competing-script",
            "hook",
            "--install-id",
            "install-test",
            "--space",
            "space-1",
          ],
          timeout: 5,
        },
      ],
    });
    await writeFile(claudeSettingsPath, JSON.stringify(settings), {
      mode: 0o600,
    });
    const mutationsBefore = runner.requests.filter(
      ({ args }) => args[1] === "add" || args[1] === "remove",
    ).length;
    const serverName = "memory-cortex-install-test-space-1";

    await expect(
      rebindClients({
        ...owned,
        runtimeCommand: "/opt/homebrew/opt/node@22/bin/node",
      }),
    ).rejects.toMatchObject({ code: "client-config-conflict" });

    expect(
      runner.requests.filter(
        ({ args }) => args[1] === "add" || args[1] === "remove",
      ),
    ).toHaveLength(mutationsBefore);
    expect(runner.codexCommands.get(serverName)).toBe(
      TEST_RUNTIME.runtimeCommand,
    );
    expect(runner.claudeCommands.get(serverName)).toBe(
      TEST_RUNTIME.runtimeCommand,
    );
    expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
      runtimeCommand: TEST_RUNTIME.runtimeCommand,
    });
  });

  it("rejects unowned and conflicting registrations before mutation", async () => {
    const directory = await root();
    const nextCommand = "/opt/homebrew/opt/node@22/bin/node";
    const serverName = "memory-cortex-install-test-space-1";

    const unownedRunner = new ClientRunner();
    const unowned = {
      installId: "install-test",
      clients: ["generic-mcp"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner: unownedRunner,
      receiptPath: join(directory, "unowned.clients.json"),
      ...TEST_RUNTIME,
    };
    await registerClients(unowned);
    unownedRunner.codex.set(serverName, [
      TEST_RUNTIME.runtimeScript,
      "mcp-proxy",
      "--install-id",
      "install-test",
      "--space",
      "space-1",
    ]);
    const unownedMutationCount = unownedRunner.requests.filter(
      ({ args }) => args[1] === "add" || args[1] === "remove",
    ).length;
    await expect(
      rebindClients({
        ...unowned,
        clients: ["codex"],
        runtimeCommand: nextCommand,
      }),
    ).rejects.toMatchObject({ code: "client-config-conflict" });
    expect(
      unownedRunner.requests.filter(
        ({ args }) => args[1] === "add" || args[1] === "remove",
      ),
    ).toHaveLength(unownedMutationCount);

    const conflictingRunner = new ClientRunner();
    const conflicting = {
      installId: "conflicting-install",
      clients: ["codex"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner: conflictingRunner,
      receiptPath: join(directory, "conflicting.clients.json"),
      ...TEST_RUNTIME,
    };
    await registerClients(conflicting);
    const conflictingName = "memory-cortex-conflicting-install-space-1";
    conflictingRunner.codexCommands.set(
      conflictingName,
      "/usr/bin/foreign-node",
    );
    const conflictingMutationCount = conflictingRunner.requests.filter(
      ({ args }) => args[1] === "add" || args[1] === "remove",
    ).length;
    await expect(
      rebindClients({ ...conflicting, runtimeCommand: nextCommand }),
    ).rejects.toMatchObject({ code: "client-config-conflict" });
    expect(
      conflictingRunner.requests.filter(
        ({ args }) => args[1] === "add" || args[1] === "remove",
      ),
    ).toHaveLength(conflictingMutationCount);
  });

  it("refuses update rebind without an ownership receipt", async () => {
    const directory = await root();
    const runner = new ClientRunner();
    const serverName = "memory-cortex-install-test-space-1";
    runner.codex.set(serverName, [
      TEST_RUNTIME.runtimeScript,
      "mcp-proxy",
      "--install-id",
      "install-test",
      "--space",
      "space-1",
    ]);
    const mutationCount = runner.requests.length;

    await expect(
      rebindClients({
        installId: "install-test",
        clients: ["codex"],
        spaces: [{ key: "space-1", displayName: "Primary" }],
        runner,
        receiptPath: join(directory, "missing.clients.json"),
        runtimeCommand: "/opt/homebrew/opt/node@22/bin/node",
        runtimeScript: TEST_RUNTIME.runtimeScript,
      }),
    ).rejects.toMatchObject({ code: "client-config-conflict" });
    expect(runner.requests).toHaveLength(mutationCount);
  });

  it("requires the owned receipt for manual generic MCP health", async () => {
    const directory = await root();
    const receiptPath = join(directory, "generic-clients.json");
    const runner = new ClientRunner();
    const options = {
      installId: "generic-only",
      clients: ["generic-mcp"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath,
      ...TEST_RUNTIME,
    };
    await registerClients(options);
    await expect(
      verifyClientRegistrations({
        ...options,
        spaces: [{ key: "space-1" }],
      }),
    ).resolves.toBe(true);
    await rm(receiptPath);
    await expect(
      verifyClientRegistrations({
        ...options,
        spaces: [{ key: "space-1" }],
      }),
    ).resolves.toBe(false);
  });

  it("fails closed on an existing MCP name collision", async () => {
    const directory = await root();
    const runner = new ClientRunner();
    runner.codex.set("memory-cortex-install-test-space-1", []);
    runner.collision = true;
    await expect(
      registerClients({
        installId: "install-test",
        clients: ["codex"],
        spaces: [{ key: "space-1", displayName: "Primary" }],
        runner,
        receiptPath: join(directory, "clients.json"),
        ...TEST_RUNTIME,
      }),
    ).rejects.toMatchObject({ code: "client-config-conflict" });
    expect(
      runner.requests.filter(({ args }) => args[1] === "add"),
    ).toHaveLength(0);
  });

  it("does not treat a malformed named Codex entry as absence", async () => {
    const directory = await root();
    const runner = new ClientRunner();
    runner.codex.set("memory-cortex-install-test-space-1", []);
    runner.omitTransport = true;
    await expect(
      registerClients({
        installId: "install-test",
        clients: ["codex"],
        spaces: [{ key: "space-1", displayName: "Primary" }],
        runner,
        receiptPath: join(directory, "clients.json"),
        ...TEST_RUNTIME,
      }),
    ).rejects.toMatchObject({ code: "client-config-conflict" });
    expect(
      runner.requests.filter(({ args }) => args[1] === "add"),
    ).toHaveLength(0);
  });

  it("uses Claude's structured user config so joined argv cannot spoof ownership", async () => {
    const directory = await root();
    const configPath = join(directory, ".claude.json");
    const expectedScript = "/opt/memory cortex/runtime/bin.js";
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          "memory-cortex-install-test-space-1": {
            type: "stdio",
            command: TEST_RUNTIME.runtimeCommand,
            // This joins to the same human-readable text as expectedScript,
            // but is a different argv array and therefore foreign.
            args: [
              "/opt/memory",
              "cortex/runtime/bin.js",
              "mcp-proxy",
              "--install-id",
              "install-test",
              "--space",
              "space-1",
            ],
            env: {},
          },
        },
      }),
      { mode: 0o600 },
    );
    const runner = new ClientRunner(configPath);
    await expect(
      registerClients({
        installId: "install-test",
        clients: ["claude-code"],
        spaces: [{ key: "space-1", displayName: "Primary" }],
        runner,
        receiptPath: join(directory, "clients.json"),
        claudeMcpConfigPath: configPath,
        runtimeCommand: TEST_RUNTIME.runtimeCommand,
        runtimeScript: expectedScript,
      }),
    ).rejects.toMatchObject({ code: "client-config-conflict" });
    expect(
      runner.requests.filter(({ args }) => args[1] === "add"),
    ).toHaveLength(0);
  });

  it("retains its receipt rather than removing a modified Claude registration", async () => {
    const directory = await root();
    const configPath = join(directory, ".claude.json");
    const receiptPath = join(directory, "clients.json");
    const runner = new ClientRunner(configPath);
    const options = {
      installId: "install-test",
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath,
      claudeMcpConfigPath: configPath,
      ...TEST_RUNTIME,
    };
    await registerClients(options);
    const config = JSON.parse(await readFile(configPath, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    const registration =
      config.mcpServers["memory-cortex-install-test-space-1"];
    if (registration === undefined) throw new Error("missing registration");
    registration["env"] = { USER_OVERRIDE: "present" };
    await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
    await expect(unregisterClients(options)).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    expect(
      runner.requests.filter(({ args }) => args[1] === "remove"),
    ).toHaveLength(0);
    expect(await readFile(receiptPath, "utf8")).toContain(
      "memory-cortex-install-test-space-1",
    );
  });

  it("distinguishes Codex absence from lookup failure and retains receipts", async () => {
    const directory = await root();
    const runner = new ClientRunner();
    const receiptPath = join(directory, "clients.json");
    const options = {
      installId: "install-test",
      clients: ["codex"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath,
      ...TEST_RUNTIME,
    };
    await registerClients(options);
    runner.codexListExitCode = 2;
    await expect(unregisterClients(options)).rejects.toMatchObject({
      code: "client-config-invalid",
    });
    expect(runner.codex.has("memory-cortex-install-test-space-1")).toBe(true);
    expect(await readFile(receiptPath, "utf8")).toContain(
      "memory-cortex-install-test-space-1",
    );

    const uncertain = join(directory, "uncertain.json");
    await expect(
      registerClients({ ...options, receiptPath: uncertain }),
    ).rejects.toMatchObject({ code: "client-config-invalid" });
    expect(await readFile(uncertain, "utf8")).toContain('"codex": []');
    expect(
      runner.requests.filter(({ args }) => args[1] === "remove"),
    ).toHaveLength(0);

    runner.codexListExitCode = 0;
    runner.mutationExitCode = 9;
    await expect(unregisterClients(options)).rejects.toMatchObject({
      code: "client-config-invalid",
    });
    expect(runner.codex.has("memory-cortex-install-test-space-1")).toBe(true);
    expect(await readFile(receiptPath, "utf8")).toContain(
      "memory-cortex-install-test-space-1",
    );
  });

  it("serializes concurrent registration changes for one receipt", async () => {
    const directory = await root();
    const runner = new ClientRunner();
    const options = {
      installId: "install-test",
      clients: ["codex"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath: join(directory, "clients.json"),
      ...TEST_RUNTIME,
    };
    await Promise.all([registerClients(options), registerClients(options)]);
    expect(
      runner.requests.filter(({ args }) => args[1] === "add"),
    ).toHaveLength(1);
    expect(
      runner.requests.filter(
        ({ command, args }) => command === "codex" && args[1] === "get",
      ),
    ).toHaveLength(0);
  });

  it("recovers an exact dead-process registration lock", async () => {
    const directory = await root();
    const runner = new ClientRunner();
    const receiptPath = join(directory, "clients.json");
    const lockPath = join(directory, ".memory-cortex-client-mutation.lock");
    await writeFile(
      lockPath,
      `${JSON.stringify({
        format: "memory-cortex/client-mutation-lock",
        version: 1,
        pid: 2_147_483_647,
        nonce: "a".repeat(64),
      })}\n`,
      { mode: 0o600 },
    );
    await registerClients({
      installId: "install-test",
      clients: ["codex"],
      spaces: [{ key: "space-1", displayName: "Primary" }],
      runner,
      receiptPath,
      ...TEST_RUNTIME,
    });
    await expect(readFile(lockPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("journals intent before an external add whose result is lost", async () => {
    const directory = await root();
    const runner = new ClientRunner();
    const receiptPath = join(directory, "clients.json");
    const options = {
      installId: "install-test",
      clients: ["codex"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath,
      ...TEST_RUNTIME,
    };
    runner.throwAfterMutation = true;
    await expect(registerClients(options)).rejects.toMatchObject({
      code: "client-config-invalid",
    });
    expect(runner.codex.has("memory-cortex-install-test-space-1")).toBe(true);
    expect(await readFile(receiptPath, "utf8")).toContain(
      "memory-cortex-install-test-space-1",
    );

    runner.throwAfterMutation = false;
    await unregisterClients(options);
    expect(runner.codex.has("memory-cortex-install-test-space-1")).toBe(false);
    await expect(readFile(receiptPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("registers one opaque MCP entry per space even when display names collide", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const options = {
      installId: "install-test",
      clients: ["codex", "claude-code"] as const,
      spaces: [
        { key: "space-1", displayName: "Shared" },
        { key: "space-2", displayName: "Shared" },
      ] as const,
      runner,
      receiptPath: join(directory, "clients.json"),
      claudeMcpConfigPath,
      ...TEST_RUNTIME,
    };
    await registerClients(options);
    expect([...runner.codex.keys()].sort()).toEqual([
      "memory-cortex-install-test-space-1",
      "memory-cortex-install-test-space-2",
    ]);
    expect([...runner.claude.keys()].sort()).toEqual([
      "memory-cortex-install-test-space-1",
      "memory-cortex-install-test-space-2",
    ]);
    expect(runner.codex.get("memory-cortex-install-test-space-2")).toEqual([
      TEST_RUNTIME.runtimeScript,
      "mcp-proxy",
      "--install-id",
      "install-test",
      "--space",
      "space-2",
    ]);
    await unregisterClients(options);
    expect(runner.codex.size).toBe(0);
    expect(runner.claude.size).toBe(0);
  });

  it("upgrades version-3 global aliases after every install-aware replacement is live", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const receiptPath = join(directory, "clients.json");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const legacyName = "memory-cortex-space-1";
    const upgradedName = "memory-cortex-install-test-space-1";
    const registeredArgs = [
      TEST_RUNTIME.runtimeScript,
      "mcp-proxy",
      "--install-id",
      "install-test",
      "--space",
      "space-1",
    ];
    runner.codex.set(legacyName, registeredArgs);
    runner.claude.set(legacyName, registeredArgs);
    await writeFile(
      claudeMcpConfigPath,
      JSON.stringify({
        mcpServers: {
          [legacyName]: {
            type: "stdio",
            command: TEST_RUNTIME.runtimeCommand,
            args: registeredArgs,
            env: {},
          },
        },
      }),
      { mode: 0o600 },
    );
    await writeFile(
      receiptPath,
      `${JSON.stringify({
        format: "memory-cortex/client-registration",
        version: 3,
        installId: "install-test",
        codex: [legacyName],
        claude: [legacyName],
        hookSpaceKey: "space-1",
        runtimeCommand: TEST_RUNTIME.runtimeCommand,
        runtimeScript: TEST_RUNTIME.runtimeScript,
      })}\n`,
      { mode: 0o600 },
    );
    const options = {
      installId: "install-test",
      clients: ["codex", "claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath,
      claudeMcpConfigPath,
      ...TEST_RUNTIME,
    };

    await registerClients(options);

    expect([...runner.codex.keys()]).toEqual([upgradedName]);
    expect([...runner.claude.keys()]).toEqual([upgradedName]);
    const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as {
      version: number;
      codex: string[];
      claude: string[];
    };
    expect(receipt).toMatchObject({
      version: 3,
      codex: [upgradedName],
      claude: [upgradedName],
    });
  });

  it("relinquishes a foreign legacy alias and never removes it during repair or uninstall", async () => {
    const directory = await root();
    const receiptPath = join(directory, "clients.json");
    const runner = new ClientRunner();
    const legacyName = "memory-cortex-space-1";
    const foreignArgs = [
      TEST_RUNTIME.runtimeScript,
      "mcp-proxy",
      "--install-id",
      "first-install",
      "--space",
      "space-1",
    ];
    runner.codex.set(legacyName, foreignArgs);
    await writeFile(
      receiptPath,
      `${JSON.stringify({
        format: "memory-cortex/client-registration",
        version: 3,
        installId: "second-install",
        codex: [legacyName],
        claude: [],
        hookSpaceKey: "space-1",
        runtimeCommand: TEST_RUNTIME.runtimeCommand,
        runtimeScript: TEST_RUNTIME.runtimeScript,
      })}\n`,
      { mode: 0o600 },
    );
    const options = {
      installId: "second-install",
      clients: ["codex"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath,
      ...TEST_RUNTIME,
    };

    await registerClients(options);
    expect(runner.codex.get(legacyName)).toEqual(foreignArgs);
    expect(runner.codex.has("memory-cortex-second-install-space-1")).toBe(true);
    expect(
      runner.requests.filter(
        ({ args }) => args[1] === "remove" && args[2] === legacyName,
      ),
    ).toHaveLength(0);

    await unregisterClients(options);
    expect(runner.codex.get(legacyName)).toEqual(foreignArgs);
    expect(runner.codex.has("memory-cortex-second-install-space-1")).toBe(
      false,
    );
  });

  it("keeps same-key installations independently addressable and uninstallable", async () => {
    const directory = await root();
    const runner = new ClientRunner();
    const shared = {
      clients: ["codex"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      ...TEST_RUNTIME,
    };
    const first = {
      ...shared,
      installId: "first-install",
      receiptPath: join(directory, "first.clients.json"),
    };
    const second = {
      ...shared,
      installId: "second-install",
      receiptPath: join(directory, "second.clients.json"),
    };

    await registerClients(first);
    await registerClients(second);
    expect([...runner.codex.keys()].sort()).toEqual([
      "memory-cortex-first-install-space-1",
      "memory-cortex-second-install-space-1",
    ]);

    await unregisterClients(second);
    expect([...runner.codex.keys()]).toEqual([
      "memory-cortex-first-install-space-1",
    ]);
    await expect(
      verifyClientRegistrations({
        ...first,
        spaces: [{ key: "space-1" }],
      }),
    ).resolves.toBe(true);
  });

  it("keeps the shared Claude instruction block until the last valid installation is removed", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const instructionPath = join(directory, "CLAUDE.md");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const shared = {
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      claudeMcpConfigPath,
      claudeSettingsPath,
      instructionPath,
      ...TEST_RUNTIME,
    };
    const first = {
      ...shared,
      installId: "first-install",
      receiptPath: join(directory, "first-install.clients.json"),
    };
    const second = {
      ...shared,
      installId: "second-install",
      receiptPath: join(directory, "second-install.clients.json"),
    };

    await registerClients(first);
    await registerClients(second);
    await unregisterClients(second);

    expect(await readFile(instructionPath, "utf8")).toContain(
      "memory-cortex:instructions:v1:start",
    );
    await expect(
      verifyClientRegistrations({
        ...first,
        spaces: [{ key: "space-1" }],
      }),
    ).resolves.toBe(true);

    await unregisterClients(first);
    expect(await readFile(instructionPath, "utf8")).toBe("");
  });

  it("forces routing when a peer installation still has exact legacy hooks", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const shared = {
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      claudeMcpConfigPath,
      claudeSettingsPath,
      ...TEST_RUNTIME,
    };
    const first = {
      ...shared,
      installId: "first-install",
      receiptPath: join(directory, "first-install.clients.json"),
    };
    await registerClients(first);
    const settings = JSON.parse(await readFile(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    for (const event of HOOK_EVENTS) {
      settings.hooks[event] = [
        {
          hooks: [
            legacyHook(TEST_RUNTIME.runtimeCommand, event, "first-install"),
          ],
        },
      ];
    }
    await writeFile(claudeSettingsPath, JSON.stringify(settings), {
      mode: 0o600,
    });

    await registerClients({
      ...shared,
      installId: "second-install",
      receiptPath: join(directory, "second-install.clients.json"),
    });

    expect((await stat(join(directory, "routing-required"))).mode & 0o777).toBe(
      0o600,
    );
  });

  it("does not accept a stale foreign receipt as shared Claude instruction ownership", async () => {
    const directory = await root();
    const claudeMcpConfigPath = join(directory, ".claude.json");
    const claudeSettingsPath = join(directory, "settings.json");
    const instructionPath = join(directory, "CLAUDE.md");
    const runner = new ClientRunner(claudeMcpConfigPath);
    const own = {
      installId: "owned-install",
      clients: ["claude-code"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath: join(directory, "owned-install.clients.json"),
      claudeMcpConfigPath,
      claudeSettingsPath,
      instructionPath,
      ...TEST_RUNTIME,
    };
    await registerClients(own);
    await writeFile(
      join(directory, "foreign-install.clients.json"),
      `${JSON.stringify({
        format: "memory-cortex/client-registration",
        version: 3,
        installId: "foreign-install",
        codex: [],
        claude: ["memory-cortex-foreign-install-space-1"],
        hookSpaceKey: "space-1",
        runtimeCommand: TEST_RUNTIME.runtimeCommand,
        runtimeScript: TEST_RUNTIME.runtimeScript,
      })}\n`,
      { mode: 0o600 },
    );

    await unregisterClients(own);
    expect(await readFile(instructionPath, "utf8")).toBe("");
  });

  it("repairs a partial registration using structural Codex ownership", async () => {
    const directory = await root();
    const runner = new ClientRunner();
    runner.codex.set("memory-cortex-install-test-space-1", [
      TEST_RUNTIME.runtimeScript,
      "mcp-proxy",
      "--install-id",
      "install-test",
      "--space",
      "space-1",
    ]);
    await registerClients({
      installId: "install-test",
      clients: ["codex"],
      spaces: [{ key: "space-1", displayName: "Primary" }],
      runner,
      receiptPath: join(directory, "clients.json"),
      ...TEST_RUNTIME,
    });
    expect(
      runner.requests.filter(({ args }) => args[1] === "add"),
    ).toHaveLength(0);
    runner.codex.delete("memory-cortex-install-test-space-1");
    await registerClients({
      installId: "install-test",
      clients: ["codex"],
      spaces: [{ key: "space-1", displayName: "Primary" }],
      runner,
      receiptPath: join(directory, "clients.json"),
      ...TEST_RUNTIME,
    });
    expect(runner.codex.has("memory-cortex-install-test-space-1")).toBe(true);
  });

  it("refuses to uninstall a structurally replaced MCP entry", async () => {
    const directory = await root();
    const runner = new ClientRunner();
    const options = {
      installId: "install-test",
      clients: ["codex"] as const,
      spaces: [{ key: "space-1", displayName: "Primary" }] as const,
      runner,
      receiptPath: join(directory, "clients.json"),
      ...TEST_RUNTIME,
    };
    await registerClients(options);
    runner.codex.set("memory-cortex-install-test-space-1", ["foreign-script"]);
    await expect(unregisterClients(options)).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    expect(runner.codex.get("memory-cortex-install-test-space-1")).toEqual([
      "foreign-script",
    ]);
  });
});

describe("durable runtime ownership", () => {
  it("copies an npx-style bundle to a stable path, repairs drift, and removes only owned files", async () => {
    const directory = await root();
    const source = join(directory, "evictable-npx", "dist");
    await mkdir(join(source, "assets"), { recursive: true, mode: 0o700 });
    await writeFile(join(source, "bin.js"), "#!/usr/bin/env node\n", {
      mode: 0o755,
    });
    for (const asset of [
      "0001_cloud_runtime.sql",
      "core.bundle.mjs",
      "edge.bundle.mjs",
    ])
      await writeFile(join(source, "assets", asset), `asset:${asset}\n`, {
        mode: 0o600,
      });
    const runtime = new DurableRuntimeInstaller({
      installId: "durable-test",
      stateDirectory: join(directory, "state"),
      sourceScript: join(source, "bin.js"),
      executablePath: "/usr/bin/node",
    });
    const launch = await runtime.install();
    expect(launch.command).toBe("/usr/bin/node");
    expect(launch.argsPrefix[0]).not.toContain("evictable-npx");
    expect(await runtime.verify()).toBe(true);
    await rm(source, { recursive: true });
    expect(await readFile(launch.argsPrefix[0], "utf8")).toContain("node");

    await writeFile(launch.argsPrefix[0], "drift\n", { mode: 0o700 });
    expect(await runtime.verify()).toBe(false);
    await expect(runtime.install()).rejects.toMatchObject({
      code: "client-config-invalid",
    });

    await mkdir(join(directory, "evictable-npx", "dist", "assets"), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      join(directory, "evictable-npx", "dist", "bin.js"),
      "#!/usr/bin/env node\n",
      { mode: 0o755 },
    );
    for (const asset of [
      "0001_cloud_runtime.sql",
      "core.bundle.mjs",
      "edge.bundle.mjs",
    ])
      await writeFile(
        join(directory, "evictable-npx", "dist", "assets", asset),
        `asset:${asset}\n`,
        { mode: 0o600 },
      );
    await runtime.repair();
    expect(await runtime.verify()).toBe(true);

    const runtimeDirectory = join(
      directory,
      "state",
      "runtime",
      "durable-test",
    );
    await writeFile(join(runtimeDirectory, "foreign.txt"), "preserve\n", {
      mode: 0o600,
    });
    await expect(runtime.uninstall()).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    expect(await readFile(join(runtimeDirectory, "foreign.txt"), "utf8")).toBe(
      "preserve\n",
    );
    await rm(join(runtimeDirectory, "foreign.txt"));
    await runtime.uninstall();
    await expect(stat(runtimeDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("noninteractive config", () => {
  it("accepts exact cloud fields and rejects embedded credentials", () => {
    const config = fixtureConfig();
    expect(parseCliInstallConfig(config)).toMatchObject({
      installId: "install-test",
    });
    expect(() =>
      parseCliInstallConfig({
        ...config,
        apiToken: "credential-canary-never-config",
      }),
    ).toThrowError(expect.objectContaining({ code: "input-invalid" }));
    expect(() =>
      parseCliInstallConfig({
        ...config,
        cloud: {
          ...config.cloud,
          endpoint: ["https://", "user", ":", "pass", "@example.com/mcp"].join(
            "",
          ),
        },
      }),
    ).toThrowError(expect.objectContaining({ code: "input-invalid" }));
  });

  it("requires connector declarations and instances to be both empty or matching", () => {
    const config = fixtureConfig();
    expect(() =>
      parseCliInstallConfig({ ...config, connectors: ["gmail"] }),
    ).toThrowError(expect.objectContaining({ code: "input-invalid" }));
    expect(() =>
      parseCliInstallConfig({
        ...config,
        connectorConfigs: [
          {
            connectorInstanceId: "gmail-1",
            kind: "gmail",
            source: "gmail",
            spaceKey: "space-1",
            clientId: "public-client",
            userId: "me",
            labelId: "INBOX",
          },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: "input-invalid" }));
  });
});

async function runShell(
  command: string,
  environment: Readonly<Record<string, string>>,
  input = "",
): Promise<{
  readonly exitCode: number | null;
  readonly elapsedMilliseconds: number;
}> {
  const started = performance.now();
  const child = spawn("/bin/sh", ["-c", command], {
    env: { ...process.env, ...environment },
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.end(input);
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("spawned hook exceeded five seconds"));
    }, 5_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolve(code);
    });
  });
  if (exitCode !== 0) throw new Error(`spawned hook failed: ${stderr}`);
  return {
    exitCode,
    elapsedMilliseconds: performance.now() - started,
  };
}

function fixtureConfig() {
  return {
    format: "memory-cortex/cli-config",
    version: 1,
    installId: "install-test",
    profile: "cloud-native",
    spaceDisplayNames: ["Primary"],
    connectors: [],
    clients: ["generic-mcp"],
    cloud: {
      accountId: "a".repeat(32),
      accessDomain: "memory.example.com",
      accessIssuer: "https://team.cloudflareaccess.com/",
      embeddingModel: "@cf/baai/bge-m3",
      endpoint: "https://memory.example.com/mcp",
      extractionModel: "@cf/meta/llama-3.2-3b-instruct",
      resourcePrefix: "memory-cortex",
      vectorDimensions: 1024,
    },
  } as const;
}

function encoded(exitCode: number, value: unknown): ChildProcessResult {
  return { exitCode, stdout: new TextEncoder().encode(JSON.stringify(value)) };
}
