import { randomBytes } from "node:crypto";

import {
  InstallerError,
  installerError,
  type InstallJournal,
  type InstallerStateStore,
  type ProvisioningCredentialRef,
} from "@memory-cortex/installer";

import type {
  CloudDeploymentPort,
  CloudDeploymentRequest,
  CloudDeploymentResource,
  CloudDeploymentTargetRequest,
  DisposableCredentialResolver,
  PersistentCredentialPort,
} from "./cloudflare-driver.js";
import type { CloudInstallConfig } from "./config.js";
import { loadCloudRuntimeDeploymentBundle } from "./deployment-bundle.js";
import { cliError } from "./errors.js";
import { cloudRuntimeInternalCredentialKey } from "./installation-credential-keys.js";

const API_ROOT = "https://api.cloudflare.com/client/v4";
const KEY_ID = "key-v1";
const PROJECTION_CRON = "*/1 * * * *";
const OWNERSHIP_BINDING = "MEMORY_CORTEX_OWNERSHIP";
const NOT_FOUND = Symbol("cloudflare-not-found");
const CORE_APPLIED = 1;
const EDGE_APPLIED = 2;
const ALL_WORKERS_APPLIED = CORE_APPLIED | EDGE_APPLIED;

export class ManifestCloudDeploymentPort implements CloudDeploymentPort {
  constructor(
    private readonly options: {
      readonly config: CloudInstallConfig;
      readonly credentials: DisposableCredentialResolver;
      readonly persistentCredentials: PersistentCredentialPort;
      readonly state: InstallerStateStore;
      readonly fetch: typeof globalThis.fetch;
      readonly knownJournal: InstallJournal | null;
    },
  ) {}

  async probe(
    _config: CloudInstallConfig,
    credential: ProvisioningCredentialRef,
  ): Promise<boolean> {
    try {
      await loadCloudRuntimeDeploymentBundle();
      await this.#request("GET", "/workers/scripts", credential);
      return true;
    } catch {
      return false;
    }
  }

  async apply(
    request: CloudDeploymentRequest,
  ): Promise<CloudDeploymentResource> {
    const bundle = await loadCloudRuntimeDeploymentBundle();
    if (request.kind === "durable-object") {
      const database = await this.#resource("d1-database", request.installId);
      const migration = bundle.migrations[0];
      if (migration === undefined) throw cliError("deployment-unavailable");
      await this.#applyD1Migration(
        database.providerResourceId,
        migration,
        request.credential,
      );
      await request.recordProviderReceipt(migration.sha256);
      return { providerResourceId: migration.sha256 };
    }

