import { existsSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { PersistentCredentialPort } from "@memory-cortex/adapters-os-credentials";

import {
  LegacyV4MigrationError,
  type LegacyV4MappedAuthority,
  type LegacyV4MigrationTarget,
} from "./legacy-v4-apply.js";
import {
  ensurePrivateStateDirectory,
  localRuntimeConfigPath,
  readLocalRuntimeConfig,
  type InstalledLocalRuntimeConfig,
} from "./local-runtime-config.js";
import {
  composeConfiguredLocalRuntime,
  type ConfiguredLocalRuntime,
} from "./local-runtime-node.js";

export interface LocalLegacyV4MigrationTargetOptions {
  readonly stateDirectory: string;
  readonly installId: string;
  readonly spaceKey: string;
  readonly vectorExtensionPath?: string | undefined;
  readonly credentials?: PersistentCredentialPort | undefined;
}

const CONTENT_TABLES = [
  "local_connector_state",
  "local_folder_approval_history",
  "local_folder_change_approval_history",
  "local_folder_execution_state",
  "local_folder_pending_change",
  "local_hook_cache",
  "local_hook_idempotency",
  "local_hook_spool",
  "local_ledger_commands",
  "local_lexical_fts",
  "local_objects",
  "local_projection_rebuild_spaces",
  "local_projection_repairs",
  "local_projection_revival_audit",
  "local_projection_space_locks",
  "local_projection_state",
  "local_scheduled_tasks",
  "local_search_documents",
  "local_superseded_objects",
  "local_work_counters",
  "local_work_items",
  "local_work_targets",
] as const;

const VECTOR_CONTENT_TABLES = [
  "vector_metadata",
  "vector_projection_resets",
  "vectors",
] as const;

/**
 * Opens exactly one local install/space through its normal composition root.
 * It rejects shared or nested data roots before exposing any ledger writer.
 */
export async function openLocalLegacyV4MigrationTarget(
  options: LocalLegacyV4MigrationTargetOptions,
): Promise<LegacyV4MigrationTarget> {
  if (!isAbsolute(options.stateDirectory))
    throw new LegacyV4MigrationError("target-unavailable");
  let stateDirectory: string;
  let config: InstalledLocalRuntimeConfig;
  let dataRoot: string;
  try {
    stateDirectory = await ensurePrivateStateDirectory(options.stateDirectory);
    config = await readLocalRuntimeConfig(
      localRuntimeConfigPath(stateDirectory, options.installId),
    );
    dataRoot = await realpath(config.dataRoot);
  } catch {
    throw new LegacyV4MigrationError("target-unavailable");
  }
  if (
    config.installId !== options.installId ||
    config.spaces.length !== 1 ||
    config.spaces[0]?.key !== options.spaceKey ||
    config.folders.length !== 0 ||
    config.transcriptRoots.length !== 0 ||
    (config.profile !== "exact-only" &&
      options.vectorExtensionPath === undefined)
  )
    throw new LegacyV4MigrationError("target-not-isolated");
  await assertUniqueDataRoot(stateDirectory, config, dataRoot);

  const runtimes = new Map<LegacyV4MappedAuthority, ConfiguredLocalRuntime>();
  let closed = false;
  const space = config.spaces[0];
  if (space === undefined)
    throw new LegacyV4MigrationError("target-not-isolated");

  const configuredFor = async (
    authority: LegacyV4MappedAuthority,
  ): Promise<ConfiguredLocalRuntime> => {
    if (closed) throw new LegacyV4MigrationError("target-unavailable");
    const existing = runtimes.get(authority);
    if (existing !== undefined) return existing;
    try {
      const configured = await composeConfiguredLocalRuntime(
        config,
        space.key,
        authority,
        options.vectorExtensionPath,
        options.credentials,
      );
      if (await configured.runtime.reconciliationRequired()) {
        await configured.close();
        throw new LegacyV4MigrationError("target-state-diverged");
      }
      runtimes.set(authority, configured);
      return configured;
    } catch (error) {
      if (error instanceof LegacyV4MigrationError) throw error;
      throw new LegacyV4MigrationError("target-unavailable");
    }
  };

  return Object.freeze({
    binding: Object.freeze({
      installId: config.installId,
      spaceKey: space.key,
      spaceId: space.spaceId,
      dataRoot,
      isolated: true as const,
    }),
    async ledger(authority: LegacyV4MappedAuthority) {
      return (await configuredFor(authority)).runtime.ledger;
    },
    async assertPristine() {
      try {
        const runtime = (await configuredFor("interactive")).runtime;
        const [summary, health, indexes, currentDocuments] = await Promise.all([
          runtime.inspection.summary(),
          runtime.health.health(),
          runtime.indexStatus.indexStatus(),
          runtime.projections.listCurrent(runtime.space, 1),
        ]);
        let objectPresent = false;
        for await (const object of runtime.objectStore.list(
          runtime.space,
          "",
        )) {
          objectPresent = object.key.length > 0;
          break;
        }
        const vectorCoverage =
          runtime.vectorRecovery === null
            ? null
            : await runtime.vectorRecovery.projectionCoverage(
                runtime.space,
                runtime.projectionGeneration,
              );
        if (
          summary.chain.sequence !== 0 ||
          summary.chain.revision !== null ||
          summary.chain.hash !== null ||
          summary.counts.factVersions !== 0 ||
          summary.counts.currentMemories !== 0 ||
          summary.counts.pendingReview !== 0 ||
          summary.counts.retractedMemories !== 0 ||
          summary.scanTruncated ||
          health.status !== "healthy" ||
          indexes.status !== "ready" ||
          currentDocuments.length !== 0 ||
          objectPresent ||
          (vectorCoverage !== null &&
            (vectorCoverage.expectedDocuments !== 0 ||
              vectorCoverage.records !== 0 ||
              vectorCoverage.missingDocuments !== 0 ||
              vectorCoverage.extraneousRecords !== 0 ||
              vectorCoverage.staleGenerationRecords !== 0)) ||
          sqliteContainsRows(join(dataRoot, "cortex.sqlite"), CONTENT_TABLES) ||
          sqliteContainsRows(
            join(dataRoot, "vectors.sqlite"),
            VECTOR_CONTENT_TABLES,
            true,
          ) ||
          (await directoryContainsEntries(join(dataRoot, "objects"))) ||
          (await directoryContainsEntries(join(dataRoot, "object-tmp"))) ||
          (await sessionSpoolContainsItems(stateDirectory, config.installId))
        )
          throw new LegacyV4MigrationError("target-not-empty");
      } catch (error) {
        if (error instanceof LegacyV4MigrationError) throw error;
        throw new LegacyV4MigrationError("target-unavailable");
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      let firstError: unknown;
      for (const configured of [...runtimes.values()].reverse()) {
        try {
          await configured.close();
        } catch (error) {
          firstError ??= error;
        }
      }
      runtimes.clear();
      if (firstError !== undefined) throw firstError;
    },
  });
}

function sqliteContainsRows(
  path: string,
  tables: readonly string[],
  allowMissing = false,
): boolean {
  if (allowMissing && !existsSync(path)) return false;
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(path, {
      readOnly: true,
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
    });
    database.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;");
    const exists = database.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE name = ? AND type IN ('table','view') LIMIT 1",
    );
    for (const table of tables) {
      if (exists.get(table) === undefined) continue;
      const row = database
        .prepare(`SELECT 1 AS present FROM "${table}" LIMIT 1`)
        .get();
      if (row !== undefined) return true;
    }
    return false;
  } catch (error) {
    if (allowMissing && filesystemCode(error, "ENOENT")) return false;
    throw error;
  } finally {
    database?.close();
  }
}

