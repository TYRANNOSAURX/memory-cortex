import { rm } from "node:fs/promises";
import { join } from "node:path";

import {
  InstallerEngine,
  InstallerError,
  type InstallRequest,
  type ProvisioningCredentialRef,
} from "@memory-cortex/installer";

import {
  executeRemoteBackup,
  type BackupClientResult,
} from "./backup-client.js";
import {
  clientServerName,
  registerClients,
  unregisterClients,
} from "./client-config.js";
import {
  accessCredentialKey,
  cloudflareInstallCredentialKeys,
  CloudflareProvisioningDriver,
  type CloudDeploymentPort,
  type CloudflareVectorConvergenceOptions,
  type PersistentCredentialPort,
} from "./cloudflare-driver.js";
import { ManifestCloudDeploymentPort } from "./cloud-runtime-deployment.js";
import {
  readCliInstallConfig,
  writeCliInstallConfig,
  type CliInstallConfig,
} from "./config.js";
import { InProcessCredentialVault } from "./credential-vault.js";
import { runDoctor, type DoctorCheck } from "./doctor.js";
import type { DurableRuntimeLaunch } from "./durable-runtime.js";
import { CliRuntimeError, cliError } from "./errors.js";
import { cloudRuntimeInternalCredentialKey } from "./installation-credential-keys.js";
import {
  RemoteIsolationSmoke,
  type IsolationSmokePort,
} from "./isolation-smoke.js";
import { NodeClock, NodeIdGenerator, NodeJsonHasher } from "./node-runtime.js";
import {
  isCredentialUnavailableError,
  type ChildProcessRunner,
} from "./os-credentials.js";
import type { SecretInput } from "./secret-input.js";
import { NodeInstallerStateStore } from "./state-store.js";
import { buildSupportBundle } from "./support-bundle.js";
import {
  readRuntimeConfig,
  runtimeSpace,
  writeRuntimeConfig,
  type InstalledRuntimeConfig,
} from "./runtime-config.js";

const COMMANDS = [
  "init",
  "plan",
  "apply",
  "verify",
  "resume",
  "repair",
  "rollback",
  "uninstall",
  "backup",
  "restore",
  "update",
  "doctor",
] as const;
const INSTALL_BACKUP_ATTEMPTS = 2;
const INSTALL_BACKUP_TIMEOUT_MS = 30_000;
type CloudCommand = (typeof COMMANDS)[number];

export interface CliExecutionDependencies {
  readonly stateDirectory: string;
  readonly vault: InProcessCredentialVault;
  readonly persistentCredentials: PersistentCredentialPort;
  readonly deployment?: CloudDeploymentPort | undefined;
  readonly processRunner: ChildProcessRunner;
  readonly secretInput: SecretInput;
  readonly fetch: typeof globalThis.fetch;
  readonly claudeMcpConfigPath?: string | undefined;
  readonly claudeSettingsPath?: string | undefined;
  readonly instructionPath?: string | undefined;
  readonly credentialRef?: ProvisioningCredentialRef | undefined;
  readonly connectorAuthorization?: ConnectorAuthorizationPort | undefined;
  readonly connectorScheduler?: ConnectorSchedulerFactory | undefined;
  readonly sessionSpool?: SessionSpoolFactory | undefined;
  readonly isolationSmoke?: IsolationSmokePort | undefined;
  readonly durableRuntime?: DurableRuntimeFactory | undefined;
  readonly connectorSync?: ConnectorSyncPort | undefined;
  readonly connectorCleanup?: ConnectorCleanupPort | undefined;
  readonly clientRegistrationHealth?: ClientRegistrationHealthPort | undefined;
  readonly connectorAuthHealth?: ConnectorAuthHealthPort | undefined;
  readonly installBackupSmoke?: InstallBackupSmokePort | undefined;
  readonly cloudflareVectorConvergence?:
    CloudflareVectorConvergenceOptions | undefined;
}

export interface ConnectorAuthorizationPort {
  authorize(
    config: Awaited<ReturnType<typeof readCliInstallConfig>>,
  ): Promise<"cancelled" | "ready">;
}

export interface ConnectorSchedulerPort {
  install(): Promise<void>;
  verify(): Promise<boolean>;
  repair(): Promise<void>;
  uninstall(): Promise<void>;
}

export interface SessionSpoolLifecyclePort {
  install(): Promise<void>;
  verify(): Promise<boolean>;
  repair(): Promise<void>;
  uninstall(): Promise<void>;
}

export interface DurableRuntimePort {
  install(): Promise<DurableRuntimeLaunch>;
  repair(): Promise<DurableRuntimeLaunch>;
  verify(): Promise<boolean>;
  uninstall(): Promise<void>;
  launch(): DurableRuntimeLaunch;
}

