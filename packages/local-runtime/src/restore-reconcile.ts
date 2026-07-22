import { resolve } from "node:path";

import {
  clearLocalReconciliationMarker,
  readLocalReconciliationMarker,
} from "@memory-cortex/local-backup";
import {
  projectionRebuildSpaceComplete,
  type ProjectionRebuildSpaceStatus,
  type ProjectionVectorCoverage,
} from "@memory-cortex/runtime-common";

import type { ComposedLocalRuntime } from "./composition.js";

export interface ReconcileRestoredLocalProjectionsOptions {
  readonly root: string;
  /** One composed runtime for every configured space sharing this root. */
  readonly runtimes: readonly ComposedLocalRuntime[];
  readonly maxPasses?: number;
  readonly seedLimitPerSpace?: number;
  readonly reconcileLimitPerSpace?: number;
  readonly now?: () => number;
}

export interface ReconcileRestoredLocalProjectionsResult {
  readonly status: "not-required" | "incomplete" | "complete";
  readonly rebuildId: string | null;
  readonly passes: number;
  readonly spaces: readonly ProjectionRebuildSpaceStatus[];
}

/**
 * Rebuild all derived local projections after a canonical snapshot restore.
 * Every invocation is bounded; repeating it resumes the durable seed cursor.
 */
export async function reconcileRestoredLocalProjections(
  options: ReconcileRestoredLocalProjectionsOptions,
): Promise<ReconcileRestoredLocalProjectionsResult> {
  const marker = await readLocalReconciliationMarker(options.root);
  if (marker === null) {
    return { status: "not-required", rebuildId: null, passes: 0, spaces: [] };
  }
  const runtimes = validateRuntimes(options.root, options.runtimes);
  const maxPasses = boundedInteger(
    options.maxPasses ?? 100,
    "maxPasses",
    1,
    100,
  );
  const seedLimit = boundedInteger(
    options.seedLimitPerSpace ?? 100,
    "seedLimitPerSpace",
    1,
    1_000,
  );
  const reconcileLimit = boundedInteger(
    options.reconcileLimitPerSpace ?? 100,
    "reconcileLimitPerSpace",
    1,
    100,
  );
  const clock = options.now ?? Date.now;
  const targets = runtimes.map((runtime) => ({
    spaceId: runtime.space.spaceId,
    generation: runtime.projectionGeneration,
    semantic: runtime.semantic,
  }));
  const repository = runtimes[0]?.projections;
  if (repository === undefined) {
    throw new TypeError("At least one local runtime is required");
  }
  const knownSpaces = await repository.listKnownProjectionSpaceIds();
  const configured = new Set(targets.map(({ spaceId }) => spaceId));
  const omitted = knownSpaces.filter((spaceId) => !configured.has(spaceId));
  if (omitted.length > 0) {
    throw new Error("Projection rebuild configuration omits stored spaces");
  }

  await repository.beginProjectionRebuild(
    marker.token,
    targets,
    readClock(clock),
  );
  for (const runtime of runtimes) {
    const status = await runtime.projections.projectionRebuildStatus(
      runtime.space,
      marker.token,
    );
    if (status.vectorStateReset) continue;
    if (runtime.semantic) {
      if (runtime.vectorRecovery === null) {
        throw new Error(
          "Semantic vector provider cannot prove restore recovery",
        );
      }
      await runtime.vectorRecovery.resetProjectionSpace(
        runtime.space,
        runtime.projectionGeneration,
        marker.token,
      );
    }
    if (
      !(await runtime.projections.markProjectionVectorReset(
        runtime.space,
        marker.token,
        runtime.projectionGeneration,
        readClock(clock),
      ))
    ) {
      throw new Error("Projection vector reset checkpoint failed");
    }
  }

  let statuses: readonly ProjectionRebuildSpaceStatus[] = [];
  for (let pass = 1; pass <= maxPasses; pass += 1) {
    for (const runtime of runtimes) {
      await runtime.projections.seedProjectionRebuild(
        runtime.space,
        marker.token,
        runtime.projectionGeneration,
        readClock(clock),
        seedLimit,
      );
      await runtime.projectionReconciler.reconcileSpace(reconcileLimit);
    }
    statuses = await Promise.all(
      runtimes.map((runtime) =>
        runtime.projections.projectionRebuildStatus(
          runtime.space,
          marker.token,
        ),
      ),
    );
    if (statuses.some(({ deadResources }) => deadResources > 0)) {
      throw new Error("Projection restore rebuild reached a dead resource");
    }
    if (statuses.every(projectionRebuildSpaceComplete)) {
      const coverage = await validateVectorCoverage(runtimes, statuses);
      if (!coverage) {
        throw new Error("Projection vector coverage validation failed");
      }
      const spaceIds = runtimes.map(({ space }) => space.spaceId).sort();
      if (
        !(await repository.markProjectionRebuildValidated(
          marker.token,
          spaceIds,
          readClock(clock),
        ))
      ) {
        continue;
      }
      if (!(await clearLocalReconciliationMarker(options.root, marker.token))) {
        // Another startup may have completed this same durable rebuild and
        // removed the marker first. A replacement marker remains a hard gate.
        if ((await readLocalReconciliationMarker(options.root)) === null) {
          return {
            status: "complete",
            rebuildId: marker.token,
            passes: pass,
            spaces: statuses,
          };
        }
        return {
          status: "incomplete",
          rebuildId: marker.token,
          passes: pass,
          spaces: statuses,
        };
      }
      return {
        status: "complete",
        rebuildId: marker.token,
        passes: pass,
        spaces: statuses,
      };
    }
  }
  return {
    status: "incomplete",
    rebuildId: marker.token,
    passes: maxPasses,
    spaces: statuses,
  };
}

