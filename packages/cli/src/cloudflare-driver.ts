import { createHash } from "node:crypto";

import type { PersistentCredentialPort } from "@memory-cortex/adapters-os-credentials";
import type { JsonValue } from "@memory-cortex/contracts";
import {
  AppliedResourceSchema,
  installerError,
  type AppliedResource,
  type InstallJournal,
  type InstallPlanStep,
  type InstallRequest,
  type InstallStepContext,
  type InstallerStateStore,
  type PrerequisiteReport,
  type ProvisioningCredentialRef,
  type ProvisioningDriver,
  type ProviderOwnershipState,
  type RollbackResource,
} from "@memory-cortex/installer";

import type { CloudInstallConfig } from "./config.js";
import {
  cloudRuntimeDeploymentIdentity,
  loadCloudRuntimeDeploymentBundle,
} from "./deployment-bundle.js";
import { CliRuntimeError, cliError } from "./errors.js";
import { cloudRuntimeInternalCredentialKey } from "./installation-credential-keys.js";
import type { IsolationSmokePort } from "./isolation-smoke.js";
import { NodeJsonHasher } from "./node-runtime.js";
import type { InstalledRuntimeConfig } from "./runtime-config.js";

const API_ROOT = "https://api.cloudflare.com/client/v4";
const CLOUDFLARE_REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_RESPONSE_BYTES = 64 * 1_024;
const MAX_RESPONSE_BYTES = 2 * 1_024 * 1_024;
const R2_DELETE_BATCH_SIZE = 10;
const R2_DRAIN_MAX_OBJECTS = 1_100;
const R2_DRAIN_MAX_PASSES = 16;
const R2_OBJECT_KEY_MAX_BYTES = 1_024;
const R2_OBJECTS_PER_PAGE = 100;
const VECTOR_CONVERGENCE_ATTEMPT_LIMIT = 64;
const VECTOR_CONVERGENCE_INITIAL_DELAY_MS = 250;
const VECTOR_CONVERGENCE_MAXIMUM_DELAY_MS = 3_000;
// Vectorize index and metadata mutations are asynchronous and name reuse can
// temporarily expose the deleted index's metadata view after the replacement
// index itself is live. Installer operations renew their ownership lease while
// this bounded provider convergence window is active.
const VECTOR_CONVERGENCE_TIMEOUT_MS = 180_000;
const VECTOR_METADATA_INDEXES = Object.freeze({
  mc_model: "string",
  mc_generation: "number",
  authority: "string",
  source_kind: "string",
  entity_id: "string",
} as const);

export interface DisposableCredentialResolver {
  withCredential<T>(
    ref: ProvisioningCredentialRef,
    callback: (value: Uint8Array) => T | Promise<T>,
  ): Promise<T>;
  releaseCredential(ref: ProvisioningCredentialRef): Promise<void>;
}

export type { PersistentCredentialPort } from "@memory-cortex/adapters-os-credentials";

export interface CloudflareVectorConvergenceOptions {
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((milliseconds: number) => Promise<void>) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly initialDelayMs?: number | undefined;
  readonly maximumDelayMs?: number | undefined;
  readonly attemptLimit?: number | undefined;
}

interface CloudflareVectorConvergencePolicy {
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly timeoutMs: number;
  readonly initialDelayMs: number;
  readonly maximumDelayMs: number;
  readonly attemptLimit: number;
}

export interface CloudDeploymentRequest {
  readonly installId: string;
  readonly profile: Exclude<InstallRequest["profile"], "bring-your-own">;
  readonly kind: "durable-object" | "worker";
  readonly name: string;
  readonly ownershipTag: string;
  readonly idempotencyKey: string;
  readonly desiredHash: string;
  readonly credential: ProvisioningCredentialRef;
  readonly priorProviderResourceId: string | null;
  recordProviderReceipt(providerResourceId: string): Promise<void>;
}

export interface CloudDeploymentResource {
  readonly providerResourceId: string;
}

/** Artifact deployment is injected because source bundles/migrations are not installer data. */
export interface CloudDeploymentPort {
  probe(
    config: CloudInstallConfig,
    credential: ProvisioningCredentialRef,
  ): Promise<boolean>;
  apply(request: CloudDeploymentRequest): Promise<CloudDeploymentResource>;
  verify(request: CloudDeploymentTargetRequest): Promise<boolean>;
  inspectOwnership(
    request: CloudDeploymentTargetRequest,
  ): Promise<ProviderOwnershipState>;
  rollback(request: CloudDeploymentTargetRequest): Promise<void>;
}

export type CloudDeploymentTargetRequest = Omit<
  CloudDeploymentRequest,
  "idempotencyKey" | "priorProviderResourceId" | "recordProviderReceipt"
> & {
  readonly providerResourceId: string;
};

export class UnavailableCloudDeploymentPort implements CloudDeploymentPort {
  async probe(): Promise<boolean> {
    return false;
  }
  async apply(): Promise<never> {
    throw cliError("deployment-unavailable");
  }
  async verify(): Promise<boolean> {
    return false;
  }
  async inspectOwnership(): Promise<ProviderOwnershipState> {
    return "unknown";
  }
  async rollback(): Promise<never> {
    throw cliError("deployment-unavailable");
  }
}

interface CloudflareDriverOptions {
  readonly config: CloudInstallConfig;
  readonly credentials: DisposableCredentialResolver;
  readonly persistentCredentials: PersistentCredentialPort;
  readonly deployment: CloudDeploymentPort;
  readonly fetch: typeof globalThis.fetch;
  readonly knownJournal?: InstallJournal | null;
  readonly state: InstallerStateStore;
  readonly isolationSmoke: IsolationSmokePort;
  readonly vectorConvergence?: CloudflareVectorConvergenceOptions | undefined;
}

interface ListedResource {
  readonly id: string;
  readonly name: string;
}

type CloudKind =
  | "access-application"
  | "access-credential"
  | "d1-database"
  | "r2-bucket"
  | "vector-index"
  | "worker"
  | "durable-object";

export type AccessRole =
  "backup" | "ingest" | "install-admin" | "interactive" | "session-miner";

export class CloudflareProvisioningDriver implements ProvisioningDriver {
  readonly #config: CloudInstallConfig;
  readonly #credentials: DisposableCredentialResolver;
  readonly #persistentCredentials: PersistentCredentialPort;
  readonly #deployment: CloudDeploymentPort;
  readonly #api: CloudflareApi;
  readonly #state: InstallerStateStore;
  readonly #isolationSmoke: IsolationSmokePort;
  readonly #vectorConvergence: CloudflareVectorConvergencePolicy;
  readonly #hasher = new NodeJsonHasher();
  #spaceDisplayNames: readonly string[] = [];
  #profile: Exclude<InstallRequest["profile"], "bring-your-own"> =
    "cloud-native";

