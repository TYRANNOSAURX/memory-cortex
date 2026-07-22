import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import {
  LocalSnapshotService,
  readLocalRestoreOwnershipMarker,
  type LocalSnapshotManifest,
} from "@memory-cortex/local-backup";
import {
  approveLocalFolderPreview,
  beginLocalFolderRetirement,
  completeLocalFolderRetirement,
  LocalFolderRuntimeError,
  openLocalFolderRuntime,
  previewLocalFolder,
  readLocalFolderRetirementStatus,
  type LocalFolderConfig,
  type LocalFolderSchedule,
  type LocalFolderSyncResult,
} from "@memory-cortex/local-connector-runtime";
import { retireLocalConnectorSources } from "@memory-cortex/local-runtime";
import { assertOpenAiCompatibleApiKey } from "@memory-cortex/adapters-openai-compatible";

import {
  clientServerName,
  rebindClients,
  registerClients,
  unregisterClients,
  verifyClientRegistrations,
  type ClientRegistrationOptions,
} from "./client-config.js";
import { runDoctor, type DoctorCheck, type DoctorReport } from "./doctor.js";
import type { DurableRuntimeLaunch } from "./durable-runtime.js";
import { CliRuntimeError, cliError } from "./errors.js";
import {
  withLocalLifecycleLock,
  type LocalLifecycleLock,
} from "./local-durable-runtime.js";
import {
  ensurePrivateStateDirectory,
  localProviderAuthRef,
  localRuntimeConfigPath,
  localRuntimeSpace,
  readLocalRuntimeConfig,
  recoverLocalRuntimeConfig,
  replaceLocalRuntimeConfig,
  writeLocalRuntimeConfig,
  type InstalledLocalRuntimeConfig,
  type LocalFolderConnectorConfig,
  type LocalRuntimeProfile,
} from "./local-runtime-config.js";
import {
  reconcileConfiguredLocalRestore,
  type ConfiguredLocalRuntime,
  type LocalRuntimeRole,
} from "./local-runtime-node.js";
import {
  completeLocalRestoreActivation,
  createLocalRestoreActivation,
  localRestoreActivationPath,
  localRestoreBindingSha256,
  localRestoreOwnership,
  markLocalRestoreCredentialsReset,
  readLocalRestoreActivation,
  requireMatchingActivation,
  type LocalRestoreActivationBinding,
  type LocalRestoreActivationState,
} from "./local-restore-activation.js";
import {
  isCredentialUnavailableError,
  type ChildProcessRunner,
  type PersistentCredentialPort,
} from "./os-credentials.js";
import type { SecretInput } from "./secret-input.js";

const LOCAL_COMMANDS = [
  "backup",
  "doctor",
  "folder",
  "init",
  "repair",
  "restore",
  "uninstall",
  "update",
  "verify",
] as const;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434/";
const DEFAULT_EMBEDDING_MODEL = "embeddinggemma:latest";
const DEFAULT_EMBEDDING_DIMENSIONS = 768;
const DEFAULT_OLLAMA_EXTRACTION_MODEL = "qwen3.5:4b";
const DEFAULT_CODEX_EXTRACTION_MODEL = "gpt-5.4-mini";

type LocalCommand = (typeof LOCAL_COMMANDS)[number];

export interface LocalCliExecutionResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
}

export interface LocalDurableRuntimePort {
  install(lock?: LocalLifecycleLock): Promise<DurableRuntimeLaunch>;
  repair(lock?: LocalLifecycleLock): Promise<DurableRuntimeLaunch>;
  update(lock?: LocalLifecycleLock): Promise<DurableRuntimeLaunch>;
  verify(): Promise<boolean>;
  uninstall(lock?: LocalLifecycleLock): Promise<void>;
  launch(): DurableRuntimeLaunch;
  vectorExtensionPath(): string;
}

export interface LocalSchedulerPort {
  install(): Promise<void>;
  verify(): Promise<boolean>;
  repair(): Promise<void>;
  uninstall(): Promise<void>;
}

export interface LocalCliExecutionDependencies {
  readonly stateDirectory: string;
  readonly homeDirectory: string;
  readonly processRunner: ChildProcessRunner;
  readonly platform: NodeJS.Platform;
  /** Defaults to process.versions.node; injectable for lifecycle gate tests. */
  readonly runtimeNodeVersion?: string | undefined;
  readonly durableRuntime: (
    config: InstalledLocalRuntimeConfig,
  ) => LocalDurableRuntimePort;
  readonly compose: (
    config: InstalledLocalRuntimeConfig,
    spaceKey: string,
    role: LocalRuntimeRole,
    vectorExtensionPath?: string,
  ) => Promise<ConfiguredLocalRuntime>;
  readonly persistentCredentials?: PersistentCredentialPort | undefined;
  readonly secretInput?: SecretInput | undefined;
  readonly scheduler?:
    | ((
        config: InstalledLocalRuntimeConfig,
        launch: DurableRuntimeLaunch,
      ) => LocalSchedulerPort)
    | undefined;
  readonly snapshots?: LocalSnapshotService | undefined;
  readonly claudeMcpConfigPath?: string | undefined;
  readonly claudeSettingsPath?: string | undefined;
  readonly instructionPath?: string | undefined;
  readonly now?: (() => Date) | undefined;
  readonly randomId?: (() => string) | undefined;
  /** Fault-injection seam used to prove crash-resumable activation stages. */
  readonly activationCheckpoint?:
    | ((
        step:
          | "restore"
          | "config"
          | "credentials"
          | "runtime"
          | "clients"
          | "scheduler",
      ) => Promise<void>)
    | undefined;
}

/** Executes only the local lifecycle. It imports no cloud runtime or provider. */
export async function executeLocalCommand(
  argv: readonly string[],
  dependencies: LocalCliExecutionDependencies,
): Promise<LocalCliExecutionResult> {
  try {
    assertLocalPlatform(dependencies.platform);
    const stateDirectory = await ensurePrivateStateDirectory(
      dependencies.stateDirectory,
    );
    const localDependencies =
      stateDirectory === dependencies.stateDirectory
        ? dependencies
        : { ...dependencies, stateDirectory };
    const parsed = parseLocalArguments(argv, localDependencies);
    if (parsed.command === "update")
      assertSupportedUpdateNodeVersion(
        localDependencies.runtimeNodeVersion ?? process.versions.node,
      );
    if (requiresLifecycleLock(parsed)) {
      return await withLocalLifecycleLock(
        {
          installId: parsed.installId,
          stateDirectory,
        },
        (lock) => dispatchLocalCommand(parsed, localDependencies, lock),
      );
    }
    return await dispatchLocalCommand(parsed, localDependencies);
  } catch (error) {
    return failure(error);
  }
}

function assertSupportedUpdateNodeVersion(version: string): void {
  // Keep the persistent launcher contract identical to package.json engines:
  // >=22.13.0 <23. Package-manager engine warnings are advisory, so the
  // explicit update boundary must enforce this before touching owned state.
  const match =
    /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.exec(
      version,
    );
  if (match === null || Number(match[1]) !== 22 || Number(match[2]) < 13)
    throw cliError("deployment-unavailable");
}

async function dispatchLocalCommand(
  parsed: ParsedLocalArguments,
  dependencies: LocalCliExecutionDependencies,
  lock?: LocalLifecycleLock,
): Promise<LocalCliExecutionResult> {
  switch (parsed.command) {
    case "init":
      return await initializeLocal(parsed, dependencies, lock);
    case "backup":
      return await backupLocal(parsed, dependencies);
    case "restore":
      return await restoreLocal(parsed, dependencies);
    case "doctor":
      return await doctorLocal(parsed.installId, dependencies);
    case "folder":
      return await folderLocal(parsed, dependencies);
    case "verify": {
      const report = await inspectLocal(parsed.installId, dependencies);
      if (report.status !== "healthy") throw cliError("verification-failed");
      return success("verify", { status: "healthy", report });
    }
    case "repair":
    case "update":
      return await repairLocal(
        parsed.command,
        parsed.installId,
        dependencies,
        lock,
      );
    case "uninstall":
      return await uninstallLocal(parsed, dependencies, lock);
  }
}

function requiresLifecycleLock(parsed: ParsedLocalArguments): parsed is Extract<
  ParsedLocalArguments,
  {
    command: "backup" | "folder" | "init" | "repair" | "uninstall" | "update";
  }
> {
  return ["backup", "folder", "init", "repair", "uninstall", "update"].includes(
    parsed.command,
  );
}

type ParsedLocalArguments =
  | ParsedLocalInit
  | ParsedLocalFolder
  | {
      readonly command: "backup";
      readonly installId: string;
      readonly destination: string;
    }
  | {
      readonly command: "restore";
      readonly source: string;
      readonly destination: string;
      readonly activate: boolean;
      readonly yes: boolean;
      readonly approvalDigest?: string | undefined;
    }
  | {
      readonly command: "doctor" | "repair" | "update" | "verify";
      readonly installId: string;
    }
  | {
      readonly command: "uninstall";
      readonly installId: string;
      readonly yes: boolean;
    };

interface ParsedLocalInit {
  readonly command: "init";
  readonly installId: string;
  readonly profile: LocalRuntimeProfile;
  readonly profileProvided: boolean;
  readonly dataRoot: string;
  readonly dataRootProvided: boolean;
  readonly spaces: readonly string[];
  readonly spacesProvided: boolean;
  readonly clients: readonly ("claude-code" | "codex" | "generic-mcp")[];
  readonly clientsProvided: boolean;
  readonly ollamaUrl: string;
  readonly embeddingUrl?: string | undefined;
  readonly extractionUrl?: string | undefined;
  readonly embeddingAuth: boolean;
  readonly extractionAuth: boolean;
  readonly embeddingModel: string;
  readonly embeddingDimensions: number;
  readonly extractionModel: string;
  readonly reasoningEffort: "high" | "low" | "medium" | "minimal" | "xhigh";
  readonly reenterProviderAuth: boolean;
  readonly yes: boolean;
}

type ParsedLocalFolder =
  | ParsedLocalFolderProposal
  | {
      readonly command: "folder";
      readonly action: "preview";
      readonly installId: string;
      readonly connectorId: string;
    }
  | {
      readonly command: "folder";
      readonly action: "status" | "sync";
      readonly installId: string;
      readonly connectorId?: string | undefined;
    }
  | {
      readonly command: "folder";
      readonly action: "changes";
      readonly installId: string;
      readonly connectorId: string;
      readonly maxPathSamples?: number | undefined;
    }
  | {
      readonly command: "folder";
      readonly action: "approve";
      readonly installId: string;
      readonly connectorId: string;
      readonly approvalDigest: string;
    }
  | {
      readonly command: "folder";
      readonly action: "pause";
      readonly installId: string;
      readonly connectorId: string;
    }
  | {
      readonly command: "folder";
      readonly action: "disconnect";
      readonly installId: string;
      readonly connectorId: string;
      readonly yes: boolean;
    }
  | {
      readonly command: "folder";
      readonly action: "resume";
      readonly installId: string;
      readonly connectorId: string;
      readonly intervalMs?: number | undefined;
    };