export type DurableRuntimeFactory = (
  config: CliInstallConfig,
) => DurableRuntimePort;

export interface ConnectorSyncPort {
  sync(
    config: CliInstallConfig,
    runtime: ReturnType<typeof installedRuntimeConfig>,
  ): Promise<
    readonly {
      readonly connectorInstanceId: string;
      readonly status: "ready" | "reauth-required";
      readonly code: "connector-ready" | "connector-reauth-required";
    }[]
  >;
}

export interface ConnectorCleanupPort {
  cleanup(config: CliInstallConfig): Promise<void>;
}

export interface ClientRegistrationHealthPort {
  verify(
    config: CliInstallConfig,
    launch: DurableRuntimeLaunch,
  ): Promise<boolean>;
}

export interface ConnectorAuthHealthPort {
  inspect(config: CliInstallConfig): Promise<"ready" | "reauth-required">;
}

export interface InstallBackupSmokeResult {
  readonly spaceKey: string;
  readonly status: "created-and-scratch-verified";
  readonly connectorAuthState: "reauth-required";
}

export interface InstallBackupSmokePort {
  run(
    config: CliInstallConfig,
    runtime: InstalledRuntimeConfig,
  ): Promise<readonly InstallBackupSmokeResult[]>;
}

export type ConnectorSchedulerFactory = (
  config: CliInstallConfig,
  launch: DurableRuntimeLaunch,
) => ConnectorSchedulerPort;

export type SessionSpoolFactory = (
  config: CliInstallConfig,
) => SessionSpoolLifecyclePort;

export interface CliExecutionResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
}