    const runtimeProfile = bundle.manifest.runtimeProfiles.find(
      ({ id }) => id === request.profile,
    );
    if (runtimeProfile === undefined) throw cliError("deployment-unavailable");
    const coreName = `${request.name}-core`;
    const edgeName = `${request.name}-edge`;
    let receipt =
      request.priorProviderResourceId === null
        ? emptyWorkerReceipt()
        : decodeWorkerReceipt(request.priorProviderResourceId);
    assertReceiptNames(receipt, coreName, edgeName);
    const domainBefore = await this.#exactDomain(request.credential);
    const [coreBefore, edgeBefore] = await Promise.all([
      this.#workerState(coreName, request.credential),
      this.#workerState(edgeName, request.credential),
    ]);
    assertRecordedWorker(coreBefore, receipt.core, request.ownershipTag);
    assertRecordedWorker(edgeBefore, receipt.edge, request.ownershipTag);
    if (
      domainBefore !== null &&
      (domainBefore.service !== edgeName ||
        receipt.domain === null ||
        domainBefore.id !== receipt.domain.id ||
        (edgeBefore.exists && edgeBefore.ownership !== request.ownershipTag))
    )
      throw installerError("resource-collision");
    const [database, bucket, access] = await Promise.all([
      this.#resource("d1-database", request.installId),
      this.#resource("r2-bucket", request.installId),
      this.#resource("access-application", request.installId),
    ]);
    const vector =
      runtimeProfile.embeddings === "workers-ai"
        ? await this.#resource("vector-index", request.installId)
        : null;
    const accessApp = await this.#request(
      "GET",
      `/access/apps/${encodeURIComponent(access.providerResourceId)}`,
      request.credential,
    );
    const audience = stringField(accessApp, "aud");
    const secretBytes = await this.#internalSecret(request.installId);
    try {
      const secret = new TextDecoder().decode(secretBytes);
      const variables = this.#variables(
        request.profile,
        audience,
        request.ownershipTag,
      );
      const core = bundle.manifest.workers.find(({ id }) => id === "core");
      const edge = bundle.manifest.workers.find(({ id }) => id === "edge");
      if (core === undefined || edge === undefined)
        throw cliError("deployment-unavailable");
      if (receipt.desiredHash !== request.desiredHash) {
        receipt = {
          ...receipt,
          desiredHash: request.desiredHash,
          applied: 0,
        };
      }
      if (!coreBefore.exists || (receipt.applied & CORE_APPLIED) === 0) {
        const deployed = await this.#uploadWorker({
          name: coreName,
          bytes: bundle.workers.core.bytes,
          compatibilityDate: bundle.manifest.compatibilityDate,
          variables: selectVariables(
            variables,
            runtimeProfile.coreVariableNames,
          ),
          secret,
          bindings: core.bindings
            .filter(({ name }) =>
              runtimeProfile.coreBindingNames.includes(name),
            )
            .map((binding) =>
              bindingFor(binding, {
                databaseId: database.providerResourceId,
                vectorName: vector?.resourceKey ?? "unused",
                bucketName: bucket.resourceKey,
                coreName,
              }),
            ),
          migration:
            receipt.core === null
              ? singleStepMigration(bundle.manifest.durableObjectMigrations)
              : undefined,
          credential: request.credential,
        });
        receipt = {
          ...receipt,
          core: deployed,
          applied: receipt.applied | CORE_APPLIED,
        };
        await request.recordProviderReceipt(encodeWorkerReceipt(receipt));
      }
      await this.#disableWorkersDev(coreName, request.credential);
      await this.#request(
        "PUT",
        `/workers/scripts/${encodeURIComponent(coreName)}/schedules`,
        request.credential,
        [{ cron: PROJECTION_CRON }],
      );
      if (!edgeBefore.exists || (receipt.applied & EDGE_APPLIED) === 0) {
        const deployed = await this.#uploadWorker({
          name: edgeName,
          bytes: bundle.workers.edge.bytes,
          compatibilityDate: bundle.manifest.compatibilityDate,
          variables: selectVariables(variables, edge.plainTextVariables),
          secret,
          bindings: edge.bindings.map((binding) =>
            bindingFor(binding, {
              databaseId: database.providerResourceId,
              vectorName: vector?.resourceKey ?? "unused",
              bucketName: bucket.resourceKey,
              coreName,
            }),
          ),
          credential: request.credential,
        });
        receipt = {
          ...receipt,
          edge: deployed,
          applied: receipt.applied | EDGE_APPLIED,
        };
        await request.recordProviderReceipt(encodeWorkerReceipt(receipt));
      }
      await this.#disableWorkersDev(edgeName, request.credential);
      const domain =
        domainBefore ??
        parseDomain(
          await this.#request("PUT", "/workers/domains", request.credential, {
            hostname: this.options.config.accessDomain,
            service: edgeName,
            environment: "production",
          }),
          this.options.config.accessDomain,
        );
      if (domain.service !== edgeName)
        throw installerError("resource-collision");
      if (receipt.domain === null || receipt.domain.id !== domain.id) {
        receipt = { ...receipt, domain: { id: domain.id } };
        await request.recordProviderReceipt(encodeWorkerReceipt(receipt));
      }
      return { providerResourceId: encodeWorkerReceipt(receipt) };
    } finally {
      secretBytes.fill(0);
    }
  }

  async verify(request: CloudDeploymentTargetRequest): Promise<boolean> {
    try {
      if (request.kind === "durable-object") {
        const database = await this.#resource("d1-database", request.installId);
        const bundle = await loadCloudRuntimeDeploymentBundle();
        const migration = bundle.migrations[0];
        if (
          migration === undefined ||
          request.providerResourceId !== migration.sha256
        )
          return false;
        const marker = await this.#readMigrationMarker(
          database.providerResourceId,
          request.credential,
        );
        return sameMigration(marker, migration);
      }
      const receipt = decodeWorkerReceipt(request.providerResourceId);
      assertReceiptNames(
        receipt,
        `${request.name}-core`,
        `${request.name}-edge`,
      );
      const names = receiptWorkerIds(receipt);
      const [core, edge, coreSubdomain, edgeSubdomain] = await Promise.all([
        this.#workerState(names.core, request.credential),
        this.#workerState(names.edge, request.credential),
        this.#request(
          "GET",
          `/workers/scripts/${encodeURIComponent(names.core)}/subdomain`,
          request.credential,
        ),
        this.#request(
          "GET",
          `/workers/scripts/${encodeURIComponent(names.edge)}/subdomain`,
          request.credential,
        ),
      ]);
      const schedules = await this.#request(
        "GET",
        `/workers/scripts/${encodeURIComponent(names.core)}/schedules`,
        request.credential,
      );
      const domains = await this.#request(
        "GET",
        `/workers/domains?hostname=${encodeURIComponent(this.options.config.accessDomain)}`,
        request.credential,
      );
      const domain = findExactDomain(domains, this.options.config.accessDomain);
      return (
        core.exists &&
        core.ownership === request.ownershipTag &&
        core.version === receipt.core?.version &&
        edge.exists &&
        edge.ownership === request.ownershipTag &&
        edge.version === receipt.edge?.version &&
        subdomainDisabled(coreSubdomain) &&
        subdomainDisabled(edgeSubdomain) &&
        hasExactCron(schedules, PROJECTION_CRON) &&
        receipt.desiredHash === request.desiredHash &&
        receipt.applied === ALL_WORKERS_APPLIED &&
        domain?.id === names.domain &&
        domain.service === names.edge
      );
    } catch {
      return false;
    }
  }

  async inspectOwnership(
    request: CloudDeploymentTargetRequest,
  ): Promise<"absent" | "foreign" | "owned" | "unknown"> {
    try {
      if (request.kind === "durable-object") {
        const database = await this.#resource("d1-database", request.installId);
        const bundle = await loadCloudRuntimeDeploymentBundle();
        const migration = bundle.migrations[0];
        if (migration === undefined) return "unknown";
        const marker = await this.#readMigrationMarker(
          database.providerResourceId,
          request.credential,
        );
        if (marker === null) return "absent";
        return request.providerResourceId === migration.sha256 &&
          sameMigration(marker, migration)
          ? "owned"
          : "foreign";
      }
      const receipt = decodeWorkerReceipt(request.providerResourceId);
      assertReceiptNames(
        receipt,
        `${request.name}-core`,
        `${request.name}-edge`,
      );
      const states: ("absent" | "foreign" | "owned")[] = [];
      for (const component of [receipt.core, receipt.edge]) {
        if (component === null) continue;
        const live = await this.#workerState(
          component.name,
          request.credential,
        );
        states.push(
          !live.exists
            ? "absent"
            : live.ownership === request.ownershipTag &&
                live.version === component.version
              ? "owned"
              : "foreign",
        );
      }
      if (receipt.domain !== null) {
        const live = await this.#exactDomain(request.credential);
        states.push(
          live === null
            ? "absent"
            : domainMatches(
                  live,
                  receipt.domain,
                  this.options.config.accessDomain,
                  `${request.name}-edge`,
                )
              ? "owned"
              : "foreign",
        );
      }
      if (states.includes("foreign")) return "foreign";
      if (states.includes("owned")) return "owned";
      return "absent";
    } catch (error) {
      if (
        error instanceof InstallerError &&
        error.code === "resource-collision"
      )
        return "foreign";
      return "unknown";
    }
  }

  async rollback(request: CloudDeploymentTargetRequest): Promise<void> {
    if (request.kind === "durable-object") return;
    const receipt = decodeWorkerReceipt(request.providerResourceId);
    assertReceiptNames(receipt, `${request.name}-core`, `${request.name}-edge`);
    await this.#assertRollbackOwnership(receipt, request);
    if (receipt.domain !== null)
      await this.#deleteOwnedDomain(receipt.domain, request);
    if (receipt.edge !== null)
      await this.#deleteOwnedWorker(receipt.edge, request);
    if (receipt.core !== null)
      await this.#deleteOwnedWorker(receipt.core, request);
    await this.options.persistentCredentials.delete(
      internalKey(request.installId),
    );
  }

  async #applyD1Migration(
    databaseId: string,
    migration: {
      readonly id: string;
      readonly sha256: string;
      readonly bytes: Uint8Array;
    },
    credential: ProvisioningCredentialRef,
  ): Promise<void> {
    const before = await this.#readMigrationMarker(databaseId, credential);
    if (before !== null) {
      if (sameMigration(before, migration)) return;
      throw installerError("resource-collision");
    }
    const sql = new TextDecoder("utf8", { fatal: true }).decode(
      migration.bytes,
    );
    for (const statement of splitD1MigrationSql(sql))
      await this.#request(
        "POST",
        `/d1/database/${encodeURIComponent(databaseId)}/query`,
        credential,
        { sql: statement },
      );
    try {
      await this.#request(
        "POST",
        `/d1/database/${encodeURIComponent(databaseId)}/query`,
        credential,
        {
          sql: "INSERT INTO mc_schema_migrations(version,step_id,checksum) VALUES(1,?,?)",
          params: [migration.id, migration.sha256],
        },
      );
    } catch (error) {
      const raced = await this.#readMigrationMarker(databaseId, credential);
      if (sameMigration(raced, migration)) return;
      if (raced !== null) throw installerError("resource-collision");
      throw error;
    }
  }

  async #readMigrationMarker(
    databaseId: string,
    credential: ProvisioningCredentialRef,
  ): Promise<MigrationMarker | null> {
    const table = await this.#request(
      "POST",
      `/d1/database/${encodeURIComponent(databaseId)}/query`,
      credential,
      {
        sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='mc_schema_migrations'",
      },
    );
    if (!d1Rows(table).some((row) => row["name"] === "mc_schema_migrations"))
      return null;
    const result = await this.#request(
      "POST",
      `/d1/database/${encodeURIComponent(databaseId)}/query`,
      credential,
      {
        sql: "SELECT version,step_id,checksum FROM mc_schema_migrations WHERE version=1 LIMIT 2",
      },
    );
    const rows = d1Rows(result);
    if (rows.length === 0) return null;
    if (rows.length !== 1) throw installerError("resource-collision");
    const row = rows[0];
    if (
      row === undefined ||
      row["version"] !== 1 ||
      typeof row["step_id"] !== "string" ||
      typeof row["checksum"] !== "string"
    )
      throw installerError("resource-collision");
    return { version: 1, stepId: row["step_id"], checksum: row["checksum"] };
  }

  async #workerState(
    name: string,
    credential: ProvisioningCredentialRef,
  ): Promise<WorkerState> {
    const settings = await this.#request(
      "GET",
      `/workers/scripts/${encodeURIComponent(name)}/settings`,
      credential,
      undefined,
      true,
    );
    if (settings === NOT_FOUND)
      return { exists: false, ownership: null, version: null };
    if (!record(settings) || !Array.isArray(settings["bindings"]))
      throw cliError("cloud-api-failed");
    const version = await this.#workerVersion(name, credential);
    const markers = settings["bindings"].filter(
      (binding) => record(binding) && binding["name"] === OWNERSHIP_BINDING,
    );
    if (markers.length !== 1) return { exists: true, ownership: null, version };
    const marker = markers[0];
    return {
      exists: true,
      ownership:
        record(marker) &&
        marker["type"] === "plain_text" &&
        typeof marker["text"] === "string"
          ? marker["text"]
          : null,
      version,
    };
  }

  async #workerVersion(
    name: string,
    credential: ProvisioningCredentialRef,
  ): Promise<string> {
    const versions = extractArray(
      await this.#request(
        "GET",
        `/workers/scripts/${encodeURIComponent(name)}/versions?per_page=1`,
        credential,
      ),
    );
    const latest = versions[0];
    if (!record(latest) || !safeProviderId(latest["id"]))
      throw cliError("cloud-api-failed");
    return latest["id"];
  }

  async #exactDomain(
    credential: ProvisioningCredentialRef,
  ): Promise<WorkerDomain | null> {
    return findExactDomain(
      await this.#request(
        "GET",
        `/workers/domains?hostname=${encodeURIComponent(this.options.config.accessDomain)}`,
        credential,
      ),
      this.options.config.accessDomain,
    );
  }

  async #deleteOwnedDomain(
    recorded: DomainComponent,
    request: CloudDeploymentTargetRequest,
  ): Promise<void> {
    const domain = await this.#exactDomain(request.credential);
    if (domain === null) return;
    if (
      !domainMatches(
        domain,
        recorded,
        this.options.config.accessDomain,
        `${request.name}-edge`,
      )
    )
      throw installerError("resource-collision");
    const deletion = await this.#request(
      "DELETE",
      `/workers/domains/${encodeURIComponent(recorded.id)}`,
      request.credential,
      undefined,
      true,
    );
    if (
      deletion === NOT_FOUND &&
      (await this.#exactDomain(request.credential)) !== null
    )
      throw cliError("cloud-api-failed");
    const after = await this.#exactDomain(request.credential);
    if (after !== null) {
      if (
        !domainMatches(
          after,
          recorded,
          this.options.config.accessDomain,
          `${request.name}-edge`,
        )
      )
        throw installerError("resource-collision");
      throw cliError("cloud-api-failed");
    }
  }

  async #assertRollbackOwnership(
    receipt: WorkerDeploymentReceipt,
    request: CloudDeploymentTargetRequest,
  ): Promise<void> {
    for (const component of [receipt.core, receipt.edge]) {
      if (component === null) continue;
      const live = await this.#workerState(component.name, request.credential);
      if (
        live.exists &&
        (live.ownership !== request.ownershipTag ||
          live.version !== component.version)
      )
        throw installerError("resource-collision");
    }
    if (receipt.domain !== null) {
      const domain = await this.#exactDomain(request.credential);
      if (
        domain !== null &&
        !domainMatches(
          domain,
          receipt.domain,
          this.options.config.accessDomain,
          `${request.name}-edge`,
        )
      )
        throw installerError("resource-collision");
    }
  }

  async #deleteOwnedWorker(
    recorded: WorkerComponent,
    request: CloudDeploymentTargetRequest,
  ): Promise<void> {
    const before = await this.#workerState(recorded.name, request.credential);
    if (!before.exists) return;
    if (
      before.ownership !== request.ownershipTag ||
      before.version !== recorded.version
    )
      throw installerError("resource-collision");
    const deletion = await this.#request(
      "DELETE",
      `/workers/scripts/${encodeURIComponent(recorded.name)}`,
      request.credential,
      undefined,
      true,
    );
    const after = await this.#workerState(recorded.name, request.credential);
    if (deletion === NOT_FOUND && after.exists)
      throw cliError("cloud-api-failed");
    if (after.exists) {
      if (
        after.ownership !== request.ownershipTag ||
        after.version !== recorded.version
      )
        throw installerError("resource-collision");
      throw cliError("cloud-api-failed");
    }
  }

  async #uploadWorker(input: {
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly compatibilityDate: string;
    readonly variables: Readonly<Record<string, string>>;
    readonly secret: string;
    readonly bindings: readonly Record<string, unknown>[];
    readonly migration?: Readonly<Record<string, unknown>> | undefined;
    readonly credential: ProvisioningCredentialRef;
  }): Promise<WorkerComponent> {
    const bindings = [
      ...input.bindings,
      ...Object.entries(input.variables).map(([name, text]) => ({
        type: "plain_text",
        name,
        text,
      })),
      {
        type: "secret_text",
        name: "INTERNAL_ENVELOPE_KEY",
        text: input.secret,
      },
    ];
    const form = new FormData();
    form.append(
      "metadata",
      new Blob(
        [
          JSON.stringify({
            main_module: "index.mjs",
            compatibility_date: input.compatibilityDate,
            bindings,
            ...(input.migration === undefined
              ? {}
              : { migrations: input.migration }),
          }),
        ],
        { type: "application/json" },
      ),
    );
    const moduleBuffer = new ArrayBuffer(input.bytes.byteLength);
    new Uint8Array(moduleBuffer).set(input.bytes);
    form.append(
      "index.mjs",
      new Blob([moduleBuffer], { type: "application/javascript+module" }),
      "index.mjs",
    );
    const result = await this.#request(
      "PUT",
      `/workers/scripts/${encodeURIComponent(input.name)}`,
      input.credential,
      form,
    );
    if (!record(result) || result["id"] !== input.name)
      throw cliError("cloud-api-failed");
    return {
      name: input.name,
      version: await this.#workerVersion(input.name, input.credential),
    };
  }

  async #disableWorkersDev(
    name: string,
    credential: ProvisioningCredentialRef,
  ): Promise<void> {
    const path = `/workers/scripts/${encodeURIComponent(name)}/subdomain`;
    await this.#request("POST", path, credential, {
      enabled: false,
      previews_enabled: false,
    });
    const state = await this.#request("GET", path, credential);
    if (!subdomainDisabled(state)) throw cliError("cloud-api-failed");
  }

  #variables(
    profile: CloudDeploymentRequest["profile"],
    audience: string,
    ownershipTag: string,
  ): Readonly<Record<string, string>> {
    const semantic = profile !== "exact-only";
    return Object.freeze({
      ALLOWED_ORIGINS: JSON.stringify([
        `https://${this.options.config.accessDomain}`,
      ]),
      RUNTIME_PROFILE: profile,
      ...(semantic
        ? {
            EMBEDDING_DIMENSIONS: String(this.options.config.vectorDimensions),
            EMBEDDING_MODEL: this.options.config.embeddingModel ?? "",
            VECTOR_GENERATION: "1",
          }
        : {}),
      EMBEDDINGS_PER_DAY: "10000",
      ...(profile === "cloud-native"
        ? { EXTRACTION_MODEL: this.options.config.extractionModel ?? "" }
        : {}),
      INTERNAL_ENVELOPE_ACTIVE_KEY_ID: KEY_ID,
      MEMORY_CORTEX_OWNERSHIP: ownershipTag,
      MUTATIONS_PER_DAY: "10000",
      REQUESTS_PER_MINUTE: "120",
      CF_ACCESS_AUDIENCE: audience,
      CF_ACCESS_ISSUER: this.options.config.accessIssuer,
    });
  }

  async #internalSecret(installId: string): Promise<Uint8Array> {
    try {
      return await this.options.persistentCredentials.get(
        internalKey(installId),
      );
    } catch {
      if (
        this.options.knownJournal?.resources.some(
          ({ resourceKind }) => resourceKind === "worker",
        ) === true ||
        this.options.knownJournal?.providerReceipts.some(
          ({ resourceKind }) => resourceKind === "worker",
        ) === true
      ) {
        throw cliError("credential-unavailable");
      }
      const bytes = new TextEncoder().encode(
        JSON.stringify({
          version: 1,
          keys: [{ id: KEY_ID, key: randomBytes(32).toString("base64url") }],
        }),
      );
      await this.options.persistentCredentials.put(
        internalKey(installId),
        bytes,
      );
      return bytes;
    }
  }

  async #resource(kind: string, installId: string) {
    const journal = await this.options.state.load(installId);
    const resource = journal?.resources.find(
      (item) => item.resourceKind === kind,
    );
    if (resource === undefined) throw cliError("state-invalid");
    return resource;
  }

  async #request(
    method: "DELETE" | "GET" | "POST" | "PUT",
    path: string,
    credential: ProvisioningCredentialRef,
    body?: FormData | Readonly<Record<string, unknown>> | readonly unknown[],
    allowNotFound = false,
  ): Promise<unknown | typeof NOT_FOUND> {
    return this.options.credentials.withCredential(
      credential,
      async (secret) => {
        const headers = new Headers({ Accept: "application/json" });
        headers.set(
          "Authorization",
          `Bearer ${new TextDecoder().decode(secret)}`,
        );
        if (body !== undefined && !(body instanceof FormData))
          headers.set("Content-Type", "application/json");
        try {
          const response = await this.options.fetch(
            `${API_ROOT}/accounts/${this.options.config.accountId}${path}`,
            {
              method,
              headers,
              redirect: "manual",
              ...(body === undefined
                ? {}
                : {
                    body:
                      body instanceof FormData ? body : JSON.stringify(body),
                  }),
              signal: AbortSignal.timeout(60_000),
            },
          );
          if (allowNotFound && response.status === 404) return NOT_FOUND;
          if (response.status < 200 || response.status >= 300)
            throw cliError(
              "cloud-api-failed",
              response.status === 429 || response.status >= 500,
            );
          const text = await response.text();
          if (Buffer.byteLength(text, "utf8") > 4 * 1_024 * 1_024)
            throw cliError("cloud-api-failed");
          if (text.length === 0) return null;
          const envelope = JSON.parse(text) as unknown;
          if (
            !record(envelope) ||
            envelope["success"] !== true ||
            !("result" in envelope)
          )
            throw cliError("cloud-api-failed");
          return envelope["result"];
        } catch (error) {
          if (error instanceof Error && error.name === "CliRuntimeError")
            throw error;
          throw cliError("cloud-api-failed", true);
        } finally {
          headers.delete("Authorization");
        }
      },
    );
  }
}

