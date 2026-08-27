#!/usr/bin/env node
import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { executeCloudCommand } from "./cli-runner.js";
import {
  claudeUserConfigPaths,
  convergeClaudeHooksIfDrifted,
  verifyClientRegistrations,
} from "./client-config.js";
import {
  NodeConnectorAuthStateStore,
  OsScopedSecretStore,
} from "./connector-auth-state.js";
import {
  imapCredentialKey,
  NodeConnectorAuthorization,
  parseImapCredential,
} from "./connector-authorization.js";
import { removeConnectorInstallationState } from "./connector-cleanup.js";
import { executeClaudeHookRoutingCommand } from "./claude-hook-routing-cli.js";
import { executeSessionsCommand } from "./sessions-cli.js";
import { runConnectorSync } from "./connector-runtime.js";
import { readCliInstallConfig, type CliInstallConfig } from "./config.js";
import { InProcessCredentialVault } from "./credential-vault.js";
import { CliRuntimeError } from "./errors.js";
import { DurableRuntimeInstaller } from "./durable-runtime.js";
import { runNodeHookProxy } from "./hook-proxy-node.js";
import { runNodeMcpProxy } from "./mcp-proxy-node.js";
import {
  parseLegacyReadonlyBridgeArguments,
  runLegacyReadonlyBridge,
} from "./legacy-readonly-bridge.js";
import { executeLegacySessionRequeueCommand } from "./legacy-session-requeue.js";
import { openLocalLegacyV4MigrationTarget } from "./legacy-v4-local-target.js";
import { executeLegacyV4MigrationCommand } from "./legacy-v4-migration.js";
import { executeLocalCommand } from "./local-cli-runner.js";
import {
  LocalDurableRuntimeInstaller,
  withLocalLifecycleLock,
} from "./local-durable-runtime.js";
import { runLocalHookNode } from "./local-hook-node.js";
import { runLocalMaintenanceNode } from "./local-maintenance-node.js";
import { runLockedLocalMaintenance } from "./local-scheduled-maintenance.js";
import {
  ensurePrivateStateDirectory,
  localRuntimeConfigPath,
  readLocalRuntimeConfig,
  type InstalledLocalRuntimeConfig,
} from "./local-runtime-config.js";
import {
  parseNativeAppBridgeArguments,
  runNativeAppBridgeNode,
} from "./app-bridge-node.js";
import {
  composeConfiguredLocalRuntime,
  runLocalMcpNode,
} from "./local-runtime-node.js";
import {
  createPlatformCredentialStore,
  isCredentialUnavailableError,
  NodeChildProcessRunner,
} from "./os-credentials.js";
import { readRuntimeConfig } from "./runtime-config.js";
import {
  boundSchedulerDiagnostics,
  ConnectorScheduler,
  discoverCodexExecutable,
} from "./scheduler.js";
import { MaskedTtySecretInput } from "./secret-input.js";
import { runSessionMaintenance } from "./session-maintenance.js";
import { NodeSessionSpool } from "./session-spool.js";
import { NodeTtyWizardPrompt, runInitWizard } from "./wizard.js";

const argv = process.argv.slice(2);
const homeDirectory = await canonicalHomeDirectory(homedir());
const stateDirectory = join(homeDirectory, ".memory-cortex");
const claudePaths = claudeUserConfigPaths(
  homeDirectory,
  process.env["CLAUDE_CONFIG_DIR"],
);
const persistentCredentials = createPlatformCredentialStore();