  constructor(options: CloudflareDriverOptions) {
    this.#config = options.config;
    this.#credentials = options.credentials;
    this.#persistentCredentials = options.persistentCredentials;
    this.#deployment = options.deployment;
    this.#state = options.state;
    this.#isolationSmoke = options.isolationSmoke;
    this.#vectorConvergence = vectorConvergencePolicy(
      options.vectorConvergence ?? {},
    );
    this.#api = new CloudflareApi(
      options.config.accountId,
      options.credentials,
      options.fetch,
    );
  }

  async probe(
    request: InstallRequest,
    credential: ProvisioningCredentialRef,
  ): Promise<PrerequisiteReport> {
    const runtimeProfile = await this.#runtimeProfile(request.profile).catch(
      () => null,
    );
    const checks = await Promise.all([
      Promise.resolve(
        Object.freeze({
          id: "profile-runtime",
          status:
            runtimeProfile === null
              ? ("unavailable" as const)
              : ("ready" as const),
          blocking: true,
          reasonCode:
            runtimeProfile === null
              ? "profile-runtime-unavailable"
              : "profile-ready",
        }),
      ),
      this.#probeApi("d1-endpoint", "/d1/database?per_page=1", credential),
      ...(runtimeProfile?.embeddings === "workers-ai"
        ? [
            this.#probeApi(
              "vectorize-endpoint",
              "/vectorize/v2/indexes",
              credential,
            ),
            this.#probeApi(
              "workers-ai-run",
              `/ai/run/${this.#config.embeddingModel ?? "invalid"}`,
              credential,
              "POST",
              { text: ["memory cortex installation probe"] },
            ),
          ]
        : []),
      this.#probeApi("r2-endpoint", "/r2/buckets?per_page=1", credential),
      this.#probeApi(
        "access-apps-endpoint",
        "/access/apps?per_page=1",
        credential,
      ),
      this.#probeApi(
        "access-service-tokens-endpoint",
        "/access/service_tokens?per_page=1",
        credential,
      ),
      this.#probeApi(
        "workers-scripts-endpoint",
        "/workers/scripts",
        credential,
      ),
      this.#probeDeployment(credential),
    ]);
    return Object.freeze({ checks: Object.freeze(checks) });
  }

  async plan(
    request: InstallRequest,
    _prerequisites: PrerequisiteReport,
    ownershipTag: string,
  ): Promise<readonly InstallPlanStep[]> {
    this.#spaceDisplayNames = Object.freeze([...request.spaceDisplayNames]);
    if (request.profile === "bring-your-own")
      throw cliError("deployment-unavailable");
    const bundle = await loadCloudRuntimeDeploymentBundle();
    const runtimeProfile = bundle.manifest.runtimeProfiles.find(
      ({ id }) => id === request.profile,
    );
    if (runtimeProfile === undefined) throw cliError("deployment-unavailable");
    const deploymentIdentity = cloudRuntimeDeploymentIdentity(
      bundle,
      request.profile,
    );
    this.#profile = request.profile;
    const semantic = runtimeProfile.embeddings === "workers-ai";
    const names = resourceNames(this.#config, request.installId);
    const definitions: readonly {
      readonly id: string;
      readonly kind: CloudKind;
      readonly name: string;
      readonly dependsOn: readonly string[];
    }[] = [
      { id: "d1", kind: "d1-database", name: names.d1, dependsOn: [] },
      { id: "r2", kind: "r2-bucket", name: names.r2, dependsOn: [] },
      ...(semantic
        ? ([
            {
              id: "vector",
              kind: "vector-index" as const,
              name: names.vector,
              dependsOn: [],
            },
          ] as const)
        : []),
      {
        id: "access-app",
        kind: "access-application",
        name: names.accessApplication,
        dependsOn: [],
      },
      {
        id: "durable-object",
        kind: "durable-object",
        name: names.durableObject,
        dependsOn: ["d1"],
      },
      {
        id: "worker",
        kind: "worker",
        name: names.worker,
        dependsOn: [
          "d1",
          "r2",
          ...(semantic ? ["vector"] : []),
          "durable-object",
          "access-app",
        ],
      },
      ...accessCredentialDefinitions(
        request,
        names.accessCredential,
        runtimeProfile.credentialRoles.includes("session-miner"),
      ),
    ];
    return Promise.all(
      definitions.map(async (definition) =>
        Object.freeze({
          id: definition.id,
          resourceKey: definition.name,
          resourceKind: definition.kind,
          action: "create" as const,
          desiredHash: await this.#hasher.digestJson(
            {
              format: "memory-cortex/cloud-resource",
              version: 1,
              accountId: this.#config.accountId,
              endpoint: this.#config.endpoint,
              accessDomain: this.#config.accessDomain,
              accessIssuer: this.#config.accessIssuer,
              ...(semantic
                ? {
                    embeddingModel: this.#config.embeddingModel,
                    vectorDimensions: this.#config.vectorDimensions,
                  }
                : {}),
              ...(runtimeProfile.extraction !== "none"
                ? { extractionModel: this.#config.extractionModel }
                : {}),
              profile: request.profile,
              ownershipTag,
              kind: definition.kind,
              name: definition.name,
              ...(definition.kind === "durable-object"
                ? { deployment: deploymentIdentity.migration }
                : definition.kind === "worker"
                  ? { deployment: deploymentIdentity.workers }
                  : {}),
            } as JsonValue,
            "sha-256",
          ),
          dependsOn: Object.freeze([...definition.dependsOn]),
          reversible: true,
        }),
      ),
    );
  }

  async apply(
    step: InstallPlanStep,
    prior: AppliedResource | null,
    context: InstallStepContext,
  ): Promise<AppliedResource> {
    if (prior !== null) return prior;
    const vectorDeadline =
      step.resourceKind === "vector-index" ? this.#vectorDeadline() : undefined;
    const recovered = await this.#recover(step, context, vectorDeadline);
    if (recovered !== null) return recovered;
    let providerResourceId: string;
    let ownershipProof: string | undefined;
    switch (step.resourceKind) {
      case "d1-database": {
        providerResourceId = requiredId(
          await this.#api.request("POST", "/d1/database", context.credential, {
            name: step.resourceKey,
          }),
          "uuid",
        );
        await context.recordProviderReceipt(providerResourceId);
        break;
      }
      case "r2-bucket": {
        const created = await this.#api.request(
          "POST",
          "/r2/buckets",
          context.credential,
          { name: step.resourceKey },
        );
        providerResourceId = requiredName(created);
        ownershipProof = requiredString(created, "creation_date");
        await context.recordProviderReceipt(providerResourceId, ownershipProof);
        break;
      }
      case "vector-index": {
        const deadline = vectorDeadline ?? this.#vectorDeadline();
        providerResourceId = await this.#createVectorIndex(
          step,
          context,
          deadline,
        );
        await context.recordProviderReceipt(providerResourceId);
        await this.#ensureVectorMetadataIndexes(
          providerResourceId,
          context.credential,
          deadline,
        );
        break;
      }
      case "access-application":
        providerResourceId = requiredId(
          await this.#api.request("POST", "/access/apps", context.credential, {
            name: step.resourceKey,
            domain: this.#config.accessDomain,
            type: "self_hosted",
            session_duration: "24h",
          }),
          "id",
        );
        await context.recordProviderReceipt(providerResourceId);
        break;
      case "access-credential": {
        const scope = accessScope(step.id);
        const storedCredentialKey = accessCredentialKey(
          context.installId,
          scope.spaceIndex,
          scope.role,
        );
        let result: Record<string, unknown> | null = null;
        let bytes: Uint8Array | null = null;
        try {
          result = await this.#api.request(
            "POST",
            "/access/service_tokens",
            context.credential,
            { name: step.resourceKey, duration: "8760h" },
          );
          const tokenId = requiredId(result, "id");
          const clientId = requiredString(result, "client_id");
          const clientSecret = requiredString(result, "client_secret");
          await context.recordProviderReceipt(
            encodeAccessPendingReceipt(tokenId, clientId, null),
          );
          bytes = new TextEncoder().encode(
            JSON.stringify({ clientId, clientSecret }),
          );
          await this.#persistentCredentials.put(storedCredentialKey, bytes);
          const accessApplication = await this.#currentResource(
            context.installId,
            "access-application",
          );
          const policy = await this.#api.request(
            "POST",
            `/access/apps/${encodeURIComponent(accessApplication.providerResourceId)}/policies`,
            context.credential,
            {
              name: `${step.resourceKey}-policy`,
              decision: "non_identity",
              include: [{ service_token: { token_id: tokenId } }],
            },
          );
          const policyId = requiredId(policy, "id");
          await context.recordProviderReceipt(
            encodeAccessPendingReceipt(tokenId, clientId, policyId),
          );
          await this.#registerAccessIdentity(
            context.installId,
            clientId,
            context.credential,
            scope,
          );
          providerResourceId = `${tokenId}|${policyId}`;
        } finally {
          bytes?.fill(0);
          if (result !== null) delete result["client_secret"];
        }
        break;
      }
      case "worker":
      case "durable-object":
        providerResourceId = (
          await this.#deployment.apply({
            installId: context.installId,
            profile: this.#profile,
            kind: step.resourceKind,
            name: step.resourceKey,
            ownershipTag: context.ownershipTag,
            idempotencyKey: context.idempotencyKey,
            desiredHash: step.desiredHash,
            credential: context.credential,
            priorProviderResourceId:
              context.providerReceipt?.providerResourceId ?? null,
            recordProviderReceipt: context.recordProviderReceipt,
          })
        ).providerResourceId;
        await context.recordProviderReceipt(providerResourceId);
        break;
      default:
        throw cliError("deployment-unavailable");
    }
    return AppliedResourceSchema.parse({
      stepId: step.id,
      resourceKey: step.resourceKey,
      resourceKind: step.resourceKind,
      providerResourceId,
      ...(ownershipProof === undefined ? {} : { ownershipProof }),
      desiredHash: step.desiredHash,
      ownershipTag: context.ownershipTag,
      revision: 1,
      origin: "created",
    });
  }

  async verify(
    step: InstallPlanStep,
    resource: AppliedResource,
    context: InstallStepContext,
  ): Promise<boolean> {
    const verified = await this.#verifyLive(step, resource, context);
    if (
      verified &&
      step.resourceKind === "access-credential" &&
      accessScope(step.id).role === "install-admin" &&
      this.#spaceDisplayNames.length === 1
    ) {
      await this.#singleSpaceIsolationGate(context);
    }
    return verified;
  }

  async verifyOwnership(
    step: InstallPlanStep,
    resource: RollbackResource,
    context: InstallStepContext,
  ): Promise<ProviderOwnershipState> {
    return this.#inspectOwnership(step, resource, context);
  }

  async rollback(
    step: InstallPlanStep,
    resource: RollbackResource,
    context: InstallStepContext,
  ): Promise<void> {
    switch (step.resourceKind) {
      case "d1-database":
        await this.#api.deleteExact(
          `/d1/database/${encodeURIComponent(resource.providerResourceId)}`,
          context.credential,
        );
        return;
      case "r2-bucket":
        try {
          await this.#drainR2Bucket(
            resource.providerResourceId,
            context.credential,
          );
          if (await this.#r2BucketStillOwned(resource, context.credential))
            await this.#api.deleteExact(
              `/r2/buckets/${encodeURIComponent(resource.providerResourceId)}`,
              context.credential,
            );
        } catch {
          throw cliError("cloud-api-failed", true);
        }
        return;
      case "vector-index": {
        const deadline = this.#vectorDeadline();
        await this.#api.deleteExact(
          `/vectorize/v2/indexes/${encodeURIComponent(resource.providerResourceId)}`,
          context.credential,
          this.#vectorRequestTimeout(deadline),
        );
        await this.#awaitVectorIndexAbsent(resource, context, deadline);
        return;
      }
      case "access-application":
        await this.#api.deleteExact(
          `/access/apps/${encodeURIComponent(resource.providerResourceId)}`,
          context.credential,
        );
        return;
      case "access-credential": {
        await this.#cleanupAccessExact(step, resource, context);
        return;
      }
      case "worker":
      case "durable-object":
        await this.#deployment.rollback({
          installId: context.installId,
          profile: this.#profile,
          kind: step.resourceKind,
          name: step.resourceKey,
          ownershipTag: context.ownershipTag,
          desiredHash: step.desiredHash,
          credential: context.credential,
          providerResourceId: resource.providerResourceId,
        });
        return;
      default:
        throw cliError("deployment-unavailable");
    }
  }

  async finalizeRollback(
    step: InstallPlanStep,
    _resource: RollbackResource,
    _ownership: "absent" | "owned",
    context: InstallStepContext,
  ): Promise<void> {
    if (step.resourceKind === "access-credential") {
      const scope = accessScope(step.id);
      if (scope.role === "install-admin")
        await this.#cleanupStaleIsolationCanary(context);
      await this.#persistentCredentials.delete(
        accessCredentialKey(context.installId, scope.spaceIndex, scope.role),
      );
      return;
    }
    if (
      step.resourceKind === "worker" ||
      step.resourceKind === "durable-object"
    ) {
      await this.#persistentCredentials.delete(
        cloudRuntimeInternalCredentialKey(context.installId),
      );
    }
  }

  async releaseCredential(
    credential: ProvisioningCredentialRef,
  ): Promise<void> {
    await this.#credentials.releaseCredential(credential);
  }

  async #drainR2Bucket(
    bucketName: string,
    credential: ProvisioningCredentialRef,
  ): Promise<void> {
    const bucketPath = `/r2/buckets/${encodeURIComponent(bucketName)}`;
    let deleted = 0;
    for (let pass = 0; pass < R2_DRAIN_MAX_PASSES; pass += 1) {
      // Deleting mutates cursor position. Strong consistency lets rollback
      // safely re-list the first page until an empty page confirms the drain.
      const listed = await this.#api.request(
        "GET",
        `${bucketPath}/objects?per_page=${R2_OBJECTS_PER_PAGE}`,
        credential,
      );
      const keys = r2ObjectKeys(listed);
      if (keys.length === 0) return;
      if (deleted + keys.length > R2_DRAIN_MAX_OBJECTS)
        throw cliError("cloud-api-failed", true);
      for (let start = 0; start < keys.length; start += R2_DELETE_BATCH_SIZE) {
        const batch = keys.slice(start, start + R2_DELETE_BATCH_SIZE);
        const paths = batch.map(
          (key) => `${bucketPath}/objects/${encodeR2ObjectKey(key)}`,
        );
        const outcomes = await Promise.allSettled(
          paths.map((path) => this.#api.deleteExact(path, credential)),
        );
        if (outcomes.some(({ status }) => status === "rejected"))
          throw cliError("cloud-api-failed", true);
      }
      deleted += keys.length;
    }
    throw cliError("cloud-api-failed", true);
  }

  async #r2BucketStillOwned(
    resource: RollbackResource,
    credential: ProvisioningCredentialRef,
  ): Promise<boolean> {
    if (resource.ownershipProof === undefined)
      throw cliError("cloud-api-failed", true);
    const current = await this.#api.getOptional(
      `/r2/buckets/${encodeURIComponent(resource.providerResourceId)}`,
      credential,
    );
    if (current === null) return false;
    if (
      current["name"] !== resource.providerResourceId ||
      current["creation_date"] !== resource.ownershipProof
    )
      throw cliError("cloud-api-failed", true);
    return true;
  }

  async #probeApi(
    id: string,
    path: string,
    credential: ProvisioningCredentialRef,
    method: "GET" | "POST" = "GET",
    body?: JsonValue,
  ) {
    try {
      await this.#api.request(method, path, credential, body);
      return Object.freeze({
        id,
        status: "ready" as const,
        blocking: true,
        reasonCode: "endpoint-ready",
      });
    } catch {
      return Object.freeze({
        id,
        status: "unavailable" as const,
        blocking: true,
        reasonCode: "endpoint-denied",
      });
    }
  }

  async #probeDeployment(credential: ProvisioningCredentialRef) {
    try {
      const available = await this.#deployment.probe(this.#config, credential);
      return Object.freeze({
        id: "deployment-artifact",
        status: available ? ("ready" as const) : ("unavailable" as const),
        blocking: true,
        reasonCode: available ? "artifact-ready" : "artifact-unavailable",
      });
    } catch {
      return Object.freeze({
        id: "deployment-artifact",
        status: "unavailable" as const,
        blocking: true,
        reasonCode: "artifact-unavailable",
      });
    }
  }

  async #runtimeProfile(profile: InstallRequest["profile"]) {
    const bundle = await loadCloudRuntimeDeploymentBundle();
    const found = bundle.manifest.runtimeProfiles.find(
      ({ id }) => id === profile,
    );
    if (found === undefined) throw cliError("deployment-unavailable");
    return found;
  }

  async #recover(
    step: InstallPlanStep,
    context: InstallStepContext,
    vectorDeadline?: number,
  ): Promise<AppliedResource | null> {
    const receipt = context.providerReceipt;
    if (receipt !== null) {
      if (
        step.resourceKind === "worker" ||
        step.resourceKind === "durable-object"
      ) {
        return null;
      }
      const ownership = await this.#inspectOwnership(step, receipt, context);
      if (ownership === "foreign")
        throw installerError("resource-collision", false);
      if (ownership === "unknown") throw cliError("cloud-api-failed", true);
      if (step.resourceKind === "access-credential") {
        await this.#cleanupAccessExact(step, receipt, context);
        return null;
      }
      if (ownership === "absent") return null;
      if (step.resourceKind === "vector-index") {
        await this.#ensureVectorMetadataIndexes(
          receipt.providerResourceId,
          context.credential,
          vectorDeadline ?? this.#vectorDeadline(),
        );
      }
      return AppliedResourceSchema.parse({
        stepId: step.id,
        resourceKey: step.resourceKey,
        resourceKind: step.resourceKind,
        providerResourceId: receipt.providerResourceId,
        ...(receipt.ownershipProof === undefined
          ? {}
          : { ownershipProof: receipt.ownershipProof }),
        desiredHash: step.desiredHash,
        ownershipTag: context.ownershipTag,
        revision: 1,
        origin: "created",
      });
    }

    if (step.resourceKind === "access-credential") {
      const [token, policy] = await Promise.all([
        this.#find(step, context.credential),
        this.#findAccessPolicy(
          context.installId,
          `${step.resourceKey}-policy`,
          context.credential,
        ),
      ]);
      if (token !== null || policy !== null)
        throw installerError("resource-collision", false);
      return null;
    }
    const listed = await this.#find(
      step,
      context.credential,
      undefined,
      undefined,
      vectorDeadline,
    );
    if (listed === null) return null;
    throw installerError("resource-collision", false);
  }

  async #verifyLive(
    step: InstallPlanStep,
    resource: AppliedResource,
    context: InstallStepContext,
  ): Promise<boolean> {
    if (
      step.resourceKind === "worker" ||
      step.resourceKind === "durable-object"
    ) {
      return this.#deployment.verify({
        installId: context.installId,
        profile: this.#profile,
        kind: step.resourceKind,
        name: step.resourceKey,
        ownershipTag: context.ownershipTag,
        desiredHash: step.desiredHash,
        credential: context.credential,
        providerResourceId: resource.providerResourceId,
      });
    }
    if (step.resourceKind === "access-credential") {
      try {
        return (
          (await this.#findAccessCredential(
            resource.providerResourceId,
            context.credential,
            step.resourceKey,
            context.installId,
            accessScope(step.id),
          )) !== null
        );
      } catch {
        return false;
      }
    }
    if (
      step.resourceKind === "vector-index" &&
      !(await this.#vectorMetadataIndexesReady(
        resource.providerResourceId,
        context.credential,
      ))
    )
      return false;
    return (await this.#inspectOwnership(step, resource, context)) === "owned";
  }

  async #inspectOwnership(
    step: InstallPlanStep,
    resource: RollbackResource,
    context: InstallStepContext,
  ): Promise<ProviderOwnershipState> {
    try {
      if (
        step.resourceKind === "worker" ||
        step.resourceKind === "durable-object"
      ) {
        return this.#deployment.inspectOwnership({
          installId: context.installId,
          profile: this.#profile,
          kind: step.resourceKind,
          name: step.resourceKey,
          ownershipTag: context.ownershipTag,
          desiredHash: step.desiredHash,
          credential: context.credential,
          providerResourceId: resource.providerResourceId,
        });
      }
      if (step.resourceKind === "access-credential") {
        return this.#inspectAccessOwnership(step, resource, context);
      }

      let live: Record<string, unknown> | null;
      switch (step.resourceKind) {
        case "d1-database":
          live = await this.#api.getOptional(
            `/d1/database/${encodeURIComponent(resource.providerResourceId)}`,
            context.credential,
          );
          if (live === null) return "absent";
          return live["uuid"] === resource.providerResourceId &&
            live["name"] === step.resourceKey
            ? "owned"
            : "foreign";
        case "r2-bucket":
          live = await this.#api.getOptional(
            `/r2/buckets/${encodeURIComponent(resource.providerResourceId)}`,
            context.credential,
          );
          if (live === null) return "absent";
          if (
            live["name"] !== step.resourceKey ||
            live["name"] !== resource.providerResourceId
          )
            return "foreign";
          if (resource.ownershipProof === undefined) return "unknown";
          return live["creation_date"] === resource.ownershipProof
            ? "owned"
            : "foreign";
        case "vector-index":
          try {
            live = await this.#api.getOptional(
              `/vectorize/v2/indexes/${encodeURIComponent(resource.providerResourceId)}`,
              context.credential,
            );
          } catch (error) {
            // A successful DELETE is followed by a potentially long-lived
            // 410/3005 tombstone. It is terminal for rollback: the index is no
            // longer live or mutable, while create/resume keeps its separate
            // bounded name-reuse convergence path.
            if (
              error instanceof CloudflareHttpError &&
              vectorizeDeletingTombstone(error)
            )
              return "absent";
            throw error;
          }
          if (live === null) return "absent";
          return live["name"] === step.resourceKey &&
            live["description"] === context.ownershipTag
            ? "owned"
            : "foreign";
        case "access-application": {
          live = await this.#api.getOptional(
            `/access/apps/${encodeURIComponent(resource.providerResourceId)}`,
            context.credential,
          );
          if (live === null) return "absent";
          return live["id"] === resource.providerResourceId &&
            live["name"] === step.resourceKey &&
            live["domain"] === this.#config.accessDomain
            ? "owned"
            : "foreign";
        }
        default:
          return "unknown";
      }
    } catch {
      return "unknown";
    }
  }

  async #inspectAccessOwnership(
    step: InstallPlanStep,
    resource: RollbackResource,
    context: InstallStepContext,
  ): Promise<ProviderOwnershipState> {
    const ids = parseAccessTarget(resource.providerResourceId);
    const app = await this.#currentResource(
      context.installId,
      "access-application",
    );
    const [token, policy] = await Promise.all([
      this.#api.getOptional(
        `/access/service_tokens/${encodeURIComponent(ids.tokenId)}`,
        context.credential,
      ),
      ids.policyId === null
        ? Promise.resolve(null)
        : this.#api.getOptional(
            `/access/apps/${encodeURIComponent(app.providerResourceId)}/policies/${encodeURIComponent(ids.policyId)}`,
            context.credential,
          ),
    ]);
    if (token === null && policy === null) return "absent";
    if (
      token !== null &&
      (token["id"] !== ids.tokenId || token["name"] !== step.resourceKey)
    )
      return "foreign";
    if (
      policy !== null &&
      (policy["id"] !== ids.policyId ||
        policy["name"] !== `${step.resourceKey}-policy` ||
        !policyIncludesServiceToken(policy, ids.tokenId))
    )
      return "foreign";
    return "owned";
  }

  async #find(
    step: InstallPlanStep,
    credential: ProvisioningCredentialRef,
    knownId?: string,
    installId?: string,
    vectorDeadline?: number,
  ): Promise<ListedResource | null> {
    switch (step.resourceKind) {
      case "d1-database": {
        if (knownId !== undefined)
          return parseSingle(
            await this.#api.request(
              "GET",
              `/d1/database/${encodeURIComponent(knownId)}`,
              credential,
            ),
            "uuid",
          );
        return findInList(
          await this.#api.requestAll(
            `/d1/database?name=${encodeURIComponent(step.resourceKey)}&per_page=10`,
            credential,
          ),
          step.resourceKey,
          "uuid",
        );
      }
      case "r2-bucket": {
        const result = await this.#api.requestAll(
          `/r2/buckets?name_contains=${encodeURIComponent(step.resourceKey)}&per_page=10`,
          credential,
          "buckets",
        );
        return findInList(result, step.resourceKey, "name", "buckets");
      }
      case "vector-index": {
        const result = await this.#readVectorIndexConverged(
          step.resourceKey,
          credential,
          vectorDeadline ?? this.#vectorDeadline(),
        );
        return result === null ? null : parseSingle(result, "name");
      }
      case "access-application": {
        if (knownId !== undefined)
          return parseSingle(
            await this.#api.request(
              "GET",
              `/access/apps/${encodeURIComponent(knownId)}`,
              credential,
            ),
            "id",
          );
        return findInList(
          await this.#api.requestAll("/access/apps", credential),
          step.resourceKey,
          "id",
        );
      }
      case "access-credential": {
        if (knownId !== undefined)
          return this.#findAccessCredential(
            knownId,
            credential,
            step.resourceKey,
            installId,
            accessScope(step.id),
          );
        return findInList(
          await this.#api.requestAll("/access/service_tokens", credential),
          step.resourceKey,
          "id",
        );
      }
      default:
        return null;
    }
  }

  async #findAccessCredential(
    compoundId: string,
    credential: ProvisioningCredentialRef,
    name: string,
    installId?: string,
    scope?: { readonly spaceIndex: number; readonly role: AccessRole },
  ): Promise<ListedResource | null> {
    const ids = splitCompoundId(compoundId);
    const token = parseSingle(
      await this.#api.request(
        "GET",
        `/access/service_tokens/${encodeURIComponent(ids.first)}`,
        credential,
      ),
      "id",
    );
    if (token === null || token.name !== name) return null;
    if (installId === undefined || scope === undefined) return null;
    const journal = await this.#state.load(installId);
    const app = journal?.resources.find(
      ({ resourceKind }) => resourceKind === "access-application",
    );
    if (app === undefined) return null;
    const policy = await this.#api.request(
      "GET",
      `/access/apps/${encodeURIComponent(app.providerResourceId)}/policies/${encodeURIComponent(ids.second)}`,
      credential,
    );
    return requiredId(policy, "id") === ids.second &&
      (await this.#accessIdentityPresent(installId, credential, scope))
      ? { id: compoundId, name }
      : null;
  }

  async #findAccessPolicy(
    installId: string,
    policyName: string,
    credential: ProvisioningCredentialRef,
  ): Promise<ListedResource | null> {
    const accessApplication = await this.#currentResource(
      installId,
      "access-application",
    );
    return findInList(
      await this.#api.requestAll(
        `/access/apps/${encodeURIComponent(accessApplication.providerResourceId)}/policies?per_page=100`,
        credential,
      ),
      policyName,
      "id",
    );
  }

  async #cleanupAccessExact(
    step: InstallPlanStep,
    resource: RollbackResource,
    context: InstallStepContext,
  ): Promise<void> {
    const scope = accessScope(step.id);
    const storedCredentialKey = accessCredentialKey(
      context.installId,
      scope.spaceIndex,
      scope.role,
    );
    const parsed = parseAccessTarget(resource.providerResourceId);
    const clientId =
      parsed.clientId ??
      (await this.#storedAccessClientId(storedCredentialKey));
    const accessApplication = await this.#currentResource(
      context.installId,
      "access-application",
    );
    if (parsed.policyId !== null) {
      await this.#api.deleteExact(
        `/access/apps/${encodeURIComponent(accessApplication.providerResourceId)}/policies/${encodeURIComponent(parsed.policyId)}`,
        context.credential,
      );
    }
    if (clientId !== null) {
      await this.#removeAccessIdentityByClientId(
        context.installId,
        context.credential,
        clientId,
        scope,
      );
    }
    await this.#api.deleteExact(
      `/access/service_tokens/${encodeURIComponent(parsed.tokenId)}`,
      context.credential,
    );
    await this.#persistentCredentials.delete(storedCredentialKey);
  }

  async #storedAccessClientId(key: string): Promise<string | null> {
    let bytes: Uint8Array;
    try {
      bytes = await this.#persistentCredentials.get(key);
    } catch {
      return null;
    }
    try {
      const value = JSON.parse(
        new TextDecoder("utf8", { fatal: true }).decode(bytes),
      ) as unknown;
      return record(value) && safeProviderId(value["clientId"])
        ? value["clientId"]
        : null;
    } catch {
      return null;
    } finally {
      bytes.fill(0);
    }
  }

  async #currentResource(
    installId: string,
    kind: string,
  ): Promise<AppliedResource> {
    const journal = await this.#state.load(installId);
    const resource = journal?.resources.find(
      ({ resourceKind }) => resourceKind === kind,
    );
    if (resource === undefined) throw cliError("state-invalid");
    return resource;
  }

  async #registerAccessIdentity(
    installId: string,
    clientId: string,
    credential: ProvisioningCredentialRef,
    scope: { readonly spaceIndex: number; readonly role: AccessRole },
  ): Promise<void> {
    const displayName = this.#spaceDisplayNames[scope.spaceIndex];
    if (displayName === undefined) throw cliError("state-invalid");
    const database = await this.#currentResource(installId, "d1-database");
    const spaceId = await this.#spaceId(installId, scope.spaceIndex);
    const credentialKey = accessServiceTokenKey(clientId);
    const now = Date.now();
    await this.#api.request(
      "POST",
      `/d1/database/${encodeURIComponent(database.providerResourceId)}/query`,
      credential,
      {
        sql: "INSERT INTO mc_spaces(space_id,display_name,status,revision,created_at,updated_at) VALUES(?,?,'active',1,?,?) ON CONFLICT(space_id) DO UPDATE SET display_name=excluded.display_name,status='active',revision=mc_spaces.revision+1,updated_at=excluded.updated_at",
        params: [spaceId, displayName, now, now],
      },
    );
    await this.#api.request(
      "POST",
      `/d1/database/${encodeURIComponent(database.providerResourceId)}/query`,
      credential,
      {
        sql: "INSERT INTO mc_access_bindings(credential_key,credential_kind,space_id,role,status,revision,created_at,updated_at) VALUES(?,'service-token',?,?,'active',1,?,?) ON CONFLICT(credential_key) DO UPDATE SET credential_kind='service-token',space_id=excluded.space_id,role=excluded.role,status='active',revision=mc_access_bindings.revision+1,updated_at=excluded.updated_at",
        params: [credentialKey, spaceId, scope.role, now, now],
      },
    );
  }

  async #accessIdentityPresent(
    installId: string,
    credential: ProvisioningCredentialRef,
    scope: { readonly spaceIndex: number; readonly role: AccessRole },
  ): Promise<boolean> {
    let stored: Uint8Array;
    try {
      stored = await this.#persistentCredentials.get(
        accessCredentialKey(installId, scope.spaceIndex, scope.role),
      );
    } catch {
      return false;
    }
    try {
      const value = JSON.parse(
        new TextDecoder("utf8", { fatal: true }).decode(stored),
      ) as unknown;
      if (!record(value) || typeof value["clientId"] !== "string") return false;
      return this.#accessBindingPresent(
        installId,
        credential,
        value["clientId"],
        scope,
      );
    } catch {
      return false;
    } finally {
      stored.fill(0);
    }
  }

  async #accessBindingPresent(
    installId: string,
    credential: ProvisioningCredentialRef,
    clientId: string,
    scope: { readonly spaceIndex: number; readonly role: AccessRole },
  ): Promise<boolean> {
    const credentialKey = accessServiceTokenKey(clientId);
    const spaceId = await this.#spaceId(installId, scope.spaceIndex);
    const database = await this.#currentResource(installId, "d1-database");
    const result = await this.#api.request(
      "POST",
      `/d1/database/${encodeURIComponent(database.providerResourceId)}/query`,
      credential,
      {
        sql: "SELECT credential_key,credential_kind,space_id,role FROM mc_access_bindings WHERE credential_key=? AND credential_kind='service-token' AND space_id=? AND role=? AND status='active'",
        params: [credentialKey, spaceId, scope.role],
      },
    );
    return accessBindingResult(result, credentialKey, spaceId, scope.role);
  }

  async #removeAccessIdentityByClientId(
    installId: string,
    credential: ProvisioningCredentialRef,
    clientId: string,
    scope: { readonly spaceIndex: number; readonly role: AccessRole },
  ): Promise<void> {
    const credentialKey = accessServiceTokenKey(clientId);
    const spaceId = await this.#spaceId(installId, scope.spaceIndex);
    const database = await this.#currentResource(installId, "d1-database");
    await this.#api.request(
      "POST",
      `/d1/database/${encodeURIComponent(database.providerResourceId)}/query`,
      credential,
      {
        sql: "DELETE FROM mc_access_bindings WHERE credential_key=? AND credential_kind='service-token' AND space_id=? AND role=?",
        params: [credentialKey, spaceId, scope.role],
      },
    );
    await this.#api.request(
      "POST",
      `/d1/database/${encodeURIComponent(database.providerResourceId)}/query`,
      credential,
      {
        sql: "DELETE FROM mc_spaces WHERE space_id=? AND NOT EXISTS(SELECT 1 FROM mc_access_bindings WHERE space_id=?)",
        params: [spaceId, spaceId],
      },
    );
  }

  async #spaceId(installId: string, spaceIndex: number): Promise<string> {
    const digest = await this.#hasher.digestJson(
      {
        domain: "memory-cortex:installed-space:v1",
        installId,
        spaceOrdinal: spaceIndex + 1,
      },
      "sha-256",
    );
    return `spc-v1:${digest.slice("sha256:".length)}`;
  }

  async #singleSpaceIsolationGate(context: InstallStepContext): Promise<void> {
    const names = resourceNames(this.#config, context.installId);
    const tokenName = `${names.accessCredential}-isolation-canary`;
    const credentialStoreKey = isolationCredentialKey(context.installId);
    const receiptStoreKey = isolationReceiptKey(context.installId);
    const stale = await this.#loadIsolationReceipt(
      receiptStoreKey,
      context.ownershipTag,
      tokenName,
    );
    if (stale !== null) {
      await this.#cleanupIsolationCanary(
        context,
        stale,
        credentialStoreKey,
        receiptStoreKey,
      );
    }
    const collision = findInList(
      await this.#api.request(
        "GET",
        "/access/service_tokens?per_page=100",
        context.credential,
      ),
      tokenName,
      "id",
    );
    if (collision !== null) throw installerError("resource-collision", false);

    const created = await this.#api.request(
      "POST",
      "/access/service_tokens",
      context.credential,
      { name: tokenName, duration: "1h" },
    );
    const tokenId = requiredId(created, "id");
    const clientId = requiredString(created, "client_id");
    const clientSecret = requiredString(created, "client_secret");
    const spaceId = await this.#canarySpaceId(context.installId);
    let receipt: IsolationCanaryReceipt = {
      format: "memory-cortex/isolation-canary-journal",
      version: 1,
      ownershipTag: context.ownershipTag,
      tokenName,
      tokenId,
      policyId: null,
      clientId,
      spaceId,
    };
    try {
      await this.#storeIsolationReceipt(receiptStoreKey, receipt);
    } catch (error) {
      await this.#api
        .request(
          "DELETE",
          `/access/service_tokens/${encodeURIComponent(tokenId)}`,
          context.credential,
        )
        .catch(() => undefined);
      throw error;
    }
    const credentialBytes = new TextEncoder().encode(
      JSON.stringify({ clientId, clientSecret }),
    );
    try {
      await this.#persistentCredentials.put(
        credentialStoreKey,
        credentialBytes,
      );
      await this.#registerTemporaryIsolationIdentity(
        context.installId,
        context.credential,
        clientId,
        spaceId,
      );
      const accessApplication = await this.#currentResource(
        context.installId,
        "access-application",
      );
      const policy = await this.#api.request(
        "POST",
        `/access/apps/${encodeURIComponent(accessApplication.providerResourceId)}/policies`,
        context.credential,
        {
          name: `${tokenName}-policy`,
          decision: "non_identity",
          include: [{ service_token: { token_id: tokenId } }],
        },
      );
      receipt = { ...receipt, policyId: requiredId(policy, "id") };
      await this.#storeIsolationReceipt(receiptStoreKey, receipt);
      await this.#isolationSmoke.verifySingleSpace(
        this.#runtimeConfig(context.installId),
        {
          key: "isolation-canary",
          displayName: "Memory Cortex isolation canary",
          interactiveCredentialKey: credentialStoreKey,
        },
      );
    } finally {
      credentialBytes.fill(0);
      delete created["client_secret"];
      await this.#cleanupIsolationCanary(
        context,
        receipt,
        credentialStoreKey,
        receiptStoreKey,
      );
    }
  }

  async #cleanupStaleIsolationCanary(
    context: InstallStepContext,
  ): Promise<void> {
    const names = resourceNames(this.#config, context.installId);
    const tokenName = `${names.accessCredential}-isolation-canary`;
    const credentialStoreKey = isolationCredentialKey(context.installId);
    const receiptStoreKey = isolationReceiptKey(context.installId);
    const stale = await this.#loadIsolationReceipt(
      receiptStoreKey,
      context.ownershipTag,
      tokenName,
    );
    if (stale === null) {
      await this.#persistentCredentials.delete(credentialStoreKey);
      return;
    }
    await this.#cleanupIsolationCanary(
      context,
      stale,
      credentialStoreKey,
      receiptStoreKey,
    );
  }

  #runtimeConfig(installId: string): InstalledRuntimeConfig {
    const displayName = this.#spaceDisplayNames[0];
    if (displayName === undefined) throw cliError("state-invalid");
    return {
      format: "memory-cortex/runtime-config",
      version: 2,
      accessDomain: this.#config.accessDomain,
      installId,
      endpoint: this.#config.endpoint,
      profile: this.#profile,
      ...(this.#config.extractionModel === undefined
        ? {}
        : { extractionModel: this.#config.extractionModel }),
      spaces: [
        {
          key: "space-1",
          displayName,
          credentialKeys: {
            interactive: accessCredentialKey(installId, 0, "interactive"),
            ...(this.#profile === "exact-only"
              ? {}
              : {
                  sessionMiner: accessCredentialKey(
                    installId,
                    0,
                    "session-miner",
                  ),
                }),
            backup: accessCredentialKey(installId, 0, "backup"),
            installAdmin: accessCredentialKey(installId, 0, "install-admin"),
          },
        },
      ],
    };
  }

  async #registerTemporaryIsolationIdentity(
    installId: string,
    credential: ProvisioningCredentialRef,
    clientId: string,
    spaceId: string,
  ): Promise<void> {
    const database = await this.#currentResource(installId, "d1-database");
    const now = Date.now();
    await this.#api.request(
      "POST",
      `/d1/database/${encodeURIComponent(database.providerResourceId)}/query`,
      credential,
      {
        sql: "INSERT INTO mc_spaces(space_id,display_name,status,revision,created_at,updated_at) VALUES(?,'Memory Cortex isolation canary','active',1,?,?) ON CONFLICT(space_id) DO UPDATE SET status='active',revision=mc_spaces.revision+1,updated_at=excluded.updated_at",
        params: [spaceId, now, now],
      },
    );
    await this.#api.request(
      "POST",
      `/d1/database/${encodeURIComponent(database.providerResourceId)}/query`,
      credential,
      {
        sql: "INSERT INTO mc_access_bindings(credential_key,credential_kind,space_id,role,status,revision,created_at,updated_at) VALUES(?,'service-token',?,'interactive','active',1,?,?) ON CONFLICT(credential_key) DO UPDATE SET credential_kind='service-token',space_id=excluded.space_id,role='interactive',status='active',revision=mc_access_bindings.revision+1,updated_at=excluded.updated_at",
        params: [accessServiceTokenKey(clientId), spaceId, now, now],
      },
    );
  }

  async #cleanupIsolationCanary(
    context: InstallStepContext,
    receipt: IsolationCanaryReceipt,
    credentialStoreKey: string,
    receiptStoreKey: string,
  ): Promise<void> {
    const database = await this.#currentResource(
      context.installId,
      "d1-database",
    );
    const credentialKey = accessServiceTokenKey(receipt.clientId);
    await this.#api.request(
      "POST",
      `/d1/database/${encodeURIComponent(database.providerResourceId)}/query`,
      context.credential,
      {
        sql: "DELETE FROM mc_access_bindings WHERE credential_key=? AND credential_kind='service-token' AND space_id=? AND role='interactive'",
        params: [credentialKey, receipt.spaceId],
      },
    );
    await this.#api.request(
      "POST",
      `/d1/database/${encodeURIComponent(database.providerResourceId)}/query`,
      context.credential,
      {
        sql: "DELETE FROM mc_spaces WHERE space_id=? AND NOT EXISTS(SELECT 1 FROM mc_access_bindings WHERE space_id=?)",
        params: [receipt.spaceId, receipt.spaceId],
      },
    );
    const accessApplication = await this.#currentResource(
      context.installId,
      "access-application",
    );
    if (receipt.policyId !== null)
      await this.#api.deleteExact(
        `/access/apps/${encodeURIComponent(accessApplication.providerResourceId)}/policies/${encodeURIComponent(receipt.policyId)}`,
        context.credential,
      );
    await this.#api.deleteExact(
      `/access/service_tokens/${encodeURIComponent(receipt.tokenId)}`,
      context.credential,
    );
    await this.#persistentCredentials.delete(credentialStoreKey);
    const [tokens, policies, bindings, credentialPresent] = await Promise.all([
      this.#api.request(
        "GET",
        "/access/service_tokens?per_page=100",
        context.credential,
      ),
      this.#api.request(
        "GET",
        `/access/apps/${encodeURIComponent(accessApplication.providerResourceId)}/policies?per_page=100`,
        context.credential,
      ),
      this.#api.request(
        "POST",
        `/d1/database/${encodeURIComponent(database.providerResourceId)}/query`,
        context.credential,
        {
          sql: "SELECT credential_key FROM mc_access_bindings WHERE credential_key=? OR space_id=?",
          params: [credentialKey, receipt.spaceId],
        },
      ),
      this.#persistentCredentialPresent(credentialStoreKey),
    ]);
    if (
      JSON.stringify(tokens).includes(receipt.tokenId) ||
      JSON.stringify(tokens).includes(receipt.tokenName) ||
      (receipt.policyId !== null &&
        JSON.stringify(policies).includes(receipt.policyId)) ||
      JSON.stringify(bindings).includes(credentialKey) ||
      credentialPresent
    )
      throw cliError("isolation-failed");
    await this.#persistentCredentials.delete(receiptStoreKey);
  }

  async #persistentCredentialPresent(key: string): Promise<boolean> {
    let bytes: Uint8Array;
    try {
      bytes = await this.#persistentCredentials.get(key);
    } catch {
      return false;
    }
    bytes.fill(0);
    return true;
  }

  async #loadIsolationReceipt(
    key: string,
    ownershipTag: string,
    tokenName: string,
  ): Promise<IsolationCanaryReceipt | null> {
    let bytes: Uint8Array;
    try {
      bytes = await this.#persistentCredentials.get(key);
    } catch {
      return null;
    }
    try {
      return parseIsolationReceipt(bytes, ownershipTag, tokenName);
    } finally {
      bytes.fill(0);
    }
  }

  async #storeIsolationReceipt(
    key: string,
    receipt: IsolationCanaryReceipt,
  ): Promise<void> {
    const bytes = new TextEncoder().encode(JSON.stringify(receipt));
    try {
      await this.#persistentCredentials.put(key, bytes);
    } finally {
      bytes.fill(0);
    }
  }

  async #canarySpaceId(installId: string): Promise<string> {
    const digest = await this.#hasher.digestJson(
      {
        domain: "memory-cortex:installed-space:v1",
        installId,
        spaceOrdinal: "isolation-canary",
      },
      "sha-256",
    );
    return `spc-v1:${digest.slice("sha256:".length)}`;
  }

  async #readVectorIndexConverged(
    indexName: string,
    credential: ProvisioningCredentialRef,
    deadline: number,
  ): Promise<Record<string, unknown> | null> {
    let delay = this.#vectorConvergence.initialDelayMs;
    for (
      let attempt = 1;
      attempt <= this.#vectorConvergence.attemptLimit;
      attempt += 1
    ) {
      try {
        return await this.#api.getOptional(
          `/vectorize/v2/indexes/${encodeURIComponent(indexName)}`,
          credential,
          this.#vectorRequestTimeout(deadline),
        );
      } catch (error) {
        // Vectorize reports a deleted index as 410/3005. The name is already
        // reusable at that point, so this is the terminal absent state for
        // both pre-create recovery and an exact read after a failed create.
        if (
          error instanceof CloudflareHttpError &&
          vectorizeDeletingTombstone(error)
        )
          return null;
        if (!retryableVectorReadError(error)) throw error;
        if (attempt === this.#vectorConvergence.attemptLimit) throw error;
        delay = await this.#waitForVectorConvergence(deadline, delay);
      }
    }
    throw cliError("cloud-api-failed", true);
  }

  async #createVectorIndex(
    step: InstallPlanStep,
    context: InstallStepContext,
    deadline: number,
  ): Promise<string> {
    let delay = this.#vectorConvergence.initialDelayMs;
    for (
      let attempt = 1;
      attempt <= this.#vectorConvergence.attemptLimit;
      attempt += 1
    ) {
      try {
        const created = await this.#api.request(
          "POST",
          "/vectorize/v2/indexes",
          context.credential,
          {
            name: step.resourceKey,
            description: context.ownershipTag,
            config: {
              dimensions: requiredVectorDimensions(this.#config),
              metric: "cosine",
            },
          },
          this.#vectorRequestTimeout(deadline),
        );
        const providerResourceId = requiredName(created);
        if (providerResourceId !== step.resourceKey)
          throw cliError("cloud-api-failed");
        return providerResourceId;
      } catch (error) {
        if (!retryableVectorCreateError(error)) throw error;
        const live = await this.#vectorIndexAfterCreateFailure(
          step.resourceKey,
          context.credential,
          deadline,
        );
        if (live !== null) {
          if (requiredName(live) !== step.resourceKey)
            throw cliError("cloud-api-failed");
          // An exact-name read found a live resource, but this apply has no
          // newly recorded provider receipt for it. Never infer ownership from
          // the public description tag or adopt through a create race.
          throw installerError("resource-collision", false);
        }
        if (attempt === this.#vectorConvergence.attemptLimit) throw error;
        delay = await this.#waitForVectorConvergence(deadline, delay);
      }
    }
    throw cliError("cloud-api-failed", true);
  }

  async #vectorIndexAfterCreateFailure(
    indexName: string,
    credential: ProvisioningCredentialRef,
    deadline: number,
  ): Promise<Record<string, unknown> | null> {
    return this.#readVectorIndexConverged(indexName, credential, deadline);
  }

  async #awaitVectorIndexAbsent(
    resource: RollbackResource,
    context: InstallStepContext,
    deadline: number,
  ): Promise<void> {
    let delay = this.#vectorConvergence.initialDelayMs;
    for (
      let attempt = 1;
      attempt <= this.#vectorConvergence.attemptLimit;
      attempt += 1
    ) {
      let live: Record<string, unknown> | null | undefined;
      try {
        live = await this.#api.getOptional(
          `/vectorize/v2/indexes/${encodeURIComponent(resource.providerResourceId)}`,
          context.credential,
          this.#vectorRequestTimeout(deadline),
        );
      } catch (error) {
        if (
          error instanceof CloudflareHttpError &&
          vectorizeDeletingTombstone(error)
        )
          return;
        if (!retryableVectorReadError(error)) throw error;
      }
      if (live === null) return;
      if (
        live !== undefined &&
        (live["name"] !== resource.providerResourceId ||
          live["description"] !== context.ownershipTag)
      ) {
        throw installerError("rollback-failed", false);
      }
      if (attempt === this.#vectorConvergence.attemptLimit)
        throw cliError("cloud-api-failed", true);
      delay = await this.#waitForVectorConvergence(deadline, delay);
    }
    throw cliError("cloud-api-failed", true);
  }

  #vectorDeadline(): number {
    return this.#vectorConvergence.now() + this.#vectorConvergence.timeoutMs;
  }

  #vectorRequestTimeout(deadline: number): number {
    const remaining = Math.floor(deadline - this.#vectorConvergence.now());
    if (!Number.isSafeInteger(remaining) || remaining <= 0)
      throw cliError("cloud-api-failed", true);
    return Math.min(CLOUDFLARE_REQUEST_TIMEOUT_MS, remaining);
  }

  async #waitForVectorConvergence(
    deadline: number,
    delay: number,
  ): Promise<number> {
    const remaining = Math.floor(deadline - this.#vectorConvergence.now());
    if (!Number.isSafeInteger(remaining) || remaining <= 0)
      throw cliError("cloud-api-failed", true);
    try {
      await this.#vectorConvergence.sleep(Math.min(delay, remaining));
    } catch {
      throw cliError("cloud-api-failed", true);
    }
    return Math.min(delay * 2, this.#vectorConvergence.maximumDelayMs);
  }

  async #ensureVectorMetadataIndexes(
    indexName: string,
    credential: ProvisioningCredentialRef,
    deadline: number,
  ): Promise<void> {
    const submitted = new Set<string>();
    let delay = this.#vectorConvergence.initialDelayMs;
    for (
      let attempt = 1;
      attempt <= this.#vectorConvergence.attemptLimit;
      attempt += 1
    ) {
      try {
        const existing = await this.#vectorMetadataIndexes(
          indexName,
          credential,
          this.#vectorRequestTimeout(deadline),
        );
        assertVectorMetadataCompatible(existing);
        const missing = Object.entries(VECTOR_METADATA_INDEXES).filter(
          ([propertyName, indexType]) =>
            existing.get(propertyName) !== indexType,
        );
        if (missing.length === 0) return;
        // Each create returns an asynchronous mutation ID. Submit every
        // missing property before waiting for visibility so one provider
        // propagation interval, rather than N serial intervals, gates setup.
        // If the provider serializes mutations, retryable conflicts remain
        // unmarked and are resubmitted after the next bounded list poll.
        for (const [propertyName, indexType] of missing) {
          if (submitted.has(propertyName)) continue;
          try {
            await this.#api.request(
              "POST",
              `/vectorize/v2/indexes/${encodeURIComponent(indexName)}/metadata_index/create`,
              credential,
              { propertyName, indexType },
              this.#vectorRequestTimeout(deadline),
            );
            submitted.add(propertyName);
          } catch (error) {
            if (!retryableVectorMetadataError(error)) throw error;
          }
        }
      } catch (error) {
        if (!retryableVectorMetadataError(error)) throw error;
        if (attempt === this.#vectorConvergence.attemptLimit) throw error;
      }
      if (attempt === this.#vectorConvergence.attemptLimit)
        throw cliError("cloud-api-failed", true);
      delay = await this.#waitForVectorConvergence(deadline, delay);
    }
    throw cliError("cloud-api-failed", true);
  }

  async #vectorMetadataIndexesReady(
    indexName: string,
    credential: ProvisioningCredentialRef,
  ): Promise<boolean> {
    const live = await this.#vectorMetadataIndexes(indexName, credential);
    assertVectorMetadataCompatible(live);
    return Object.entries(VECTOR_METADATA_INDEXES).every(
      ([propertyName, indexType]) => live.get(propertyName) === indexType,
    );
  }

  async #vectorMetadataIndexes(
    indexName: string,
    credential: ProvisioningCredentialRef,
    requestTimeoutMs = CLOUDFLARE_REQUEST_TIMEOUT_MS,
  ): Promise<Map<string, string>> {
    const result = await this.#api.request(
      "GET",
      `/vectorize/v2/indexes/${encodeURIComponent(indexName)}/metadata_index/list`,
      credential,
      undefined,
      requestTimeoutMs,
    );
    const items = Array.isArray(result["items"])
      ? result["items"]
      : Array.isArray(result["metadataIndexes"])
        ? result["metadataIndexes"]
        : [];
    const indexes = new Map<string, string>();
    for (const item of items) {
      if (!record(item)) throw cliError("cloud-api-failed");
      const propertyName = item["propertyName"];
      const indexType = normalizeVectorIndexType(item["indexType"]);
      if (
        typeof propertyName !== "string" ||
        indexType === null ||
        indexes.has(propertyName)
      )
        throw cliError("cloud-api-failed");
      indexes.set(propertyName, indexType);
    }
    return indexes;
  }
}

