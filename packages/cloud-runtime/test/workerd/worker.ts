import { DurableObject } from "cloudflare:workers";
import type {
  CloudflareAccessClaims,
  DurableObjectBaseConstructor,
  DurableObjectNamespaceLike,
  DurableWriterStubLike,
} from "@memory-cortex/adapters-cloudflare";

import {
  createBudgetDurableObjectClass,
  type BudgetDurableNamespaceLike,
} from "../../src/budget.js";
import { createHookSessionDurableObjectClass } from "../../src/hook-runtime.js";
import { createMcpSessionDurableObjectClass } from "../../src/runtime-objects.js";
import {
  createCoreWorker,
  type CoreWorkerEnvironment,
} from "../../src/core-worker.js";
import {
  createPublicEdgeWorker,
  type PublicEdgeEnvironment,
} from "../../src/edge-worker.js";

interface WorkerdEnvironment {
  readonly DB: D1Database;
  readonly SPACE_BUDGET: BudgetDurableNamespaceLike;
  readonly SPACE_WRITER: DurableObjectNamespaceLike<DurableWriterStubLike>;
  readonly HOOK_SESSION: DurableObjectNamespace;
  readonly MCP_SESSION: DurableObjectNamespace;
  readonly BACKUPS: R2Bucket;
  readonly RUNTIME_PROFILE: string;
  readonly EMBEDDINGS_PER_DAY: string;
  readonly ALLOWED_ORIGINS: string;
  readonly REQUESTS_PER_MINUTE: string;
  readonly MUTATIONS_PER_DAY: string;
  readonly INTERNAL_ENVELOPE_KEY: string;
  readonly INTERNAL_ENVELOPE_ACTIVE_KEY_ID: string;
  readonly CF_ACCESS_ISSUER: string;
  readonly CF_ACCESS_AUDIENCE: string;
  readonly MEMORY_CORTEX_OWNERSHIP: string;
}

const Runtime = createBudgetDurableObjectClass(
  DurableObject as unknown as DurableObjectBaseConstructor<WorkerdEnvironment>,
  () => ({
    requestsPerMinute: 3,
    mutationsPerDay: 2,
    embeddingsPerDay: 5,
  }),
);

export class MemoryCortexSpaceBudget extends Runtime {}
const HookRuntime = createHookSessionDurableObjectClass<WorkerdEnvironment>(
  DurableObject as unknown as DurableObjectBaseConstructor<WorkerdEnvironment>,
);
export class MemoryCortexHookSession extends HookRuntime {}
const McpRuntime = createMcpSessionDurableObjectClass<WorkerdEnvironment>(
  DurableObject as unknown as DurableObjectBaseConstructor<WorkerdEnvironment>,
);
export class MemoryCortexMcpSession extends McpRuntime {}

const core = createCoreWorker({ now: () => 20_000 });
const edge = createPublicEdgeWorker({
  now: () => 20_000,
  verifyAccess: async (assertion, environment) =>
    syntheticClaims(assertion, environment),
});

export default {
  async fetch(request: Request, environment: WorkerdEnvironment) {
    const edgeEnvironment: PublicEdgeEnvironment = {
      CORE: {
        fetch: (internal) =>
          core.fetch(internal, environment as unknown as CoreWorkerEnvironment),
      },
      CF_ACCESS_ISSUER: environment.CF_ACCESS_ISSUER,
      CF_ACCESS_AUDIENCE: environment.CF_ACCESS_AUDIENCE,
      INTERNAL_ENVELOPE_KEY: environment.INTERNAL_ENVELOPE_KEY,
      INTERNAL_ENVELOPE_ACTIVE_KEY_ID:
        environment.INTERNAL_ENVELOPE_ACTIVE_KEY_ID,
      MEMORY_CORTEX_OWNERSHIP: environment.MEMORY_CORTEX_OWNERSHIP,
    };
    return edge.fetch(request, edgeEnvironment);
  },
} satisfies ExportedHandler<WorkerdEnvironment>;

function syntheticClaims(
  assertion: string,
  environment: PublicEdgeEnvironment,
): CloudflareAccessClaims {
  return {
    iss: environment.CF_ACCESS_ISSUER,
    aud: environment.CF_ACCESS_AUDIENCE,
    sub: "",
    common_name: assertion,
    type: "app",
    exp: 2_000_000_000,
    iat: 1_999_999_000,
  };
}