function bindingFor(
  binding: {
    readonly name: string;
    readonly kind: string;
    readonly target: string;
  },
  resources: {
    readonly databaseId: string;
    readonly vectorName: string;
    readonly bucketName: string;
    readonly coreName: string;
  },
): Record<string, unknown> {
  switch (binding.kind) {
    case "d1":
      return { type: "d1", name: binding.name, id: resources.databaseId };
    case "vectorize":
      return {
        type: "vectorize",
        name: binding.name,
        index_name: resources.vectorName,
      };
    case "r2":
      return {
        type: "r2_bucket",
        name: binding.name,
        bucket_name: resources.bucketName,
      };
    case "ai":
      return { type: "ai", name: binding.name };
    case "durable-object":
      return {
        type: "durable_object_namespace",
        name: binding.name,
        class_name: binding.target,
      };
    case "service":
      return {
        type: "service",
        name: binding.name,
        service: resources.coreName,
      };
    default:
      throw cliError("deployment-unavailable");
  }
}

function selectVariables(
  values: Readonly<Record<string, string>>,
  names: readonly string[],
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    names.map((name) => {
      const value = values[name];
      if (value === undefined) throw cliError("deployment-unavailable");
      return [name, value];
    }),
  );
}

function singleStepMigration(
  migrations: readonly {
    readonly tag: string;
    readonly newSqliteClasses: readonly string[];
  }[],
): Readonly<Record<string, unknown>> {
  if (migrations.length !== 1) throw cliError("deployment-unavailable");
  const migration = migrations[0];
  if (migration === undefined) throw cliError("deployment-unavailable");
  return Object.freeze({
    new_tag: migration.tag,
    new_sqlite_classes: Object.freeze([...migration.newSqliteClasses]),
  });
}