function normalizeVectorIndexType(value: unknown): "number" | "string" | null {
  if (value === "number" || value === "Number") return "number";
  if (value === "string" || value === "String") return "string";
  return null;
}

function assertVectorMetadataCompatible(
  live: ReadonlyMap<string, string>,
): void {
  for (const [propertyName, indexType] of Object.entries(
    VECTOR_METADATA_INDEXES,
  )) {
    const current = live.get(propertyName);
    if (current !== undefined && current !== indexType)
      throw cliError("cloud-collision");
  }
}

function retryableVectorMetadataError(error: unknown): boolean {
  if (error instanceof CloudflareHttpError) {
    return (
      vectorizeMetadataTombstone(error) ||
      error.status === 400 ||
      error.status === 404 ||
      retryableCloudflareControlPlaneError(error)
    );
  }
  return error instanceof CliRuntimeError && error.code === "cloud-api-failed";
}

function retryableVectorCreateError(error: unknown): boolean {
  if (error instanceof CloudflareHttpError) {
    // Vectorize may return a generic 400 while an asynchronously deleted name
    // remains reserved. The caller retries this only after an exact-name GET
    // confirms that no live resource is visible.
    return (
      error.status === 400 ||
      error.status === 404 ||
      retryableCloudflareControlPlaneError(error)
    );
  }
  return error instanceof CliRuntimeError && error.code === "cloud-api-failed";
}