export async function executeCloudCommand(
  argv: readonly string[],
  dependencies: CliExecutionDependencies,
): Promise<CliExecutionResult> {
  try {
    const parsed = parseArguments(argv);
    const config = await readCliInstallConfig(parsed.configPath);
    if (parsed.command === "backup" || parsed.command === "restore")
      return await executeBackupCommand(
        parsed.command,
        parsed.spaceKey,
        config,
        dependencies,
      );
    const state = new NodeInstallerStateStore({
      directory: join(dependencies.stateDirectory, "state"),
    });
    const knownJournal = await state.load(config.installId);
    const credential =
      dependencies.credentialRef ?? (await acquireCredential(dependencies));
    const deployment =
      dependencies.deployment ??
      new ManifestCloudDeploymentPort({
        config: config.cloud,
        credentials: dependencies.vault,
        persistentCredentials: dependencies.persistentCredentials,
        state,
        fetch: dependencies.fetch,
        knownJournal,
      });
    const isolationSmoke =
      dependencies.isolationSmoke ??
      new RemoteIsolationSmoke(
        dependencies.persistentCredentials,
        dependencies.fetch,
      );
    const driver = new CloudflareProvisioningDriver({
      config: config.cloud,
      credentials: dependencies.vault,
      persistentCredentials: dependencies.persistentCredentials,
      deployment,
      fetch: dependencies.fetch,
      knownJournal,
      state,
      isolationSmoke,
      vectorConvergence: dependencies.cloudflareVectorConvergence,
    });
    const engine = new InstallerEngine({
      driver,
      state,
      hasher: new NodeJsonHasher(),
      clock: new NodeClock(),
      ids: new NodeIdGenerator(),
      leaseDurationMs: 60_000,
    });
    const request = {
      installId: config.installId,
      profile: config.profile,
      spaceDisplayNames: config.spaceDisplayNames,
      connectors: config.connectors,
      clients: config.clients,
    };
    if (parsed.command === "doctor") {
      try {
        const report = await executeDoctor({
          config,
          request,
          credential,
          driver,
          dependencies,
        });
        const supportBundle = buildSupportBundle({
          doctor: report,
          versions: { cli: "1.0.0", protocol: 1, stateSchema: 1 },
          flags: {
            cloudConfigured: true,
            schedulerEnabled: maintenanceEnabled(config),
            semanticEnabled: semanticEnabled(config),
          },
          counts: {
            configuredConnectors: config.connectors.length,
            configuredSpaces: config.spaceDisplayNames.length,
          },
        });
        return success("doctor", { report, supportBundle });
      } finally {
        await driver.releaseCredential(credential).catch(() => undefined);
        dependencies.vault.clear();
      }
    }
    const prepared = await engine.prepare(request, credential);
    const plan = prepared.plan;

    if (parsed.command === "plan") {
      await engine.releaseCredential(credential);
      return success("plan", { plan });
    }
    if (
      requiresConfirmation(parsed.command) &&
      parsed.confirmation !== plan.planHash &&
      !parsed.yes
    ) {
      await engine.releaseCredential(credential);
      throw cliError("confirmation-required");
    }
    const confirmation = parsed.yes
      ? plan.planHash
      : (parsed.confirmation ?? plan.planHash);
    if (parsed.command === "rollback" || parsed.command === "uninstall") {
      const durable = dependencies.durableRuntime?.(config);
      if (parsed.command === "uninstall" && durable === undefined)
        throw cliError("client-config-invalid");
      const launch = durable?.launch() ?? fallbackRuntimeLaunch();
      const spool = semanticEnabled(config)
        ? dependencies.sessionSpool?.(config)
        : undefined;
      if (parsed.command === "uninstall") {
        if (semanticEnabled(config) && spool === undefined)
          throw cliError("client-config-invalid");
        if (
          config.connectors.length > 0 &&
          dependencies.connectorCleanup === undefined
        )
          throw cliError("client-config-invalid");
        if (maintenanceEnabled(config)) {
          if (dependencies.connectorScheduler === undefined)
            throw cliError("client-config-invalid");
          await dependencies.connectorScheduler(config, launch).uninstall();
        }
      }
      const result = await engine.rollback(plan, confirmation, credential);
      if (parsed.command === "uninstall") {
        if (durable === undefined) throw cliError("client-config-invalid");
        await removeInstallationCredentials(config, dependencies);
        await unregisterClients(clientOptions(config, dependencies, launch));
        await dependencies.connectorCleanup?.cleanup(config);
        await spool?.uninstall();
        await durable.uninstall();
        await rm(
          join(dependencies.stateDirectory, `${config.installId}.config.json`),
          { force: true },
        );
      }
      if (parsed.command === "uninstall") {
        await rm(
          join(dependencies.stateDirectory, `${config.installId}.runtime.json`),
          { force: true },
        );
      }
      return success(parsed.command, {
        status: result.status,
        remainingResources: result.remainingResources.length,
      });
    }
    if (parsed.command === "verify") {
      const result = await engine.verify(plan, confirmation, credential);
      const runtime = await readInstalledRuntime(config, dependencies);
      await verifyInstalledCredentials(runtime, dependencies);
      const durable = dependencies.durableRuntime?.(config);
      const launch = durable?.launch() ?? fallbackRuntimeLaunch();
      if (durable === undefined || !(await durable.verify()))
        throw cliError("client-config-invalid");
      if (
        dependencies.clientRegistrationHealth === undefined ||
        !(await dependencies.clientRegistrationHealth.verify(config, launch))
      )
        throw cliError("client-config-invalid");
      if (semanticEnabled(config)) {
        if (
          dependencies.sessionSpool === undefined ||
          !(await dependencies.sessionSpool(config).verify())
        )
          throw cliError("client-config-invalid");
      }
      if (maintenanceEnabled(config)) {
        if (
          dependencies.connectorScheduler === undefined ||
          !(await dependencies.connectorScheduler(config, launch).verify())
        )
          throw cliError("client-config-invalid");
      }
      if (config.connectors.length > 0) {
        if (
          dependencies.connectorAuthHealth === undefined ||
          (await dependencies.connectorAuthHealth.inspect(config)) !== "ready"
        )
          throw cliError("connector-reauth-required");
      }
      return success("verify", { status: result.status });
    }

    const result =
      parsed.command === "repair" || parsed.command === "update"
        ? await engine.update(plan, confirmation, credential)
        : await engine.apply(plan, confirmation, credential);
    if (config.connectors.length > 0) {
      if (dependencies.connectorAuthorization === undefined) {
        throw cliError("deployment-unavailable");
      }
      if (
        (await dependencies.connectorAuthorization.authorize(config)) ===
        "cancelled"
      ) {
        throw cliError("input-cancelled");
      }
    }
    const runtimeConfig = installedRuntimeConfig(config);
    await writeRuntimeConfig(
      join(dependencies.stateDirectory, `${config.installId}.runtime.json`),
      runtimeConfig,
    );
    const rawConnectorHealth =
      config.connectors.length === 0
        ? []
        : await dependencies.connectorSync?.sync(config, runtimeConfig);
    if (config.connectors.length > 0 && rawConnectorHealth === undefined)
      throw cliError("deployment-unavailable");
    const connectorHealth = normalizeConnectorHealth(
      config,
      rawConnectorHealth ?? [],
    );
    if (connectorHealth?.some(({ status }) => status !== "ready") === true)
      throw cliError("connector-reauth-required");
    const backupSmoke = await executeInstallBackupSmoke(
      config,
      runtimeConfig,
      dependencies,
    );
    // Exercise the stateless backup path before opening several durable MCP
    // sessions. This keeps the install smoke on a fresh HTTP connection pool;
    // isolation still gates every local client mutation below.
    await isolationSmoke.verify(runtimeConfig);
    const durable = dependencies.durableRuntime?.(config);
    const launch =
      durable === undefined
        ? fallbackRuntimeLaunch()
        : parsed.command === "repair" || parsed.command === "update"
          ? await durable.repair()
          : await durable.install();
    if (semanticEnabled(config)) {
      const spool = dependencies.sessionSpool?.(config);
      if (spool === undefined) throw cliError("deployment-unavailable");
      if (parsed.command === "repair" || parsed.command === "update")
        await spool.repair();
      else await spool.install();
    }
    await registerClients(clientOptions(config, dependencies, launch));
    await writeCliInstallConfig(
      join(dependencies.stateDirectory, `${config.installId}.config.json`),
      config,
    );
    if (maintenanceEnabled(config)) {
      const scheduler = dependencies.connectorScheduler?.(config, launch);
      if (scheduler === undefined) throw cliError("deployment-unavailable");
      if (parsed.command === "repair" || parsed.command === "update")
        await scheduler.repair();
      else await scheduler.install();
    }
    return success(parsed.command, {
      status: result.status,
      ...(connectorHealth.length === 0 ? {} : { connectorHealth }),
      backupSmoke,
      ...manualMcpRegistrationOutput(config, launch),
    });
  } catch (error) {
    dependencies.vault.clear();
    const code =
      error instanceof CliRuntimeError || error instanceof InstallerError
        ? error.code
        : isCredentialUnavailableError(error)
          ? error.code
          : "operation-failed";
    return Object.freeze({
      exitCode: 1,
      stdout: `${JSON.stringify({ ok: false, code })}\n`,
      stderr: "",
    });
  }
}