interface ParsedLocalFolderProposal {
  readonly command: "folder";
  readonly action: "add" | "preview";
  readonly installId: string;
  readonly spaceKey: string;
  readonly config: LocalFolderConfig;
  readonly schedule: LocalFolderSchedule;
  readonly approvalDigest?: string | undefined;
}

async function initializeLocal(
  parsed: ParsedLocalInit,
  dependencies: LocalCliExecutionDependencies,
  lock?: LocalLifecycleLock,
): Promise<LocalCliExecutionResult> {
  if (!parsed.yes) throw cliError("confirmation-required");
  const path = localRuntimeConfigPath(
    dependencies.stateDirectory,
    parsed.installId,
  );
  const existing = await pathExists(path);
  if (!existing && parsed.reenterProviderAuth)
    throw cliError("command-invalid");
  let config: InstalledLocalRuntimeConfig;
  if (existing) {
    config = await readLocalRuntimeConfig(path);
    assertRequestedConfiguration(config, parsed);
    await assertOwnedDataRoot(config.dataRoot, dependencies);
  } else {
    const clients = parsed.clientsProvided
      ? parsed.clients
      : await detectClients(dependencies.processRunner);
    const dataRoot = await prepareNewDataRoot(parsed.dataRoot, dependencies);
    config = createLocalConfig(parsed, clients, dataRoot, dependencies);
    await writeLocalRuntimeConfig(path, config);
  }

  if (parsed.reenterProviderAuth && config.profile !== "openai-compatible")
    throw cliError("command-invalid");
  await provisionLocalProviderAuth(config, dependencies, {
    forceReentry: parsed.reenterProviderAuth,
  });

  const durable = dependencies.durableRuntime(config);
  const launch = existing
    ? await durable.repair(lock)
    : await durable.install(lock);
  const vectorPath =
    config.profile === "exact-only" ? undefined : durable.vectorExtensionPath();
  await smokeLocalRuntime(config, vectorPath, dependencies);
  await registerClients(clientOptions(config, launch, dependencies));
  const scheduler = localMaintenanceEnabled(config)
    ? requireScheduler(config, launch, dependencies)
    : undefined;
  if (scheduler !== undefined) {
    if (existing) await scheduler.repair();
    else await scheduler.install();
  }
  if (!existing) await localSnapshotSmoke(config, dependencies);
  const report = await inspectLocal(config.installId, dependencies);
  if (report.status !== "healthy") throw cliError("verification-failed");
  return success("init", {
    mode: "local",
    status: existing ? "repaired" : "installed",
    providerCredentialsReentered: parsed.reenterProviderAuth,
    installId: config.installId,
    profile: config.profile,
    dataRoot: config.dataRoot,
    spaces: config.spaces.map(({ key, displayName }) => ({ key, displayName })),
    models:
      config.profile === "exact-only"
        ? null
        : {
            embedding: config.embedding?.model,
            extraction: config.extraction?.model,
          },
    report,
    ...manualRegistrations(config, launch),
  });
}

async function repairLocal(
  command: "repair" | "update",
  installId: string,
  dependencies: LocalCliExecutionDependencies,
  lock?: LocalLifecycleLock,
): Promise<LocalCliExecutionResult> {
  const config = await installedConfig(installId, dependencies);
  await assertOwnedDataRoot(config.dataRoot, dependencies);
  const durable = dependencies.durableRuntime(config);
  const launch =
    command === "update"
      ? await durable.update(lock)
      : await durable.repair(lock);
  const vectorPath =
    config.profile === "exact-only" ? undefined : durable.vectorExtensionPath();
  await probeLocalRuntime(config, vectorPath, dependencies);
  if (command === "update")
    await rebindClients(clientOptions(config, launch, dependencies));
  else await registerClients(clientOptions(config, launch, dependencies));
  if (localMaintenanceEnabled(config)) {
    await requireScheduler(config, launch, dependencies).repair();
  }
  const report = await inspectLocal(installId, dependencies);
  if (report.status !== "healthy") throw cliError("verification-failed");
  return success(command, { mode: "local", status: "healthy", report });
}

async function uninstallLocal(
  parsed: Extract<ParsedLocalArguments, { command: "uninstall" }>,
  dependencies: LocalCliExecutionDependencies,
  lock?: LocalLifecycleLock,
): Promise<LocalCliExecutionResult> {
  if (!parsed.yes) throw cliError("confirmation-required");
  const config = await installedConfig(parsed.installId, dependencies);
  const durable = dependencies.durableRuntime(config);
  const launch = durable.launch();
  if (localMaintenanceEnabled(config)) {
    await requireScheduler(config, launch, dependencies).uninstall();
  }
  await unregisterClients(clientOptions(config, launch, dependencies));
  await durable.uninstall(lock);
  return success("uninstall", {
    mode: "local",
    status: "uninstalled",
    dataPreserved: true,
    dataRoot: config.dataRoot,
    configPreserved: true,
  });
}

async function backupLocal(
  parsed: Extract<ParsedLocalArguments, { command: "backup" }>,
  dependencies: LocalCliExecutionDependencies,
): Promise<LocalCliExecutionResult> {
  const config = await installedConfig(parsed.installId, dependencies);
  await assertOwnedDataRoot(config.dataRoot, dependencies);
  const result = await snapshotService(dependencies).create({
    sourceRoot: config.dataRoot,
    snapshotRoot: parsed.destination,
    recoveryMetadata: config,
  });
  return success("backup", {
    mode: "local",
    status: "created-and-verified",
    snapshotRoot: parsed.destination,
    files: result.files,
    bytes: result.bytes,
  });
}

async function restoreLocal(
  parsed: Extract<ParsedLocalArguments, { command: "restore" }>,
  dependencies: LocalCliExecutionDependencies,
): Promise<LocalCliExecutionResult> {
  const snapshots = snapshotService(dependencies);
  if (!parsed.activate) {
    const result = await snapshots.restore({
      snapshotRoot: parsed.source,
      targetRoot: parsed.destination,
    });
    return success("restore", {
      mode: "local",
      status: "restored-to-new-root",
      targetRoot: result.targetRoot,
      files: result.files,
      bytes: result.bytes,
      requiresProjectionReconcile: result.requiresProjectionReconcile,
      activeDataModified: false,
    });
  }

  const snapshotRoot = await realpath(parsed.source);
  const targetRoot = await canonicalNewDataRoot(parsed.destination);
  assertDedicatedDataRoot(targetRoot, dependencies);
  const verification = await snapshots.verify({ snapshotRoot });
  const metadata = verification.manifest.recoveryMetadata;
  if (metadata === undefined) throw cliError("snapshot-recovery-unavailable");
  const recovered = recoverLocalRuntimeConfig(metadata, targetRoot);
  const recoveredConfigPath = localRuntimeConfigPath(
    dependencies.stateDirectory,
    recovered.installId,
  );
  const snapshotIdentity = restoreSnapshotIdentity(verification.manifest);
  const approvalDigest = restoreActivationDigest(recovered, snapshotIdentity);
  const activationBinding: LocalRestoreActivationBinding = Object.freeze({
    installId: recovered.installId,
    snapshotRoot,
    targetRoot,
    approvalDigest,
    configSha256: localRestoreBindingSha256(recovered),
    snapshotIdentitySha256: localRestoreBindingSha256(snapshotIdentity),
  });
  const activationPath = localRestoreActivationPath(
    dependencies.stateDirectory,
    recovered.installId,
    approvalDigest,
  );
  const existingActivation = await readLocalRestoreActivation(activationPath);
  const pendingActivation =
    existingActivation === null
      ? null
      : await requireMatchingActivation(activationPath, activationBinding);
  let activationWasResumed = pendingActivation !== null;
  await assertRestoreActivationArtifacts(
    pendingActivation,
    activationBinding,
    recovered,
    recoveredConfigPath,
    verification.manifest,
    dependencies,
  );
  const preview = restoreActivationPreview(
    recovered,
    snapshotIdentity,
    approvalDigest,
  );
  if (!parsed.yes) {
    return success("restore", {
      mode: "local",
      status: "activation-approval-required",
      snapshotRoot: parsed.source,
      targetRoot,
      activeDataModified: false,
      resumableActivation: pendingActivation !== null,
      ...preview,
    });
  }
  if (parsed.approvalDigest === undefined)
    throw cliError("restore-consent-required");
  if (parsed.approvalDigest !== approvalDigest)
    throw cliError("restore-consent-drift");

  return withLocalLifecycleLock(
    {
      installId: recovered.installId,
      stateDirectory: dependencies.stateDirectory,
    },
    async (lock) => {
      const configPath = recoveredConfigPath;
      let activation = await readLocalRestoreActivation(activationPath);
      if (activation === null) {
        if ((await pathExists(targetRoot)) || (await pathExists(configPath)))
          throw cliError("client-config-conflict");
        activation = await createLocalRestoreActivation(
          activationPath,
          activationBinding,
          (dependencies.now ?? (() => new Date()))(),
          dependencies.randomId,
        );
      } else {
        activationWasResumed = true;
        activation = await requireMatchingActivation(
          activationPath,
          activationBinding,
        );
      }
      await assertRestoreActivationArtifacts(
        activation,
        activationBinding,
        recovered,
        configPath,
        verification.manifest,
        dependencies,
      );

      const ownership = localRestoreOwnership(activation);
      const result = (await pathExists(targetRoot))
        ? {
            ...verification,
            targetRoot,
            requiresProjectionReconcile: true as const,
          }
        : await snapshots.restore({
            snapshotRoot,
            targetRoot,
            expectedManifest: verification.manifest,
            ownership,
          });
      await assertOwnedDataRoot(result.targetRoot, dependencies);
      await assertRestoreTargetOwnership(
        targetRoot,
        activation,
        verification.manifest,
      );
      await dependencies.activationCheckpoint?.("restore");
      if (await pathExists(configPath)) {
        const current = await readLocalRuntimeConfig(configPath);
        if (JSON.stringify(current) !== JSON.stringify(recovered))
          throw cliError("client-config-conflict");
      } else {
        await writeLocalRuntimeConfig(configPath, recovered);
      }
      await dependencies.activationCheckpoint?.("config");
      if (!activation.credentialsReset) {
        await resetLocalProviderAuth(recovered, dependencies);
        activation = await markLocalRestoreCredentialsReset(
          activationPath,
          activation,
        );
      }
      await provisionLocalProviderAuth(recovered, dependencies, {
        forceReentry: activation.status === "activating",
      });
      await dependencies.activationCheckpoint?.("credentials");
      const durable = dependencies.durableRuntime(recovered);
      const launch = await durable.install(lock);
      await dependencies.activationCheckpoint?.("runtime");
      const vectorPath =
        recovered.profile === "exact-only"
          ? undefined
          : durable.vectorExtensionPath();
      await reconcileConfiguredLocalRestore(
        recovered,
        vectorPath,
        dependencies.persistentCredentials,
      );
      await smokeLocalRuntime(recovered, vectorPath, dependencies);
      await registerClients(clientOptions(recovered, launch, dependencies));
      await dependencies.activationCheckpoint?.("clients");
      if (localMaintenanceEnabled(recovered)) {
        await requireScheduler(recovered, launch, dependencies).install();
      }
      await dependencies.activationCheckpoint?.("scheduler");
      const report = await inspectLocal(recovered.installId, dependencies);
      if (report.status !== "healthy") throw cliError("verification-failed");
      activation = await completeLocalRestoreActivation(
        activationPath,
        activation,
      );
      return success("restore", {
        mode: "local",
        status: "activated",
        targetRoot: result.targetRoot,
        installId: recovered.installId,
        profile: recovered.profile,
        files: result.files,
        bytes: result.bytes,
        projectionReconciled: true,
        activeDataModified: true,
        activationResumed: activationWasResumed,
        activationState: activation.status,
        providerCredentialsRestored: false,
        report,
        ...manualRegistrations(recovered, launch),
      });
    },
  );
}

