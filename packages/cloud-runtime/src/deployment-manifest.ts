/**
 * Stable deployment input for installers and provider drivers.
 *
 * Paths are package-root relative. The deployment driver owns bundling and
 * provider API calls; it must not infer bindings or class migrations from
 * Wrangler configuration files.
 */
export const CLOUDFLARE_RUNTIME_COMPATIBILITY_DATE = "2026-07-12";

export interface CloudRuntimeWorkerArtifact {
  readonly id: "core" | "edge";
  readonly suggestedName: string;
  readonly modulePath: string;
  readonly exposure: "internal-service-only" | "public-access-gated";
  readonly plainTextVariables: readonly string[];
  readonly secretNames: readonly string[];
  readonly bindings: readonly CloudRuntimeBindingArtifact[];
}

export interface CloudRuntimeBindingArtifact {
  readonly name: string;
  readonly kind:
    "ai" | "d1" | "durable-object" | "r2" | "service" | "vectorize";
  readonly target: string;
}

export interface CloudRuntimeMigrationArtifact {
  readonly id: string;
  readonly path: string;
  readonly appliesToBinding: string;
}

export interface CloudRuntimeDurableMigrationArtifact {
  readonly tag: string;
  readonly worker: "core";
  readonly newSqliteClasses: readonly string[];
}

export interface CloudRuntimeDeploymentManifest {
  readonly format: "memory-cortex/cloudflare-deployment/v1";
  readonly compatibilityDate: string;
  readonly deploymentOrder: readonly ("core" | "edge")[];
  readonly workers: readonly CloudRuntimeWorkerArtifact[];
  readonly d1Migrations: readonly CloudRuntimeMigrationArtifact[];
  readonly durableObjectMigrations: readonly CloudRuntimeDurableMigrationArtifact[];
  readonly cronTriggers: readonly CloudRuntimeCronArtifact[];
  readonly edgeForbiddenBindingKinds: readonly string[];
  readonly runtimeProfiles: readonly CloudRuntimeProfileArtifact[];
  readonly httpEndpoints: readonly CloudRuntimeEndpointArtifact[];
}

export interface CloudRuntimeCronArtifact {
  readonly worker: "core";
  readonly cron: "*/1 * * * *";
  readonly purpose: "projection-reconciliation";
}

export interface CloudRuntimeProfileArtifact {
  readonly id: "cloud-native" | "codex-hybrid" | "exact-only";
  readonly coreBindingNames: readonly string[];
  readonly coreVariableNames: readonly string[];
  readonly extraction: "local-evidence-submission" | "none" | "workers-ai";
  readonly embeddings: "none" | "workers-ai";
  readonly credentialRoles: readonly (
    "backup" | "ingest" | "interactive" | "session-miner"
  )[];
}

export interface CloudRuntimeEndpointArtifact {
  readonly method: "POST";
  readonly path:
    | "/backups/v1/execute"
    | "/connectors/v1/ledger"
    | "/hooks/v1/execute"
    | "/hooks/v1/extractions";
  readonly profiles: readonly (
    "cloud-native" | "codex-hybrid" | "exact-only"
  )[];
  readonly maxRequestBytes: number;
  readonly requiredRole: "backup" | "ingest" | "interactive" | "session-miner";
}

