import { createServer } from "node:http";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createSpaceContext,
  SourceConnectorError,
  type SourceConnector,
  type SourcePage,
} from "@memory-cortex/contracts";

import {
  cliError,
  boundSchedulerDiagnostics,
  connectorSecretKey,
  ConnectorScheduler,
  createOAuthManager,
  discoverCodexExecutable,
  imapCredentialKey,
  NodeConnectorAuthorization,
  NodeConnectorAuthStateStore,
  NodeConnectorCursorStore,
  NodeOAuthCoordinator,
  NodeOAuthCredentialVersionGenerator,
  NodeOAuthLoopback,
  oauthProvider,
  OsScopedSecretStore,
  removeConnectorInstallationState,
  runConnectorSync,
  runInitWizard,
  type BrowserPort,
  type ChildProcessRequest,
  type ChildProcessResult,
  type ChildProcessRunner,
  type CliInstallConfig,
  type InstalledRuntimeConfig,
  type OAuthLoopbackPort,
  type OAuthLoopbackSession,
  type PersistentCredentialPort,
  type SecretInput,
  type WizardPrompt,
} from "../src/index.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

class MemoryCredentials implements PersistentCredentialPort {
  readonly values = new Map<string, Uint8Array>();
  failDeleteOnce: string | undefined;
  failPutAfterWriteOnce: string | undefined;
  failGetOnce: string | undefined;
  failGet: string | undefined;
  async put(key: string, value: Uint8Array): Promise<void> {
    this.values.set(key, Uint8Array.from(value));
    if (this.failPutAfterWriteOnce === key) {
      this.failPutAfterWriteOnce = undefined;
      throw cliError("credential-unavailable");
    }
  }
  async get(key: string): Promise<Uint8Array> {
    const value = await this.getOptional(key);
    if (value === null) throw cliError("credential-unavailable");
    return value;
  }
  async getOptional(key: string): Promise<Uint8Array | null> {
    if (this.failGet === key) {
      throw cliError("credential-unavailable", true);
    }
    if (this.failGetOnce === key) {
      this.failGetOnce = undefined;
      throw cliError("credential-unavailable", true);
    }
    const value = this.values.get(key);
    return value === undefined ? null : Uint8Array.from(value);
  }
  async delete(key: string): Promise<void> {
    if (this.failDeleteOnce === key) {
      this.failDeleteOnce = undefined;
      throw cliError("credential-unavailable");
    }
    this.values.delete(key);
  }
}

class Runner implements ChildProcessRunner {
  readonly requests: ChildProcessRequest[] = [];
  systemdResult = "success";
  systemdExitStatus = 0;
  timerEnabled = true;
  timerActive = true;
  launchdExitStatus = 0;
  launchdFresh = false;
  oversizedStatus = false;
  codexAuthenticated = true;
  async run(request: ChildProcessRequest): Promise<ChildProcessResult> {
    this.requests.push(request);
    if (this.oversizedStatus)
      return {
        exitCode: 0,
        stdout: new TextEncoder().encode("x".repeat(16 * 1_024 + 1)),
      };
    if (
      request.command.endsWith("/codex") &&
      request.args[0] === "login" &&
      request.args[1] === "status"
    )
      return encodedText(
        this.codexAuthenticated ? 0 : 1,
        this.codexAuthenticated ? "Logged in\n" : "Not logged in\n",
      );
    if (request.command === "launchctl" && request.args[0] === "print")
      return encodedText(
        0,
        this.launchdFresh
          ? `gui/501/synthetic = {
\tstate = running
\tresource coalition = {
\t\tstate = active
\t}
}
`
          : `gui/501/synthetic = {
\tstate = not running
\tlast exit code = ${this.launchdExitStatus}
\tresource coalition = {
\t\tstate = active
\t}
\tjetsam coalition = {
\t\tstate = active
\t}
}
`,
      );
    if (request.command === "systemctl" && request.args[1] === "is-enabled")
      return encodedText(
        this.timerEnabled ? 0 : 1,
        this.timerEnabled ? "enabled\n" : "disabled\n",
      );
    if (request.command === "systemctl" && request.args[1] === "is-active")
      return encodedText(
        this.timerActive ? 0 : 3,
        this.timerActive ? "active\n" : "inactive\n",
      );
    if (request.command === "systemctl" && request.args[1] === "show")
      return encodedText(
        0,
        `Result=${this.systemdResult}\nExecMainStatus=${this.systemdExitStatus}\n`,
      );
    return { exitCode: 0, stdout: new Uint8Array() };
  }
}

function encodedText(exitCode: number, value: string): ChildProcessResult {
  return { exitCode, stdout: new TextEncoder().encode(value) };
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-connectors-"));
  roots.push(root);
  await chmod(root, 0o700);
  return root;
}

function rawConnectorAuthState() {
  const accessRef = {
    connectorInstanceId: "gmail-1",
    provider: "gmail",
    credentialVersion: 7,
    name: "oauth-access-token",
  };
  const refreshRef = { ...accessRef, name: "oauth-refresh-token" };
  const pendingId = "oauth-pending:fixture";
  const verifierRef = {
    connectorInstanceId: "gmail-1",
    provider: "gmail",
    credentialVersion: 8,
    name: `oauth-pkce-verifier:${pendingId}`,
  };
  const credential = {
    connectorInstanceId: "gmail-1",
    provider: "gmail",
    revision: 1,
    credentialVersion: 7,
    accessRef,
    refreshRef,
    expiresAt: "2036-07-12T12:00:00.000Z",
    status: "ready",
  };
  const pending = {
    pendingId,
    connectorInstanceId: "gmail-1",
    provider: "gmail",
    stateHash: "a".repeat(64),
    verifierRef,
    redirectUri: "http://127.0.0.1:53682/oauth/callback",
    issuedAt: "2026-07-12T12:00:00.000Z",
    expiresAt: "2036-07-12T12:10:00.000Z",
  };
  return {
    refs: { accessRef, refreshRef, verifierRef },
    state: {
      format: "memory-cortex/connector-auth-state",
      version: 2,
      revision: 2,
      credentials: { "gmail-1": credential } as Record<
        string,
        typeof credential
      >,
      pending: { [pendingId]: pending } as Record<string, typeof pending>,
      ownedSecretRefs: [accessRef, refreshRef, verifierRef],
    },
  };
}

async function fakeCodex(root: string, directory: string): Promise<string> {
  const executable = join(root, directory, "codex");
  await mkdir(dirname(executable), { recursive: true, mode: 0o700 });
  await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await chmod(executable, 0o700);
  return executable;
}

