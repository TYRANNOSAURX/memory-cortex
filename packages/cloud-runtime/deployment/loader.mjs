import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { URL } from "node:url";

import { cloudRuntimeDeploymentManifest } from "../dist/deployment-manifest.js";

/**
 * Loads provider-ready, standalone Worker module bytes and D1 migration bytes.
 * The CLI owns resource creation, binding ID resolution, secret generation, and
 * upload. Missing build artifacts fail closed.
 */
export async function loadCloudRuntimeDeploymentBundle() {
  const [core, edge, migration] = await Promise.all([
    loadAsset(new URL("./core.bundle.mjs", import.meta.url)),
    loadAsset(new URL("./edge.bundle.mjs", import.meta.url)),
    loadAsset(new URL("../migrations/0001_cloud_runtime.sql", import.meta.url)),
  ]);
  return Object.freeze({
    format: "memory-cortex/cloudflare-deployment-bundle/v1",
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

async function loadAsset(url) {
  const bytes = await readFile(url);
  if (bytes.byteLength === 0)
    throw new Error("Cloud runtime deployment artifact is empty");
  return Uint8Array.from(bytes);
}

function artifact(contentType, bytes) {
  return Object.freeze({
    contentType,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    bytes,
  });
}