export const cloudRuntimeDeploymentManifest: CloudRuntimeDeploymentManifest =
  deepFreeze({
    format: "memory-cortex/cloudflare-deployment/v1",
    compatibilityDate: CLOUDFLARE_RUNTIME_COMPATIBILITY_DATE,
    deploymentOrder: ["core", "edge"],
    workers: [
      {
        id: "core",
        suggestedName: "memory-cortex-core",
        modulePath: "deployment/core.bundle.mjs",
        exposure: "internal-service-only",
        plainTextVariables: [
          "ALLOWED_ORIGINS",
          "RUNTIME_PROFILE",
          "EMBEDDING_DIMENSIONS",
          "EMBEDDING_MODEL",
          "EMBEDDINGS_PER_DAY",
          "EXTRACTION_MODEL",
          "INTERNAL_ENVELOPE_ACTIVE_KEY_ID",
          "MEMORY_CORTEX_OWNERSHIP",
          "MUTATIONS_PER_DAY",
          "REQUESTS_PER_MINUTE",
          "VECTOR_GENERATION",
        ],
        secretNames: ["INTERNAL_ENVELOPE_KEY"],
        bindings: [
          { name: "DB", kind: "d1", target: "memory-cortex" },
          { name: "VECTOR", kind: "vectorize", target: "memory-cortex" },
          { name: "BACKUPS", kind: "r2", target: "memory-cortex-backups" },
          { name: "AI", kind: "ai", target: "workers-ai" },
          {
            name: "MCP_SESSION",
            kind: "durable-object",
            target: "MemoryCortexMcpSession",
          },
          {
            name: "HOOK_SESSION",
            kind: "durable-object",
            target: "MemoryCortexHookSession",
          },
          {
            name: "SPACE_WRITER",
            kind: "durable-object",
            target: "MemoryCortexSpaceWriter",
          },
          {
            name: "SPACE_BUDGET",
            kind: "durable-object",
            target: "MemoryCortexSpaceBudget",
          },
        ],
      },
      {
        id: "edge",
        suggestedName: "memory-cortex-edge",
        modulePath: "deployment/edge.bundle.mjs",
        exposure: "public-access-gated",
        plainTextVariables: [
          "CF_ACCESS_AUDIENCE",
          "CF_ACCESS_ISSUER",
          "INTERNAL_ENVELOPE_ACTIVE_KEY_ID",
          "MEMORY_CORTEX_OWNERSHIP",
        ],
        secretNames: ["INTERNAL_ENVELOPE_KEY"],
        bindings: [
          {
            name: "CORE",
            kind: "service",
            target: "memory-cortex-core",
          },
        ],
      },
    ],
    d1Migrations: [
      {
        id: "0001_cloud_runtime",
        path: "migrations/0001_cloud_runtime.sql",
        appliesToBinding: "DB",
      },
    ],
    durableObjectMigrations: [
      {
        tag: "v1",
        worker: "core",
        newSqliteClasses: [
          "MemoryCortexMcpSession",
          "MemoryCortexHookSession",
          "MemoryCortexSpaceWriter",
          "MemoryCortexSpaceBudget",
        ],
      },
    ],
    cronTriggers: [
      {
        worker: "core",
        cron: "*/1 * * * *",
        purpose: "projection-reconciliation",
      },
    ],
    edgeForbiddenBindingKinds: [
      "ai",
      "d1",
      "durable-object",
      "kv",
      "r2",
      "secret-store",
      "vectorize",
    ],
    runtimeProfiles: [
      profile("cloud-native", "workers-ai", "workers-ai", true, true),
      profile(
        "codex-hybrid",
        "local-evidence-submission",
        "workers-ai",
        true,
        false,
      ),
      profile("exact-only", "none", "none", false, false),
    ],
    httpEndpoints: [
      {
        method: "POST",
        path: "/backups/v1/execute",
        profiles: ["cloud-native", "codex-hybrid", "exact-only"],
        maxRequestBytes: 16_384,
        requiredRole: "backup",
      },
      {
        method: "POST",
        path: "/connectors/v1/ledger",
        profiles: ["cloud-native", "codex-hybrid", "exact-only"],
        maxRequestBytes: 4_194_304,
        requiredRole: "ingest",
      },
      {
        method: "POST",
        path: "/hooks/v1/execute",
        profiles: ["cloud-native", "codex-hybrid", "exact-only"],
        maxRequestBytes: 2_097_152,
        requiredRole: "interactive",
      },
      {
        method: "POST",
        path: "/hooks/v1/extractions",
        profiles: ["cloud-native", "codex-hybrid"],
        maxRequestBytes: 2_097_152,
        requiredRole: "session-miner",
      },
    ],
  });

function profile(
  id: CloudRuntimeProfileArtifact["id"],
  extraction: CloudRuntimeProfileArtifact["extraction"],
  embeddings: CloudRuntimeProfileArtifact["embeddings"],
  semantic: boolean,
  cloudExtraction: boolean,
): CloudRuntimeProfileArtifact {
  return {
    id,
    coreBindingNames: [
      ...(semantic ? ["AI"] : []),
      "BACKUPS",
      "DB",
      "HOOK_SESSION",
      "MCP_SESSION",
      "SPACE_BUDGET",
      "SPACE_WRITER",
      ...(semantic ? ["VECTOR"] : []),
    ],
    coreVariableNames: [
      "ALLOWED_ORIGINS",
      ...(semantic ? ["EMBEDDING_DIMENSIONS", "EMBEDDING_MODEL"] : []),
      "EMBEDDINGS_PER_DAY",
      ...(cloudExtraction ? ["EXTRACTION_MODEL"] : []),
      "INTERNAL_ENVELOPE_ACTIVE_KEY_ID",
      "MEMORY_CORTEX_OWNERSHIP",
      "MUTATIONS_PER_DAY",
      "REQUESTS_PER_MINUTE",
      "RUNTIME_PROFILE",
      ...(semantic ? ["VECTOR_GENERATION"] : []),
    ],
    extraction,
    embeddings,
    credentialRoles:
      extraction === "none"
        ? ["backup", "ingest", "interactive"]
        : ["backup", "ingest", "interactive", "session-miner"],
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  for (const child of Object.values(value as Readonly<Record<string, unknown>>))
    deepFreeze(child);
  return Object.freeze(value);
}