async function validateVectorCoverage(
  runtimes: readonly ComposedLocalRuntime[],
  statuses: readonly ProjectionRebuildSpaceStatus[],
): Promise<boolean> {
  for (const [index, runtime] of runtimes.entries()) {
    if (!runtime.semantic) continue;
    const status = statuses[index];
    if (status === undefined || runtime.vectorRecovery === null) return false;
    const coverage = await runtime.vectorRecovery.projectionCoverage(
      runtime.space,
      runtime.projectionGeneration,
    );
    if (!vectorCoverageComplete(coverage, status)) return false;
  }
  return true;
}

function vectorCoverageComplete(
  coverage: ProjectionVectorCoverage,
  status: ProjectionRebuildSpaceStatus,
): boolean {
  return (
    coverage.generation === status.generation &&
    coverage.expectedDocuments === status.currentDocuments &&
    coverage.records === status.currentDocuments &&
    coverage.missingDocuments === 0 &&
    coverage.extraneousRecords === 0 &&
    coverage.staleGenerationRecords === 0
  );
}

function validateRuntimes(
  root: string,
  runtimes: readonly ComposedLocalRuntime[],
): readonly ComposedLocalRuntime[] {
  if (runtimes.length < 1 || runtimes.length > 100) {
    throw new TypeError("Local restore runtime count is invalid");
  }
  const expectedRoot = resolve(root);
  const ordered = [...runtimes].sort((left, right) =>
    left.space.spaceId.localeCompare(right.space.spaceId),
  );
  for (let index = 0; index < ordered.length; index += 1) {
    const runtime = ordered[index];
    if (
      runtime === undefined ||
      resolve(runtime.root) !== expectedRoot ||
      runtime.space.spaceId === ordered[index - 1]?.space.spaceId
    ) {
      throw new TypeError(
        "Local restore runtimes do not share one unique root",
      );
    }
  }
  return ordered;
}

function boundedInteger(
  value: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`Local restore ${name} is invalid`);
  }
  return value;
}

function readClock(clock: () => number): number {
  const value = clock();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("Local restore clock is invalid");
  }
  return value;
}
