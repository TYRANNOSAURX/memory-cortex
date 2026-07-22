import type { CloudRuntimeDeploymentManifest } from "../dist/deployment-manifest.js";

export interface CloudRuntimeDeploymentArtifact {
  readonly contentType: "application/javascript+module" | "application/sql";
  readonly sha256: `sha256:${string}`;
  readonly bytes: Uint8Array;
}

export interface CloudRuntimeDeploymentBundle {
  readonly format: "memory-cortex/cloudflare-deployment-bundle/v1";
  readonly manifest: CloudRuntimeDeploymentManifest;
  readonly workers: Readonly<{
    core: CloudRuntimeDeploymentArtifact;
    edge: CloudRuntimeDeploymentArtifact;
  }>;
  readonly migrations: readonly (CloudRuntimeDeploymentArtifact & {
    readonly id: "0001_cloud_runtime";
    readonly appliesToBinding: "DB";
  })[];
}

export function loadCloudRuntimeDeploymentBundle(): Promise<CloudRuntimeDeploymentBundle>;