function subdomainDisabled(value: unknown): boolean {
  return (
    record(value) &&
    value["enabled"] === false &&
    value["previews_enabled"] === false
  );
}

function internalKey(installId: string): string {
  return cloudRuntimeInternalCredentialKey(installId);
}
function stringField(value: unknown, key: string): string {
  if (
    !record(value) ||
    typeof value[key] !== "string" ||
    value[key].length === 0
  )
    throw cliError("cloud-api-failed");
  return value[key];
}
interface WorkerIds {
  readonly core: string;
  readonly edge: string;
  readonly domain: string;
}

interface WorkerState {
  readonly exists: boolean;
  readonly ownership: string | null;
  readonly version: string | null;
}

interface WorkerDomain {
  readonly id: string;
  readonly hostname: string;
  readonly service: string;
}

interface DomainComponent {
  readonly id: string;
}

interface MigrationMarker {
  readonly version: 1;
  readonly stepId: string;
  readonly checksum: string;
}

interface WorkerComponent {
  readonly name: string;
  readonly version: string;
}

interface WorkerDeploymentReceipt {
  readonly format: "memory-cortex/worker-deployment-receipt";
  readonly version: 2;
  readonly desiredHash: string | null;
  readonly applied: number;
  readonly core: WorkerComponent | null;
  readonly edge: WorkerComponent | null;
  readonly domain: DomainComponent | null;
}