async function removeInstallationCredentials(
  config: CliInstallConfig,
  dependencies: Pick<CliExecutionDependencies, "persistentCredentials">,
): Promise<void> {
  const keys = new Set([
    ...cloudflareInstallCredentialKeys(config),
    cloudRuntimeInternalCredentialKey(config.installId),
  ]);
  for (const key of keys) await dependencies.persistentCredentials.delete(key);
}

function clientOptions(
  config: Awaited<ReturnType<typeof readCliInstallConfig>>,
  dependencies: CliExecutionDependencies,
  launch: DurableRuntimeLaunch,
) {
  return {
    installId: config.installId,
    clients: config.clients,
    spaces: config.spaceDisplayNames.map((displayName, index) => ({
      key: `space-${index + 1}`,
      displayName,
    })),
    runner: dependencies.processRunner,
    receiptPath: join(
      dependencies.stateDirectory,
      `${config.installId}.clients.json`,
    ),
    claudeMcpConfigPath: dependencies.claudeMcpConfigPath,
    claudeSettingsPath: dependencies.claudeSettingsPath,
    instructionPath: dependencies.instructionPath,
    runtimeCommand: launch.command,
    runtimeScript: launch.argsPrefix[0],
  };
}

function fallbackRuntimeLaunch(): DurableRuntimeLaunch {
  const script = process.argv[1];
  if (script === undefined || !script.startsWith("/"))
    throw cliError("client-config-invalid");
  return Object.freeze({
    command: process.execPath,
    argsPrefix: Object.freeze([script] as const),
  });
}

function manualMcpRegistrationOutput(
  config: CliInstallConfig,
  launch: DurableRuntimeLaunch,
): Readonly<Record<string, unknown>> {
  if (!config.clients.includes("generic-mcp")) return {};
  return {
    manualMcpRegistrations: config.spaceDisplayNames.map(
      (_displayName, index) => {
        const spaceKey = `space-${index + 1}`;
        return {
          name: clientServerName(config.installId, spaceKey),
          transport: "stdio",
          command: launch.command,
          args: [
            launch.argsPrefix[0],
            "mcp-proxy",
            "--install-id",
            config.installId,
            "--space",
            spaceKey,
          ],
        };
      },
    ),
  };
}

function normalizeConnectorHealth(
  config: CliInstallConfig,
  values: readonly {
    readonly connectorInstanceId: string;
    readonly status: "ready" | "reauth-required";
    readonly code: "connector-ready" | "connector-reauth-required";
  }[],
) {
  const expected = [...config.connectorConfigs]
    .map(({ connectorInstanceId }) => connectorInstanceId)
    .sort();
  const actual = values
    .map(({ connectorInstanceId }) => connectorInstanceId)
    .sort();
  if (
    actual.length !== expected.length ||
    actual.some((id, index) => id !== expected[index]) ||
    values.some(
      ({ status, code }) =>
        (status === "ready" && code !== "connector-ready") ||
        (status === "reauth-required" && code !== "connector-reauth-required"),
    )
  )
    throw cliError("connector-unhealthy");
  return Object.freeze(
    values.map(({ connectorInstanceId, status, code }) =>
      Object.freeze({ connectorInstanceId, status, code }),
    ),
  );
}