describe("connector initialization and scheduling", () => {
  it("resumes the wizard after cancellation without persisting secrets", async () => {
    const root = await temporaryRoot();
    const first = new QueuePrompt(["install-resume"], 1);
    await expect(
      runInitWizard({ stateDirectory: root, prompt: first }),
    ).rejects.toMatchObject({ code: "input-cancelled" });

    const second = new QueuePrompt([
      "exact-only",
      "Personal,Work",
      "codex,generic-mcp",
      "none",
      "a".repeat(32),
      "access.example.test",
      "https://team.cloudflareaccess.com/",
      "https://access.example.test/mcp",
      "memory-test",
      "no",
    ]);
    const result = await runInitWizard({
      stateDirectory: root,
      prompt: second,
    });

    expect(second.labels[0]).toContain("Profile");
    expect(result.apply).toBe(false);
    expect(result.config.installId).toBe("install-resume");
    expect(result.config.spaceDisplayNames).toEqual(["Personal", "Work"]);
    const serialized = await readFile(result.configPath, "utf8");
    expect(serialized).not.toMatch(/password|secret|token|credential/i);
  });

  it("installs, detects drift, repairs, and uninstalls a 15-minute user timer", async () => {
    const root = await temporaryRoot();
    const home = join(root, "home");
    const state = join(root, "state");
    const runner = new Runner();
    const ephemeralCodex = await fakeCodex(
      root,
      ".npm/_npx/temporary/node_modules/.bin",
    );
    const stableCodex = await fakeCodex(root, "stable-tools/bin");
    const codexCommand = discoverCodexExecutable(
      `${dirname(ephemeralCodex)}:${dirname(stableCodex)}:${join(root, "unrelated")}`,
    );
    expect(codexCommand).toBe(stableCodex);
    const scheduler = new ConnectorScheduler({
      installId: "schedule-test",
      platform: "linux",
      homeDirectory: home,
      stateDirectory: state,
      command: "/usr/bin/node",
      args: [
        "/opt/memory-cortex/bin.js",
        "connector",
        "sync",
        "--install-id",
        "schedule-test",
      ],
      runner,
      codexCommand,
      codexRequired: true,
    });

    await scheduler.install();
    await expect(scheduler.verify()).resolves.toBe(true);
    runner.timerActive = false;
    await expect(scheduler.verify()).resolves.toBe(false);
    runner.timerActive = true;
    runner.systemdExitStatus = 1;
    await expect(scheduler.verify()).resolves.toBe(false);
    runner.systemdExitStatus = 0;
    runner.systemdResult = "exit-code";
    await expect(scheduler.verify()).resolves.toBe(false);
    runner.systemdResult = "success";
    const serviceRequest = runner.requests.find(
      ({ args }) => args[1] === "enable",
    );
    expect(serviceRequest?.args).toContain("--now");
    expect(
      runner.requests.some(
        ({ command, args }) =>
          command === "systemctl" &&
          args[1] === "start" &&
          args[2]?.endsWith(".service") === true,
      ),
    ).toBe(true);
    const files = await findSchedulerFiles(home);
    expect(await readFile(files.timer, "utf8")).toContain(
      "OnUnitActiveSec=15min",
    );
    const service = await readFile(files.service, "utf8");
    expect(service).toContain("diagnostics");
    expect(service).toContain(
      `Environment="PATH=/usr/bin:${dirname(stableCodex)}:/usr/local/bin:/usr/local/sbin:/usr/sbin:/bin:/sbin"`,
    );
    expect(service).not.toContain(dirname(ephemeralCodex));
    expect(service).not.toContain(join(root, "unrelated"));
    expect(service).not.toContain("/dev/null");
    expect(
      runner.requests.some(
        ({ command, args }) =>
          command === stableCodex &&
          args[0] === "login" &&
          args[1] === "status",
      ),
    ).toBe(true);
    runner.codexAuthenticated = false;
    await expect(scheduler.verify()).resolves.toBe(false);
    runner.codexAuthenticated = true;
    const log = join(state, "diagnostics", "schedule-test.connector.log");
    await writeFile(log, "x".repeat(64 * 1_024 + 1), { mode: 0o600 });
    await boundSchedulerDiagnostics(state, "schedule-test");
    expect((await stat(log)).size).toBeLessThanOrEqual(64 * 1_024);
    await writeFile(files.service, "tampered\n", { mode: 0o600 });
    await expect(scheduler.verify()).resolves.toBe(false);
    await expect(scheduler.repair()).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    await rm(files.service);
    await scheduler.repair();
    await expect(scheduler.verify()).resolves.toBe(true);
    await scheduler.uninstall();
    await expect(readFile(files.service, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("renders a structural launchd schedule without a shell command", async () => {
    const root = await temporaryRoot();
    const runner = new Runner();
    const stableCodex = await fakeCodex(root, "stable-codex/bin");
    const scheduler = new ConnectorScheduler({
      installId: "launchd-test",
      platform: "darwin",
      homeDirectory: join(root, "home"),
      stateDirectory: join(root, "state"),
      command: "/usr/local/bin/node",
      args: [
        "/usr/local/lib/memory-cortex/bin.js",
        "connector",
        "sync",
        "--install-id",
        "launchd-test",
      ],
      runner,
      uid: 501,
      codexCommand: stableCodex,
      codexRequired: true,
    });
    await scheduler.install();
    const bootstrap = runner.requests.find(
      ({ command, args }) => command === "launchctl" && args[0] === "bootstrap",
    );
    expect(bootstrap?.args[1]).toBe("gui/501");
    const plist = await readFile(bootstrap?.args[2] ?? "", "utf8");
    expect(plist).toContain("<integer>900</integer>");
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).toContain("<string>connector</string>");
    expect(plist).toContain("<key>EnvironmentVariables</key>");
    expect(plist).toContain(
      `<string>/usr/local/bin:${dirname(stableCodex)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>`,
    );
    expect(plist).not.toMatch(/sh -c|bash -c/);
    await expect(scheduler.verify()).resolves.toBe(true);
    runner.launchdFresh = true;
    await expect(scheduler.verify()).resolves.toBe(true);
    runner.launchdFresh = false;
    runner.launchdExitStatus = 1;
    await expect(scheduler.verify()).resolves.toBe(false);
    runner.launchdExitStatus = 0;
    runner.oversizedStatus = true;
    await expect(scheduler.verify()).resolves.toBe(false);
    runner.oversizedStatus = false;
    await scheduler.uninstall();
  });

  it("does not let repair overwrite foreign scheduler units without an ownership receipt", async () => {
    const root = await temporaryRoot();
    const home = join(root, "home");
    const runner = new Runner();
    const scheduler = new ConnectorScheduler({
      installId: "foreign-schedule",
      platform: "linux",
      homeDirectory: home,
      stateDirectory: join(root, "state"),
      command: "/usr/bin/node",
      args: ["/opt/memory-cortex/bin.js", "maintenance", "run"],
      runner,
    });
    await scheduler.install();
    const files = await findSchedulerFiles(home);
    await scheduler.uninstall();

    for (const path of [files.service, files.timer]) {
      await writeFile(path, "foreign scheduler unit\n", { mode: 0o600 });
      const requestCount = runner.requests.length;
      await expect(scheduler.repair()).rejects.toMatchObject({
        code: "client-config-conflict",
      });
      expect(await readFile(path, "utf8")).toBe("foreign scheduler unit\n");
      expect(runner.requests).toHaveLength(requestCount);
      await rm(path);
    }
  });

  it("does not let repair overwrite a unit that drifted after its ownership receipt", async () => {
    const root = await temporaryRoot();
    const home = join(root, "home");
    const runner = new Runner();
    const scheduler = new ConnectorScheduler({
      installId: "tampered-schedule",
      platform: "linux",
      homeDirectory: home,
      stateDirectory: join(root, "state"),
      command: "/usr/bin/node",
      args: ["/opt/memory-cortex/bin.js", "maintenance", "run"],
      runner,
    });
    await scheduler.install();
    const files = await findSchedulerFiles(home);
    await writeFile(files.service, "foreign scheduler unit\n", { mode: 0o600 });
    const requestCount = runner.requests.length;

    await expect(scheduler.repair()).rejects.toMatchObject({
      code: "client-config-conflict",
    });
    expect(await readFile(files.service, "utf8")).toBe(
      "foreign scheduler unit\n",
    );
    expect(runner.requests).toHaveLength(requestCount);
  });

  it("migrates an owned scheduler receipt when the pinned executable path changes", async () => {
    const root = await temporaryRoot();
    const home = join(root, "home");
    const state = join(root, "state");
    const runner = new Runner();
    const base = {
      installId: "schedule-migration",
      platform: "linux" as const,
      homeDirectory: home,
      stateDirectory: state,
      command: "/usr/bin/node",
      args: ["/opt/memory-cortex/bin.js", "maintenance", "run"],
      runner,
    };
    const original = new ConnectorScheduler(base);
    await original.install();
    const files = await findSchedulerFiles(home);
    const before = await readFile(files.service, "utf8");

    const codexCommand = await fakeCodex(root, "durable-codex/bin");
    const upgraded = new ConnectorScheduler({
      ...base,
      codexCommand,
      codexRequired: true,
    });
    await upgraded.repair();
    const after = await readFile(files.service, "utf8");
    expect(after).not.toBe(before);
    expect(after).toContain(dirname(codexCommand));
    await expect(upgraded.verify()).resolves.toBe(true);
    await upgraded.uninstall();
  });

  it("verifies against the recorded Codex decision, not the ambient PATH", async () => {
    const root = await temporaryRoot();
    const home = join(root, "home");
    const state = join(root, "state");
    const runner = new Runner();
    const codexA = await fakeCodex(root, "codex-a/bin");
    const codexB = await fakeCodex(root, "codex-b/bin");
    const base = {
      installId: "schedule-path-independent",
      platform: "linux" as const,
      homeDirectory: home,
      stateDirectory: state,
      command: "/usr/bin/node",
      args: ["/opt/memory-cortex/bin.js", "maintenance", "run"],
      runner,
      codexRequired: true,
    };
    const installed = new ConnectorScheduler({ ...base, codexCommand: codexA });
    await installed.install();
    await expect(installed.verify()).resolves.toBe(true);

    // A second invocation whose shell PATH resolved a different `codex` must
    // still verify: the deployed state is asserted against the receipt.
    const otherShell = new ConnectorScheduler({
      ...base,
      codexCommand: codexB,
    });
    await expect(otherShell.verify()).resolves.toBe(true);

    const receipt = JSON.parse(
      await readFile(join(state, `${base.installId}.scheduler.json`), "utf8"),
    ) as { readonly codexCommand: string };
    expect(receipt.codexCommand).toBe(codexA);
    await installed.uninstall();
  });

  it("upgrades a legacy scheduler receipt with one repair instead of crashing", async () => {
    const root = await temporaryRoot();
    const home = join(root, "home");
    const state = join(root, "state");
    const runner = new Runner();
    const codexCommand = await fakeCodex(root, "legacy-codex/bin");
    const scheduler = new ConnectorScheduler({
      installId: "schedule-legacy-receipt",
      platform: "linux",
      homeDirectory: home,
      stateDirectory: state,
      command: "/usr/bin/node",
      args: ["/opt/memory-cortex/bin.js", "maintenance", "run"],
      runner,
      codexCommand,
      codexRequired: true,
    });
    await scheduler.install();
    const receiptPath = join(state, "schedule-legacy-receipt.scheduler.json");
    const stored = JSON.parse(await readFile(receiptPath, "utf8")) as Record<
      string,
      unknown
    >;
    delete stored["codexCommand"];
    await writeFile(receiptPath, `${JSON.stringify(stored, null, 2)}\n`, {
      mode: 0o600,
    });

    await expect(scheduler.verify()).resolves.toBe(false);
    await scheduler.repair();
    await expect(scheduler.verify()).resolves.toBe(true);
    expect(
      (
        JSON.parse(await readFile(receiptPath, "utf8")) as Record<
          string,
          unknown
        >
      )["codexCommand"],
    ).toBe(codexCommand);
    await scheduler.uninstall();
  });

  it("fails a vanished recorded Codex as unhealthy rather than as drift", async () => {
    const root = await temporaryRoot();
    const home = join(root, "home");
    const state = join(root, "state");
    const runner = new Runner();
    const codexCommand = await fakeCodex(root, "vanishing-codex/bin");
    const scheduler = new ConnectorScheduler({
      installId: "schedule-missing-codex",
      platform: "linux",
      homeDirectory: home,
      stateDirectory: state,
      command: "/usr/bin/node",
      args: ["/opt/memory-cortex/bin.js", "maintenance", "run"],
      runner,
      codexCommand,
      codexRequired: true,
    });
    await scheduler.install();
    await expect(scheduler.verify()).resolves.toBe(true);

    await rm(codexCommand);
    const before = runner.requests.length;
    await expect(scheduler.verify()).resolves.toBe(false);
    // Drift short-circuits before the unit health probes; reaching them proves
    // the failure came from the Codex health check instead.
    expect(
      runner.requests
        .slice(before)
        .some((request) => request.command === "systemctl"),
    ).toBe(true);
  });

  it("rejects ephemeral or relative Codex PATH entries", async () => {
    const root = await temporaryRoot();
    const ephemeralCodex = await fakeCodex(
      root,
      "npx-temporary/node_modules/.bin",
    );
    expect(discoverCodexExecutable(dirname(ephemeralCodex))).toBeNull();
    expect(discoverCodexExecutable("relative/bin")).toBeNull();
  });
});

describe("connector authorization", () => {
  it("uses a process-independent cryptographic credential version space", () => {
    const calls: Array<readonly [number, number]> = [];
    const values = [17, 42];
    const generator = new NodeOAuthCredentialVersionGenerator(
      (minimum, maximum) => {
        calls.push([minimum, maximum]);
        return values.shift() ?? 99;
      },
    );

    expect(generator.generate()).toBe(17);
    expect(generator.generate()).toBe(42);
    expect(calls).toEqual([
      [1, 2 ** 48],
      [1, 2 ** 48],
    ]);
  });

  it("persists an OAuth reauthorization transition monotonically", async () => {
    const root = await temporaryRoot();
    const store = new NodeConnectorAuthStateStore(join(root, "auth.json"));
    const accessRef = {
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      credentialVersion: 1,
      name: "oauth-access-token",
    } as const;
    const refreshRef = {
      ...accessRef,
      name: "oauth-refresh-token",
    } as const;
    await expect(
      store.compareAndSwap("gmail-1", null, {
        connectorInstanceId: "gmail-1",
        provider: "gmail",
        revision: 1,
        credentialVersion: 1,
        accessRef,
        refreshRef,
        expiresAt: "2026-07-13T12:00:00.000Z",
        status: "ready",
      }),
    ).resolves.toBe(true);

    await expect(store.markReauthRequired("gmail-1")).resolves.toBe(true);
    await expect(store.markReauthRequired("gmail-1")).resolves.toBe(false);
    await expect(store.load("gmail-1")).resolves.toMatchObject({
      revision: 2,
      status: "reauth-required",
      accessRef,
      refreshRef,
    });
  });

  it("keeps PKCE state one-shot and leaves a mismatch unconsumed", async () => {
    const root = await temporaryRoot();
    const store = new NodeConnectorAuthStateStore(join(root, "auth.json"));
    const pending = {
      pendingId: "oauth-pending:test",
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      stateHash: "a".repeat(64),
      verifierRef: {
        connectorInstanceId: "gmail-1",
        provider: "gmail",
        credentialVersion: 1,
        name: "oauth-pkce-verifier:oauth-pending:test",
      },
      redirectUri: "http://127.0.0.1:53682/oauth/callback",
      issuedAt: "2026-07-12T12:00:00.000Z",
      expiresAt: "2026-07-12T12:10:00.000Z",
    } as const;
    await expect(store.create(pending)).resolves.toBe(true);
    await expect(
      store.consume(pending.pendingId, "b".repeat(64)),
    ).resolves.toBeNull();
    await expect(
      store.consume(pending.pendingId, pending.stateHash),
    ).resolves.toEqual(pending);
    await expect(
      store.consume(pending.pendingId, pending.stateHash),
    ).resolves.toBeNull();
  });

  it("rejects incoherent live OAuth secret pointers in v2 state", async () => {
    type RawState = ReturnType<typeof rawConnectorAuthState>["state"];
    const corruptions: ReadonlyArray<
      readonly [string, (state: RawState) => void]
    > = [
      [
        "credential connector",
        (state) => {
          state.credentials["gmail-1"]!.accessRef.connectorInstanceId =
            "gmail-2";
        },
      ],
      [
        "credential provider",
        (state) => {
          state.credentials["gmail-1"]!.accessRef.provider = "graph";
        },
      ],
      [
        "credential version",
        (state) => {
          state.credentials["gmail-1"]!.accessRef.credentialVersion = 9;
        },
      ],
      [
        "credential name",
        (state) => {
          state.credentials["gmail-1"]!.accessRef.name = "access-token";
        },
      ],
      [
        "pending connector",
        (state) => {
          state.pending[
            "oauth-pending:fixture"
          ]!.verifierRef.connectorInstanceId = "gmail-2";
        },
      ],
      [
        "pending provider",
        (state) => {
          state.pending["oauth-pending:fixture"]!.verifierRef.provider =
            "graph";
        },
      ],
      [
        "pending name",
        (state) => {
          state.pending["oauth-pending:fixture"]!.verifierRef.name =
            "oauth-pkce-verifier:another-pending";
        },
      ],
      [
        "pending record key",
        (state) => {
          state.pending["another-pending"] =
            state.pending["oauth-pending:fixture"]!;
          delete state.pending["oauth-pending:fixture"];
        },
      ],
    ];

    for (const [label, corrupt] of corruptions) {
      const root = await temporaryRoot();
      const fixture = structuredClone(rawConnectorAuthState());
      corrupt(fixture.state);
      const credential = fixture.state.credentials["gmail-1"]!;
      const pending = Object.values(fixture.state.pending)[0]!;
      fixture.state.ownedSecretRefs = [
        credential.accessRef,
        credential.refreshRef,
        pending.verifierRef,
      ];
      const path = join(root, `${label.replaceAll(" ", "-")}.json`);
      await writeFile(path, `${JSON.stringify(fixture.state)}\n`, {
        mode: 0o600,
      });

      await expect(
        new NodeConnectorAuthStateStore(path).ownedSecretRefs(),
        label,
      ).rejects.toMatchObject({ code: "state-invalid" });
    }
  });

  it("bounds loopback callbacks and makes a completed callback one-shot", async () => {
    const port = await availablePort();
    const session = await new NodeOAuthLoopback(port).bind("gmail");
    const state = "s".repeat(43);
    session.setAuthorizationUrl(
      `https://accounts.example.test/authorize?state=${state}`,
    );
    const start = await fetch(session.startUrl, { redirect: "manual" });
    expect(start.status).toBe(302);
    expect(start.headers.get("location")).toBe(
      `https://accounts.example.test/authorize?state=${state}`,
    );
    const callback = await fetch(
      `${session.redirectUri}?code=authorization-code&state=${state}`,
    );
    expect(callback.status).toBe(200);
    await expect(session.wait(1_000)).resolves.toEqual({
      code: "authorization-code",
      state,
    });
    expect(
      (
        await fetch(
          `${session.redirectUri}?code=authorization-code&state=${state}`,
        )
      ).status,
    ).toBe(410);
    await session.close();
    const rebound = await new NodeOAuthLoopback(port).bind("gmail");
    await rebound.close();
  });

  it("accepts only provider-documented optional callback fields and consumes only code/state", async () => {
    const state = "s".repeat(43);
    const gmailPort = await availablePort();
    const gmail = await new NodeOAuthLoopback(gmailPort).bind("gmail");
    gmail.setAuthorizationUrl(
      `https://accounts.example.test/authorize?state=${state}`,
    );
    const gmailResult = fetch(
      `${gmail.redirectUri}?code=gmail-code&state=${state}&scope=${encodeURIComponent("openid email")}&authuser=0&hd=example.test&prompt=consent`,
    );
    expect((await gmailResult).status).toBe(200);
    await expect(gmail.wait(1_000)).resolves.toEqual({
      code: "gmail-code",
      state,
    });
    await gmail.close();

    const graphPort = await availablePort();
    const graph = await new NodeOAuthLoopback(graphPort).bind(
      "microsoft-graph",
    );
    graph.setAuthorizationUrl(
      `https://login.example.test/authorize?state=${state}`,
    );
    expect(
      (
        await fetch(
          `${graph.redirectUri}?code=graph-code&state=${state}&session_state=session-value`,
        )
      ).status,
    ).toBe(200);
    await expect(graph.wait(1_000)).resolves.toEqual({
      code: "graph-code",
      state,
    });
    await graph.close();
  });

  it("rejects duplicate, unknown, cross-provider, and unbounded callback fields", async () => {
    const state = "s".repeat(43);
    const port = await availablePort();
    const session = await new NodeOAuthLoopback(port).bind("microsoft-graph");
    session.setAuthorizationUrl(
      `https://login.example.test/authorize?state=${state}`,
    );
    for (const query of [
      `code=one&code=two&state=${state}`,
      `code=one&state=${state}&unknown=value`,
      `code=one&state=${state}&authuser=0`,
      `code=one&state=${state}&session_state=${"x".repeat(8_193)}`,
    ])
      expect((await fetch(`${session.redirectUri}?${query}`)).status).toBe(400);
    await session.close();
  });

  it("rejects a wrong callback state without consuming the loopback session", async () => {
    const state = "s".repeat(43);
    const port = await availablePort();
    const session = await new NodeOAuthLoopback(port).bind("gmail");
    session.setAuthorizationUrl(
      `https://accounts.example.test/authorize?state=${state}`,
    );

    expect(
      (
        await fetch(
          `${session.redirectUri}?code=poison&state=${"x".repeat(43)}`,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${session.redirectUri}?code=authorization-code&state=${state}`,
        )
      ).status,
    ).toBe(200);
    await expect(session.wait(1_000)).resolves.toEqual({
      code: "authorization-code",
      state,
    });
    await session.close();
  });

  it("fails a loopback bind race with a fixed code and bounds timeout", async () => {
    const port = await availablePort();
    const first = await new NodeOAuthLoopback(port).bind("gmail");
    await expect(
      new NodeOAuthLoopback(port).bind("gmail"),
    ).rejects.toMatchObject({
      code: "state-busy",
      retryable: true,
    });
    await expect(first.wait(1_000)).resolves.toBe("cancelled");
    await first.close();
  });

  it("stores OAuth values only behind secret references and rotates tokens", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const state = new NodeConnectorAuthStateStore(join(root, "auth.json"));
    const secrets = new OsScopedSecretStore("oauth-test", credentials, state);
    const loopback = new SyntheticLoopback();
    const browser: BrowserPort = { open: async () => undefined };
    let exchanges = 0;
    const tokenFetch: typeof globalThis.fetch = async (_input, init) => {
      const body = String(init?.body ?? "");
      exchanges += 1;
      return Response.json(
        body.includes("grant_type=authorization_code")
          ? {
              access_token: "access-value-one",
              refresh_token: "refresh-value-one",
              expires_in: 3_600,
            }
          : {
              access_token: "access-value-two",
              refresh_token: "refresh-value-two",
              expires_in: 3_600,
            },
      );
    };
    const coordinator = new NodeOAuthCoordinator(
      state,
      secrets,
      loopback,
      browser,
      tokenFetch,
    );
    await expect(
      coordinator.authorize({
        connectorInstanceId: "gmail-1",
        provider: "gmail",
        clientId: "public-client-id",
      }),
    ).resolves.toBe("ready");
    const manager = createOAuthManager({
      connectorInstanceId: "gmail-1",
      provider: oauthProvider("gmail"),
      clientId: "public-client-id",
      state,
      secrets,
      fetch: tokenFetch,
      refreshSkewMs: 24 * 60 * 60 * 1_000,
    });
    const access = await manager.accessToken();
    expect(new TextDecoder().decode(access)).toBe("access-value-two");
    access.fill(0);
    expect(exchanges).toBe(2);
    const authState = await readFile(join(root, "auth.json"), "utf8");
    expect(authState).not.toContain("access-value");
    expect(authState).not.toContain("refresh-value");
    expect([...credentials.values.values()]).toHaveLength(2);
  });

  it("bounds chunked OAuth token responses, cancels the body, and wipes mutable chunks", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const state = new NodeConnectorAuthStateStore(join(root, "auth.json"));
    const secrets = new OsScopedSecretStore(
      "bounded-oauth",
      credentials,
      state,
    );
    const chunks = [
      new Uint8Array(300 * 1_024).fill(65),
      new Uint8Array(300 * 1_024).fill(66),
    ];
    let cancelled = false;
    const tokenFetch: typeof globalThis.fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200 },
      );
    const coordinator = new NodeOAuthCoordinator(
      state,
      secrets,
      new SyntheticLoopback(),
      { open: async () => undefined },
      tokenFetch,
    );

    await expect(
      coordinator.authorize({
        connectorInstanceId: "gmail-1",
        provider: "gmail",
        clientId: "public-client-id",
      }),
    ).rejects.toMatchObject({
      code: "oauth-operation-failed",
      retryable: false,
    });
    expect(cancelled).toBe(true);
    expect(chunks.every((chunk) => chunk.every((value) => value === 0))).toBe(
      true,
    );
    await expect(secrets.ownedRefs()).resolves.toEqual([]);
  });

  it("does not launch interactive PKCE when refresh fails transiently", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const config = gmailConfig();
    const state = new NodeConnectorAuthStateStore(
      join(root, "gmail-test.connector-auth.json"),
    );
    const accessRef = {
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      credentialVersion: 7,
      name: "oauth-access-token",
    } as const;
    const refreshRef = {
      ...accessRef,
      name: "oauth-refresh-token",
    } as const;
    await state.compareAndSwap("gmail-1", null, {
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      revision: 1,
      credentialVersion: 7,
      accessRef,
      refreshRef,
      expiresAt: "2020-01-01T00:00:00.000Z",
      status: "ready",
    });
    await credentials.put(
      connectorSecretKey("gmail-test", accessRef),
      new TextEncoder().encode("expired-access-token"),
    );
    await credentials.put(
      connectorSecretKey("gmail-test", refreshRef),
      new TextEncoder().encode("refresh-token-value"),
    );
    let binds = 0;
    const loopback: OAuthLoopbackPort = {
      async bind() {
        binds += 1;
        throw new Error("interactive flow must not start");
      },
    };
    const authorization = new NodeConnectorAuthorization({
      stateDirectory: root,
      persistentCredentials: credentials,
      secretInput: { read: async () => new Uint8Array() },
      processRunner: new Runner(),
      fetch: async () => new Response("unavailable", { status: 503 }),
      loopback,
    });

    await expect(authorization.authorize(config)).rejects.toMatchObject({
      code: "oauth-operation-failed",
      retryable: true,
    });
    expect(binds).toBe(0);
  });

  it("enters interactive PKCE when the refresh grant is revoked", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const config = gmailConfig();
    const state = new NodeConnectorAuthStateStore(
      join(root, "gmail-test.connector-auth.json"),
    );
    const accessRef = {
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      credentialVersion: 8,
      name: "oauth-access-token",
    } as const;
    const refreshRef = {
      ...accessRef,
      name: "oauth-refresh-token",
    } as const;
    await state.compareAndSwap("gmail-1", null, {
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      revision: 1,
      credentialVersion: 8,
      accessRef,
      refreshRef,
      expiresAt: "2020-01-01T00:00:00.000Z",
      status: "ready",
    });
    await credentials.put(
      connectorSecretKey("gmail-test", accessRef),
      new TextEncoder().encode("expired-access-token"),
    );
    await credentials.put(
      connectorSecretKey("gmail-test", refreshRef),
      new TextEncoder().encode("revoked-refresh-token"),
    );
    let exchanges = 0;
    const fetch: typeof globalThis.fetch = async (_url, request) => {
      exchanges += 1;
      const fields = new URLSearchParams(String(request?.body ?? ""));
      if (fields.get("grant_type") === "refresh_token") {
        return new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          access_token: "replacement-access-token",
          refresh_token: "replacement-refresh-token",
          expires_in: 3_600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const authorization = new NodeConnectorAuthorization({
      stateDirectory: root,
      persistentCredentials: credentials,
      secretInput: { read: async () => new Uint8Array() },
      processRunner: new Runner(),
      fetch,
      loopback: new SyntheticLoopback(),
      browser: { open: async () => undefined },
    });

    await expect(authorization.authorize(config)).resolves.toBe("ready");
    expect(exchanges).toBe(2);
    await expect(state.load("gmail-1")).resolves.toMatchObject({
      revision: 2,
      status: "ready",
    });
  });

  it("removes pending PKCE verifiers when authorization is cancelled", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const state = new NodeConnectorAuthStateStore(join(root, "auth.json"));
    const secrets = new OsScopedSecretStore("cancel-test", credentials, state);
    const loopback: OAuthLoopbackPort = {
      async bind() {
        return {
          redirectUri: "http://127.0.0.1:53682/oauth/callback",
          startUrl: "http://127.0.0.1:53682/start",
          setAuthorizationUrl() {},
          async wait() {
            return "cancelled" as const;
          },
          async close() {},
        };
      },
    };
    const coordinator = new NodeOAuthCoordinator(
      state,
      secrets,
      loopback,
      { open: async () => undefined },
      globalThis.fetch,
    );
    await expect(
      coordinator.authorize({
        connectorInstanceId: "gmail-1",
        provider: "gmail",
        clientId: "public-client-id",
      }),
    ).resolves.toBe("cancelled");
    expect(credentials.values.size).toBe(0);
    expect(await readFile(join(root, "auth.json"), "utf8")).toContain(
      '"pending": {}',
    );
  });

  it("journals secret ownership before a write so interrupted credentials remain repairable", async () => {
    const root = await temporaryRoot();
    const path = join(root, "auth.json");
    const credentials = new MemoryCredentials();
    const state = new NodeConnectorAuthStateStore(path);
    const secrets = new OsScopedSecretStore("orphan-test", credentials, state);
    const ref = {
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      credentialVersion: 42,
      name: "oauth-access-token",
    } as const;
    const key = connectorSecretKey("orphan-test", ref);
    credentials.failPutAfterWriteOnce = key;

    await expect(
      secrets.put(ref, new TextEncoder().encode("interrupted-secret")),
    ).rejects.toMatchObject({ code: "credential-unavailable" });
    expect(credentials.values.has(key)).toBe(true);

    const reopenedState = new NodeConnectorAuthStateStore(path);
    const reopened = new OsScopedSecretStore(
      "orphan-test",
      credentials,
      reopenedState,
    );
    await expect(reopened.ownedRefs()).resolves.toEqual([ref]);
    await reopened.delete(ref);
    expect(credentials.values.has(key)).toBe(false);
    await expect(reopened.ownedRefs()).resolves.toEqual([]);
  });

  it("reads an IMAP app password through masked input and stores no config secret", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const input: SecretInput = {
      read: async () => new TextEncoder().encode("imap-app-value"),
    };
    const config = imapConfig();
    const authorization = new NodeConnectorAuthorization({
      stateDirectory: root,
      persistentCredentials: credentials,
      secretInput: input,
      processRunner: new Runner(),
      fetch: globalThis.fetch,
    });
    await expect(authorization.authorize(config)).resolves.toBe("ready");
    const key = imapCredentialKey("imap-test", "imap-1");
    expect(new TextDecoder().decode(await credentials.get(key))).toContain(
      "imap-app-value",
    );
    expect(JSON.stringify(config)).not.toContain("imap-app-value");
  });

  it("does not prompt or overwrite IMAP credentials when lookup fails transiently", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const config = imapConfig();
    const key = imapCredentialKey("imap-test", "imap-1");
    const stored = new TextEncoder().encode(
      JSON.stringify({ kind: "app-password", value: "existing-app-value" }),
    );
    await credentials.put(key, stored);
    credentials.failGetOnce = key;
    let prompts = 0;
    const authorization = new NodeConnectorAuthorization({
      stateDirectory: root,
      persistentCredentials: credentials,
      secretInput: {
        read: async () => {
          prompts += 1;
          return new TextEncoder().encode("replacement-app-value");
        },
      },
      processRunner: new Runner(),
      fetch: globalThis.fetch,
    });

    await expect(authorization.authorize(config)).rejects.toMatchObject({
      code: "credential-unavailable",
      retryable: true,
    });
    expect(prompts).toBe(0);
    await expect(credentials.get(key)).resolves.toEqual(stored);
    stored.fill(0);
  });

  it("resumes owned connector cleanup and preserves unrelated credentials and cursors", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const config = multiConnectorConfig();
    const state = new NodeConnectorAuthStateStore(
      join(root, "cleanup-test.connector-auth.json"),
    );
    const refs = {
      access: {
        connectorInstanceId: "gmail-1",
        provider: "gmail",
        credentialVersion: 1,
        name: "oauth-access-token",
      },
      refresh: {
        connectorInstanceId: "gmail-1",
        provider: "gmail",
        credentialVersion: 1,
        name: "oauth-refresh-token",
      },
      pending: {
        connectorInstanceId: "gmail-1",
        provider: "gmail",
        credentialVersion: 2,
        name: "oauth-pkce-verifier:oauth-pending:cleanup",
      },
    } as const;
    await state.compareAndSwap("gmail-1", null, {
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      revision: 1,
      credentialVersion: 1,
      accessRef: refs.access,
      refreshRef: refs.refresh,
      expiresAt: "2036-07-12T12:00:00.000Z",
      status: "ready",
    });
    await state.create({
      pendingId: "oauth-pending:cleanup",
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      stateHash: "a".repeat(64),
      verifierRef: refs.pending,
      redirectUri: "http://127.0.0.1:53682/oauth/callback",
      issuedAt: "2026-07-12T12:00:00.000Z",
      expiresAt: "2036-07-12T12:10:00.000Z",
    });
    for (const ref of Object.values(refs))
      await credentials.put(
        connectorSecretKey("cleanup-test", ref),
        new TextEncoder().encode("owned-secret-value"),
      );
    await credentials.put(
      imapCredentialKey("cleanup-test", "imap-1"),
      new TextEncoder().encode("owned-imap-secret"),
    );
    await credentials.put(
      "unrelated.credential",
      new TextEncoder().encode("unrelated-secret"),
    );
    await mkdir(join(root, "connector-cursors", "cleanup-test"), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      join(root, "connector-cursors", "cleanup-test", "cursor.json"),
      "{}\n",
      { mode: 0o600 },
    );
    await mkdir(join(root, "connector-cursors", "other-install"), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      join(root, "connector-cursors", "other-install", "cursor.json"),
      "{}\n",
      { mode: 0o600 },
    );
    credentials.failDeleteOnce = connectorSecretKey(
      "cleanup-test",
      refs.refresh,
    );
    await expect(
      removeConnectorInstallationState({
        config,
        stateDirectory: root,
        persistentCredentials: credentials,
      }),
    ).rejects.toMatchObject({ code: "credential-unavailable" });
    expect(
      await readFile(join(root, "cleanup-test.connector-auth.json"), "utf8"),
    ).toContain("gmail-1");

    await removeConnectorInstallationState({
      config,
      stateDirectory: root,
      persistentCredentials: credentials,
    });
    expect([...credentials.values.keys()]).toEqual(["unrelated.credential"]);
    await expect(
      readFile(join(root, "connector-cursors", "cleanup-test", "cursor.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await readFile(
        join(root, "connector-cursors", "other-install", "cursor.json"),
        "utf8",
      ),
    ).toBe("{}\n");
  });

  it.each(["credential", "pending"] as const)(
    "fails closed during cleanup when v2 ownership omits a live %s pointer",
    async (missingPointer) => {
      const root = await temporaryRoot();
      const credentials = new MemoryCredentials();
      const config = gmailConfig();
      const fixture = rawConnectorAuthState();
      fixture.state.ownedSecretRefs = fixture.state.ownedSecretRefs.filter(
        (ref) =>
          missingPointer === "credential"
            ? ref.name !== "oauth-refresh-token"
            : !ref.name.startsWith("oauth-pkce-verifier:"),
      );
      const authPath = join(root, `${config.installId}.connector-auth.json`);
      const serialized = `${JSON.stringify(fixture.state, null, 2)}\n`;
      await writeFile(authPath, serialized, { mode: 0o600 });
      for (const ref of Object.values(fixture.refs)) {
        await credentials.put(
          connectorSecretKey(config.installId, ref),
          new TextEncoder().encode(`secret:${ref.name}`),
        );
      }
      const cursorPath = join(
        root,
        "connector-cursors",
        config.installId,
        "cursor.json",
      );
      await mkdir(dirname(cursorPath), { recursive: true, mode: 0o700 });
      await writeFile(cursorPath, "{}\n", { mode: 0o600 });

      await expect(
        removeConnectorInstallationState({
          config,
          stateDirectory: root,
          persistentCredentials: credentials,
        }),
      ).rejects.toMatchObject({ code: "state-invalid" });

      expect(await readFile(authPath, "utf8")).toBe(serialized);
      expect(await readFile(cursorPath, "utf8")).toBe("{}\n");
      for (const ref of Object.values(fixture.refs)) {
        expect(
          credentials.values.has(connectorSecretKey(config.installId, ref)),
        ).toBe(true);
      }
    },
  );
});

describe("connector synchronization", () => {
  it("persists monotonic cursors across initial, incremental, and restarted runs", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    await credentials.put(
      "ingest-key",
      new TextEncoder().encode(
        JSON.stringify({
          clientId: "access-client-id",
          clientSecret: "access-client-secret",
        }),
      ),
    );
    const config = imapConfig();
    const runtime: InstalledRuntimeConfig = {
      format: "memory-cortex/runtime-config",
      version: 2,
      accessDomain: "memory.example.test",
      installId: "imap-test",
      endpoint: "https://memory.example.test/mcp",
      profile: "exact-only",
      spaces: [
        {
          key: "space-1",
          displayName: "Personal",
          credentialKeys: {
            interactive: "interactive-key",
            backup: "backup-key",
            installAdmin: "admin-key",
            ingest: "ingest-key",
          },
        },
      ],
    };
    const observed: Array<{ format?: unknown; version?: unknown }> = [];
    const remote: typeof globalThis.fetch = async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as {
        format?: unknown;
        version?: unknown;
        envelope: { commandId: string };
      };
      observed.push(request);
      return Response.json({
        format: "memory-cortex/connector-ledger-result",
        version: 1,
        result: {
          protocolVersion: 1,
          status: "applied",
          commandId: request.envelope.commandId,
          revision: `revision-${observed.length}`,
          chainSequence: observed.length,
          chainHash: `sha256:${"a".repeat(64)}`,
          generatedResourceIds: [],
        },
      });
    };
    const factory = (): SourceConnector => syntheticConnector();

    const first = await runConnectorSync({
      config,
      runtime,
      stateDirectory: root,
      persistentCredentials: credentials,
      fetch: remote,
      connectorFactory: factory,
    });
    const second = await runConnectorSync({
      config,
      runtime,
      stateDirectory: root,
      persistentCredentials: credentials,
      fetch: remote,
      connectorFactory: factory,
    });
    expect(first[0]).toMatchObject({ pages: 1, events: 1 });
    expect(second[0]).toMatchObject({ pages: 1, events: 1 });
    expect(observed).toHaveLength(2);
    expect(
      observed.every(
        (item) => item.format === "memory-cortex/connector-ledger",
      ),
    ).toBe(true);
    expect(observed.every((item) => item.version === 1)).toBe(true);

    const store = new NodeConnectorCursorStore(
      join(root, "connector-cursors", "imap-test"),
    );
    const space = createSpaceContext({
      spaceId: "local-connector:space-1",
      principalId: "test",
      authority: "connector",
      capabilities: ["source:read", "source:manage"],
    });
    await expect(store.load(space, "imap-1")).resolves.toMatchObject({
      cursor: { sequence: 2 },
    });
  });

  it.each(["rejected", "stale-precondition"] as const)(
    "fails closed when the ledger returns %s without advancing the cursor",
    async (status) => {
      const root = await temporaryRoot();
      const credentials = new MemoryCredentials();
      await credentials.put(
        "ingest-key",
        new TextEncoder().encode(
          JSON.stringify({
            clientId: "access-client-id",
            clientSecret: "access-client-secret",
          }),
        ),
      );
      const config = imapConfig();
      let submissions = 0;
      const remote: typeof globalThis.fetch = async (_input, init) => {
        submissions += 1;
        const request = JSON.parse(String(init?.body)) as {
          envelope: { commandId: string };
        };
        const result =
          status === "rejected"
            ? {
                protocolVersion: 1,
                status,
                commandId: request.envelope.commandId,
                error: {
                  protocolVersion: 1,
                  code: "invalid_request",
                  message: "Synthetic refusal",
                  retryable: false,
                },
              }
            : {
                protocolVersion: 1,
                status,
                commandId: request.envelope.commandId,
                currentRevision: "revision:0",
              };
        return Response.json({
          format: "memory-cortex/connector-ledger-result",
          version: 1,
          result,
        });
      };

      await expect(
        runConnectorSync({
          config,
          runtime: runtimeFor(config),
          stateDirectory: root,
          persistentCredentials: credentials,
          fetch: remote,
          connectorFactory: () => syntheticConnector(),
        }),
      ).rejects.toMatchObject({
        code: "connector-unhealthy",
        retryable: false,
      });
      expect(submissions).toBe(1);

      const store = new NodeConnectorCursorStore(
        join(root, "connector-cursors", config.installId),
      );
      const space = createSpaceContext({
        spaceId: "local-connector:space-1",
        principalId: "test",
        authority: "connector",
        capabilities: ["source:read", "source:manage"],
      });
      await expect(store.load(space, "imap-1")).resolves.toBeNull();
    },
  );

  it("returns a fixed reauthorization health result without polling or writing", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const config = imapConfig();
    const runtime: InstalledRuntimeConfig = {
      format: "memory-cortex/runtime-config",
      version: 2,
      accessDomain: "memory.example.test",
      installId: config.installId,
      endpoint: "https://memory.example.test/mcp",
      profile: "exact-only",
      spaces: [
        {
          key: "space-1",
          displayName: "Personal",
          credentialKeys: {
            interactive: "interactive-key",
            backup: "backup-key",
            installAdmin: "admin-key",
            ingest: "ingest-key",
          },
        },
      ],
    };
    let polled = false;
    const connector: SourceConnector = {
      ...syntheticConnector(),
      async authenticate() {
        return { status: "reauth-required", secretRefs: [], metadata: {} };
      },
      async *poll(cursor, context) {
        polled = true;
        yield* syntheticConnector().poll(cursor, context);
      },
    };
    await expect(
      runConnectorSync({
        config,
        runtime,
        stateDirectory: root,
        persistentCredentials: credentials,
        fetch: async () => {
          throw new Error("writer must not run");
        },
        connectorFactory: () => connector,
      }),
    ).resolves.toEqual([
      {
        connectorInstanceId: "imap-1",
        status: "reauth-required",
        code: "connector-reauth-required",
        attempts: 0,
        pages: 0,
        events: 0,
      },
    ]);
    expect(polled).toBe(false);
  });

  it("preserves an IMAP credential when its store is transiently unavailable", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const config = imapConfig();
    const key = imapCredentialKey(config.installId, "imap-1");
    const stored = new TextEncoder().encode(
      JSON.stringify({ kind: "app-password", value: "valid-app-password" }),
    );
    await credentials.put(key, stored);
    credentials.failGet = key;

    await expect(
      runConnectorSync({
        config,
        runtime: runtimeFor(config),
        stateDirectory: root,
        persistentCredentials: credentials,
        fetch: async () => {
          throw new Error("writer must not run");
        },
      }),
    ).rejects.toMatchObject({ code: "connector-unhealthy", retryable: true });
    credentials.failGet = undefined;
    await expect(credentials.get(key)).resolves.toEqual(stored);
    stored.fill(0);
  });

  it("turns a revoked IMAP credential into durable reauthorization state", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const config = imapConfig();
    const key = imapCredentialKey(config.installId, "imap-1");
    await credentials.put(key, new TextEncoder().encode("revoked-password"));
    const connector: SourceConnector = {
      ...syntheticConnector(),
      poll() {
        return rejectedPoll(
          new SourceConnectorError("authentication-failed", false),
        );
      },
    };

    await expect(
      runConnectorSync({
        config,
        runtime: runtimeFor(config),
        stateDirectory: root,
        persistentCredentials: credentials,
        fetch: async () => {
          throw new Error("writer must not run");
        },
        connectorFactory: () => connector,
      }),
    ).resolves.toEqual([
      {
        connectorInstanceId: "imap-1",
        status: "reauth-required",
        code: "connector-reauth-required",
        attempts: 0,
        pages: 0,
        events: 0,
      },
    ]);
    expect(credentials.values.has(key)).toBe(false);
  });

  it("persists OAuth scope revocation as reauthorization-required", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const config = gmailConfig();
    const authState = new NodeConnectorAuthStateStore(
      join(root, `${config.installId}.connector-auth.json`),
    );
    const accessRef = {
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      credentialVersion: 1,
      name: "oauth-access-token",
    } as const;
    const refreshRef = {
      ...accessRef,
      name: "oauth-refresh-token",
    } as const;
    await authState.compareAndSwap("gmail-1", null, {
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      revision: 1,
      credentialVersion: 1,
      accessRef,
      refreshRef,
      expiresAt: "2026-07-13T12:00:00.000Z",
      status: "ready",
    });
    const connector: SourceConnector = {
      connectorType: "memory-cortex.gmail",
      instanceId: "gmail-1",
      manifest: {
        manifestVersion: 1,
        connectorType: "memory-cortex.gmail",
        sdkCompatibility: {
          minimum: "1.0.0",
          maximumExclusive: "2.0.0",
        },
        displayName: "Synthetic Gmail",
        capabilities: ["initial-sync", "incremental-sync"],
        authType: "oauth2",
        sourceKinds: ["email"],
        configuration: {
          schemaVersion: 1,
          jsonSchema: { type: "object" },
        },
      },
      async authenticate() {
        return { status: "ready", secretRefs: [], metadata: {} };
      },
      poll() {
        return rejectedPoll(
          new SourceConnectorError("permission-denied", false),
        );
      },
    };

    await expect(
      runConnectorSync({
        config,
        runtime: runtimeFor(config),
        stateDirectory: root,
        persistentCredentials: credentials,
        fetch: async () => {
          throw new Error("writer must not run");
        },
        connectorFactory: () => connector,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        connectorInstanceId: "gmail-1",
        status: "reauth-required",
        code: "connector-reauth-required",
      }),
    ]);
    await expect(authState.load("gmail-1")).resolves.toMatchObject({
      revision: 2,
      status: "reauth-required",
    });
  });

  it("preserves ready OAuth state across a transient provider outage", async () => {
    const root = await temporaryRoot();
    const credentials = new MemoryCredentials();
    const config = gmailConfig();
    const authState = new NodeConnectorAuthStateStore(
      join(root, `${config.installId}.connector-auth.json`),
    );
    const accessRef = {
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      credentialVersion: 1,
      name: "oauth-access-token",
    } as const;
    const refreshRef = { ...accessRef, name: "oauth-refresh-token" } as const;
    await authState.compareAndSwap("gmail-1", null, {
      connectorInstanceId: "gmail-1",
      provider: "gmail",
      revision: 1,
      credentialVersion: 1,
      accessRef,
      refreshRef,
      expiresAt: "2026-07-13T12:00:00.000Z",
      status: "ready",
    });
    const connector: SourceConnector = {
      ...syntheticConnector(),
      connectorType: "memory-cortex.gmail",
      instanceId: "gmail-1",
      manifest: {
        ...syntheticConnector().manifest,
        connectorType: "memory-cortex.gmail",
        displayName: "Synthetic Gmail",
        authType: "oauth2",
        sourceKinds: ["email"],
      },
      poll() {
        return rejectedPoll(
          new SourceConnectorError("provider-unavailable", true),
        );
      },
    };

    await expect(
      runConnectorSync({
        config,
        runtime: runtimeFor(config),
        stateDirectory: root,
        persistentCredentials: credentials,
        fetch: async () => {
          throw new Error("writer must not run");
        },
        connectorFactory: () => connector,
      }),
    ).rejects.toMatchObject({ code: "connector-unhealthy", retryable: true });
    await expect(authState.load("gmail-1")).resolves.toMatchObject({
      revision: 1,
      status: "ready",
      accessRef,
      refreshRef,
    });
  });
});

class QueuePrompt implements WizardPrompt {
  readonly labels: string[] = [];
  #index = 0;
  constructor(
    private readonly answers: readonly string[],
    private readonly cancelAt?: number,
  ) {}
  async ask(label: string): Promise<string> {
    this.labels.push(label);
    if (this.cancelAt === this.#index) throw cliError("input-cancelled");
    const value = this.answers[this.#index++];
    if (value === undefined) throw new Error(`Missing answer for ${label}`);
    return value;
  }
}

class SyntheticLoopback implements OAuthLoopbackPort {
  async bind(): Promise<OAuthLoopbackSession> {
    let authorizationUrl = "";
    return {
      redirectUri: "http://127.0.0.1:53682/oauth/callback",
      startUrl: "http://127.0.0.1:53682/start",
      setAuthorizationUrl(value) {
        authorizationUrl = value;
      },
      async wait() {
        const state = new URL(authorizationUrl).searchParams.get("state");
        if (state === null) throw new Error("missing state");
        return { code: "authorization-code", state };
      },
      async close() {},
    };
  }
}

function imapConfig(): CliInstallConfig {
  return {
    format: "memory-cortex/cli-config",
    version: 1,
    installId: "imap-test",
    profile: "exact-only",
    spaceDisplayNames: ["Personal"],
    connectors: ["imap"],
    clients: ["codex"],
    connectorConfigs: [
      {
        kind: "imap",
        connectorInstanceId: "imap-1",
        spaceKey: "space-1",
        source: "imap",
        host: "imap.example.test",
        port: 993,
        account: "fixture-account",
        folders: ["INBOX"],
        authMode: "app-password",
      },
    ],
    cloud: {
      accountId: "a".repeat(32),
      accessDomain: "access.example.test",
      accessIssuer: "https://access.example.test",
      endpoint: "https://access.example.test/mcp",
      resourcePrefix: "memory-test",
    },
  };
}

function gmailConfig(): CliInstallConfig {
  return {
    ...imapConfig(),
    installId: "gmail-test",
    connectors: ["gmail"],
    connectorConfigs: [
      {
        kind: "gmail",
        connectorInstanceId: "gmail-1",
        spaceKey: "space-1",
        source: "gmail",
        clientId: "public-client-id",
        userId: "me",
        labelId: "INBOX",
      },
    ],
  };
}

function runtimeFor(config: CliInstallConfig): InstalledRuntimeConfig {
  if (config.profile === "bring-your-own") throw new TypeError("test profile");
  return {
    format: "memory-cortex/runtime-config",
    version: 2,
    accessDomain: "memory.example.test",
    installId: config.installId,
    endpoint: "https://memory.example.test/mcp",
    profile: config.profile,
    spaces: [
      {
        key: "space-1",
        displayName: "Personal",
        credentialKeys: {
          interactive: "interactive-key",
          backup: "backup-key",
          installAdmin: "admin-key",
          ingest: "ingest-key",
        },
      },
    ],
  };
}

function multiConnectorConfig(): CliInstallConfig {
  return {
    ...imapConfig(),
    installId: "cleanup-test",
    connectors: ["gmail", "imap"],
    connectorConfigs: [
      {
        kind: "gmail",
        connectorInstanceId: "gmail-1",
        spaceKey: "space-1",
        source: "gmail",
        clientId: "public-client-id",
        userId: "me",
        labelId: "INBOX",
      },
      {
        kind: "imap",
        connectorInstanceId: "imap-1",
        spaceKey: "space-1",
        source: "imap",
        host: "imap.example.test",
        port: 993,
        account: "fixture-account",
        folders: ["INBOX"],
        authMode: "app-password",
      },
    ],
  };
}

function syntheticConnector(): SourceConnector {
  return {
    connectorType: "memory-cortex.imap",
    instanceId: "imap-1",
    manifest: {
      manifestVersion: 1,
      connectorType: "memory-cortex.imap",
      sdkCompatibility: {
        minimum: "1.0.0",
        maximumExclusive: "2.0.0",
      },
      displayName: "Synthetic IMAP",
      capabilities: ["initial-sync", "incremental-sync"],
      authType: "none",
      sourceKinds: ["imap"],
      configuration: {
        schemaVersion: 1,
        jsonSchema: { type: "object" },
      },
    },
    async authenticate() {
      return { status: "ready", secretRefs: [], metadata: {} };
    },
    async *poll(cursor) {
      const sequence = (cursor?.sequence ?? 0) + 1;
      yield {
        events: [
          {
            type: "upsert",
            revision: `message-revision-${sequence}`,
            document: {
              external_id: `message-${sequence}`,
              source: "imap",
              timestamp: "2026-07-12T12:00:00.000Z",
              subject: `Message ${sequence}`,
              body: "A safe connector test message.",
              metadata: {},
            },
          },
        ],
        checkpoint: {
          connectorId: "imap-1",
          cursor: {
            connectorId: "imap-1",
            sequence,
            position: { uid: sequence },
          },
          pageId: `page-${sequence}`,
          eventCount: 1,
          observedAt: "2026-07-12T12:00:00.000Z",
        },
      };
    },
  };
}

function rejectedPoll(error: SourceConnectorError): AsyncIterable<SourcePage> {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => Promise.reject(error),
      };
    },
  };
}

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("port");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error === undefined ? resolve() : reject(error))),
  );
  return address.port;
}

async function findSchedulerFiles(home: string): Promise<{
  readonly service: string;
  readonly timer: string;
}> {
  const directory = join(home, ".config", "systemd", "user");
  const { readdir } = await import("node:fs/promises");
  const names = await readdir(directory);
  const service = names.find((name) => name.endsWith(".service"));
  const timer = names.find((name) => name.endsWith(".timer"));
  if (service === undefined || timer === undefined)
    throw new Error("scheduler");
  return { service: join(directory, service), timer: join(directory, timer) };
}