function emptyWorkerReceipt(): WorkerDeploymentReceipt {
  return {
    format: "memory-cortex/worker-deployment-receipt",
    version: 2,
    desiredHash: null,
    applied: 0,
    core: null,
    edge: null,
    domain: null,
  };
}

function assertReceiptNames(
  receipt: WorkerDeploymentReceipt,
  coreName: string,
  edgeName: string,
): void {
  if (
    (receipt.core !== null && receipt.core.name !== coreName) ||
    (receipt.edge !== null && receipt.edge.name !== edgeName)
  )
    throw installerError("resource-collision");
}

function assertRecordedWorker(
  state: WorkerState,
  recorded: WorkerComponent | null,
  ownershipTag: string,
): void {
  if (!state.exists) return;
  if (
    recorded === null ||
    state.ownership !== ownershipTag ||
    state.version !== recorded.version
  )
    throw installerError("resource-collision");
}

function domainMatches(
  live: WorkerDomain,
  recorded: DomainComponent,
  hostname: string,
  service: string,
): boolean {
  return (
    live.id === recorded.id &&
    live.hostname === hostname &&
    live.service === service
  );
}

function encodeWorkerReceipt(receipt: WorkerDeploymentReceipt): string {
  validateWorkerReceipt(receipt);
  const encoded = Buffer.from(
    JSON.stringify({
      v: 2,
      d: receipt.desiredHash?.slice("sha256:".length) ?? null,
      a: receipt.applied,
      c: compactWorker(receipt.core),
      e: compactWorker(receipt.edge),
      o: receipt.domain === null ? null : { i: receipt.domain.id },
    }),
    "utf8",
  ).toString("base64url");
  const value = `worker-deployment-v2:${encoded}`;
  if (value.length > 512) throw cliError("cloud-api-failed");
  return value;
}