function semanticEnabled(config: CliInstallConfig): boolean {
  return config.profile !== "exact-only";
}

function maintenanceEnabled(config: CliInstallConfig): boolean {
  return semanticEnabled(config) || config.connectors.length > 0;
}

function installedRuntimeConfig(
  config: Awaited<ReturnType<typeof readCliInstallConfig>>,
) {
  return {
    format: "memory-cortex/runtime-config" as const,
    version: 2 as const,
    accessDomain: config.cloud.accessDomain,
    installId: config.installId,
    endpoint: config.cloud.endpoint,
    profile: config.profile as "cloud-native" | "codex-hybrid" | "exact-only",
    ...(config.cloud.extractionModel === undefined
      ? {}
      : { extractionModel: config.cloud.extractionModel }),
    spaces: config.spaceDisplayNames.map((displayName, index) => ({
      key: `space-${index + 1}`,
      displayName,
      credentialKeys: {
        interactive: accessCredentialKey(
          config.installId,
          index,
          "interactive",
        ),
        ...(config.profile === "exact-only"
          ? {}
          : {
              sessionMiner: accessCredentialKey(
                config.installId,
                index,
                "session-miner",
              ),
            }),
        backup: accessCredentialKey(config.installId, index, "backup"),
        installAdmin: accessCredentialKey(
          config.installId,
          index,
          "install-admin",
        ),
        ...(config.connectors.length > 0
          ? { ingest: accessCredentialKey(config.installId, index, "ingest") }
          : {}),
      },
    })),
  };
}

async function executeBackupCommand(
  command: "backup" | "restore",
  spaceKey: string | undefined,
  config: CliInstallConfig,
  dependencies: CliExecutionDependencies,
): Promise<CliExecutionResult> {
  if (spaceKey === undefined) throw cliError("command-invalid");
  const runtime = await readInstalledRuntime(config, dependencies);
  runtimeSpace(runtime, spaceKey);
  const action = command === "backup" ? "create" : "verify-latest";
  const result = await executeRemoteBackup({
    runtime,
    spaceKey,
    action,
    credentials: dependencies.persistentCredentials,
    fetch: dependencies.fetch,
  });
  if (command === "backup") {
    return success("backup", {
      status: "created",
      spaceKey,
      backup: projectBackupResult(result),
    });
  }
  return success("restore", {
    status: "scratch-drill-verified",
    spaceKey,
    activeDataModified: false,
    connectorAuthState: "reauth-required",
    evidence: projectBackupResult(result),
  });
}

function projectBackupResult(result: BackupClientResult) {
  return Object.freeze({
    backupId: result.backupId,
    records: result.records,
    storedBytes: result.storedBytes,
    chainHead: result.chainHead,
    ...(result.manifestObjectKey === undefined
      ? {}
      : { manifestObjectKey: result.manifestObjectKey }),
  });
}

async function executeInstallBackupSmoke(
  config: CliInstallConfig,
  runtime: InstalledRuntimeConfig,
  dependencies: CliExecutionDependencies,
): Promise<readonly InstallBackupSmokeResult[]> {
  let raw: readonly InstallBackupSmokeResult[];
  try {
    raw =
      dependencies.installBackupSmoke === undefined
        ? await runRemoteInstallBackupSmoke(runtime, dependencies)
        : await dependencies.installBackupSmoke.run(config, runtime);
  } catch {
    throw cliError("verification-failed", true);
  }
  const expected = runtime.spaces.map(({ key }) => key).sort();
  const actual = raw.map(({ spaceKey }) => spaceKey).sort();
  if (
    expected.length !== actual.length ||
    expected.some((key, index) => key !== actual[index]) ||
    raw.some(
      ({ status, connectorAuthState }) =>
        status !== "created-and-scratch-verified" ||
        connectorAuthState !== "reauth-required",
    )
  )
    throw cliError("verification-failed", true);
  return Object.freeze(
    [...raw]
      .sort((left, right) => left.spaceKey.localeCompare(right.spaceKey))
      .map(({ spaceKey }) =>
        Object.freeze({
          spaceKey,
          status: "created-and-scratch-verified" as const,
          connectorAuthState: "reauth-required" as const,
        }),
      ),
  );
}

async function runRemoteInstallBackupSmoke(
  runtime: InstalledRuntimeConfig,
  dependencies: CliExecutionDependencies,
): Promise<readonly InstallBackupSmokeResult[]> {
  const results: InstallBackupSmokeResult[] = [];
  for (const space of runtime.spaces) {
    await executeInstallBackupAction(
      runtime,
      space.key,
      "create",
      dependencies,
    );
    await executeInstallBackupAction(
      runtime,
      space.key,
      "verify-latest",
      dependencies,
    );
    results.push({
      spaceKey: space.key,
      status: "created-and-scratch-verified",
      connectorAuthState: "reauth-required",
    });
  }
  return Object.freeze(results);
}