async function directoryContainsEntries(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length > 0;
  } catch (error) {
    if (filesystemCode(error, "ENOENT")) return false;
    throw error;
  }
}

async function sessionSpoolContainsItems(
  stateDirectory: string,
  installId: string,
): Promise<boolean> {
  const root = join(stateDirectory, "session-spool", installId);
  try {
    const names = await readdir(root);
    const allowed = new Set([
      "completed",
      "dead-letter",
      "owner.json",
      "pending",
      "processing",
      "staging",
    ]);
    if (names.some((name) => !allowed.has(name))) return true;
    for (const name of names) {
      if (name === "owner.json") continue;
      if (await directoryContainsEntries(join(root, name))) return true;
    }
    return false;
  } catch (error) {
    if (filesystemCode(error, "ENOENT")) return false;
    throw error;
  }
}

function filesystemCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

async function assertUniqueDataRoot(
  stateDirectory: string,
  target: InstalledLocalRuntimeConfig,
  targetRoot: string,
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(stateDirectory);
  } catch {
    throw new LegacyV4MigrationError("target-unavailable");
  }
  for (const name of names) {
    if (
      !name.endsWith(".local.json") ||
      name === `${target.installId}.local.json`
    )
      continue;
    let other: InstalledLocalRuntimeConfig;
    let otherRoot: string;
    try {
      other = await readLocalRuntimeConfig(`${stateDirectory}/${name}`);
      otherRoot = await realpath(other.dataRoot);
    } catch {
      throw new LegacyV4MigrationError("target-not-isolated");
    }
    if (rootsOverlap(targetRoot, otherRoot))
      throw new LegacyV4MigrationError("target-not-isolated");
  }
}

function rootsOverlap(left: string, right: string): boolean {
  const leftToRight = relative(left, right);
  const rightToLeft = relative(right, left);
  return (
    leftToRight === "" ||
    (!leftToRight.startsWith("..") && !isAbsolute(leftToRight)) ||
    (!rightToLeft.startsWith("..") && !isAbsolute(rightToLeft))
  );
}