function decodeWorkerReceipt(value: string): WorkerDeploymentReceipt {
  const v1Prefix = "worker-deployment-v1:";
  const v2Prefix = "worker-deployment-v2:";
  const prefix = value.startsWith(v2Prefix) ? v2Prefix : v1Prefix;
  if (
    !value.startsWith(prefix) ||
    value.length > 512 ||
    !/^[A-Za-z0-9_-]+$/u.test(value.slice(prefix.length))
  )
    throw cliError("state-invalid");
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(value.slice(prefix.length), "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    throw cliError("state-invalid");
  }
  if (!record(parsed)) throw cliError("state-invalid");
  let receipt: WorkerDeploymentReceipt;
  try {
    receipt =
      prefix === v2Prefix
        ? expandWorkerReceipt(parsed)
        : upgradeLegacyWorkerReceipt(parsed);
    validateWorkerReceipt(receipt);
  } catch {
    throw cliError("state-invalid");
  }
  return receipt;
}

function validateWorkerReceipt(receipt: WorkerDeploymentReceipt): void {
  if (
    !record(receipt) ||
    Object.keys(receipt).sort().join(",") !==
      "applied,core,desiredHash,domain,edge,format,version" ||
    receipt.format !== "memory-cortex/worker-deployment-receipt" ||
    receipt.version !== 2 ||
    (receipt.desiredHash !== null && !isHash(receipt.desiredHash)) ||
    ![0, CORE_APPLIED, ALL_WORKERS_APPLIED].includes(receipt.applied) ||
    !validWorkerComponent(receipt.core) ||
    !validWorkerComponent(receipt.edge) ||
    !validReceiptDomain(receipt.domain) ||
    (receipt.core === null &&
      receipt.edge === null &&
      receipt.domain === null) ||
    (receipt.edge !== null && receipt.core === null) ||
    (receipt.domain !== null && receipt.edge === null) ||
    (receipt.applied !== 0 && receipt.desiredHash === null) ||
    ((receipt.applied & CORE_APPLIED) !== 0 && receipt.core === null) ||
    ((receipt.applied & EDGE_APPLIED) !== 0 && receipt.edge === null)
  )
    throw cliError("cloud-api-failed");
}