async function executeInstallBackupAction(
  runtime: InstalledRuntimeConfig,
  spaceKey: string,
  action: "create" | "verify-latest",
  dependencies: CliExecutionDependencies,
): Promise<BackupClientResult> {
  for (let attempt = 0; attempt < INSTALL_BACKUP_ATTEMPTS; attempt += 1) {
    try {
      return await executeRemoteBackup({
        runtime,
        spaceKey,
        action,
        credentials: dependencies.persistentCredentials,
        fetch: dependencies.fetch,
        timeoutMs: INSTALL_BACKUP_TIMEOUT_MS,
      });
    } catch (error) {
      if (attempt + 1 === INSTALL_BACKUP_ATTEMPTS) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
  }
  throw cliError("verification-failed", true);
}

async function readInstalledRuntime(
  config: CliInstallConfig,
  dependencies: CliExecutionDependencies,
): Promise<InstalledRuntimeConfig> {
  const runtime = await readRuntimeConfig(
    join(dependencies.stateDirectory, `${config.installId}.runtime.json`),
  );
  if (!sameInstalledRuntime(runtime, installedRuntimeConfig(config)))
    throw cliError("state-invalid");
  return runtime;
}

async function verifyInstalledCredentials(
  runtime: InstalledRuntimeConfig,
  dependencies: CliExecutionDependencies,
): Promise<void> {
  for (const space of runtime.spaces) {
    for (const key of Object.values(space.credentialKeys)) {
      if (key === undefined) continue;
      const value = await dependencies.persistentCredentials.get(key);
      try {
        if (!validInstalledAccessCredential(value))
          throw cliError("credential-unavailable");
      } finally {
        value.fill(0);
      }
    }
  }
}

function sameInstalledRuntime(
  actual: InstalledRuntimeConfig,
  expected: InstalledRuntimeConfig,
): boolean {
  if (
    actual.format !== expected.format ||
    actual.version !== expected.version ||
    actual.accessDomain !== expected.accessDomain ||
    actual.installId !== expected.installId ||
    actual.endpoint !== expected.endpoint ||
    actual.profile !== expected.profile ||
    actual.extractionModel !== expected.extractionModel ||
    actual.spaces.length !== expected.spaces.length
  )
    return false;
  return actual.spaces.every((space, index) => {
    const pinned = expected.spaces[index];
    return (
      pinned !== undefined &&
      space.key === pinned.key &&
      space.displayName === pinned.displayName &&
      JSON.stringify(
        Object.entries(space.credentialKeys).sort(([left], [right]) =>
          left.localeCompare(right),
        ),
      ) ===
        JSON.stringify(
          Object.entries(pinned.credentialKeys).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        )
    );
  });
}

async function executeDoctor(options: {
  readonly config: CliInstallConfig;
  readonly request: InstallRequest;
  readonly credential: ProvisioningCredentialRef;
  readonly driver: CloudflareProvisioningDriver;
  readonly dependencies: CliExecutionDependencies;
}) {
  const { config, dependencies } = options;
  const runtime = readInstalledRuntime(config, dependencies);
  let durable: DurableRuntimePort | undefined;
  let launch: DurableRuntimeLaunch | undefined;
  let sessionSpool: SessionSpoolLifecyclePort | undefined;
  try {
    durable = dependencies.durableRuntime?.(config);
    launch = durable?.launch() ?? fallbackRuntimeLaunch();
  } catch {
    durable = undefined;
    launch = undefined;
  }
  if (semanticEnabled(config)) {
    try {
      sessionSpool = dependencies.sessionSpool?.(config);
    } catch {
      sessionSpool = undefined;
    }
  }
  const checks: DoctorCheck[] = [
    {
      id: "provisioning-prerequisites",
      allowedCodes: [
        "prerequisites-ready",
        "prerequisites-manual",
        "prerequisites-unavailable",
      ],
      async run() {
        const report = await options.driver.probe(
          options.request,
          options.credential,
        );
        if (
          report.checks.length === 0 ||
          report.checks.some(({ status }) => status === "unavailable")
        )
          return doctorResult(
            "provisioning-prerequisites",
            "unavailable",
            "prerequisites-unavailable",
          );
        if (report.checks.some(({ status }) => status === "manual-required"))
          return doctorResult(
            "provisioning-prerequisites",
            "degraded",
            "prerequisites-manual",
          );
        return doctorResult(
          "provisioning-prerequisites",
          "healthy",
          "prerequisites-ready",
        );
      },
    },
    {
      id: "installed-runtime",
      allowedCodes: ["runtime-pinned", "runtime-unavailable"],
      async run() {
        try {
          await runtime;
          return doctorResult("installed-runtime", "healthy", "runtime-pinned");
        } catch {
          return doctorResult(
            "installed-runtime",
            "unavailable",
            "runtime-unavailable",
          );
        }
      },
    },
    {
      id: "installed-credentials",
      allowedCodes: ["credentials-ready", "credentials-unavailable"],
      async run() {
        try {
          const installed = await runtime;
          for (const space of installed.spaces) {
            for (const key of Object.values(space.credentialKeys)) {
              if (key === undefined) continue;
              const value = await dependencies.persistentCredentials.get(key);
              try {
                if (!validInstalledAccessCredential(value)) throw new Error();
              } finally {
                value.fill(0);
              }
            }
          }
          return doctorResult(
            "installed-credentials",
            "healthy",
            "credentials-ready",
          );
        } catch {
          return doctorResult(
            "installed-credentials",
            "unavailable",
            "credentials-unavailable",
          );
        }
      },
    },
    {
      id: "durable-runtime",
      allowedCodes: [
        "durable-runtime-ready",
        "durable-runtime-drift",
        "durable-runtime-unavailable",
      ],
      async run() {
        if (durable === undefined)
          return doctorResult(
            "durable-runtime",
            "unavailable",
            "durable-runtime-unavailable",
          );
        try {
          return (await durable.verify())
            ? doctorResult(
                "durable-runtime",
                "healthy",
                "durable-runtime-ready",
              )
            : doctorResult(
                "durable-runtime",
                "degraded",
                "durable-runtime-drift",
              );
        } catch {
          return doctorResult(
            "durable-runtime",
            "unavailable",
            "durable-runtime-unavailable",
          );
        }
      },
    },
    {
      id: "registered-clients",
      allowedCodes: ["clients-ready", "clients-drift", "clients-unavailable"],
      async run() {
        if (
          dependencies.clientRegistrationHealth === undefined ||
          launch === undefined
        )
          return doctorResult(
            "registered-clients",
            "unavailable",
            "clients-unavailable",
          );
        try {
          return (await dependencies.clientRegistrationHealth.verify(
            config,
            launch,
          ))
            ? doctorResult("registered-clients", "healthy", "clients-ready")
            : doctorResult("registered-clients", "degraded", "clients-drift");
        } catch {
          return doctorResult(
            "registered-clients",
            "unavailable",
            "clients-unavailable",
          );
        }
      },
    },
  ];
  if (semanticEnabled(config)) {
    checks.push({
      id: "session-spool",
      allowedCodes: [
        "session-spool-ready",
        "session-spool-drift",
        "session-spool-unavailable",
      ],
      async run() {
        if (sessionSpool === undefined)
          return doctorResult(
            "session-spool",
            "unavailable",
            "session-spool-unavailable",
          );
        try {
          return (await sessionSpool.verify())
            ? doctorResult("session-spool", "healthy", "session-spool-ready")
            : doctorResult("session-spool", "degraded", "session-spool-drift");
        } catch {
          return doctorResult(
            "session-spool",
            "unavailable",
            "session-spool-unavailable",
          );
        }
      },
    });
  }
  if (maintenanceEnabled(config)) {
    checks.push({
      id: "maintenance-scheduler",
      allowedCodes: [
        "scheduler-ready",
        "scheduler-drift",
        "scheduler-unavailable",
      ],
      async run() {
        if (
          dependencies.connectorScheduler === undefined ||
          launch === undefined
        )
          return doctorResult(
            "maintenance-scheduler",
            "unavailable",
            "scheduler-unavailable",
          );
        try {
          return (await dependencies
            .connectorScheduler(config, launch)
            .verify())
            ? doctorResult(
                "maintenance-scheduler",
                "healthy",
                "scheduler-ready",
              )
            : doctorResult(
                "maintenance-scheduler",
                "degraded",
                "scheduler-drift",
              );
        } catch {
          return doctorResult(
            "maintenance-scheduler",
            "unavailable",
            "scheduler-unavailable",
          );
        }
      },
    });
  }
  if (config.connectors.length > 0) {
    checks.push({
      id: "connector-auth",
      allowedCodes: [
        "connector-auth-ready",
        "connector-reauth-required",
        "connector-auth-unavailable",
      ],
      async run() {
        if (dependencies.connectorAuthHealth === undefined)
          return doctorResult(
            "connector-auth",
            "unavailable",
            "connector-auth-unavailable",
          );
        try {
          return (await dependencies.connectorAuthHealth.inspect(config)) ===
            "ready"
            ? doctorResult("connector-auth", "healthy", "connector-auth-ready")
            : doctorResult(
                "connector-auth",
                "degraded",
                "connector-reauth-required",
              );
        } catch {
          return doctorResult(
            "connector-auth",
            "unavailable",
            "connector-auth-unavailable",
          );
        }
      },
    });
  }
  checks.push({
    id: "backup-evidence",
    allowedCodes: ["backup-scratch-verified", "backup-evidence-unavailable"],
    async run(signal) {
      try {
        const installed = await runtime;
        const fetch: typeof globalThis.fetch = (input, init = {}) =>
          dependencies.fetch(input, {
            ...init,
            signal:
              init.signal === undefined || init.signal === null
                ? signal
                : AbortSignal.any([signal, init.signal]),
          });
        await Promise.all(
          installed.spaces.map((space) =>
            executeRemoteBackup({
              runtime: installed,
              spaceKey: space.key,
              action: "verify-latest",
              credentials: dependencies.persistentCredentials,
              fetch,
            }),
          ),
        );
        return doctorResult(
          "backup-evidence",
          "healthy",
          "backup-scratch-verified",
        );
      } catch {
        return doctorResult(
          "backup-evidence",
          "degraded",
          "backup-evidence-unavailable",
        );
      }
    },
  });
  return runDoctor(checks, {
    requiredCheckIds: checks.map(({ id }) => id),
  });
}

function doctorResult(
  id: string,
  status: "degraded" | "healthy" | "unavailable",
  code: string,
) {
  return Object.freeze({ id, status, code });
}

function validInstalledAccessCredential(value: Uint8Array): boolean {
  try {
    const parsed = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(value),
    ) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      return false;
    const credential = parsed as Record<string, unknown>;
    return (
      Object.keys(credential).sort().join(",") === "clientId,clientSecret" &&
      typeof credential["clientId"] === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(credential["clientId"]) &&
      typeof credential["clientSecret"] === "string" &&
      credential["clientSecret"].length >= 16 &&
      credential["clientSecret"].length <= 4_096 &&
      !credential["clientSecret"].includes("\u0000") &&
      !credential["clientSecret"].includes("\r") &&
      !credential["clientSecret"].includes("\n")
    );
  } catch {
    return false;
  }
}

