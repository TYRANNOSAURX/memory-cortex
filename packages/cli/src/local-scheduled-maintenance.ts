import type { LocalMaintenanceResult } from "./local-maintenance-node.js";
import { cliError } from "./errors.js";
import { withLocalLifecycleLock } from "./local-durable-runtime.js";
import type { InstalledLocalRuntimeConfig } from "./local-runtime-config.js";

const SCHEDULED_MAINTENANCE_LOCK_TIMEOUT_MS = 5_000;

export interface LockedLocalMaintenanceDependencies {
  readonly stateDirectory: string;
  readonly installId: string;
  readonly readConfig: () => Promise<InstalledLocalRuntimeConfig | null>;
  readonly durableRuntime: (config: InstalledLocalRuntimeConfig) => {
    verify(): Promise<boolean>;
    vectorExtensionPath(): string;
  };
  readonly run: (options: {
    readonly config: InstalledLocalRuntimeConfig;
    readonly vectorExtensionPath?: string | undefined;
    readonly forceFolders?: boolean | undefined;
  }) => Promise<LocalMaintenanceResult>;
  readonly forceFolders?: boolean | undefined;
}

/**
 * Serializes scheduled work with lifecycle mutations, then reloads policy.
 * A preserved config from an uninstalled runtime is inactive until repaired.
 */
export function runLockedLocalMaintenance(
  dependencies: LockedLocalMaintenanceDependencies,
): Promise<LocalMaintenanceResult> {
  return withLocalLifecycleLock(
    {
      installId: dependencies.installId,
      stateDirectory: dependencies.stateDirectory,
      // launchd/systemd may start this process while init or repair is still
      // finishing. Waiting here keeps that expected race autonomous and avoids
      // publishing a false scheduler failure that asks the user to intervene.
      busyTimeoutMs: SCHEDULED_MAINTENANCE_LOCK_TIMEOUT_MS,
    },
    async () => {
      const config = await dependencies.readConfig();
      if (config === null || config.installId !== dependencies.installId) {
        throw cliError("verification-failed");
      }
      const durable = dependencies.durableRuntime(config);
      if (!(await durable.verify())) throw cliError("verification-failed");
      return dependencies.run({
        config,
        ...(config.profile === "exact-only"
          ? {}
          : { vectorExtensionPath: durable.vectorExtensionPath() }),
        ...(dependencies.forceFolders === undefined
          ? {}
          : { forceFolders: dependencies.forceFolders }),
      });
    },
  );
}