if (argv[0] === "legacy-readonly-bridge") {
  try {
    const invocation = parseLegacyReadonlyBridgeArguments(argv.slice(1));
    process.exitCode = await runLegacyReadonlyBridge({
      ...invocation,
      input: process.stdin,
      output: process.stdout,
      error: process.stderr,
      installSignalHandlers: true,
    });
  } catch {
    process.stderr.write(
      "[memory-cortex] legacy_readonly_bridge_invalid_arguments\n",
    );
    process.exitCode = 1;
  }
} else if (argv[0] === "app-bridge") {
  try {
    const runtime = parseNativeAppBridgeArguments(argv.slice(1));
    const local = await optionalLocalConfig(runtime.installId);
    if (local === null) throw new TypeError("Local runtime is unavailable");
    await convergeClaudeHooksAtStartup(runtime.installId, false);
    const durable = localDurableRuntime(local);
    let vectorExtensionPath: string | undefined;
    if (local.profile !== "exact-only") {
      if (!(await durable.verifyOwnedAssets())) {
        throw new TypeError("Installed semantic runtime asset is unavailable");
      }
      vectorExtensionPath = durable.vectorExtensionPath();
    }
    await runNativeAppBridgeNode({
      config: local,
      input: process.stdin,
      output: process.stdout,
      error: process.stderr,
      vectorExtensionPath,
      credentials: persistentCredentials,
    });
  } catch {
    process.stderr.write("[memory-cortex] app_bridge_start_failed\n");
    process.exitCode = 1;
  }
} else if (argv[0] === "mcp-proxy" || argv[0] === "hook") {
  const runtime = parseRuntimeArguments(argv.slice(1));
  const local = await optionalLocalConfig(runtime.installId);
  if (local !== null) {
    const durable = localDurableRuntime(local);
    const vectorExtensionPath =
      local.profile === "exact-only"
        ? undefined
        : durable.vectorExtensionPath();
    if (argv[0] === "mcp-proxy") {
      await convergeClaudeHooksAtStartup(runtime.installId, true);
      await runLocalMcpNode({
        config: local,
        spaceKey: runtime.spaceKey,
        input: process.stdin,
        output: process.stdout,
        error: process.stderr,
        vectorExtensionPath,
        credentials: persistentCredentials,
      });
    } else {
      await runLocalHookNode({
        config: local,
        spaceKey: runtime.spaceKey,
        input: process.stdin,
        output: process.stdout,
        error: process.stderr,
        stateDirectory,
        claudeSettingsPath: claudePaths.settingsPath,
        installId: runtime.installId,
        vectorExtensionPath,
        credentials: persistentCredentials,
      });
    }
  } else {
    const config = await readRuntimeConfig(
      join(stateDirectory, `${runtime.installId}.runtime.json`),
    );
    if (argv[0] === "mcp-proxy") {
      await convergeClaudeHooksAtStartup(runtime.installId, true);
      await runNodeMcpProxy({
        config,
        spaceKey: runtime.spaceKey,
        credentials: persistentCredentials,
        input: process.stdin,
        output: process.stdout,
        error: process.stderr,
        fetch: globalThis.fetch,
      });
    } else {
      const sessionSpool = new NodeSessionSpool({
        stateDirectory,
        installId: config.installId,
      });
      await runNodeHookProxy({
        config,
        spaceKey: runtime.spaceKey,
        credentials: persistentCredentials,
        input: process.stdin,
        output: process.stdout,
        error: process.stderr,
        fetch: globalThis.fetch,
        sessionSpool,
        onSessionQueued: () => kickMaintenance(config.installId),
      });
    }
  }
} else if (argv[0] === "connector") {
  await runConnectorCommand(argv.slice(1));
} else if (argv[0] === "maintenance") {
  await runMaintenanceCommand(argv.slice(1));
} else if (argv[0] === "routing") {
  const result = await executeClaudeHookRoutingCommand(argv, {
    stateDirectory,
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
} else if (argv[0] === "sessions") {
  const result = await executeSessionsCommand(argv, { stateDirectory });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
} else if (argv[0] === "session-requeue") {
  const result = await executeLegacySessionRequeueCommand(argv, {
    loadTargetConfig: optionalLocalConfig,
    verifyTargetInstalled: async (config) =>
      localDurableRuntime(config).verifyOwnedAssets(),
    withTargetLock: (installId, operation) =>
      withLocalLifecycleLock({ installId, stateDirectory }, operation),
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
} else if (argv[0] === "migrate") {
  const result = await executeLegacyV4MigrationCommand(argv, {
    withTargetLock: (installId, operation) =>
      withLocalLifecycleLock({ installId, stateDirectory }, operation),
    openTarget: async ({ installId, spaceKey }) => {
      const config = await optionalLocalConfig(installId);
      if (config === null) throw new TypeError("Local target is unavailable");
      const durable = localDurableRuntime(config);
      let vectorExtensionPath: string | undefined;
      if (config.profile !== "exact-only") {
        if (!(await durable.verifyOwnedAssets()))
          throw new TypeError("Local target runtime asset is unavailable");
        vectorExtensionPath = durable.vectorExtensionPath();
      }
      return openLocalLegacyV4MigrationTarget({
        stateDirectory,
        installId,
        spaceKey,
        vectorExtensionPath,
        credentials: persistentCredentials,
      });
    },
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
} else if (argv[1] === "local") {
  const processRunner = new NodeChildProcessRunner();
  const result = await executeLocalCommand(argv, {
    stateDirectory,
    homeDirectory,
    processRunner,
    platform: process.platform,
    durableRuntime: localDurableRuntime,
    compose: (config, spaceKey, role, vectorExtensionPath) =>
      composeConfiguredLocalRuntime(
        config,
        spaceKey,
        role,
        vectorExtensionPath,
        persistentCredentials,
      ),
    persistentCredentials,
    secretInput: new MaskedTtySecretInput(process.stdin, process.stderr),
    scheduler: (config, launch) =>
      localScheduler(config, launch, processRunner),
    claudeMcpConfigPath: claudePaths.mcpConfigPath,
    claudeSettingsPath: claudePaths.settingsPath,
    instructionPath: join(homeDirectory, ".claude", "CLAUDE.md"),
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
} else {
  let cloudArguments = argv;
  if (wizardRequested(argv)) {
    try {
      const generated = await runInitWizard({
        stateDirectory,
        prompt: new NodeTtyWizardPrompt(process.stdin, process.stderr),
      });
      if (!generated.apply) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, command: "init", status: "configured", configPath: generated.configPath })}\n`,
        );
        process.exitCode = 0;
        cloudArguments = [];
      } else {
        cloudArguments = [
          "init",
          "cloud",
          "--config",
          generated.configPath,
          "--yes",
        ];
      }
    } catch (error) {
      writeFailure(error);
      cloudArguments = [];
    }
  }
  if (cloudArguments.length > 0) {
    const secretInput = new MaskedTtySecretInput(process.stdin, process.stderr);
    const processRunner = new NodeChildProcessRunner();
    const result = await executeCloudCommand(cloudArguments, {
      stateDirectory,
      vault: new InProcessCredentialVault(),
      persistentCredentials,
      processRunner,
      secretInput,
      fetch: globalThis.fetch,
      claudeMcpConfigPath: claudePaths.mcpConfigPath,
      claudeSettingsPath: claudePaths.settingsPath,
      instructionPath: join(homeDirectory, ".claude", "CLAUDE.md"),
      connectorAuthorization: new NodeConnectorAuthorization({
        stateDirectory,
        persistentCredentials,
        secretInput,
        processRunner,
        fetch: globalThis.fetch,
      }),
      durableRuntime: (config) =>
        new DurableRuntimeInstaller({
          installId: config.installId,
          stateDirectory,
          sourceScript: executablePath(),
          executablePath: process.execPath,
        }),
      connectorSync: {
        sync: (config, runtime) =>
          runConnectorSync({
            config,
            runtime,
            stateDirectory,
            persistentCredentials,
            fetch: globalThis.fetch,
          }),
      },
      connectorCleanup: {
        cleanup: (config) =>
          removeConnectorInstallationState({
            config,
            stateDirectory,
            persistentCredentials,
          }),
      },
      clientRegistrationHealth: {
        verify: (config, launch) =>
          verifyClientRegistrations({
            installId: config.installId,
            spaces: config.spaceDisplayNames.map((_displayName, index) => ({
              key: `space-${index + 1}`,
            })),
            clients: config.clients,
            runner: processRunner,
            runtimeCommand: launch.command,
            runtimeScript: launch.argsPrefix[0],
            receiptPath: join(
              stateDirectory,
              `${config.installId}.clients.json`,
            ),
            claudeMcpConfigPath: claudePaths.mcpConfigPath,
            claudeSettingsPath: claudePaths.settingsPath,
            instructionPath: join(homeDirectory, ".claude", "CLAUDE.md"),
          }),
      },
      connectorAuthHealth: {
        inspect: (config) => inspectConnectorAuth(config),
      },
      connectorScheduler: (config, launch) =>
        new ConnectorScheduler({
          installId: config.installId,
          platform: process.platform,
          homeDirectory,
          stateDirectory,
          command: launch.command,
          args: [
            ...launch.argsPrefix,
            "maintenance",
            "run",
            "--install-id",
            config.installId,
          ],
          runner: processRunner,
          codexCommand:
            config.profile === "codex-hybrid"
              ? discoverCodexExecutable(process.env["PATH"])
              : null,
          codexRequired: config.profile === "codex-hybrid",
        }),
      sessionSpool: (config) =>
        new NodeSessionSpool({
          stateDirectory,
          installId: config.installId,
        }),
    });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.exitCode;
  }
}

async function runMaintenanceCommand(args: readonly string[]): Promise<void> {
  let installId: string | undefined;
  try {
    installId = parseMaintenanceArguments(args);
    await boundSchedulerDiagnostics(stateDirectory, installId);
    const local = await optionalLocalConfig(installId);
    if (local !== null) {
      const localInstallId = local.installId;
      const result = await runLockedLocalMaintenance({
        installId: localInstallId,
        stateDirectory,
        readConfig: () => optionalLocalConfig(localInstallId),
        durableRuntime: localDurableRuntime,
        run: (options) =>
          runLocalMaintenanceNode({
            ...options,
            credentials: persistentCredentials,
          }),
      });
      if (result.folders.some(({ result: item }) => item.outcome === "failed"))
        throw new CliRuntimeError("connector-unhealthy", false);
      process.stdout.write(
        `${JSON.stringify({ ok: true, command: "maintenance", mode: "local", ...result })}\n`,
      );
      process.exitCode = 0;
      return;
    }
    const [config, runtime] = await Promise.all([
      readCliInstallConfig(join(stateDirectory, `${installId}.config.json`)),
      readRuntimeConfig(join(stateDirectory, `${installId}.runtime.json`)),
    ]);
    if (config.installId !== runtime.installId)
      throw new TypeError("Installed configuration mismatch");
    const sessions = await runSessionMaintenance({
      config: runtime,
      stateDirectory,
      credentials: persistentCredentials,
      fetch: globalThis.fetch,
    });
    const connectors =
      config.connectors.length === 0
        ? []
        : await runConnectorSync({
            config,
            runtime,
            stateDirectory,
            persistentCredentials,
            fetch: globalThis.fetch,
          });
    if (connectors.some(({ status }) => status !== "ready"))
      throw new CliRuntimeError("connector-reauth-required", false);
    process.stdout.write(
      `${JSON.stringify({ ok: true, command: "maintenance", sessions, connectors })}\n`,
    );
    process.exitCode = 0;
  } catch (error) {
    writeFailure(error);
  } finally {
    if (installId !== undefined)
      await boundSchedulerDiagnostics(stateDirectory, installId).catch(
        () => undefined,
      );
  }
}

function kickMaintenance(installId: string): void {
  const script = process.argv[1];
  if (script === undefined || !isAbsolute(script)) return;
  const child = spawn(
    process.execPath,
    [script, "maintenance", "run", "--install-id", installId],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
}

async function convergeClaudeHooksAtStartup(
  installId: string,
  requireSettingsFile: boolean,
): Promise<void> {
  try {
    await convergeClaudeHooksIfDrifted({
      installId,
      receiptPath: join(stateDirectory, `${installId}.clients.json`),
      claudeSettingsPath: claudePaths.settingsPath,
      requireSettingsFile,
    });
  } catch (error) {
    const code =
      error instanceof CliRuntimeError ? error.code : "operation-failed";
    process.stderr.write(`[memory-cortex] hook_converge_failed ${code}\n`);
  }
}

async function inspectConnectorAuth(
  config: CliInstallConfig,
): Promise<"ready" | "reauth-required"> {
  const state = new NodeConnectorAuthStateStore(
    join(stateDirectory, `${config.installId}.connector-auth.json`),
  );
  const secrets = new OsScopedSecretStore(
    config.installId,
    persistentCredentials,
    state,
  );
  for (const connector of config.connectorConfigs) {
    if (connector.kind === "imap") {
      let value: Uint8Array | undefined;
      try {
        value = await persistentCredentials.get(
          imapCredentialKey(config.installId, connector.connectorInstanceId),
        );
        parseImapCredential(value, connector.authMode);
      } catch {
        return "reauth-required";
      } finally {
        value?.fill(0);
      }
      continue;
    }
    const metadata = await state.load(connector.connectorInstanceId);
    if (metadata === null || metadata.status !== "ready")
      return "reauth-required";
    for (const ref of [metadata.accessRef, metadata.refreshRef]) {
      let value: Uint8Array | undefined;
      try {
        value = await secrets.get(ref);
      } catch {
        return "reauth-required";
      } finally {
        value?.fill(0);
      }
    }
  }
  return "ready";
}

async function runConnectorCommand(args: readonly string[]): Promise<void> {
  let installId: string | undefined;
  try {
    installId = parseConnectorArguments(args);
    await boundSchedulerDiagnostics(stateDirectory, installId);
    const local = await optionalLocalConfig(installId);
    if (local !== null) {
      const localInstallId = local.installId;
      const result = await runLockedLocalMaintenance({
        installId: localInstallId,
        stateDirectory,
        readConfig: () => optionalLocalConfig(localInstallId),
        durableRuntime: localDurableRuntime,
        run: (options) =>
          runLocalMaintenanceNode({
            ...options,
            credentials: persistentCredentials,
          }),
        forceFolders: true,
      });
      if (result.folders.some(({ result: item }) => item.outcome === "failed"))
        throw new CliRuntimeError("connector-unhealthy", false);
      process.stdout.write(
        `${JSON.stringify({ ok: true, command: "connector-sync", mode: "local", folders: result.folders })}\n`,
      );
      process.exitCode = 0;
      return;
    }
    const [config, runtime] = await Promise.all([
      readCliInstallConfig(join(stateDirectory, `${installId}.config.json`)),
      readRuntimeConfig(join(stateDirectory, `${installId}.runtime.json`)),
    ]);
    if (config.installId !== runtime.installId)
      throw new TypeError("Installed configuration mismatch");
    const connectors = await runConnectorSync({
      config,
      runtime,
      stateDirectory,
      persistentCredentials,
      fetch: globalThis.fetch,
    });
    if (connectors.some(({ status }) => status !== "ready"))
      throw new CliRuntimeError("connector-reauth-required", false);
    process.stdout.write(
      `${JSON.stringify({ ok: true, command: "connector-sync", connectors })}\n`,
    );
    process.exitCode = 0;
  } catch (error) {
    writeFailure(error);
  } finally {
    if (installId !== undefined)
      await boundSchedulerDiagnostics(stateDirectory, installId).catch(
        () => undefined,
      );
  }
}

function parseConnectorArguments(args: readonly string[]): string {
  const installId = args[2];
  if (
    args.length !== 3 ||
    args[0] !== "sync" ||
    args[1] !== "--install-id" ||
    installId === undefined ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(installId)
  )
    throw new TypeError("Invalid connector invocation");
  return installId;
}

function parseMaintenanceArguments(args: readonly string[]): string {
  const installId = args[2];
  if (
    args.length !== 3 ||
    args[0] !== "run" ||
    args[1] !== "--install-id" ||
    installId === undefined ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(installId)
  )
    throw new TypeError("Invalid maintenance invocation");
  return installId;
}

function wizardRequested(args: readonly string[]): boolean {
  return (
    (args.length === 1 && args[0] === "init") ||
    (args.length === 2 && args[0] === "init" && args[1] === "cloud")
  );
}

function executablePath(): string {
  const value = process.argv[1];
  if (value === undefined || value.length === 0 || value.includes("\u0000"))
    throw new TypeError("Invalid executable path");
  return value;
}

function writeFailure(error: unknown): void {
  const code =
    error instanceof CliRuntimeError || isCredentialUnavailableError(error)
      ? error.code
      : "operation-failed";
  process.stdout.write(`${JSON.stringify({ ok: false, code })}\n`);
  process.exitCode = 1;
}

function parseRuntimeArguments(args: readonly string[]): {
  readonly installId: string;
  readonly spaceKey: string;
} {
  const installId = args[1];
  const spaceKey = args[3];
  if (
    args.length !== 4 ||
    args[0] !== "--install-id" ||
    args[2] !== "--space" ||
    installId === undefined ||
    spaceKey === undefined ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(installId) ||
    !/^space-[1-9][0-9]*$/.test(spaceKey)
  ) {
    throw new TypeError("Invalid runtime invocation");
  }
  return { installId, spaceKey };
}

function localDurableRuntime(
  config: InstalledLocalRuntimeConfig,
): LocalDurableRuntimeInstaller {
  return new LocalDurableRuntimeInstaller({
    installId: config.installId,
    stateDirectory,
    sourceScript: executablePath(),
    executablePath: process.execPath,
    includeVectorExtension: config.profile !== "exact-only",
  });
}

function localScheduler(
  config: InstalledLocalRuntimeConfig,
  launch: { readonly command: string; readonly argsPrefix: readonly [string] },
  runner: NodeChildProcessRunner,
): ConnectorScheduler {
  return new ConnectorScheduler({
    installId: config.installId,
    platform: process.platform,
    homeDirectory,
    stateDirectory,
    command: launch.command,
    args: [
      ...launch.argsPrefix,
      "maintenance",
      "run",
      "--install-id",
      config.installId,
    ],
    runner,
    codexCommand:
      config.profile === "codex-hybrid"
        ? discoverCodexExecutable(process.env["PATH"])
        : null,
    codexRequired: config.profile === "codex-hybrid",
  });
}

async function canonicalHomeDirectory(requested: string): Promise<string> {
  try {
    return await realpath(requested);
  } catch {
    // The lifecycle's private-state boundary still performs the authoritative
    // create/permission check and emits a fixed error if HOME is unusable.
    return resolve(requested);
  }
}

async function optionalLocalConfig(
  installId: string,
): Promise<InstalledLocalRuntimeConfig | null> {
  const canonicalStateDirectory =
    await ensurePrivateStateDirectory(stateDirectory);
  const path = localRuntimeConfigPath(canonicalStateDirectory, installId);
  try {
    await lstat(path);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return null;
    throw error;
  }
  return readLocalRuntimeConfig(path);
}