async function assertRestoreActivationArtifacts(
  activation: LocalRestoreActivationState | null,
  binding: LocalRestoreActivationBinding,
  config: InstalledLocalRuntimeConfig,
  configPath: string,
  manifest: LocalSnapshotManifest,
  dependencies: LocalCliExecutionDependencies,
): Promise<void> {
  const targetExists = await pathExists(binding.targetRoot);
  const configExists = await pathExists(configPath);
  if (activation === null) {
    if (targetExists || configExists) throw cliError("client-config-conflict");
    return;
  }
  if (targetExists) {
    await assertOwnedDataRoot(binding.targetRoot, dependencies);
    await assertRestoreTargetOwnership(
      binding.targetRoot,
      activation,
      manifest,
    );
  }
  if (configExists) {
    const current = await readLocalRuntimeConfig(configPath);
    if (JSON.stringify(current) !== JSON.stringify(config))
      throw cliError("client-config-conflict");
  }
}

async function assertRestoreTargetOwnership(
  targetRoot: string,
  activation: LocalRestoreActivationState,
  manifest: LocalSnapshotManifest,
): Promise<void> {
  try {
    const marker = await readLocalRestoreOwnershipMarker(targetRoot);
    if (
      marker === null ||
      marker.activationId !== activation.activationId ||
      marker.bindingSha256 !== activation.approvalDigest ||
      marker.snapshotId !== manifest.snapshotId ||
      marker.canonicalSha256 !== manifest.canonicalSha256
    )
      throw cliError("client-config-conflict");
  } catch (error) {
    if (error instanceof CliRuntimeError) throw error;
    throw cliError("client-config-conflict");
  }
}

async function resetLocalProviderAuth(
  config: InstalledLocalRuntimeConfig,
  dependencies: LocalCliExecutionDependencies,
): Promise<void> {
  if (config.profile !== "openai-compatible") return;
  const authRefs = [
    config.embedding?.provider === "openai-compatible"
      ? config.embedding.authRef
      : undefined,
    config.extraction?.provider === "openai-compatible"
      ? config.extraction.authRef
      : undefined,
  ].filter((value): value is string => value !== undefined);
  if (authRefs.length === 0) return;
  const credentials = dependencies.persistentCredentials;
  if (credentials === undefined) throw cliError("credential-unavailable");
  for (const authRef of authRefs) await credentials.delete(authRef);
}

async function folderLocal(
  parsed: ParsedLocalFolder,
  dependencies: LocalCliExecutionDependencies,
): Promise<LocalCliExecutionResult> {
  const config = await installedConfig(parsed.installId, dependencies);
  await assertOwnedDataRoot(config.dataRoot, dependencies);
  const durable = dependencies.durableRuntime(config);
  const vectorPath =
    config.profile === "exact-only" ? undefined : durable.vectorExtensionPath();

  if (parsed.action === "preview") {
    const proposal =
      "config" in parsed
        ? parsed
        : existingFolderProposal(config, parsed.connectorId);
    assertFolderIdentityAvailable(
      config,
      proposal.spaceKey,
      proposal.config.connectorInstanceId,
    );
    const preview = await previewConfiguredFolder(
      config,
      proposal.spaceKey,
      proposal.config,
      vectorPath,
      dependencies,
    );
    return success("folder", {
      action: "preview",
      mode: "local",
      installId: config.installId,
      preview,
      consent: {
        scope: "canonical-roots-and-policy",
        inventoryInformational: true,
        approveWith: preview.bindingDigest,
      },
    });
  }

  if (parsed.action === "add") {
    assertFolderIdentityAvailable(
      config,
      parsed.spaceKey,
      parsed.config.connectorInstanceId,
    );
    const preview = await previewConfiguredFolder(
      config,
      parsed.spaceKey,
      parsed.config,
      vectorPath,
      dependencies,
    );
    assertApprovedDigest(preview.bindingDigest, parsed.approvalDigest);
    const current = config.folders.find(
      ({ config: folder }) =>
        folder.connectorInstanceId === parsed.config.connectorInstanceId,
    );
    let installed = config;
    let status: "already-configured" | "configured" = "already-configured";
    if (current === undefined) {
      const approval = approveLocalFolderPreview(preview);
      installed = {
        ...config,
        folders: [
          ...config.folders,
          {
            spaceKey: parsed.spaceKey,
            config: parsed.config,
            approval,
            schedule: parsed.schedule,
          },
        ],
      };
      await replaceLocalRuntimeConfig(
        localRuntimeConfigPath(dependencies.stateDirectory, config.installId),
        config,
        installed,
      );
      status = "configured";
    } else if (
      current.spaceKey !== parsed.spaceKey ||
      !sameJson(current.config, parsed.config) ||
      !sameJson(current.schedule, parsed.schedule) ||
      current.approval.bindingDigest !== preview.bindingDigest
    ) {
      throw cliError("client-config-conflict");
    }

    const folder = requireFolder(installed, parsed.config.connectorInstanceId);
    const initialSync = await syncConfiguredFolder(
      installed,
      folder,
      vectorPath,
      dependencies,
    );
    const launch = durable.launch();
    const scheduler = requireScheduler(installed, launch, dependencies);
    if (status === "configured" && !localMaintenanceEnabled(config))
      await scheduler.install();
    else await scheduler.repair();
    if (initialSync.outcome === "failed") throw cliError("connector-unhealthy");
    return success("folder", {
      action: "add",
      mode: "local",
      status,
      connectorInstanceId: folder.config.connectorInstanceId,
      spaceKey: folder.spaceKey,
      schedule: folder.schedule,
      initialSync,
    });
  }

  if (parsed.action === "status" || parsed.action === "sync") {
    const selected = selectedFolders(config, parsed.connectorId);
    if (parsed.action === "sync") {
      const results: {
        readonly spaceKey: string;
        readonly result: LocalFolderSyncResult;
      }[] = [];
      for (const folder of selected) {
        results.push({
          spaceKey: folder.spaceKey,
          result: await syncConfiguredFolder(
            config,
            folder,
            vectorPath,
            dependencies,
          ),
        });
      }
      if (results.some(({ result }) => result.outcome === "failed"))
        throw cliError("connector-unhealthy");
      return success("folder", {
        action: "sync",
        mode: "local",
        folders: results,
      });
    }
    const statuses = [];
    for (const folder of selected) {
      statuses.push(
        await inspectConfiguredFolder(config, folder, vectorPath, dependencies),
      );
    }
    return success("folder", {
      action: "status",
      mode: "local",
      folders: statuses,
    });
  }

  if (parsed.action === "changes" || parsed.action === "approve") {
    const folder = requireFolder(config, parsed.connectorId);
    const runtime = await openConfiguredFolder(
      config,
      folder,
      vectorPath,
      dependencies,
    );
    try {
      if (parsed.action === "changes") {
        const proposal = await runtime.changes({
          includePathSamples: true,
          ...(parsed.maxPathSamples === undefined
            ? {}
            : { maxPathSamples: parsed.maxPathSamples }),
        });
        return success("folder", {
          action: "changes",
          mode: "local",
          connectorInstanceId: parsed.connectorId,
          proposal,
          ...(proposal === null
            ? {}
            : { approveWith: proposal.approvalDigest }),
        });
      }
      await runtime.approveChange(parsed.approvalDigest);
      const result = await runtime.sync();
      if (result.outcome === "failed") throw cliError("connector-unhealthy");
      const replacementDigest =
        result.outcome === "paused"
          ? result.pendingChange?.approvalDigest
          : undefined;
      return success("folder", {
        action: "approve",
        mode: "local",
        connectorInstanceId: parsed.connectorId,
        approvedDigest: parsed.approvalDigest,
        status:
          result.outcome === "synced"
            ? "consumed"
            : replacementDigest !== undefined &&
                replacementDigest !== parsed.approvalDigest
              ? "target-changed"
              : "retry-required",
        ...(replacementDigest === undefined ||
        replacementDigest === parsed.approvalDigest
          ? {}
          : { approveWith: replacementDigest }),
        result,
      });
    } catch (error) {
      throw folderCliError(error);
    } finally {
      await runtime.close();
    }
  }

  if (parsed.action === "disconnect") {
    if (!parsed.yes) throw cliError("confirmation-required");
    const folder = config.folders.find(
      ({ config: candidate }) =>
        candidate.connectorInstanceId === parsed.connectorId,
    );
    if (folder === undefined) {
      return await confirmCompletedFolderDisconnect(
        config,
        parsed.connectorId,
        durable,
        vectorPath,
        dependencies,
      );
    }
    const space = localRuntimeSpace(config, folder.spaceKey);
    let status: ReturnType<typeof readLocalFolderRetirementStatus> | undefined;
    try {
      status = readLocalFolderRetirementStatus({
        root: config.dataRoot,
        spaceId: space.spaceId,
        connectorInstanceId: parsed.connectorId,
      });
    } catch (error) {
      if (
        !(error instanceof LocalFolderRuntimeError) ||
        error.code !== "configuration-invalid"
      ) {
        throw folderCliError(error);
      }
    }
    const startedAt =
      status?.retirement?.startedAt ??
      (dependencies.now ?? (() => new Date()))().toISOString();
    const retirementId =
      status?.retirement?.retirementId ??
      `folder-retirement-${createHash("sha256")
        .update((dependencies.randomId ?? randomUUID)())
        .digest("hex")}`;
    let fenced: ReturnType<typeof beginLocalFolderRetirement>;
    try {
      fenced = beginLocalFolderRetirement({
        root: config.dataRoot,
        spaceId: space.spaceId,
        connectorInstanceId: parsed.connectorId,
        retirementId,
        observedAt: startedAt,
        initialize: {
          approval: folder.approval,
          schedule: folder.schedule,
        },
      });
    } catch (error) {
      throw folderCliError(error);
    }
    if (fenced.retirement === undefined) throw cliError("state-invalid");

    const configured = await dependencies.compose(
      config,
      folder.spaceKey,
      "admin",
      vectorPath,
    );
    let retirement: Awaited<ReturnType<typeof retireLocalConnectorSources>>;
    try {
      retirement = await retireLocalConnectorSources(configured.runtime, {
        connectorId: parsed.connectorId,
        retirementId,
        observedAt: fenced.retirement.startedAt,
      });
    } catch (error) {
      throw folderCliError(error);
    } finally {
      await configured.close();
    }

    let retired: ReturnType<typeof completeLocalFolderRetirement>;
    try {
      const completedAt = completionTimestamp(
        fenced.retirement.startedAt,
        dependencies,
      );
      retired = completeLocalFolderRetirement({
        root: config.dataRoot,
        spaceId: space.spaceId,
        connectorInstanceId: parsed.connectorId,
        retirementId,
        observedAt: completedAt,
      });
    } catch (error) {
      throw folderCliError(error);
    }
    const next = {
      ...config,
      folders: config.folders.filter(
        ({ config: candidate }) =>
          candidate.connectorInstanceId !== parsed.connectorId,
      ),
    };
    const scheduler = requireScheduler(config, durable.launch(), dependencies);
    if (localMaintenanceEnabled(next)) await scheduler.repair();
    else await scheduler.uninstall();
    await replaceLocalRuntimeConfig(
      localRuntimeConfigPath(dependencies.stateDirectory, config.installId),
      config,
      next,
    );
    return success("folder", {
      action: "disconnect",
      mode: "local",
      status: "retired",
      connectorInstanceId: parsed.connectorId,
      spaceKey: folder.spaceKey,
      retirement,
      fence: retired,
      immutableLedgerHistoryRetained: true,
      connectorIdentityReusable: false,
    });
  }

  if (parsed.action === "pause" || parsed.action === "resume") {
    const folder = requireFolder(config, parsed.connectorId);
    const schedule = {
      enabled: parsed.action === "resume",
      intervalMs:
        parsed.action === "resume" && parsed.intervalMs !== undefined
          ? parsed.intervalMs
          : folder.schedule.intervalMs,
      revision: (folder.schedule.revision ?? 0) + 1,
    } as const;
    const replacement = { ...folder, schedule };
    const next = replaceFolder(config, replacement);
    await replaceLocalRuntimeConfig(
      localRuntimeConfigPath(dependencies.stateDirectory, config.installId),
      config,
      next,
    );
    const runtime = await openConfiguredFolder(
      next,
      replacement,
      vectorPath,
      dependencies,
    );
    try {
      runtime.setSchedule(schedule);
    } finally {
      await runtime.close();
    }
    await requireScheduler(next, durable.launch(), dependencies).repair();
    return success("folder", {
      action: parsed.action,
      mode: "local",
      connectorInstanceId: parsed.connectorId,
      schedule,
    });
  }

  // Destructive-change confirmation and canonical retirement require the
  // durable one-shot change/retirement protocols. They are intentionally not
  // exposed as config-only operations.
  throw cliError("command-invalid");
}

