import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { cloudRuntimeDeploymentManifest } from "@memory-cortex/cloud-runtime/deployment-manifest";

type LoadedDeploymentBundle = Awaited<
  ReturnType<typeof loadCloudRuntimeDeploymentBundle>
>;

/** Loads the provider-ready Worker and migration assets shipped inside the CLI. */
export async function loadCloudRuntimeDeploymentBundle() {
  const [core, edge, migration] = await Promise.all([
    loadFirst([
      new URL("./assets/core.bundle.mjs", import.meta.url),
      new URL(
        "../../cloud-runtime/deployment/core.bundle.mjs",
        import.meta.url,
      ),
    ]),
    loadFirst([
      new URL("./assets/edge.bundle.mjs", import.meta.url),
      new URL(
        "../../cloud-runtime/deployment/edge.bundle.mjs",
        import.meta.url,
      ),
    ]),
    loadFirst([
      new URL("./assets/0001_cloud_runtime.sql", import.meta.url),
      new URL(
        "../../cloud-runtime/migrations/0001_cloud_runtime.sql",
        import.meta.url,
      ),
    ]),
  ]);
  return Object.freeze({
    format: "memory-cortex/cloudflare-deployment-bundle/v1" as const,
    manifest: cloudRuntimeDeploymentManifest,
    workers: Object.freeze({
      core: artifact("application/javascript+module", core),
      edge: artifact("application/javascript+module", edge),
    }),
    migrations: Object.freeze([
      Object.freeze({
        id: "0001_cloud_runtime",
        appliesToBinding: "DB",
        ...artifact("application/sql", migration),
      }),
    ]),
  });
}

/**
 * Stable, secret-free identity for the provider mutations represented by an
 * install plan. Artifact bytes stay out of the journal; their content hashes
 * and exact manifest projection become desired-state input instead.
 */
export function cloudRuntimeDeploymentIdentity(
  bundle: LoadedDeploymentBundle,
  profileId: "cloud-native" | "codex-hybrid" | "exact-only",
) {
  const profile = bundle.manifest.runtimeProfiles.find(
    ({ id }) => id === profileId,
  );
  const core = bundle.manifest.workers.find(({ id }) => id === "core");
  const edge = bundle.manifest.workers.find(({ id }) => id === "edge");
  if (profile === undefined || core === undefined || edge === undefined)
    throw new Error("Cloud runtime deployment manifest is incomplete");
  return Object.freeze({
    format: bundle.format,
    migration: Object.freeze({
      manifestFormat: bundle.manifest.format,
      d1: Object.freeze(
        bundle.migrations.map(({ id, appliesToBinding, sha256 }) =>
          Object.freeze({ id, appliesToBinding, sha256 }),
        ),
      ),
    }),
    workers: Object.freeze({
      manifestFormat: bundle.manifest.format,
      compatibilityDate: bundle.manifest.compatibilityDate,
      profile,
      artifacts: Object.freeze({
        core: bundle.workers.core.sha256,
        edge: bundle.workers.edge.sha256,
      }),
      definitions: Object.freeze([core, edge]),
      durableObjectMigrations: bundle.manifest.durableObjectMigrations,
      cronTriggers: bundle.manifest.cronTriggers,
    }),
  });
}

async function loadFirst(urls: readonly URL[]): Promise<Uint8Array> {
  let failure: unknown;
  for (const url of urls) {
    try {
      return await loadAsset(url);
    } catch (error) {
      failure = error;
    }
  }
  throw failure instanceof Error
    ? failure
    : new Error("Cloud runtime deployment artifact is unavailable");
}

async function loadAsset(url: URL): Promise<Uint8Array> {
  const bytes = await readFile(url);
  if (bytes.byteLength === 0)
    throw new Error("Cloud runtime deployment artifact is empty");
  return Uint8Array.from(bytes);
}

function artifact(contentType: string, bytes: Uint8Array) {
  return Object.freeze({
    contentType,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    bytes,
  });
}
