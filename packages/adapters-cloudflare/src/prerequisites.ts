import type {
  D1DatabaseLike,
  R2BucketLike,
  VectorizeIndexLike,
  WorkersAiLike,
} from "./cloudflare-types.js";
import { WorkersAiEmbedder } from "./workers-ai.js";
import { normalizeVectorizeDescription } from "./vectorize.js";

export type CloudflareApiPermission =
  | "Access: Apps and Policies Write"
  | "Access: Service Tokens Write"
  | "D1 Write"
  | "Vectorize Write"
  | "Workers R2 Storage Write"
  | "Workers Scripts Write";

export interface RequiredCloudflareCapability {
  readonly id: string;
  readonly kind: "api-permission" | "account-feature" | "runtime-binding";
  readonly requirement: string;
  readonly purpose: string;
  readonly documentation: string;
}

/**
 * This inventory is data, not a token verifier. The CLI can compare it with a
 * caller-supplied, process-local probe without giving this package a token.
 */
export const REQUIRED_CLOUDFLARE_CAPABILITIES: readonly RequiredCloudflareCapability[] =
  Object.freeze([
    {
      id: "workers-scripts-write",
      kind: "api-permission",
      requirement: "Workers Scripts Write" satisfies CloudflareApiPermission,
      purpose:
        "Deploy and update the Worker and Durable Object code and bindings.",
      documentation:
        "https://developers.cloudflare.com/fundamentals/api/reference/permissions/",
    },
    {
      id: "d1-write",
      kind: "api-permission",
      requirement: "D1 Write" satisfies CloudflareApiPermission,
      purpose: "Create the D1 database and apply schema migrations.",
      documentation:
        "https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/create/",
    },
    {
      id: "vectorize-write",
      kind: "api-permission",
      requirement: "Vectorize Write" satisfies CloudflareApiPermission,
      purpose: "Create the vector index and its selected metadata indexes.",
      documentation:
        "https://developers.cloudflare.com/api/resources/vectorize/subresources/indexes/methods/create/",
    },
    {
      id: "r2-write",
      kind: "api-permission",
      requirement: "Workers R2 Storage Write" satisfies CloudflareApiPermission,
      purpose: "Create and configure the backup object bucket.",
      documentation:
        "https://developers.cloudflare.com/fundamentals/api/reference/permissions/",
    },
    {
      id: "access-apps-write",
      kind: "api-permission",
      requirement:
        "Access: Apps and Policies Write" satisfies CloudflareApiPermission,
      purpose: "Create the Access application and space-bound policies.",
      documentation:
        "https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/create/",
    },
    {
      id: "access-service-tokens-write",
      kind: "api-permission",
      requirement:
        "Access: Service Tokens Write" satisfies CloudflareApiPermission,
      purpose:
        "Issue one service token for each space-bound non-browser client role.",
      documentation:
        "https://developers.cloudflare.com/fundamentals/api/reference/permissions/",
    },
    {
      id: "workers-ai-enabled",
      kind: "account-feature",
      requirement: "Workers AI inference is enabled for the account",
      purpose: "Run the configured embedding model through a Worker binding.",
      documentation:
        "https://developers.cloudflare.com/workers-ai/configuration/bindings/",
    },
    {
      id: "zero-trust-organization",
      kind: "account-feature",
      requirement: "A Cloudflare Zero Trust organization exists",
      purpose: "Issue and validate Access application assertions.",
      documentation: "https://developers.cloudflare.com/cloudflare-one/setup/",
    },
    {
      id: "eligible-hostname",
      kind: "account-feature",
      requirement:
        "An eligible hostname is available for the Access-protected Worker",
      purpose: "Route the public MCP endpoint through Access.",
      documentation:
        "https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/",
    },
    {
      id: "d1-binding",
      kind: "runtime-binding",
      requirement: "D1 binding with SQLite JSON and FTS5 support",
      purpose: "Persist ledger rows and provide lexical search.",
      documentation: "https://developers.cloudflare.com/d1/worker-api/",
    },
    {
      id: "vectorize-binding",
      kind: "runtime-binding",
      requirement:
        "Vectorize V2 binding configured for cosine distance and probed dimensions",
      purpose: "Store and query current-generation embeddings.",
      documentation:
        "https://developers.cloudflare.com/vectorize/reference/client-api/",
    },
    {
      id: "r2-binding",
      kind: "runtime-binding",
      requirement: "R2 binding with multipart upload support",
      purpose: "Stream immutable backups without buffering the full export.",
      documentation:
        "https://developers.cloudflare.com/r2/api/workers/workers-api-reference/",
    },
  ]);