async function confirmCompletedFolderDisconnect(
  config: InstalledLocalRuntimeConfig,
  connectorId: string,
  durable: LocalDurableRuntimePort,
  vectorPath: string | undefined,
  dependencies: LocalCliExecutionDependencies,
): Promise<LocalCliExecutionResult> {
  const matches: Array<{
    readonly space: InstalledLocalRuntimeConfig["spaces"][number];
    readonly status: ReturnType<typeof readLocalFolderRetirementStatus>;
  }> = [];
  for (const space of config.spaces) {
    try {
      const status = readLocalFolderRetirementStatus({
        root: config.dataRoot,
        spaceId: space.spaceId,
        connectorInstanceId: connectorId,
      });
      if (status.state === "retired" && status.retirement !== undefined) {
        matches.push({ space, status });
      }
    } catch (error) {
      if (
        error instanceof LocalFolderRuntimeError &&
        error.code === "configuration-invalid"
      ) {
        continue;
      }
      throw folderCliError(error);
    }
  }
  if (matches.length === 0) throw cliError("folder-not-found");
  if (matches.length !== 1) throw cliError("state-invalid");
  const match = matches[0];
  if (match === undefined || match.status.retirement === undefined)
    throw cliError("state-invalid");

  const configured = await dependencies.compose(
    config,
    match.space.key,
    "admin",
    vectorPath,
  );
  let retirement: Awaited<ReturnType<typeof retireLocalConnectorSources>>;
  try {
    retirement = await retireLocalConnectorSources(configured.runtime, {
      connectorId,
      retirementId: match.status.retirement.retirementId,
      observedAt: match.status.retirement.startedAt,
    });
  } catch (error) {
    throw folderCliError(error);
  } finally {
    await configured.close();
  }
  const fence = completeLocalFolderRetirement({
    root: config.dataRoot,
    spaceId: match.space.spaceId,
    connectorInstanceId: connectorId,
    retirementId: match.status.retirement.retirementId,
    observedAt:
      match.status.retirement.completedAt ?? match.status.retirement.startedAt,
  });
  const scheduler = requireScheduler(config, durable.launch(), dependencies);
  if (localMaintenanceEnabled(config)) await scheduler.repair();
  else await scheduler.uninstall();
  return success("folder", {
    action: "disconnect",
    mode: "local",
    status: "retired",
    connectorInstanceId: connectorId,
    spaceKey: match.space.key,
    retirement,
    fence,
    immutableLedgerHistoryRetained: true,
    connectorIdentityReusable: false,
  });
}

async function previewConfiguredFolder(
  config: InstalledLocalRuntimeConfig,
  spaceKey: string,
  folder: LocalFolderConfig,
  vectorPath: string | undefined,
  dependencies: LocalCliExecutionDependencies,
) {
  const configured = await dependencies.compose(
    config,
    spaceKey,
    "connector",
    vectorPath,
  );
  try {
    return await previewLocalFolder(configured.runtime.space, folder);
  } catch (error) {
    throw folderCliError(error);
  } finally {
    await configured.close();
  }
}

async function openConfiguredFolder(
  config: InstalledLocalRuntimeConfig,
  folder: LocalFolderConnectorConfig,
  vectorPath: string | undefined,
  dependencies: LocalCliExecutionDependencies,
) {
  const configured = await dependencies.compose(
    config,
    folder.spaceKey,
    "connector",
    vectorPath,
  );
  try {
    const runtime = await openLocalFolderRuntime({
      root: config.dataRoot,
      target: configured.runtime,
      config: folder.config,
      approval: folder.approval,
      schedule: folder.schedule,
    });
    let closed = false;
    return {
      connectorInstanceId: runtime.connectorInstanceId,
      status: () => runtime.status(),
      setSchedule: (schedule: LocalFolderSchedule) =>
        runtime.setSchedule(schedule),
      sync: () => runtime.sync(),
      syncIfDue: () => runtime.syncIfDue(),
      changes: (options: Parameters<typeof runtime.changes>[0]) =>
        runtime.changes(options),
      approveChange: (approvalDigest: string) =>
        runtime.approveChange(approvalDigest),
      reapprove: (token: Parameters<typeof runtime.reapprove>[0]) =>
        runtime.reapprove(token),
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          await runtime.close();
        } finally {
          await configured.close();
        }
      },
    };
  } catch (error) {
    await configured.close();
    throw folderCliError(error);
  }
}

async function syncConfiguredFolder(
  config: InstalledLocalRuntimeConfig,
  folder: LocalFolderConnectorConfig,
  vectorPath: string | undefined,
  dependencies: LocalCliExecutionDependencies,
): Promise<LocalFolderSyncResult> {
  const runtime = await openConfiguredFolder(
    config,
    folder,
    vectorPath,
    dependencies,
  );
  try {
    return await runtime.sync();
  } finally {
    await runtime.close();
  }
}

async function inspectConfiguredFolder(
  config: InstalledLocalRuntimeConfig,
  folder: LocalFolderConnectorConfig,
  vectorPath: string | undefined,
  dependencies: LocalCliExecutionDependencies,
): Promise<Readonly<Record<string, unknown>>> {
  try {
    const runtime = await openConfiguredFolder(
      config,
      folder,
      vectorPath,
      dependencies,
    );
    try {
      return Object.freeze({
        spaceKey: folder.spaceKey,
        status: runtime.status(),
      });
    } finally {
      await runtime.close();
    }
  } catch (error) {
    return Object.freeze({
      spaceKey: folder.spaceKey,
      connectorInstanceId: folder.config.connectorInstanceId,
      status: "unavailable",
      code:
        error instanceof CliRuntimeError ? error.code : "connector-unhealthy",
    });
  }
}

function existingFolderProposal(
  config: InstalledLocalRuntimeConfig,
  connectorId: string,
): Pick<ParsedLocalFolderProposal, "config" | "spaceKey"> {
  const folder = requireFolder(config, connectorId);
  return { config: folder.config, spaceKey: folder.spaceKey };
}

function selectedFolders(
  config: InstalledLocalRuntimeConfig,
  connectorId: string | undefined,
): readonly LocalFolderConnectorConfig[] {
  if (connectorId === undefined) return config.folders;
  return [requireFolder(config, connectorId)];
}

function requireFolder(
  config: InstalledLocalRuntimeConfig,
  connectorId: string,
): LocalFolderConnectorConfig {
  const folder = config.folders.find(
    ({ config: item }) => item.connectorInstanceId === connectorId,
  );
  if (folder === undefined) throw cliError("folder-not-found");
  return folder;
}

function replaceFolder(
  config: InstalledLocalRuntimeConfig,
  replacement: LocalFolderConnectorConfig,
): InstalledLocalRuntimeConfig {
  return {
    ...config,
    folders: config.folders.map((folder) =>
      folder.config.connectorInstanceId ===
      replacement.config.connectorInstanceId
        ? replacement
        : folder,
    ),
  };
}

function assertFolderIdentityAvailable(
  config: InstalledLocalRuntimeConfig,
  spaceKey: string,
  connectorId: string,
): void {
  if (
    config.folders.some(
      ({ config: folder }) => folder.connectorInstanceId === connectorId,
    )
  ) {
    return;
  }
  localRuntimeSpace(config, spaceKey);
  for (const space of config.spaces) {
    try {
      readLocalFolderRetirementStatus({
        root: config.dataRoot,
        spaceId: space.spaceId,
        connectorInstanceId: connectorId,
      });
    } catch (error) {
      if (
        error instanceof LocalFolderRuntimeError &&
        error.code === "configuration-invalid"
      ) {
        continue;
      }
      throw folderCliError(error);
    }
    throw cliError("folder-identity-retired");
  }
}