function compactWorker(component: WorkerComponent | null) {
  return component === null
    ? null
    : { n: component.name, v: component.version };
}

function expandWorkerReceipt(
  value: Readonly<Record<string, unknown>>,
): WorkerDeploymentReceipt {
  if (
    Object.keys(value).sort().join(",") !== "a,c,d,e,o,v" ||
    value["v"] !== 2 ||
    !Number.isSafeInteger(value["a"]) ||
    (value["d"] !== null &&
      (typeof value["d"] !== "string" || !/^[a-f0-9]{64}$/u.test(value["d"])))
  )
    throw cliError("state-invalid");
  return {
    format: "memory-cortex/worker-deployment-receipt",
    version: 2,
    desiredHash: value["d"] === null ? null : `sha256:${String(value["d"])}`,
    applied: Number(value["a"]),
    core: expandWorker(value["c"]),
    edge: expandWorker(value["e"]),
    domain: expandDomain(value["o"]),
  };
}

function expandWorker(value: unknown): WorkerComponent | null {
  if (value === null) return null;
  if (
    !record(value) ||
    Object.keys(value).sort().join(",") !== "n,v" ||
    !safeName(value["n"]) ||
    !safeProviderId(value["v"])
  )
    throw cliError("state-invalid");
  return { name: value["n"], version: value["v"] };
}