function retryableVectorReadError(error: unknown): boolean {
  if (error instanceof CloudflareHttpError)
    return retryableCloudflareControlPlaneError(error);
  return error instanceof CliRuntimeError && error.code === "cloud-api-failed";
}

function vectorizeDeletingTombstone(error: CloudflareHttpError): boolean {
  return error.status === 410 && error.providerCodes.includes(3005);
}

function vectorizeMetadataTombstone(error: CloudflareHttpError): boolean {
  return (
    error.status === 410 &&
    (error.providerCodes.includes(3005) || error.providerCodes.includes(40027))
  );
}

function retryableCloudflareControlPlaneError(
  error: CloudflareHttpError,
): boolean {
  return (
    error.status === 408 ||
    error.status === 409 ||
    error.status === 425 ||
    error.status === 429 ||
    error.status >= 500 ||
    error.providerCodes.some(
      (code) =>
        code === 408 ||
        code === 409 ||
        code === 425 ||
        code === 429 ||
        (code >= 500 && code <= 599),
    )
  );
}

interface IsolationCanaryReceipt {
  readonly format: "memory-cortex/isolation-canary-journal";
  readonly version: 1;
  readonly ownershipTag: string;
  readonly tokenName: string;
  readonly tokenId: string;
  readonly policyId: string | null;
  readonly clientId: string;
  readonly spaceId: string;
}