function completionTimestamp(
  startedAt: string,
  dependencies: LocalCliExecutionDependencies,
): string {
  const started = Date.parse(startedAt);
  const completed = (dependencies.now ?? (() => new Date()))().getTime();
  if (
    !Number.isSafeInteger(started) ||
    started < 0 ||
    !Number.isSafeInteger(completed) ||
    completed < 0
  ) {
    throw cliError("state-invalid");
  }
  return new Date(Math.max(started, completed)).toISOString();
}

function assertApprovedDigest(
  actual: string,
  approved: string | undefined,
): void {
  if (approved === undefined) throw cliError("folder-consent-required");
  if (approved !== actual) throw cliError("folder-consent-drift");
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function folderCliError(error: unknown): CliRuntimeError {
  if (error instanceof CliRuntimeError) return error;
  if (error instanceof LocalFolderRuntimeError) {
    if (error.code === "change-approval-drift")
      return cliError("folder-change-approval-drift");
    if (error.code === "change-approval-required")
      return cliError("folder-change-approval-required");
    if (error.code === "change-approval-reused")
      return cliError("folder-change-approval-reused");
    if (
      error.code === "connector-retired" ||
      error.code === "connector-retiring"
    )
      return cliError("folder-identity-retired");
    return cliError(
      error.code === "consent-drift"
        ? "folder-consent-drift"
        : error.code === "consent-required"
          ? "folder-consent-required"
          : "input-invalid",
    );
  }
  return cliError("connector-unhealthy");
}

async function doctorLocal(
  installId: string,
  dependencies: LocalCliExecutionDependencies,
): Promise<LocalCliExecutionResult> {
  const report = await inspectLocal(installId, dependencies);
  return success("doctor", { mode: "local", report });
}

async function inspectLocal(
  installId: string,
  dependencies: LocalCliExecutionDependencies,
): Promise<DoctorReport> {
  let config: InstalledLocalRuntimeConfig | undefined;
  let durable: LocalDurableRuntimePort | undefined;
  let launch: DurableRuntimeLaunch | undefined;
  try {
    config = await installedConfig(installId, dependencies);
    durable = dependencies.durableRuntime(config);
    launch = durable.launch();
  } catch {
    config = undefined;
    durable = undefined;
    launch = undefined;
  }
  const checks: DoctorCheck[] = [
    fixedCheck(
      "local-config",
      ["local-config-ready", "local-config-unavailable"],
      async () =>
        config === undefined
          ? diagnostic(
              "local-config",
              "unavailable",
              "local-config-unavailable",
            )
          : diagnostic("local-config", "healthy", "local-config-ready"),
    ),
    fixedCheck(
      "local-data",
      ["local-data-ready", "local-data-unavailable"],
      async () => {
        if (config === undefined)
          return diagnostic(
            "local-data",
            "unavailable",
            "local-data-unavailable",
          );
        try {
          await assertOwnedDataRoot(config.dataRoot, dependencies);
          await probeLocalRuntime(
            config,
            config.profile === "exact-only"
              ? undefined
              : durable?.vectorExtensionPath(),
            dependencies,
          );
          return diagnostic("local-data", "healthy", "local-data-ready");
        } catch {
          return diagnostic(
            "local-data",
            "unavailable",
            "local-data-unavailable",
          );
        }
      },
    ),
    fixedCheck(
      "local-provider-auth",
      ["provider-auth-ready", "provider-auth-unavailable"],
      async () =>
        config !== undefined &&
        (await configuredLocalProviderAuthReady(config, dependencies))
          ? diagnostic("local-provider-auth", "healthy", "provider-auth-ready")
          : diagnostic(
              "local-provider-auth",
              "unavailable",
              "provider-auth-unavailable",
            ),
    ),
    fixedCheck(
      "durable-runtime",
      ["durable-runtime-ready", "durable-runtime-drift"],
      async () =>
        durable !== undefined && (await durable.verify())
          ? diagnostic("durable-runtime", "healthy", "durable-runtime-ready")
          : diagnostic("durable-runtime", "degraded", "durable-runtime-drift"),
    ),
    fixedCheck(
      "registered-clients",
      ["clients-ready", "clients-drift"],
      async () =>
        config !== undefined &&
        launch !== undefined &&
        (await verifyClientRegistrations(
          clientOptions(config, launch, dependencies),
        ))
          ? diagnostic("registered-clients", "healthy", "clients-ready")
          : diagnostic("registered-clients", "degraded", "clients-drift"),
    ),
  ];
  if (config !== undefined && localMaintenanceEnabled(config)) {
    checks.push(
      fixedCheck(
        "local-scheduler",
        ["scheduler-ready", "scheduler-drift"],
        async () =>
          launch !== undefined &&
          dependencies.scheduler !== undefined &&
          (await dependencies
            .scheduler(config as InstalledLocalRuntimeConfig, launch)
            .verify())
            ? diagnostic("local-scheduler", "healthy", "scheduler-ready")
            : diagnostic("local-scheduler", "degraded", "scheduler-drift"),
      ),
    );
  }
  return runDoctor(checks, {
    requiredCheckIds: checks.map(({ id }) => id),
  });
}

async function configuredLocalProviderAuthReady(
  config: InstalledLocalRuntimeConfig,
  dependencies: LocalCliExecutionDependencies,
): Promise<boolean> {
  const authRefs = new Set<string>();
  for (const provider of [config.embedding, config.extraction]) {
    if (
      provider?.provider === "openai-compatible" &&
      provider.authRef !== undefined
    )
      authRefs.add(provider.authRef);
  }
  if (authRefs.size === 0) return true;
  const credentials = dependencies.persistentCredentials;
  if (credentials === undefined) return false;
  for (const authRef of authRefs) {
    let bytes: Uint8Array | undefined;
    try {
      bytes = await credentials.get(authRef);
      assertOpenAiCompatibleApiKey(bytes);
    } catch {
      return false;
    } finally {
      bytes?.fill(0);
    }
  }
  return true;
}

async function smokeLocalRuntime(
  config: InstalledLocalRuntimeConfig,
  vectorExtensionPath: string | undefined,
  dependencies: LocalCliExecutionDependencies,
): Promise<void> {
  const scratchRoot = await realpath(
    await mkdtemp(join(dependencies.stateDirectory, ".local-isolation-smoke-")),
  );
  await chmod(scratchRoot, 0o700);
  const scratchConfig: InstalledLocalRuntimeConfig = {
    ...config,
    dataRoot: scratchRoot,
    folders: [],
  };
  try {
    await smokeIsolatedLocalRuntime(
      scratchConfig,
      vectorExtensionPath,
      dependencies,
    );
  } finally {
    await rm(scratchRoot, { recursive: true, force: true });
  }
  // Initialize and verify the real root without writing synthetic facts into
  // the user's ledger. Snapshot smoke and the app can now observe a clean
  // installation instead of internal probe history.
  await probeLocalRuntime(config, vectorExtensionPath, dependencies);
}

async function smokeIsolatedLocalRuntime(
  config: InstalledLocalRuntimeConfig,
  vectorExtensionPath: string | undefined,
  dependencies: LocalCliExecutionDependencies,
): Promise<void> {
  const now = (dependencies.now ?? (() => new Date()))().toISOString();
  const ids = new Map<string, string>();
  const tokens = new Map(
    config.spaces.map(({ key }) => [
      key,
      `local-isolation-${createHash("sha256")
        .update((dependencies.randomId ?? randomUUID)())
        .digest("hex")}`,
    ]),
  );
  try {
    for (const [index, space] of config.spaces.entries()) {
      const configured = await dependencies.compose(
        config,
        space.key,
        "interactive",
        vectorExtensionPath,
      );
      try {
        if (index === 0 && configured.runtime.extractor !== null) {
          await configured.runtime.extractor.extract({
            sourceId: "local-install-probe",
            sourceKind: "session",
            text: `The local installation probe label is ${tokens.get(space.key)}.`,
            observedAt: now,
            maxFacts: 2,
          });
        }
        const result = await configured.runtime.ledger.assertFact(
          {
            entityId: `local-install-probe-${space.key}`,
            path: "/_system/install-probe",
            attribute: "isolation-token",
            value: { type: "string", value: tokens.get(space.key) as string },
          },
          {
            kind: "interactive",
            sourceId: "local-install-probe",
            observedAt: now,
          },
        );
        if (
          result.status !== "applied" ||
          result.generatedResourceIds.length < 1
        )
          throw cliError("isolation-failed");
        ids.set(space.key, result.generatedResourceIds[0] as string);
      } finally {
        await configured.close();
      }
    }
    for (const space of config.spaces) {
      const configured = await dependencies.compose(
        config,
        space.key,
        "interactive",
        vectorExtensionPath,
      );
      try {
        for (const [candidateKey, token] of tokens) {
          const result = await configured.runtime.search.search(
            configured.runtime.space,
            {
              protocolVersion: 1,
              query: token,
              limit: 10,
              includeProvenance: false,
            },
          );
          const exact = result.exact.some(({ document }) =>
            document.excerpt.includes(token),
          );
          if ((candidateKey === space.key) !== exact)
            throw cliError("isolation-failed");
          if (
            candidateKey !== space.key &&
            result.semantic.some(({ document }) =>
              document.excerpt.includes(token),
            )
          )
            throw cliError("isolation-failed");
        }
      } finally {
        await configured.close();
      }
    }
  } finally {
    for (const space of config.spaces) {
      const factId = ids.get(space.key);
      if (factId === undefined) continue;
      const configured = await dependencies
        .compose(config, space.key, "interactive", vectorExtensionPath)
        .catch(() => undefined);
      if (configured === undefined) continue;
      try {
        await configured.runtime.ledger.retractFact(
          factId,
          "local installation probe cleanup",
          {
            kind: "interactive",
            sourceId: "local-install-probe",
            observedAt: now,
          },
        );
      } finally {
        await configured.close();
      }
    }
  }
}

async function probeLocalRuntime(
  config: InstalledLocalRuntimeConfig,
  vectorExtensionPath: string | undefined,
  dependencies: LocalCliExecutionDependencies,
): Promise<void> {
  for (const space of config.spaces) {
    const configured = await dependencies.compose(
      config,
      space.key,
      "admin",
      vectorExtensionPath,
    );
    await configured.close();
  }
}

async function localSnapshotSmoke(
  config: InstalledLocalRuntimeConfig,
  dependencies: LocalCliExecutionDependencies,
): Promise<void> {
  const suffix = createHash("sha256")
    .update((dependencies.randomId ?? randomUUID)())
    .digest("hex")
    .slice(0, 24);
  const snapshotRoot = join(
    dependencies.stateDirectory,
    `.local-snapshot-smoke-${suffix}`,
  );
  const restoreRoot = join(
    dependencies.stateDirectory,
    `.local-restore-smoke-${suffix}`,
  );
  try {
    const snapshots = snapshotService(dependencies);
    await snapshots.create({ sourceRoot: config.dataRoot, snapshotRoot });
    await snapshots.verify({ snapshotRoot });
    await snapshots.restore({ snapshotRoot, targetRoot: restoreRoot });
  } finally {
    await Promise.all([
      rm(snapshotRoot, { recursive: true, force: true }),
      rm(restoreRoot, { recursive: true, force: true }),
    ]);
  }
}

async function provisionLocalProviderAuth(
  config: InstalledLocalRuntimeConfig,
  dependencies: LocalCliExecutionDependencies,
  options: Readonly<{ forceReentry?: boolean }> = {},
): Promise<void> {
  if (config.profile !== "openai-compatible") return;
  const embedding = config.embedding;
  const extraction = config.extraction;
  if (
    embedding?.provider !== "openai-compatible" ||
    extraction?.provider !== "openai-compatible"
  )
    throw cliError("state-invalid");
  const required = [
    ["embedding", embedding.authRef],
    ["extraction", extraction.authRef],
  ] as const;
  for (const [target, authRef] of required) {
    if (authRef === undefined) continue;
    const credentials = dependencies.persistentCredentials;
    if (credentials === undefined) throw cliError("credential-unavailable");
    if (options.forceReentry !== true) {
      let current: Uint8Array | undefined;
      try {
        current = await credentials.get(authRef);
        try {
          assertOpenAiCompatibleApiKey(current);
          continue;
        } catch {
          await credentials.delete(authRef);
        }
      } catch (error) {
        if (!isCredentialUnavailableError(error)) throw error;
      } finally {
        current?.fill(0);
      }
    }
    const input = dependencies.secretInput;
    if (input === undefined) throw cliError("credential-unavailable");
    const bytes = await input.read(
      `[memory-cortex] ${target} provider API key: `,
    );
    try {
      try {
        assertOpenAiCompatibleApiKey(bytes);
      } catch {
        throw cliError("input-invalid");
      }
      await credentials.put(authRef, bytes);
    } finally {
      bytes.fill(0);
    }
  }
}

function restoreActivationDigest(
  config: InstalledLocalRuntimeConfig,
  snapshotIdentity: ReturnType<typeof restoreSnapshotIdentity>,
): string {
  return createHash("sha256")
    .update("memory-cortex:local-restore-activation:v1\0", "utf8")
    .update(JSON.stringify(config), "utf8")
    .update("\0", "utf8")
    .update(JSON.stringify(snapshotIdentity), "utf8")
    .digest("hex");
}

function restoreSnapshotIdentity(manifest: LocalSnapshotManifest) {
  return {
    format: manifest.format,
    version: manifest.version,
    snapshotId: manifest.snapshotId,
    createdAt: manifest.createdAt,
    canonicalSha256: manifest.canonicalSha256,
    recoverySha256: manifest.recoverySha256,
    fileCount: manifest.fileCount,
    byteCount: manifest.byteCount,
    requiresProjectionReconcile: manifest.requiresProjectionReconcile,
    vectorRestorePolicy: manifest.vectorRestorePolicy,
  } as const;
}

function restoreActivationPreview(
  config: InstalledLocalRuntimeConfig,
  snapshotIdentity: ReturnType<typeof restoreSnapshotIdentity>,
  approvalDigest: string,
): Readonly<Record<string, unknown>> {
  return {
    activation: {
      approveWith: approvalDigest,
      approvalScope: "exact-verified-snapshot-configuration-and-target",
      snapshot: snapshotIdentity,
      installId: config.installId,
      profile: config.profile,
      dataRoot: config.dataRoot,
      createdAt: config.createdAt,
      spaces: config.spaces.map(({ key, displayName, spaceId }) => ({
        key,
        displayName,
        spaceId,
      })),
      clients: config.clients,
      transcriptRoots: config.transcriptRoots,
      folders: config.folders.map((folder) => ({
        connectorInstanceId: folder.config.connectorInstanceId,
        source: folder.config.source,
        spaceKey: folder.spaceKey,
        allowedRoots: folder.config.allowedRoots,
        schedule: folder.schedule,
      })),
      providers:
        config.profile === "exact-only"
          ? null
          : {
              embedding: config.embedding && {
                provider: config.embedding.provider,
                baseUrl:
                  "baseUrl" in config.embedding
                    ? config.embedding.baseUrl
                    : undefined,
                model: config.embedding.model,
                credentialReentryRequired:
                  "authRef" in config.embedding &&
                  config.embedding.authRef !== undefined,
              },
              extraction: config.extraction && {
                provider: config.extraction.provider,
                baseUrl:
                  "baseUrl" in config.extraction
                    ? config.extraction.baseUrl
                    : undefined,
                model: config.extraction.model,
                credentialReentryRequired:
                  "authRef" in config.extraction &&
                  config.extraction.authRef !== undefined,
              },
            },
    },
  };
}

function createLocalConfig(
  parsed: ParsedLocalInit,
  clients: InstalledLocalRuntimeConfig["clients"],
  dataRoot: string,
  dependencies: LocalCliExecutionDependencies,
): InstalledLocalRuntimeConfig {
  const createdAt = (dependencies.now ?? (() => new Date()))().toISOString();
  const randomId = dependencies.randomId ?? randomUUID;
  const spaces = parsed.spaces.map((displayName, index) => ({
    key: `space-${index + 1}`,
    displayName,
    spaceId: `spc-v1:${createHash("sha256")
      .update(`memory-cortex:local-space:v1\0${randomId()}`)
      .digest("hex")}`,
  }));
  return {
    format: "memory-cortex/local-runtime-config",
    version: 1,
    installId: parsed.installId,
    profile: parsed.profile,
    dataRoot,
    createdAt,
    spaces,
    clients,
    transcriptRoots: [],
    ...(parsed.profile === "exact-only"
      ? {}
      : parsed.profile === "openai-compatible"
        ? {
            embedding: {
              provider: "openai-compatible" as const,
              baseUrl: requiredProviderUrl(parsed.embeddingUrl),
              model: parsed.embeddingModel,
              dimensions: parsed.embeddingDimensions,
              generation: 0,
              ...(parsed.embeddingAuth
                ? {
                    authRef: localProviderAuthRef(
                      parsed.installId,
                      "embedding",
                    ),
                  }
                : {}),
            },
            extraction: {
              provider: "openai-compatible" as const,
              baseUrl: requiredProviderUrl(parsed.extractionUrl),
              model: parsed.extractionModel,
              ...(parsed.extractionAuth
                ? {
                    authRef: localProviderAuthRef(
                      parsed.installId,
                      "extraction",
                    ),
                  }
                : {}),
            },
          }
        : {
            embedding: {
              provider: "ollama" as const,
              baseUrl: parsed.ollamaUrl,
              model: parsed.embeddingModel,
              dimensions: parsed.embeddingDimensions,
              generation: 0,
            },
            extraction:
              parsed.profile === "ollama-local"
                ? {
                    provider: "ollama" as const,
                    baseUrl: parsed.ollamaUrl,
                    model: parsed.extractionModel,
                  }
                : {
                    provider: "codex-cli" as const,
                    model: parsed.extractionModel,
                    reasoningEffort: parsed.reasoningEffort,
                  },
          }),
    folders: [],
  };
}

function assertRequestedConfiguration(
  config: InstalledLocalRuntimeConfig,
  parsed: ParsedLocalInit,
): void {
  if (
    config.installId !== parsed.installId ||
    (parsed.profileProvided && config.profile !== parsed.profile) ||
    (parsed.dataRootProvided && config.dataRoot !== resolve(parsed.dataRoot)) ||
    (parsed.spacesProvided &&
      config.spaces.map(({ displayName }) => displayName).join("\0") !==
        parsed.spaces.join("\0")) ||
    (parsed.clientsProvided &&
      [...config.clients].sort().join("\0") !==
        [...parsed.clients].sort().join("\0")) ||
    (parsed.profile === "openai-compatible" &&
      !sameJson(
        {
          embedding: config.embedding,
          extraction: config.extraction,
        },
        expectedOpenAiProviderConfig(parsed),
      ))
  )
    throw cliError("client-config-conflict");
}

function expectedOpenAiProviderConfig(parsed: ParsedLocalInit): Readonly<{
  embedding: NonNullable<InstalledLocalRuntimeConfig["embedding"]>;
  extraction: NonNullable<InstalledLocalRuntimeConfig["extraction"]>;
}> {
  return {
    embedding: {
      provider: "openai-compatible",
      baseUrl: requiredProviderUrl(parsed.embeddingUrl),
      model: parsed.embeddingModel,
      dimensions: parsed.embeddingDimensions,
      generation: 0,
      ...(parsed.embeddingAuth
        ? {
            authRef: localProviderAuthRef(parsed.installId, "embedding"),
          }
        : {}),
    },
    extraction: {
      provider: "openai-compatible",
      baseUrl: requiredProviderUrl(parsed.extractionUrl),
      model: parsed.extractionModel,
      ...(parsed.extractionAuth
        ? {
            authRef: localProviderAuthRef(parsed.installId, "extraction"),
          }
        : {}),
    },
  };
}

function clientOptions(
  config: InstalledLocalRuntimeConfig,
  launch: DurableRuntimeLaunch,
  dependencies: LocalCliExecutionDependencies,
): ClientRegistrationOptions {
  return {
    installId: config.installId,
    spaces: config.spaces.map(({ key, displayName }) => ({ key, displayName })),
    clients: config.clients,
    runner: dependencies.processRunner,
    receiptPath: join(
      dependencies.stateDirectory,
      `${config.installId}.clients.json`,
    ),
    runtimeCommand: launch.command,
    runtimeScript: launch.argsPrefix[0],
    ...(dependencies.claudeMcpConfigPath === undefined
      ? {}
      : { claudeMcpConfigPath: dependencies.claudeMcpConfigPath }),
    ...(dependencies.claudeSettingsPath === undefined
      ? {}
      : { claudeSettingsPath: dependencies.claudeSettingsPath }),
    ...(dependencies.instructionPath === undefined
      ? {}
      : { instructionPath: dependencies.instructionPath }),
  };
}

function manualRegistrations(
  config: InstalledLocalRuntimeConfig,
  launch: DurableRuntimeLaunch,
): Readonly<Record<string, unknown>> {
  if (!config.clients.includes("generic-mcp")) return {};
  return {
    manualMcpRegistrations: config.spaces.map(({ key }) => ({
      name: clientServerName(config.installId, key),
      transport: "stdio",
      command: launch.command,
      args: [
        launch.argsPrefix[0],
        "mcp-proxy",
        "--install-id",
        config.installId,
        "--space",
        key,
      ],
    })),
  };
}

function localMaintenanceEnabled(config: InstalledLocalRuntimeConfig): boolean {
  return (
    config.clients.includes("claude-code") ||
    config.profile !== "exact-only" ||
    config.folders.length > 0
  );
}

function requireScheduler(
  config: InstalledLocalRuntimeConfig,
  launch: DurableRuntimeLaunch,
  dependencies: LocalCliExecutionDependencies,
): LocalSchedulerPort {
  const scheduler = dependencies.scheduler?.(config, launch);
  if (scheduler === undefined) throw cliError("deployment-unavailable");
  return scheduler;
}

function snapshotService(
  dependencies: LocalCliExecutionDependencies,
): LocalSnapshotService {
  return dependencies.snapshots ?? new LocalSnapshotService();
}

async function installedConfig(
  installId: string,
  dependencies: LocalCliExecutionDependencies,
): Promise<InstalledLocalRuntimeConfig> {
  return readLocalRuntimeConfig(
    localRuntimeConfigPath(dependencies.stateDirectory, installId),
  );
}

async function prepareNewDataRoot(
  requested: string,
  dependencies: LocalCliExecutionDependencies,
): Promise<string> {
  const absolute = resolve(requested);
  assertDedicatedDataRoot(absolute, dependencies);
  if (await pathExists(absolute)) {
    const metadata = await lstat(absolute);
    if (
      !metadata.isDirectory() ||
      metadata.isSymbolicLink() ||
      (await readdir(absolute)).length > 0
    )
      throw cliError("client-config-conflict");
  } else {
    await mkdir(absolute, { recursive: true, mode: 0o700 });
  }
  const metadata = await lstat(absolute);
  if (!metadata.isDirectory() || metadata.isSymbolicLink())
    throw cliError("state-permissions");
  await chmod(absolute, 0o700);
  return realpath(absolute);
}

async function canonicalNewDataRoot(requested: string): Promise<string> {
  const absolute = resolve(requested);
  const parent = await realpath(dirname(absolute));
  return join(parent, basename(absolute));
}

async function assertOwnedDataRoot(
  path: string,
  dependencies: LocalCliExecutionDependencies,
): Promise<void> {
  assertDedicatedDataRoot(path, dependencies);
  const metadata = await lstat(path);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (metadata.mode & 0o777) !== 0o700 ||
    (await realpath(path)) !== path
  )
    throw cliError("state-permissions");
}