export interface PrerequisiteObservation {
  readonly id: string;
  readonly status: "available" | "missing" | "unknown";
  readonly detail?: string;
}

export interface CloudflarePrerequisiteReport {
  readonly ready: boolean;
  readonly capabilities: readonly (RequiredCloudflareCapability &
    PrerequisiteObservation)[];
}

export function createCloudflarePrerequisiteReport(
  observations: readonly PrerequisiteObservation[],
): CloudflarePrerequisiteReport {
  const byId = new Map(observations.map((item) => [item.id, item]));
  const capabilities = REQUIRED_CLOUDFLARE_CAPABILITIES.map((capability) => {
    const observation = byId.get(capability.id);
    return {
      ...capability,
      status: observation?.status ?? "unknown",
      ...(observation?.detail === undefined
        ? {}
        : { detail: observation.detail }),
    };
  });
  return Object.freeze({
    ready: capabilities.every(
      (capability) => capability.status === "available",
    ),
    capabilities: Object.freeze(capabilities),
  });
}

export interface BoundRuntimeProbeInput {
  readonly d1: D1DatabaseLike;
  readonly vectorize: VectorizeIndexLike;
  readonly r2: R2BucketLike;
  readonly ai: WorkersAiLike;
  readonly embeddingModel: string;
  readonly expectedDimensions?: number;
  readonly expectedR2SentinelKey?: string;
}

/**
 * Read-only runtime checks except for the explicit Workers AI dimension probe.
 * The caller chooses when to run it; tests use synthetic mock bindings.
 */
export async function probeBoundCloudflareRuntime(
  input: BoundRuntimeProbeInput,
): Promise<readonly PrerequisiteObservation[]> {
  const observations: PrerequisiteObservation[] = [];
  try {
    const row = await input.d1
      .prepare("SELECT json_valid('{}') AS json_ok")
      .first<{ readonly json_ok: number }>();
    observations.push({
      id: "d1-binding",
      status: row?.json_ok === 1 ? "available" : "missing",
      detail:
        row?.json_ok === 1
          ? "D1 JSON functions responded"
          : "D1 JSON functions are unavailable",
    });
  } catch {
    observations.push({
      id: "d1-binding",
      status: "missing",
      detail: "d1-binding-probe-failed",
    });
  }
  try {
    const description = normalizeVectorizeDescription(
      await input.vectorize.describe(),
    );
    const matches =
      (description.metric === null || description.metric === "cosine") &&
      (input.expectedDimensions === undefined ||
        description.dimensions === input.expectedDimensions);
    observations.push({
      id: "vectorize-binding",
      status: matches ? "available" : "missing",
      detail: `${description.metric ?? "metric-provider-omitted"}/${description.dimensions}`,
    });
  } catch {
    observations.push({
      id: "vectorize-binding",
      status: "missing",
      detail: "vectorize-binding-probe-failed",
    });
  }
  try {
    if (input.expectedR2SentinelKey)
      await input.r2.head(input.expectedR2SentinelKey);
    observations.push({
      id: "r2-binding",
      status: "available",
      detail: input.expectedR2SentinelKey
        ? "R2 read probe completed"
        : "R2 binding shape supplied; no sentinel configured",
    });
  } catch {
    observations.push({
      id: "r2-binding",
      status: "missing",
      detail: "r2-binding-probe-failed",
    });
  }
  try {
    const identity = await new WorkersAiEmbedder(input.ai, {
      model: input.embeddingModel,
      ...(input.expectedDimensions === undefined
        ? {}
        : { expectedDimensions: input.expectedDimensions }),
    }).identity();
    observations.push({
      id: "workers-ai-enabled",
      status: "available",
      detail: `${identity.model}/${identity.dimensions}`,
    });
  } catch {
    observations.push({
      id: "workers-ai-enabled",
      status: "missing",
      detail: "workers-ai-binding-probe-failed",
    });
  }
  return observations;
}