function requiredVectorDimensions(config: CloudInstallConfig): number {
  if (config.vectorDimensions === undefined) throw cliError("state-invalid");
  return config.vectorDimensions;
}

function vectorConvergencePolicy(
  options: CloudflareVectorConvergenceOptions,
): CloudflareVectorConvergencePolicy {
  const policy: CloudflareVectorConvergencePolicy = {
    now: options.now ?? Date.now,
    sleep:
      options.sleep ??
      ((milliseconds) =>
        new Promise<void>((resolve) => setTimeout(resolve, milliseconds))),
    timeoutMs: options.timeoutMs ?? VECTOR_CONVERGENCE_TIMEOUT_MS,
    initialDelayMs:
      options.initialDelayMs ?? VECTOR_CONVERGENCE_INITIAL_DELAY_MS,
    maximumDelayMs:
      options.maximumDelayMs ?? VECTOR_CONVERGENCE_MAXIMUM_DELAY_MS,
    attemptLimit: options.attemptLimit ?? VECTOR_CONVERGENCE_ATTEMPT_LIMIT,
  };
  if (
    !positiveSafeInteger(policy.timeoutMs) ||
    policy.timeoutMs > VECTOR_CONVERGENCE_TIMEOUT_MS ||
    !positiveSafeInteger(policy.initialDelayMs) ||
    !positiveSafeInteger(policy.maximumDelayMs) ||
    policy.initialDelayMs > policy.maximumDelayMs ||
    policy.maximumDelayMs > policy.timeoutMs ||
    !positiveSafeInteger(policy.attemptLimit) ||
    policy.attemptLimit > VECTOR_CONVERGENCE_ATTEMPT_LIMIT
  ) {
    throw new TypeError("Vectorize convergence policy is invalid");
  }
  return Object.freeze(policy);
}

function positiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

async function readBoundedResponseText(
  response: Response,
  maximumBytes: number,
): Promise<string> {
  const declaredHeader = response.headers.get("Content-Length");
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader);
    if (
      !Number.isSafeInteger(declared) ||
      declared < 0 ||
      declared > maximumBytes
    ) {
      throw cliError("cloud-api-failed");
    }
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw cliError("cloud-api-failed");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf8", { fatal: true }).decode(bytes);
  } catch {
    throw cliError("cloud-api-failed");
  }
}

function cloudflareProviderErrorCodes(envelope: unknown): readonly number[] {
  if (!record(envelope) || !Array.isArray(envelope["errors"])) return [];
  const codes: number[] = [];
  for (const error of envelope["errors"].slice(0, 16)) {
    if (!record(error)) continue;
    const code = error["code"];
    if (typeof code === "number" && Number.isSafeInteger(code) && code >= 0)
      codes.push(code);
  }
  return Object.freeze([...new Set(codes)]);
}

class CloudflareApi {
  constructor(
    private readonly accountId: string,
    private readonly credentials: DisposableCredentialResolver,
    private readonly fetch: typeof globalThis.fetch,
  ) {}

  async request(
    method: "DELETE" | "GET" | "POST",
    path: string,
    credential: ProvisioningCredentialRef,
    body?: JsonValue,
    timeoutMs = CLOUDFLARE_REQUEST_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    return this.credentials.withCredential(credential, async (secret) => {
      const headers = new Headers({ Accept: "application/json" });
      const token = new TextDecoder().decode(secret);
      headers.set("Authorization", `Bearer ${token}`);
      if (body !== undefined) headers.set("Content-Type", "application/json");
      try {
        const response = await this.fetch(
          `${API_ROOT}/accounts/${this.accountId}${path}`,
          {
            method,
            headers,
            redirect: "manual",
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        const successful = response.status >= 200 && response.status < 300;
        const text = await readBoundedResponseText(
          response,
          successful ? MAX_RESPONSE_BYTES : MAX_ERROR_RESPONSE_BYTES,
        );
        let envelope: unknown = null;
        if (text.length > 0) {
          try {
            envelope = JSON.parse(text) as unknown;
          } catch {
            if (!successful) throw new CloudflareHttpError(response.status, []);
            throw cliError("cloud-api-failed");
          }
        }
        const providerCodes = cloudflareProviderErrorCodes(envelope);
        if (!successful)
          throw new CloudflareHttpError(response.status, providerCodes);
        if (text.length === 0) return {};
        if (
          !record(envelope) ||
          envelope["success"] !== true ||
          !("result" in envelope)
        ) {
          if (record(envelope) && envelope["success"] === false)
            throw new CloudflareHttpError(response.status, providerCodes);
          throw cliError("cloud-api-failed");
        }
        return normalizeResult(envelope["result"]);
      } catch (error) {
        if (
          error instanceof CloudflareHttpError ||
          (error instanceof Error && error.name === "CliRuntimeError")
        )
          throw error;
        throw cliError("cloud-api-failed", true);
      } finally {
        headers.delete("Authorization");
      }
    });
  }

  async getOptional(
    path: string,
    credential: ProvisioningCredentialRef,
    timeoutMs = CLOUDFLARE_REQUEST_TIMEOUT_MS,
  ): Promise<Record<string, unknown> | null> {
    try {
      return await this.request("GET", path, credential, undefined, timeoutMs);
    } catch (error) {
      if (error instanceof CloudflareHttpError && error.status === 404)
        return null;
      throw error;
    }
  }

  async deleteExact(
    path: string,
    credential: ProvisioningCredentialRef,
    timeoutMs = CLOUDFLARE_REQUEST_TIMEOUT_MS,
  ): Promise<void> {
    try {
      await this.request("DELETE", path, credential, undefined, timeoutMs);
    } catch (error) {
      if (error instanceof CloudflareHttpError && error.status === 404) return;
      throw error;
    }
  }

  async requestAll(
    path: string,
    credential: ProvisioningCredentialRef,
    listKey = "items",
  ): Promise<Record<string, unknown>> {
    const items: unknown[] = [];
    for (let page = 1; page <= 100; page += 1) {
      const url = new URL(path, "https://memory-cortex.invalid");
      url.searchParams.set("page", String(page));
      url.searchParams.set("per_page", "100");
      const query = url.searchParams.toString();
      const result = await this.request(
        "GET",
        `${url.pathname}${query.length === 0 ? "" : `?${query}`}`,
        credential,
      );
      const pageItems = result[listKey];
      if (!Array.isArray(pageItems)) throw cliError("cloud-api-failed");
      items.push(...pageItems);
      if (pageItems.length < 100) return { [listKey]: items };
    }
    throw cliError("cloud-api-failed", true);
  }
}

class CloudflareHttpError extends Error {
  readonly providerCodes: readonly number[];

  constructor(
    readonly status: number,
    providerCodes: readonly number[],
  ) {
    super("Cloudflare request failed");
    this.name = "CloudflareHttpError";
    this.providerCodes = Object.freeze([...providerCodes]);
  }
}

export function accessCredentialKey(
  installId: string,
  spaceIndex = 0,
  role: AccessRole = "interactive",
): string {
  return `install.${installId}.space-${spaceIndex + 1}.${role}`;
}

/**
 * Every Cloudflare access credential that is owned by one installation.
 *
 * This inventory is also used by the top-level uninstall finalizer. Provider
 * rollback can legitimately be skipped after an operator has already removed
 * a remote resource, but that must never strand the corresponding local
 * secret and still report a successful uninstall.
 */
export function cloudflareInstallCredentialKeys(
  request: Pick<
    InstallRequest,
    "connectors" | "installId" | "profile" | "spaceDisplayNames"
  >,
): readonly string[] {
  const roles: readonly AccessRole[] = [
    "interactive",
    ...(request.profile === "exact-only" ? [] : (["session-miner"] as const)),
    ...(request.connectors.length === 0 ? [] : (["ingest"] as const)),
    "backup",
    "install-admin",
  ];
  return Object.freeze([
    ...request.spaceDisplayNames.flatMap((_displayName, spaceIndex) =>
      roles.map((role) =>
        accessCredentialKey(request.installId, spaceIndex, role),
      ),
    ),
    isolationCredentialKey(request.installId),
    isolationReceiptKey(request.installId),
  ]);
}

function isolationCredentialKey(installId: string): string {
  return `install.${installId}.isolation-canary.interactive`;
}

function isolationReceiptKey(installId: string): string {
  return `install.${installId}.isolation-canary.receipt`;
}

function parseIsolationReceipt(
  bytes: Uint8Array,
  ownershipTag: string,
  tokenName: string,
): IsolationCanaryReceipt {
  const value = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(bytes),
  ) as unknown;
  if (
    !record(value) ||
    Object.keys(value).sort().join(",") !==
      "clientId,format,ownershipTag,policyId,spaceId,tokenId,tokenName,version" ||
    value["format"] !== "memory-cortex/isolation-canary-journal" ||
    value["version"] !== 1 ||
    value["ownershipTag"] !== ownershipTag ||
    value["tokenName"] !== tokenName ||
    !safeProviderId(value["tokenId"]) ||
    (value["policyId"] !== null && !safeProviderId(value["policyId"])) ||
    !safeProviderId(value["clientId"]) ||
    typeof value["spaceId"] !== "string" ||
    !/^spc-v1:[a-f0-9]{64}$/.test(value["spaceId"])
  )
    throw cliError("state-invalid");
  return value as unknown as IsolationCanaryReceipt;
}

function safeProviderId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 512 &&
    ![...value].some((character) => character.charCodeAt(0) <= 31)
  );
}