function assertDedicatedDataRoot(
  path: string,
  dependencies: LocalCliExecutionDependencies,
): void {
  const reserved = new Set([
    resolve("/"),
    resolve(dependencies.homeDirectory),
    resolve(dependencies.stateDirectory),
  ]);
  if (!isAbsolute(path) || reserved.has(resolve(path)))
    throw cliError("input-invalid");
}

async function detectClients(
  runner: ChildProcessRunner,
): Promise<InstalledLocalRuntimeConfig["clients"]> {
  const detected: ("claude-code" | "codex")[] = [];
  for (const [command, client] of [
    ["codex", "codex"],
    ["claude", "claude-code"],
  ] as const) {
    try {
      const result = await runner.run({ command, args: ["--version"] });
      if (
        result.exitCode === 0 &&
        result.stdoutTruncated !== true &&
        result.stderrTruncated !== true
      )
        detected.push(client);
    } catch {
      // A missing optional client is not an installer failure.
    }
  }
  return detected.length === 0 ? ["generic-mcp"] : detected;
}

function parseLocalArguments(
  argv: readonly string[],
  dependencies: Pick<LocalCliExecutionDependencies, "homeDirectory">,
): ParsedLocalArguments {
  rejectSecretArguments(argv);
  const command = argv[0];
  if (!LOCAL_COMMANDS.includes(command as LocalCommand) || argv[1] !== "local")
    throw cliError("command-invalid");
  if (command === "folder") return parseFolderOptions(argv.slice(2));
  const options = parseOptions(argv.slice(2));
  if (command === "init") return parseInitOptions(options, dependencies);
  if (command === "backup") {
    const parsed = {
      command,
      installId: requiredId(options, "--install-id"),
      destination: requiredAbsolute(options, "--to"),
    } as const;
    assertNoOptions(options);
    return parsed;
  }
  if (command === "restore") {
    const activate = takeBoolean(options, "--activate");
    const yes = takeBoolean(options, "--yes");
    const approvalDigest = optionalDigest(options, "--approve");
    if (!activate && (yes || approvalDigest !== undefined))
      throw cliError("command-invalid");
    const parsed = {
      command,
      source: requiredAbsolute(options, "--from"),
      destination: requiredAbsolute(options, "--to"),
      activate,
      yes,
      ...(approvalDigest === undefined ? {} : { approvalDigest }),
    } as const;
    assertNoOptions(options);
    return parsed;
  }
  if (command === "uninstall") {
    const installId = requiredId(options, "--install-id");
    const yes = takeBoolean(options, "--yes");
    assertNoOptions(options);
    return {
      command,
      installId,
      yes,
    };
  }
  const installId = requiredId(options, "--install-id");
  assertNoOptions(options);
  return {
    command: command as "doctor" | "repair" | "update" | "verify",
    installId,
  };
}

