import {
  LocalFolderRuntimeError,
  openLocalFolderRuntime,
  type LocalFolderSyncResult,
} from "@memory-cortex/local-connector-runtime";
import type { PersistentCredentialPort } from "@memory-cortex/adapters-os-credentials";
import type { SearchIndexStatus } from "@memory-cortex/contracts";
import {
  LocalSessionSpoolDrainer,
  type LocalSessionDrainResult,
} from "@memory-cortex/local-hooks";

import {
  localSessionMiningEnabled,
  type InstalledLocalRuntimeConfig,
} from "./local-runtime-config.js";
import {
  composeConfiguredLocalRuntime,
  reconcileConfiguredLocalRestore,
} from "./local-runtime-node.js";

export interface LocalMaintenanceResult {
  readonly format: "memory-cortex/local-maintenance-result";
  readonly version: 1;
  /** Additive in version 1 so older saved results remain readable. */
  readonly projections?: readonly {
    readonly spaceKey: string;
    readonly result: LocalProjectionMaintenanceResult;
  }[];
  readonly sessions: readonly {
    readonly spaceKey: string;
    readonly result: LocalSessionDrainResult;
  }[];
  readonly folders: readonly {
    readonly spaceKey: string;
    readonly result: LocalFolderSyncResult;
  }[];
}

export interface LocalProjectionMaintenanceResult {
  readonly formatVersion: 1;
  readonly limit: number;
  /** Claims that reached durable ready state during this pass. */
  readonly completed: number;
  /** Dead rows revived once by a durable, identified product repair. */
  readonly revived: number;
  /** Post-pass evidence; degraded means work may remain or a provider is unavailable. */
  readonly indexStatus: SearchIndexStatus;
}

const DEFAULT_MAX_PROJECTIONS_PER_SPACE = 25;
const SEMANTIC_INPUT_BOUND_REPAIR_ID = "semantic-input-bound-v1";

/** Runs bounded local ingestion, synchronization, and projection recovery. */
export async function runLocalMaintenanceNode(options: {
  readonly config: InstalledLocalRuntimeConfig;
  readonly vectorExtensionPath?: string | undefined;
  readonly forceFolders?: boolean | undefined;
  readonly maxSessionsPerSpace?: number | undefined;
  readonly maxProjectionsPerSpace?: number | undefined;
  readonly credentials?: PersistentCredentialPort | undefined;
}): Promise<LocalMaintenanceResult> {
  const projectionLimit = boundedProjectionLimit(
    options.maxProjectionsPerSpace ?? DEFAULT_MAX_PROJECTIONS_PER_SPACE,
  );
  await reconcileConfiguredLocalRestore(
    options.config,
    options.vectorExtensionPath,
    options.credentials,
  );
  const sessions: {
    spaceKey: string;
    result: LocalSessionDrainResult;
  }[] = [];
  const folders: {
    spaceKey: string;
    result: LocalFolderSyncResult;
  }[] = [];
  const projections: {
    spaceKey: string;
    result: LocalProjectionMaintenanceResult;
  }[] = [];

  // Session mining is the ONLY thing this switch governs. Folder sync and
  // projection/index maintenance below run unconditionally: they are local work
  // that a disabled miner must not take down with it. Spool rows are left
  // exactly where they are, so re-enabling resumes the backlog.
  const miningEnabled = localSessionMiningEnabled(options.config);
  for (const space of miningEnabled ? options.config.spaces : []) {
    let configured:
      Awaited<ReturnType<typeof composeConfiguredLocalRuntime>> | undefined;
    let drainer: LocalSessionSpoolDrainer | undefined;
    try {
      configured = await composeConfiguredLocalRuntime(
        options.config,
        space.key,
        "session-miner",
        options.vectorExtensionPath,
        options.credentials,
      );
      const drain = options.config.sessions;
      drainer = new LocalSessionSpoolDrainer({
        root: options.config.dataRoot,
        runtime: configured.runtime,
        ...(drain?.leaseMilliseconds === undefined
          ? {}
          : { leaseMilliseconds: drain.leaseMilliseconds }),
      });
      const maxItems = options.maxSessionsPerSpace ?? drain?.maxItems;
      sessions.push({
        spaceKey: space.key,
        result: await drainer.drain(maxItems === undefined ? {} : { maxItems }),
      });
    } finally {
      try {
        drainer?.close();
      } finally {
        await configured?.close();
      }
    }
  }

  for (const folder of options.config.folders) {
    let configured:
      Awaited<ReturnType<typeof composeConfiguredLocalRuntime>> | undefined;
    let runtime: Awaited<ReturnType<typeof openLocalFolderRuntime>> | undefined;
    try {
      configured = await composeConfiguredLocalRuntime(
        options.config,
        folder.spaceKey,
        "connector",
        options.vectorExtensionPath,
        options.credentials,
      );
      runtime = await openLocalFolderRuntime({
        root: options.config.dataRoot,
        target: configured.runtime,
        config: folder.config,
        approval: folder.approval,
        schedule: folder.schedule,
      });
      folders.push({
        spaceKey: folder.spaceKey,
        result:
          options.forceFolders === true
            ? await runtime.sync()
            : await runtime.syncIfDue(),
      });
    } catch (error) {
      folders.push({
        spaceKey: folder.spaceKey,
        result: folderFailure(folder.config.connectorInstanceId, error),
      });
    } finally {
      try {
        await runtime?.close();
      } finally {
        await configured?.close();
      }
    }
  }

  // Run after every ingestion source so one bounded pass can retry due work
  // left by interactive, session, or connector writes in the same cycle.
  for (const space of options.config.spaces) {
    let configured:
      Awaited<ReturnType<typeof composeConfiguredLocalRuntime>> | undefined;
    try {
      configured = await composeConfiguredLocalRuntime(
        options.config,
        space.key,
        "admin",
        options.vectorExtensionPath,
        options.credentials,
      );
      const revived = configured.runtime.semantic
        ? await configured.runtime.projections.reviveDeadProjections(
            configured.runtime.space,
            {
              repairId: SEMANTIC_INPUT_BOUND_REPAIR_ID,
              generation: configured.runtime.projectionGeneration,
              limit: projectionLimit,
            },
          )
        : 0;
      const completed =
        await configured.runtime.projectionReconciler.reconcileSpace(
          projectionLimit,
        );
      projections.push({
        spaceKey: space.key,
        result: Object.freeze({
          formatVersion: 1 as const,
          limit: projectionLimit,
          completed,
          revived,
          indexStatus: await configured.runtime.indexStatus.indexStatus(),
        }),
      });
    } finally {
      await configured?.close();
    }
  }

  return Object.freeze({
    format: "memory-cortex/local-maintenance-result" as const,
    version: 1 as const,
    projections: Object.freeze(projections.map((item) => Object.freeze(item))),
    sessions: Object.freeze(sessions.map((item) => Object.freeze(item))),
    folders: Object.freeze(folders.map((item) => Object.freeze(item))),
  });
}

function boundedProjectionLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new TypeError("Projection maintenance limit is invalid");
  }
  return value;
}

function folderFailure(
  connectorInstanceId: string,
  error: unknown,
): LocalFolderSyncResult {
  const sourceUnavailable =
    error instanceof LocalFolderRuntimeError &&
    error.code === "source-unavailable";
  return Object.freeze({
    formatVersion: 1 as const,
    outcome: "failed" as const,
    connectorInstanceId,
    code: sourceUnavailable
      ? ("source-unavailable" as const)
      : ("configuration-invalid" as const),
    retryable: sourceUnavailable,
  });
}