function resourceNames(config: CloudInstallConfig, installId: string) {
  const suffix = installId
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 24);
  const base = `${config.resourcePrefix}-${suffix}`
    .slice(0, 54)
    .replace(/-+$/g, "");
  return {
    d1: `${base}-ledger`,
    r2: `${base}-objects`,
    vector: `${base}-vectors`,
    durableObject: `${base}-writer`,
    worker: `${base}-api`,
    accessApplication: `${base}-access`,
    accessCredential: `${base}-mcp`,
  } as const;
}

function accessCredentialDefinitions(
  request: InstallRequest,
  baseName: string,
  sessionMiner: boolean,
): readonly {
  readonly id: string;
  readonly kind: "access-credential";
  readonly name: string;
  readonly dependsOn: readonly string[];
}[] {
  const roles: readonly AccessRole[] = [
    "interactive",
    ...(sessionMiner ? (["session-miner"] as const) : []),
    ...(request.connectors.length > 0 ? (["ingest"] as const) : []),
    "backup",
    "install-admin",
  ];
  return request.spaceDisplayNames.flatMap((_displayName, index) =>
    roles.map((role) => ({
      id: `access-${index + 1}-${role}`,
      kind: "access-credential" as const,
      name: `${baseName}-s${index + 1}-${role}`,
      dependsOn: ["worker"],
    })),
  );
}