function parseFolderOptions(argv: readonly string[]): ParsedLocalFolder {
  const action = argv[0];
  if (
    action !== "add" &&
    action !== "approve" &&
    action !== "changes" &&
    action !== "disconnect" &&
    action !== "pause" &&
    action !== "preview" &&
    action !== "resume" &&
    action !== "status" &&
    action !== "sync"
  )
    throw cliError("command-invalid");
  const options = parseOptions(argv.slice(1));
  const installId = requiredId(options, "--install-id");
  if (action === "preview" && !options.has("--root")) {
    const connectorId = requiredFolderId(options, "--connector");
    assertNoOptions(options);
    return { command: "folder", action, installId, connectorId };
  }
  if (action === "add" || action === "preview") {
    const spaceKey = requiredId(options, "--space");
    if (!/^space-[1-9][0-9]*$/u.test(spaceKey))
      throw cliError("command-invalid");
    const connectorInstanceId = requiredFolderId(options, "--connector");
    const source =
      optionalSingle(options, "--source") ??
      `local-folder:${connectorInstanceId}`;
    const allowedRoots = takeRepeated(options, "--root");
    if (
      allowedRoots.length === 0 ||
      allowedRoots.some((root) => !safeAbsolute(root))
    )
      throw cliError("command-invalid");
    const extensions = takeRepeated(options, "--extension");
    const deniedPathSegments = takeRepeated(options, "--deny-path");
    const deniedFileNames = takeRepeated(options, "--deny-file");
    const config: LocalFolderConfig = {
      connectorInstanceId,
      source,
      allowedRoots,
      ...optionalIntegerProperty(options, "--max-file-bytes", "maxFileBytes"),
      ...optionalIntegerProperty(options, "--max-files", "maxFiles"),
      ...optionalIntegerProperty(options, "--max-total-bytes", "maxTotalBytes"),
      ...optionalIntegerProperty(
        options,
        "--max-events-per-page",
        "maxEventsPerPage",
      ),
      ...optionalIntegerProperty(
        options,
        "--max-preview-samples",
        "maxPreviewSamples",
      ),
      ...optionalIntegerProperty(
        options,
        "--circuit-breaker-minimum-files",
        "circuitBreakerMinimumFiles",
      ),
      ...optionalFractionProperty(
        options,
        "--max-delete-fraction",
        "maxDeleteFraction",
      ),
      ...optionalFractionProperty(
        options,
        "--max-rewrite-fraction",
        "maxRewriteFraction",
      ),
      ...(extensions.length === 0 ? {} : { extensions }),
      ...(deniedPathSegments.length === 0 ? {} : { deniedPathSegments }),
      ...(deniedFileNames.length === 0 ? {} : { deniedFileNames }),
      ...(takeBoolean(options, "--allow-empty")
        ? { allowInitiallyEmptyRoots: true }
        : {}),
    };
    const intervalMs = takeIntervalMs(options, 15 * 60_000);
    const schedule = {
      enabled: !takeBoolean(options, "--disabled"),
      intervalMs,
      revision: 1,
    } as const;
    const approvalDigest = optionalDigest(options, "--approve");
    if (action === "add" && approvalDigest === undefined)
      throw cliError("folder-consent-required");
    if (action === "preview" && approvalDigest !== undefined)
      throw cliError("command-invalid");
    assertNoOptions(options);
    return {
      command: "folder",
      action,
      installId,
      spaceKey,
      config,
      schedule,
      ...(approvalDigest === undefined ? {} : { approvalDigest }),
    };
  }
  if (action === "status" || action === "sync") {
    const connectorId = optionalFolderId(options, "--connector");
    assertNoOptions(options);
    return {
      command: "folder",
      action,
      installId,
      ...(connectorId === undefined ? {} : { connectorId }),
    };
  }
  if (action === "changes") {
    const connectorId = requiredFolderId(options, "--connector");
    const maxPathSamples = optionalBoundedInteger(
      options,
      "--max-path-samples",
      0,
      100,
    );
    assertNoOptions(options);
    return {
      command: "folder",
      action,
      installId,
      connectorId,
      ...(maxPathSamples === undefined ? {} : { maxPathSamples }),
    };
  }
  if (action === "approve") {
    const connectorId = requiredFolderId(options, "--connector");
    const approvalDigest = optionalDigest(options, "--approve");
    if (approvalDigest === undefined)
      throw cliError("folder-change-approval-required");
    assertNoOptions(options);
    return {
      command: "folder",
      action,
      installId,
      connectorId,
      approvalDigest,
    };
  }
  if (action === "disconnect") {
    const connectorId = requiredFolderId(options, "--connector");
    const yes = takeBoolean(options, "--yes");
    assertNoOptions(options);
    return { command: "folder", action, installId, connectorId, yes };
  }
  const connectorId = requiredFolderId(options, "--connector");
  if (action === "resume") {
    const intervalMs = optionalIntervalMs(options);
    assertNoOptions(options);
    return {
      command: "folder",
      action,
      installId,
      connectorId,
      ...(intervalMs === undefined ? {} : { intervalMs }),
    };
  }
  assertNoOptions(options);
  return { command: "folder", action, installId, connectorId };
}