function expandDomain(value: unknown): DomainComponent | null {
  if (value === null) return null;
  if (
    !record(value) ||
    Object.keys(value).join(",") !== "i" ||
    !safeProviderId(value["i"])
  )
    throw cliError("state-invalid");
  return { id: value["i"] };
}

function upgradeLegacyWorkerReceipt(
  value: Readonly<Record<string, unknown>>,
): WorkerDeploymentReceipt {
  if (
    Object.keys(value).sort().join(",") !== "core,domain,edge,format,version" ||
    value["format"] !== "memory-cortex/worker-deployment-receipt" ||
    value["version"] !== 1 ||
    !validWorkerComponent(value["core"]) ||
    !validWorkerComponent(value["edge"]) ||
    !validReceiptDomain(value["domain"])
  )
    throw cliError("state-invalid");
  return {
    format: "memory-cortex/worker-deployment-receipt",
    version: 2,
    desiredHash: null,
    applied: 0,
    core: value["core"] as WorkerComponent | null,
    edge: value["edge"] as WorkerComponent | null,
    domain: value["domain"] as DomainComponent | null,
  };
}

function isHash(value: string): boolean {
  return /^sha256:[a-f0-9]{64}$/u.test(value);
}

function validWorkerComponent(value: unknown): boolean {
  return (
    value === null ||
    (record(value) &&
      Object.keys(value).sort().join(",") === "name,version" &&
      safeName(value["name"]) &&
      safeProviderId(value["version"]))
  );
}

function validReceiptDomain(value: unknown): boolean {
  return (
    value === null ||
    (record(value) &&
      Object.keys(value).sort().join(",") === "id" &&
      safeProviderId(value["id"]))
  );
}

function receiptWorkerIds(receipt: WorkerDeploymentReceipt): WorkerIds {
  if (receipt.core === null || receipt.edge === null || receipt.domain === null)
    throw cliError("state-invalid");
  return {
    core: receipt.core.name,
    edge: receipt.edge.name,
    domain: receipt.domain.id,
  };
}
function safeName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{2,127}$/.test(value);
}
function extractArray(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value;
  if (record(value) && Array.isArray(value["items"])) return value["items"];
  return [];
}
function findExactDomain(
  value: unknown,
  hostname: string,
): WorkerDomain | null {
  const matches = extractArray(value).filter(
    (item) => record(item) && item["hostname"] === hostname,
  );
  if (matches.length === 0) return null;
  if (matches.length !== 1) throw installerError("resource-collision");
  return parseDomain(matches[0], hostname);
}

function parseDomain(value: unknown, hostname: string): WorkerDomain {
  if (
    !record(value) ||
    value["hostname"] !== hostname ||
    !safeProviderId(value["id"]) ||
    !safeProviderId(value["service"])
  )
    throw cliError("cloud-api-failed");
  return {
    id: value["id"],
    hostname,
    service: value["service"],
  };
}

function splitD1MigrationSql(sql: string): readonly string[] {
  const statements: string[] = [];
  let lines: string[] = [];
  let trigger = false;
  for (const line of sql.replaceAll("\r\n", "\n").split("\n")) {
    const trimmed = line.trim();
    if (lines.length === 0 && trimmed.length === 0) continue;
    if (lines.length === 0) trigger = /^CREATE\s+TRIGGER\b/iu.test(trimmed);
    lines.push(line);
    const complete = trigger ? /^END;$/iu.test(trimmed) : trimmed.endsWith(";");
    if (!complete) continue;
    const statement = lines.join("\n").trim();
    if (statement.length > 0) statements.push(statement);
    lines = [];
    trigger = false;
  }
  if (
    lines.some((line) => line.trim().length > 0) ||
    statements.length === 0 ||
    statements.length > 256
  )
    throw cliError("deployment-unavailable");
  return Object.freeze(statements);
}

function safeProviderId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    !value.includes("|") &&
    ![...value].some((character) => character.charCodeAt(0) <= 31)
  );
}

function hasExactCron(value: unknown, cron: string): boolean {
  const schedules =
    record(value) && Array.isArray(value["schedules"])
      ? value["schedules"]
      : Array.isArray(value)
        ? value
        : [];
  return schedules.some(
    (schedule) => record(schedule) && schedule["cron"] === cron,
  );
}

function d1Rows(value: unknown): readonly Readonly<Record<string, unknown>>[] {
  if (!Array.isArray(value)) throw cliError("cloud-api-failed");
  const rows: Readonly<Record<string, unknown>>[] = [];
  for (const batch of value) {
    if (!record(batch) || !Array.isArray(batch["results"]))
      throw cliError("cloud-api-failed");
    for (const row of batch["results"]) {
      if (!record(row)) throw cliError("cloud-api-failed");
      rows.push(row);
    }
  }
  return rows;
}

function sameMigration(
  marker: MigrationMarker | null,
  migration: { readonly id: string; readonly sha256: string },
): boolean {
  return (
    marker !== null &&
    marker.version === 1 &&
    marker.stepId === migration.id &&
    marker.checksum === migration.sha256
  );
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