function accessScope(stepId: string): {
  readonly spaceIndex: number;
  readonly role: AccessRole;
} {
  const match =
    /^access-([1-9][0-9]*)-(backup|ingest|install-admin|interactive|session-miner)$/.exec(
      stepId,
    );
  const index = Number(match?.[1]);
  const role = match?.[2];
  if (
    !Number.isSafeInteger(index) ||
    index < 1 ||
    (role !== "backup" &&
      role !== "ingest" &&
      role !== "install-admin" &&
      role !== "interactive" &&
      role !== "session-miner")
  ) {
    throw cliError("state-invalid");
  }
  return { spaceIndex: index - 1, role };
}

function normalizeResult(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) return { items: value };
  if (!record(value)) return { value };
  return { ...value };
}

function r2ObjectKeys(result: Record<string, unknown>): readonly string[] {
  const items = result["items"];
  if (!Array.isArray(items) || items.length > R2_OBJECTS_PER_PAGE)
    throw cliError("cloud-api-failed", true);
  const keys: string[] = [];
  const unique = new Set<string>();
  for (const item of items) {
    if (!record(item) || typeof item["key"] !== "string")
      throw cliError("cloud-api-failed", true);
    const key = item["key"];
    const bytes = Buffer.byteLength(key, "utf8");
    if (bytes < 1 || bytes > R2_OBJECT_KEY_MAX_BYTES || unique.has(key))
      throw cliError("cloud-api-failed", true);
    unique.add(key);
    keys.push(key);
  }
  return keys;
}

function encodeR2ObjectKey(key: string): string {
  return key
    .split("/")
    .map((segment) => {
      // WHATWG URL parsing removes literal and percent-encoded dot segments.
      // The REST path cannot represent these keys safely through fetch, so
      // preserve the bucket and fail closed instead of risking traversal.
      if (segment === "." || segment === "..")
        throw cliError("cloud-api-failed", true);
      return encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
      );
    })
    .join("/");
}

function requiredId(result: Record<string, unknown>, key: string): string {
  return requiredString(result, key);
}
function requiredName(result: Record<string, unknown>): string {
  return requiredString(result, "name");
}
function requiredString(result: Record<string, unknown>, key: string): string {
  const value = result[key];
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    hasControl(value)
  )
    throw cliError("cloud-api-failed");
  return value;
}

function parseSingle(
  result: Record<string, unknown>,
  idKey: string,
): ListedResource | null {
  const id = result[idKey];
  const name = result["name"];
  if (typeof id !== "string" || typeof name !== "string") return null;
  return { id, name };
}

function findInList(
  result: Record<string, unknown>,
  name: string,
  idKey: string,
  listKey = "items",
): ListedResource | null {
  const list = result[listKey];
  if (!Array.isArray(list)) return null;
  for (const item of list) {
    if (
      !record(item) ||
      item["name"] !== name ||
      typeof item[idKey] !== "string"
    )
      continue;
    return { id: item[idKey], name };
  }
  return null;
}

function accessBindingResult(
  value: Record<string, unknown>,
  credentialKey: string,
  spaceId: string,
  role: AccessRole,
): boolean {
  const batches = value["items"];
  if (!Array.isArray(batches)) return false;
  return batches.some((batch) => {
    if (!record(batch) || !Array.isArray(batch["results"])) return false;
    return batch["results"].some(
      (row) =>
        record(row) &&
        row["credential_key"] === credentialKey &&
        row["credential_kind"] === "service-token" &&
        row["space_id"] === spaceId &&
        row["role"] === role,
    );
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

function splitCompoundId(value: string): {
  readonly first: string;
  readonly second: string;
} {
  const [first, second, extra] = value.split("|");
  if (
    first === undefined ||
    second === undefined ||
    extra !== undefined ||
    first.length === 0 ||
    second.length === 0
  ) {
    throw cliError("state-invalid");
  }
  return { first, second };
}

function encodeAccessPendingReceipt(
  tokenId: string,
  clientId: string,
  policyId: string | null,
): string {
  if (
    !safeAccessPart(tokenId) ||
    !safeAccessPart(clientId) ||
    (policyId !== null && !safeAccessPart(policyId))
  )
    throw cliError("cloud-api-failed");
  return `access-v1|${tokenId}|${clientId}|${policyId ?? "-"}`;
}

function parseAccessTarget(value: string): {
  readonly tokenId: string;
  readonly clientId: string | null;
  readonly policyId: string | null;
} {
  if (value.startsWith("access-v1|")) {
    const [format, tokenId, clientId, policyId, extra] = value.split("|");
    if (
      format !== "access-v1" ||
      extra !== undefined ||
      !safeAccessPart(tokenId) ||
      !safeAccessPart(clientId) ||
      (policyId !== "-" && !safeAccessPart(policyId))
    )
      throw cliError("state-invalid");
    return { tokenId, clientId, policyId: policyId === "-" ? null : policyId };
  }
  const final = splitCompoundId(value);
  if (!safeAccessPart(final.first) || !safeAccessPart(final.second))
    throw cliError("state-invalid");
  return { tokenId: final.first, clientId: null, policyId: final.second };
}

function safeAccessPart(value: unknown): value is string {
  return safeProviderId(value) && !value.includes("|");
}

function policyIncludesServiceToken(
  policy: Record<string, unknown>,
  tokenId: string,
): boolean {
  const include = policy["include"];
  return (
    Array.isArray(include) &&
    include.some((entry) => {
      if (!record(entry) || !record(entry["service_token"])) return false;
      return entry["service_token"]["token_id"] === tokenId;
    })
  );
}

function accessServiceTokenKey(clientId: string): string {
  return createHash("sha256")
    .update(
      `memory-cortex:cloudflare-access-credential:v1\0service-token\0${clientId}`,
      "utf8",
    )
    .digest("hex");
}