function parseInitOptions(
  options: Map<string, string[]>,
  dependencies: Pick<LocalCliExecutionDependencies, "homeDirectory">,
): ParsedLocalInit {
  const installId = optionalSingle(options, "--install-id") ?? "local";
  if (!SAFE_ID.test(installId)) throw cliError("command-invalid");
  const profileValue = optionalSingle(options, "--profile");
  const profile = (
    profileValue === "bring-your-own"
      ? "openai-compatible"
      : (profileValue ?? "ollama-local")
  ) as LocalRuntimeProfile;
  if (
    ![
      "codex-hybrid",
      "exact-only",
      "ollama-local",
      "openai-compatible",
    ].includes(profile)
  )
    throw cliError("command-invalid");
  const dataValue = optionalSingle(options, "--data-dir");
  const spaces = takeRepeated(options, "--space");
  const rawClients = takeRepeated(options, "--client");
  if (
    spaces.some((value) => !displayName(value)) ||
    new Set(spaces).size !== spaces.length ||
    rawClients.some(
      (value) => !["claude-code", "codex", "generic-mcp"].includes(value),
    ) ||
    new Set(rawClients).size !== rawClients.length
  )
    throw cliError("command-invalid");
  const embeddingDimensions = Number(
    optionalSingle(options, "--embedding-dimensions") ??
      DEFAULT_EMBEDDING_DIMENSIONS,
  );
  if (
    !Number.isSafeInteger(embeddingDimensions) ||
    embeddingDimensions < 1 ||
    embeddingDimensions > 65_536
  )
    throw cliError("command-invalid");
  const reasoningEffort = (optionalSingle(options, "--reasoning-effort") ??
    "low") as ParsedLocalInit["reasoningEffort"];
  if (!["minimal", "low", "medium", "high", "xhigh"].includes(reasoningEffort))
    throw cliError("command-invalid");
  const ollamaUrlValue = optionalSingle(options, "--ollama-url");
  const embeddingUrl = optionalSingle(options, "--embedding-url");
  const extractionUrl = optionalSingle(options, "--extraction-url");
  const embeddingModelValue = optionalSingle(options, "--embedding-model");
  const extractionModelValue = optionalSingle(options, "--extraction-model");
  const requestedEmbeddingAuth = takeBoolean(options, "--embedding-auth");
  const requestedExtractionAuth = takeBoolean(options, "--extraction-auth");
  if (profile === "openai-compatible") {
    if (
      embeddingUrl === undefined ||
      extractionUrl === undefined ||
      embeddingModelValue === undefined ||
      extractionModelValue === undefined ||
      ollamaUrlValue !== undefined ||
      !providerUrl(embeddingUrl) ||
      !providerUrl(extractionUrl)
    )
      throw cliError("command-invalid");
  } else if (
    embeddingUrl !== undefined ||
    extractionUrl !== undefined ||
    requestedEmbeddingAuth ||
    requestedExtractionAuth
  ) {
    throw cliError("command-invalid");
  }
  const parsed: ParsedLocalInit = {
    command: "init",
    installId,
    profile,
    profileProvided: profileValue !== undefined,
    dataRoot:
      dataValue ??
      join(dependencies.homeDirectory, ".memory-cortex", "data", installId),
    dataRootProvided: dataValue !== undefined,
    spaces: spaces.length === 0 ? ["Personal"] : spaces,
    spacesProvided: spaces.length > 0,
    clients: rawClients as ParsedLocalInit["clients"],
    clientsProvided: rawClients.length > 0,
    ollamaUrl: ollamaUrlValue ?? DEFAULT_OLLAMA_URL,
    ...(embeddingUrl === undefined ? {} : { embeddingUrl }),
    ...(extractionUrl === undefined ? {} : { extractionUrl }),
    embeddingAuth:
      requestedEmbeddingAuth ||
      (embeddingUrl !== undefined && remoteProviderUrl(embeddingUrl)),
    extractionAuth:
      requestedExtractionAuth ||
      (extractionUrl !== undefined && remoteProviderUrl(extractionUrl)),
    embeddingModel: embeddingModelValue ?? DEFAULT_EMBEDDING_MODEL,
    embeddingDimensions,
    extractionModel:
      extractionModelValue ??
      (profile === "codex-hybrid"
        ? DEFAULT_CODEX_EXTRACTION_MODEL
        : DEFAULT_OLLAMA_EXTRACTION_MODEL),
    reasoningEffort,
    reenterProviderAuth: takeBoolean(options, "--reenter-provider-auth"),
    yes: takeBoolean(options, "--yes"),
  };
  if (options.size !== 0) throw cliError("command-invalid");
  return parsed;
}

function parseOptions(argv: readonly string[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const flags = new Set([
    "--activate",
    "--allow-empty",
    "--disabled",
    "--embedding-auth",
    "--extraction-auth",
    "--reenter-provider-auth",
    "--yes",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === undefined || !/^--[a-z][a-z-]*$/u.test(key))
      throw cliError("command-invalid");
    if (flags.has(key)) {
      if (result.has(key)) throw cliError("command-invalid");
      result.set(key, []);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw cliError("command-invalid");
    index += 1;
    const values = result.get(key) ?? [];
    values.push(value);
    result.set(key, values);
  }
  return result;
}

function optionalFolderId(
  options: Map<string, string[]>,
  key: string,
): string | undefined {
  const value = optionalSingle(options, key);
  if (value === undefined) return undefined;
  if (!/^[a-z][a-z0-9.-]{1,127}$/u.test(value))
    throw cliError("command-invalid");
  return value;
}

function requiredFolderId(options: Map<string, string[]>, key: string): string {
  const value = optionalFolderId(options, key);
  if (value === undefined) throw cliError("command-invalid");
  return value;
}

function optionalDigest(
  options: Map<string, string[]>,
  key: string,
): string | undefined {
  const value = optionalSingle(options, key);
  if (value !== undefined && !/^[a-f0-9]{64}$/u.test(value))
    throw cliError("command-invalid");
  return value;
}

function optionalIntegerProperty<K extends string>(
  options: Map<string, string[]>,
  option: string,
  property: K,
): Readonly<Partial<Record<K, number>>> {
  const raw = optionalSingle(options, option);
  if (raw === undefined) return {} as Partial<Record<K, number>>;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1)
    throw cliError("command-invalid");
  return { [property]: value } as Partial<Record<K, number>>;
}

function optionalBoundedInteger(
  options: Map<string, string[]>,
  option: string,
  minimum: number,
  maximum: number,
): number | undefined {
  const raw = optionalSingle(options, option);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw cliError("command-invalid");
  return value;
}

function optionalFractionProperty<K extends string>(
  options: Map<string, string[]>,
  option: string,
  property: K,
): Readonly<Partial<Record<K, number>>> {
  const raw = optionalSingle(options, option);
  if (raw === undefined) return {} as Partial<Record<K, number>>;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > 1)
    throw cliError("command-invalid");
  return { [property]: value } as Partial<Record<K, number>>;
}

function optionalIntervalMs(
  options: Map<string, string[]>,
): number | undefined {
  const raw = optionalSingle(options, "--interval-minutes");
  if (raw === undefined) return undefined;
  const minutes = Number(raw);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 10_080)
    throw cliError("command-invalid");
  return minutes * 60_000;
}

function takeIntervalMs(
  options: Map<string, string[]>,
  fallback: number,
): number {
  return optionalIntervalMs(options) ?? fallback;
}

function optionalSingle(
  options: Map<string, string[]>,
  key: string,
): string | undefined {
  const values = options.get(key);
  options.delete(key);
  if (values === undefined) return undefined;
  if (values.length !== 1) throw cliError("command-invalid");
  return values[0];
}

function takeRepeated(options: Map<string, string[]>, key: string): string[] {
  const values = options.get(key) ?? [];
  options.delete(key);
  return values;
}

function takeBoolean(options: Map<string, string[]>, key: string): boolean {
  const value = options.has(key);
  options.delete(key);
  return value;
}

function requiredId(options: Map<string, string[]>, key: string): string {
  const value = optionalSingle(options, key);
  if (value === undefined || !SAFE_ID.test(value))
    throw cliError("command-invalid");
  return value;
}

function requiredAbsolute(options: Map<string, string[]>, key: string): string {
  const value = optionalSingle(options, key);
  if (value === undefined || !safeAbsolute(value))
    throw cliError("command-invalid");
  return value;
}

function assertNoOptions(options: Map<string, string[]>): void {
  if (options.size !== 0) throw cliError("command-invalid");
}

function rejectSecretArguments(argv: readonly string[]): void {
  if (
    argv.some(
      (argument) =>
        argument.startsWith("--") &&
        /(?:^|-)(?:api-?key|authorization|bearer|credential|password|secret|token)(?:-|$)/iu.test(
          argument.slice(2),
        ),
    )
  )
    throw cliError("command-invalid");
}

function fixedCheck(
  id: string,
  allowedCodes: readonly string[],
  run: DoctorCheck["run"],
): DoctorCheck {
  return { id, allowedCodes, run };
}

function diagnostic(
  id: string,
  status: "degraded" | "healthy" | "unavailable",
  code: string,
) {
  return { id, status, code } as const;
}

function success(
  command: LocalCommand,
  data: Readonly<Record<string, unknown>>,
): LocalCliExecutionResult {
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ ok: true, command, ...data })}\n`,
    stderr: "",
  };
}

function failure(error: unknown): LocalCliExecutionResult {
  const failedProvider = providerFailure(error);
  const code =
    error instanceof CliRuntimeError
      ? error.code
      : isCredentialUnavailableError(error)
        ? "credential-unavailable"
        : failedProvider !== null
          ? "deployment-unavailable"
          : "operation-failed";
  return {
    exitCode: 1,
    stdout: `${JSON.stringify({
      ok: false,
      code,
      ...(failedProvider === "ollama"
        ? {
            hint: `Install Ollama, then run: ollama pull ${DEFAULT_EMBEDDING_MODEL} && ollama pull ${DEFAULT_OLLAMA_EXTRACTION_MODEL}`,
          }
        : {}),
    })}\n`,
    stderr: "",
  };
}

function providerFailure(error: unknown): "ollama" | "provider" | null {
  if (!(error instanceof Error)) return null;
  if (error.name === "OllamaAdapterError") return "ollama";
  return error.name === "CodexCliExtractorError" ||
    error.name === "OpenAiCompatibleAdapterError" ||
    error.message === "Local semantic provider identity is incompatible"
    ? "provider"
    : null;
}

function assertLocalPlatform(platform: NodeJS.Platform): void {
  if (platform !== "darwin" && platform !== "linux")
    throw cliError("deployment-unavailable");
}

function displayName(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 128 &&
    value.trim() === value &&
    ![...value].some((character) => {
      const code = character.codePointAt(0) ?? -1;
      return code <= 31 || code === 127;
    })
  );
}

function safeAbsolute(value: string): boolean {
  return (
    isAbsolute(value) &&
    value.length <= 4_096 &&
    ![...value].some((character) => {
      const code = character.codePointAt(0) ?? -1;
      return code === 0 || code === 10 || code === 13;
    })
  );
}

function requiredProviderUrl(value: string | undefined): string {
  if (value === undefined || !providerUrl(value))
    throw cliError("command-invalid");
  return value;
}

function providerUrl(value: string): boolean {
  if (value.length > 2_048) return false;
  try {
    const url = new URL(value);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    return (
      (url.protocol === "https:" || (loopback && url.protocol === "http:")) &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === "" &&
      url.pathname.endsWith("/") &&
      url.toString() === value
    );
  } catch {
    return false;
  }
}

function remoteProviderUrl(value: string): boolean {
  if (!providerUrl(value)) throw cliError("command-invalid");
  return !["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (nodeError(error, "ENOENT")) return false;
    throw error;
  }
}

function nodeError(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}