async function acquireCredential(
  dependencies: CliExecutionDependencies,
): Promise<ProvisioningCredentialRef> {
  const bytes = await dependencies.secretInput.read("Cloudflare API token: ");
  try {
    return dependencies.vault.store("cloudflare", bytes);
  } finally {
    bytes.fill(0);
  }
}

function success(
  command: CloudCommand,
  data: Readonly<Record<string, unknown>>,
): CliExecutionResult {
  return Object.freeze({
    exitCode: 0,
    stdout: `${JSON.stringify({ ok: true, command, ...data })}\n`,
    stderr: "",
  });
}

interface ParsedArguments {
  readonly command: CloudCommand;
  readonly configPath: string;
  readonly confirmation?: string | undefined;
  readonly yes: boolean;
  readonly spaceKey?: string | undefined;
}

function parseArguments(argv: readonly string[]): ParsedArguments {
  if (
    argv.some((argument) =>
      /(?:api.?key|authorization|bearer|credential|password|secret|token)/i.test(
        argument,
      ),
    )
  )
    throw cliError("command-invalid");
  const command = argv[0];
  if (!COMMANDS.includes(command as CloudCommand))
    throw cliError("command-invalid");
  let index = 1;
  if (command === "init" && argv[index] === "cloud") index += 1;
  let configPath: string | undefined;
  let confirmation: string | undefined;
  let spaceKey: string | undefined;
  let yes = false;
  while (index < argv.length) {
    const option = argv[index++];
    if (option === "--config" && configPath === undefined)
      configPath = argv[index++];
    else if (option === "--confirm" && confirmation === undefined)
      confirmation = argv[index++];
    else if (option === "--space" && spaceKey === undefined)
      spaceKey = argv[index++];
    else if (option === "--yes" && !yes) yes = true;
    else throw cliError("command-invalid");
  }
  if (
    configPath === undefined ||
    configPath.length === 0 ||
    configPath.length > 4_096 ||
    [...configPath].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  )
    throw cliError("command-invalid");
  if (confirmation !== undefined && !/^sha256:[a-f0-9]{64}$/.test(confirmation))
    throw cliError("command-invalid");
  const remoteBackup = command === "backup" || command === "restore";
  if (
    remoteBackup
      ? confirmation !== undefined ||
        yes ||
        spaceKey === undefined ||
        !/^space-[1-9][0-9]*$/.test(spaceKey)
      : spaceKey !== undefined
  )
    throw cliError("command-invalid");
  return {
    command: command as CloudCommand,
    configPath,
    confirmation,
    yes,
    ...(spaceKey === undefined ? {} : { spaceKey }),
  };
}

function requiresConfirmation(command: CloudCommand): boolean {
  return (
    command !== "plan" &&
    command !== "doctor" &&
    command !== "backup" &&
    command !== "restore"
  );
}
