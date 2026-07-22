import type {
  InstallJournal,
  InstallerStateStore,
  ProvisioningCredentialRef,
} from "@memory-cortex/installer";
import { describe, expect, it } from "vitest";

import {
  cloudRuntimeDeploymentIdentity,
  loadCloudRuntimeDeploymentBundle,
  ManifestCloudDeploymentPort,
  type CloudDeploymentRequest,
  type DisposableCredentialResolver,
  type PersistentCredentialPort,
} from "../src/index.js";

const credential: ProvisioningCredentialRef = {
  provider: "cloudflare",
  handle: "credential-ref",
};
const request: CloudDeploymentRequest = {
  installId: "install-test",
  profile: "exact-only",
  kind: "worker",
  name: "memory-cortex-install-test",
  ownershipTag: "memory-cortex:install-test",
  idempotencyKey: "deploy-workers",
  desiredHash: `sha256:${"a".repeat(64)}`,
  credential,
  priorProviderResourceId: null,
  recordProviderReceipt: async () => undefined,
};
const coreName = `${request.name}-core`;
const edgeName = `${request.name}-edge`;

describe("Cloud runtime deployment API shapes", () => {
  it("projects Worker, migration, and profile content into secret-free desired identity", async () => {
    const bundle = await loadCloudRuntimeDeploymentBundle();
    const identity = cloudRuntimeDeploymentIdentity(bundle, "exact-only");
    expect(identity.workers).toMatchObject({
      compatibilityDate: bundle.manifest.compatibilityDate,
      profile: { id: "exact-only" },
      artifacts: {
        core: bundle.workers.core.sha256,
        edge: bundle.workers.edge.sha256,
      },
    });
    expect(identity.migration.d1).toEqual(
      bundle.migrations.map(({ id, appliesToBinding, sha256 }) => ({
        id,
        appliesToBinding,
        sha256,
      })),
    );
    expect(JSON.stringify(identity)).not.toContain('"bytes"');
    expect(
      cloudRuntimeDeploymentIdentity(bundle, "cloud-native").workers.profile.id,
    ).toBe("cloud-native");
  });

  it("uploads an API SingleStepMigration and disables both workers.dev routes immediately", async () => {
    const fixture = deploymentFixture();

    const resource = await fixture.port.apply(request);
    expect(resource.providerResourceId).toMatch(/^worker-deployment-v2:/u);
    expect(resource.providerResourceId.length).toBeLessThanOrEqual(512);
    expect(decodeProviderReceipt(resource.providerResourceId)).toMatchObject({
      v: 2,
      d: request.desiredHash.slice("sha256:".length),
      a: 3,
      c: { n: coreName, v: "worker-version-1" },
      e: { n: edgeName, v: "worker-version-2" },
      o: { i: "domain-one" },
    });
    for (const name of [coreName, edgeName]) {
      expect(
        plainTextBinding(
          fixture.cloudflare.uploads.get(name),
          "MEMORY_CORTEX_OWNERSHIP",
        ),
      ).toBe(request.ownershipTag);
    }

    expect(fixture.cloudflare.uploads.get(coreName)?.["migrations"]).toEqual({
      new_tag: "v1",
      new_sqlite_classes: [
        "MemoryCortexMcpSession",
        "MemoryCortexHookSession",
        "MemoryCortexSpaceWriter",
        "MemoryCortexSpaceBudget",
      ],
    });
    expect(
      Array.isArray(fixture.cloudflare.uploads.get(coreName)?.["migrations"]),
    ).toBe(false);
    expect(fixture.cloudflare.uploads.get(edgeName)).not.toHaveProperty(
      "migrations",
    );
    expect(fixture.cloudflare.subdomainWrites).toEqual([
      {
        name: coreName,
        body: { enabled: false, previews_enabled: false },
      },
      {
        name: edgeName,
        body: { enabled: false, previews_enabled: false },
      },
    ]);
    expect(fixture.cloudflare.subdomains.get(coreName)).toEqual({
      enabled: false,
      previews_enabled: false,
    });
    expect(fixture.cloudflare.subdomains.get(edgeName)).toEqual({
      enabled: false,
      previews_enabled: false,
    });
    expect(
      fixture.cloudflare.operationIndex("PUT", scriptPath(coreName)),
    ).toBeLessThan(
      fixture.cloudflare.operationIndex("POST", subdomainPath(coreName)),
    );
    expect(
      fixture.cloudflare.operationIndex("GET", subdomainPath(coreName)),
    ).toBeLessThan(
      fixture.cloudflare.operationIndex("PUT", scriptPath(edgeName)),
    );
    expect(
      fixture.cloudflare.operationIndex("PUT", scriptPath(edgeName)),
    ).toBeLessThan(
      fixture.cloudflare.operationIndex("POST", subdomainPath(edgeName)),
    );
    expect(fixture.cloudflare.domain).toEqual({
      id: "domain-one",
      hostname: fixture.config.accessDomain,
      service: edgeName,
      environment: "production",
    });
    expect(
      fixture.cloudflare.operationIndex("GET", "/workers/domains"),
    ).toBeLessThan(
      fixture.cloudflare.operationIndex("PUT", scriptPath(coreName)),
    );
  });

  it("fails apply closed when the provider does not verify workers.dev as disabled", async () => {
    const fixture = deploymentFixture();
    fixture.cloudflare.refuseDisable.add(coreName);

    await expect(fixture.port.apply(request)).rejects.toMatchObject({
      code: "cloud-api-failed",
    });
    expect(fixture.cloudflare.workers).toEqual(new Set([coreName]));
    expect(fixture.cloudflare.workers.has(edgeName)).toBe(false);
    expect(fixture.cloudflare.domain).toBeNull();
  });

  it("omits the initial durable-object migration when resuming after the core upload", async () => {
    const fixture = deploymentFixture();
    fixture.cloudflare.refuseDisable.add(coreName);
    const receipts: string[] = [];
    const interrupted = {
      ...request,
      recordProviderReceipt: async (providerResourceId: string) => {
        receipts.push(providerResourceId);
      },
    };

    await expect(fixture.port.apply(interrupted)).rejects.toMatchObject({
      code: "cloud-api-failed",
    });
    expect(fixture.cloudflare.uploads.get(coreName)?.["migrations"]).toEqual({
      new_tag: "v1",
      new_sqlite_classes: [
        "MemoryCortexMcpSession",
        "MemoryCortexHookSession",
        "MemoryCortexSpaceWriter",
        "MemoryCortexSpaceBudget",
      ],
    });

    fixture.cloudflare.refuseDisable.delete(coreName);
    const priorProviderResourceId = receipts.at(-1);
    if (priorProviderResourceId === undefined)
      throw new Error("core provider receipt missing");
    await expect(
      fixture.makePort(installJournal()).apply({
        ...interrupted,
        priorProviderResourceId,
      }),
    ).resolves.toMatchObject({
      providerResourceId: expect.stringMatching(/^worker-deployment-v2:/u),
    });
    expect(
      fixture.cloudflare.operations.filter(
        ({ method, path }) => method === "PUT" && path === scriptPath(coreName),
      ),
    ).toHaveLength(1);
  });

  it("redeploys each exact owned Worker once when the desired bundle changes", async () => {
    const fixture = deploymentFixture();
    const first = await fixture.port.apply(request);
    const uploads = () =>
      fixture.cloudflare.operations.filter(
        ({ method, path }) =>
          method === "PUT" &&
          (path === scriptPath(coreName) || path === scriptPath(edgeName)),
      ).length;
    expect(uploads()).toBe(2);

    await fixture.port.apply({
      ...request,
      priorProviderResourceId: first.providerResourceId,
    });
    expect(uploads()).toBe(2);

    const desiredHash = `sha256:${"b".repeat(64)}`;
    const updated = await fixture.port.apply({
      ...request,
      desiredHash,
      priorProviderResourceId: first.providerResourceId,
    });
    expect(uploads()).toBe(4);
    expect(decodeProviderReceipt(updated.providerResourceId)).toMatchObject({
      v: 2,
      d: desiredHash.slice("sha256:".length),
      a: 3,
      c: { v: "worker-version-3" },
      e: { v: "worker-version-4" },
    });
    expect(fixture.cloudflare.uploads.get(coreName)).not.toHaveProperty(
      "migrations",
    );

    await fixture.port.apply({
      ...request,
      desiredHash,
      priorProviderResourceId: updated.providerResourceId,
    });
    expect(uploads()).toBe(4);
  });

  it("inspects and directly rolls back a partial core-only provider receipt", async () => {
    const fixture = deploymentFixture();
    fixture.cloudflare.refuseDisable.add(coreName);
    const receipts: string[] = [];
    await expect(
      fixture.port.apply({
        ...request,
        recordProviderReceipt: async (providerResourceId) => {
          receipts.push(providerResourceId);
        },
      }),
    ).rejects.toMatchObject({ code: "cloud-api-failed" });
    const partial = receipts.at(-1);
    if (partial === undefined) throw new Error("partial receipt missing");
    const target = {
      installId: request.installId,
      profile: request.profile,
      kind: request.kind,
      name: request.name,
      ownershipTag: request.ownershipTag,
      desiredHash: request.desiredHash,
      credential: request.credential,
      providerResourceId: partial,
    };
    await expect(fixture.port.inspectOwnership(target)).resolves.toBe("owned");
    await expect(fixture.port.rollback(target)).resolves.toBeUndefined();
    await expect(fixture.port.inspectOwnership(target)).resolves.toBe("absent");
    expect(fixture.cloudflare.workers.size).toBe(0);
    expect(fixture.cloudflare.domain).toBeNull();
    expect(fixture.persistent.values.size).toBe(0);
  });

  it("never rotates the internal HMAC secret after a pending Worker receipt", async () => {
    const fixture = deploymentFixture();
    fixture.cloudflare.refuseDisable.add(coreName);
    const receipts: string[] = [];
    await expect(
      fixture.port.apply({
        ...request,
        recordProviderReceipt: async (providerResourceId) => {
          receipts.push(providerResourceId);
        },
      }),
    ).rejects.toMatchObject({ code: "cloud-api-failed" });
    const partial = receipts.at(-1);
    if (partial === undefined) throw new Error("partial receipt missing");
    fixture.persistent.values.clear();
    fixture.cloudflare.refuseDisable.delete(coreName);
    await expect(
      fixture.makePort(installJournal(partial)).apply({
        ...request,
        priorProviderResourceId: partial,
      }),
    ).rejects.toMatchObject({ code: "credential-unavailable" });
    expect(fixture.cloudflare.workers).toEqual(new Set([coreName]));
    expect(fixture.cloudflare.workers.has(edgeName)).toBe(false);
  });

  it("verifies both workers.dev and preview routes are disabled", async () => {
    const fixture = deploymentFixture();
    const resource = await fixture.port.apply(request);
    const verification = {
      ...request,
      providerResourceId: resource.providerResourceId,
    };

    await expect(fixture.port.verify(verification)).resolves.toBe(true);
    fixture.cloudflare.subdomains.set(coreName, {
      enabled: true,
      previews_enabled: false,
    });
    await expect(fixture.port.verify(verification)).resolves.toBe(false);
    fixture.cloudflare.subdomains.set(coreName, {
      enabled: false,
      previews_enabled: false,
    });
    fixture.cloudflare.subdomains.set(edgeName, {
      enabled: false,
      previews_enabled: true,
    });
    await expect(fixture.port.verify(verification)).resolves.toBe(false);
  });

  it("rolls back the custom domain, edge, core, and internal secret", async () => {
    const fixture = deploymentFixture();
    const resource = await fixture.port.apply(request);
    const verification = {
      ...request,
      providerResourceId: resource.providerResourceId,
    };

    await fixture.port.rollback(verification);

    expect(fixture.cloudflare.domain).toBeNull();
    expect(fixture.cloudflare.workers.size).toBe(0);
    expect(fixture.persistent.values.size).toBe(0);
    const domainDelete = fixture.cloudflare.operationIndex(
      "DELETE",
      "/workers/domains/domain-one",
    );
    const edgeDelete = fixture.cloudflare.operationIndex(
      "DELETE",
      scriptPath(edgeName),
    );
    const coreDelete = fixture.cloudflare.operationIndex(
      "DELETE",
      scriptPath(coreName),
    );
    expect(domainDelete).toBeLessThan(edgeDelete);
    expect(edgeDelete).toBeLessThan(coreDelete);
  });

  it("never overwrites same-name Workers without an exact recorded ownership receipt", async () => {
    for (const ownership of [request.ownershipTag, "memory-cortex:foreign"]) {
      const fixture = deploymentFixture();
      fixture.cloudflare.seedWorker(coreName, ownership, "foreign-version");
      await expect(fixture.port.apply(request)).rejects.toMatchObject({
        code: "resource-collision",
      });
      expect(
        fixture.cloudflare.operationIndex("PUT", scriptPath(coreName)),
      ).toBe(-1);
      expect(fixture.cloudflare.workerVersions.get(coreName)).toBe(
        "foreign-version",
      );
    }
  });

  it("rejects a foreign custom hostname before any Worker mutation", async () => {
    const fixture = deploymentFixture();
    fixture.cloudflare.domain = {
      id: "foreign-domain",
      hostname: fixture.config.accessDomain,
      service: "foreign-service",
      environment: "production",
    };
    await expect(fixture.port.apply(request)).rejects.toMatchObject({
      code: "resource-collision",
    });
    expect(
      fixture.cloudflare.operations.some(
        ({ method, path }) =>
          method === "PUT" && path.startsWith("/workers/scripts/"),
      ),
    ).toBe(false);
    expect(fixture.cloudflare.domain?.id).toBe("foreign-domain");
  });

  it("checkpoints core, edge, and exact domain IDs and resumes after the final checkpoint crash", async () => {
    const fixture = deploymentFixture();
    const receipts: string[] = [];
    await expect(
      fixture.port.apply({
        ...request,
        recordProviderReceipt: async (providerResourceId) => {
          receipts.push(providerResourceId);
          if (receipts.length === 3)
            throw new Error("synthetic crash after domain checkpoint");
        },
      }),
    ).rejects.toThrow("synthetic crash after domain checkpoint");
    expect(receipts).toHaveLength(3);
    const finalReceipt = receipts[2];
    if (finalReceipt === undefined) throw new Error("domain receipt missing");
    expect(fixture.cloudflare.domain?.id).toBe("domain-one");
    const uploadsBefore = fixture.cloudflare.operations.filter(
      ({ method, path }) =>
        method === "PUT" &&
        (path === scriptPath(coreName) || path === scriptPath(edgeName)),
    ).length;
    await expect(
      fixture.port.apply({
        ...request,
        priorProviderResourceId: finalReceipt,
        recordProviderReceipt: async () => undefined,
      }),
    ).resolves.toEqual({ providerResourceId: finalReceipt });
    expect(
      fixture.cloudflare.operations.filter(
        ({ method, path }) =>
          method === "PUT" &&
          (path === scriptPath(coreName) || path === scriptPath(edgeName)),
      ).length,
    ).toBe(uploadsBefore);
  });

  it("verifies the exact domain ID and service without substring matching", async () => {
    const fixture = deploymentFixture();
    const resource = await fixture.port.apply(request);
    const target = {
      ...request,
      providerResourceId: resource.providerResourceId,
    };
    fixture.cloudflare.domain = {
      id: "domain-one-suffix",
      hostname: fixture.config.accessDomain,
      service: edgeName,
      environment: "production",
    };
    await expect(fixture.port.verify(target)).resolves.toBe(false);
    await expect(fixture.port.inspectOwnership(target)).resolves.toBe(
      "foreign",
    );
  });

  it("applies the D1 migration marker exactly once and preserves mismatches", async () => {
    const fixture = deploymentFixture();
    const migrationReceipts: string[] = [];
    const durable = {
      ...durableRequest(),
      recordProviderReceipt: async (providerResourceId: string) => {
        migrationReceipts.push(providerResourceId);
      },
    };
    const first = await fixture.port.apply(durable);
    expect(first.providerResourceId).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(migrationReceipts).toEqual([first.providerResourceId]);
    const migrationStatements = fixture.cloudflare.migrationSqlApplications;
    expect(migrationStatements).toBeGreaterThan(20);
    expect(
      fixture.cloudflare.querySql.find((sql) =>
        sql.startsWith(
          "CREATE TABLE IF NOT EXISTS mc_ledger_transaction_guards",
        ),
      ),
    ).toContain("CHECK(expected_sequence >= 0)");
    await expect(
      fixture.port.apply({
        ...durable,
        priorProviderResourceId: first.providerResourceId,
      }),
    ).resolves.toEqual(first);
    expect(fixture.cloudflare.migrationSqlApplications).toBe(
      migrationStatements,
    );
    expect(fixture.cloudflare.querySql.join("\n")).not.toContain(
      "INSERT OR REPLACE",
    );

    const collided = deploymentFixture();
    collided.cloudflare.migrationTable = true;
    collided.cloudflare.migrationMarker = {
      version: 1,
      step_id: "foreign-step",
      checksum: `sha256:${"f".repeat(64)}`,
    };
    await expect(collided.port.apply(durableRequest())).rejects.toMatchObject({
      code: "resource-collision",
    });
    expect(collided.cloudflare.migrationSqlApplications).toBe(0);
    expect(collided.cloudflare.migrationMarker.step_id).toBe("foreign-step");
  });

  it("accepts only an exact marker reread after an insert response race", async () => {
    const fixture = deploymentFixture();
    fixture.cloudflare.crashAfterMigrationInsert = true;
    await expect(fixture.port.apply(durableRequest())).resolves.toMatchObject({
      providerResourceId: expect.stringMatching(/^sha256:/u),
    });
    expect(fixture.cloudflare.migrationSqlApplications).toBeGreaterThan(20);
    expect(fixture.cloudflare.migrationMarker).not.toBeNull();
  });

  it.each(["domain", "edge", "core"] as const)(
    "resumes rollback after a crash following %s deletion",
    async (component) => {
      const fixture = deploymentFixture();
      const resource = await fixture.port.apply(request);
      const target = {
        ...request,
        providerResourceId: resource.providerResourceId,
      };
      fixture.cloudflare.crashAfterDelete = component;
      await expect(fixture.port.rollback(target)).rejects.toMatchObject({
        code: "cloud-api-failed",
      });
      await expect(fixture.port.rollback(target)).resolves.toBeUndefined();
      expect(fixture.cloudflare.domain).toBeNull();
      expect(fixture.cloudflare.workers.size).toBe(0);
      expect(fixture.persistent.values.size).toBe(0);
    },
  );

  it.each(["domain", "edge", "core"] as const)(
    "tolerates a confirmed 404 after concurrent %s deletion",
    async (component) => {
      const fixture = deploymentFixture();
      const resource = await fixture.port.apply(request);
      fixture.cloudflare.delete404AfterRemoval = component;
      await expect(
        fixture.port.rollback({
          ...request,
          providerResourceId: resource.providerResourceId,
        }),
      ).resolves.toBeUndefined();
    },
  );

  it("preflights every recorded component and preserves a foreign Worker on rollback", async () => {
    const fixture = deploymentFixture();
    const resource = await fixture.port.apply(request);
    fixture.cloudflare.seedWorker(
      edgeName,
      "memory-cortex:foreign",
      "foreign-edge-version",
    );
    await expect(
      fixture.port.rollback({
        ...request,
        providerResourceId: resource.providerResourceId,
      }),
    ).rejects.toMatchObject({ code: "resource-collision" });
    expect(fixture.cloudflare.domain?.id).toBe("domain-one");
    expect(fixture.cloudflare.workers.has(edgeName)).toBe(true);
    expect(fixture.cloudflare.workerVersions.get(edgeName)).toBe(
      "foreign-edge-version",
    );
  });
});

function deploymentFixture() {
  const cloudflare = new WorkerCloudflareMock();
  const persistent = new MemoryPersistentCredentials();
  const config = {
    accountId: "a".repeat(32),
    accessDomain: "memory.example.invalid",
    accessIssuer: "https://team.cloudflareaccess.invalid/",
    endpoint: "https://memory.example.invalid/mcp",
    resourcePrefix: "memory-cortex",
  } as const;
  const state: InstallerStateStore = {
    async load() {
      return installJournal();
    },
    async compareAndSwap() {
      return true;
    },
  };
  const credentials: DisposableCredentialResolver = {
    async withCredential(_reference, callback) {
      return callback(new TextEncoder().encode("synthetic-cloud-token"));
    },
    async releaseCredential() {},
  };
  const makePort = (knownJournal: InstallJournal | null) =>
    new ManifestCloudDeploymentPort({
      config,
      credentials,
      persistentCredentials: persistent,
      state,
      fetch: cloudflare.fetch,
      knownJournal,
    });
  const port = makePort(null);
  return { cloudflare, config, persistent, port, makePort };
}

function durableRequest(): CloudDeploymentRequest {
  return {
    ...request,
    kind: "durable-object",
    name: "memory-cortex-install-test-migration",
    idempotencyKey: "deploy-migration",
    priorProviderResourceId: null,
    recordProviderReceipt: async () => undefined,
  };
}

class MemoryPersistentCredentials implements PersistentCredentialPort {
  readonly values = new Map<string, Uint8Array>();

  async put(key: string, value: Uint8Array): Promise<void> {
    this.values.set(key, Uint8Array.from(value));
  }

  async get(key: string): Promise<Uint8Array> {
    const value = this.values.get(key);
    if (value === undefined) throw new Error("credential missing");
    return Uint8Array.from(value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}

interface SubdomainState {
  readonly enabled: boolean;
  readonly previews_enabled: boolean;
}

class WorkerCloudflareMock {
  readonly workers = new Set<string>();
  readonly uploads = new Map<string, Readonly<Record<string, unknown>>>();
  readonly workerVersions = new Map<string, string>();
  readonly subdomains = new Map<string, SubdomainState>();
  readonly subdomainWrites: {
    readonly name: string;
    readonly body: Readonly<Record<string, unknown>>;
  }[] = [];
  readonly refuseDisable = new Set<string>();
  readonly operations: { readonly method: string; readonly path: string }[] =
    [];
  schedules: readonly { readonly cron: string }[] = [];
  workerVersionSequence = 0;
  crashAfterDelete: "core" | "domain" | "edge" | null = null;
  delete404AfterRemoval: "core" | "domain" | "edge" | null = null;
  migrationTable = false;
  migrationMarker: {
    readonly version: number;
    readonly step_id: string;
    readonly checksum: string;
  } | null = null;
  migrationSqlApplications = 0;
  crashAfterMigrationInsert = false;
  readonly querySql: string[] = [];
  domain: {
    readonly id: string;
    readonly hostname: string;
    readonly service: string;
    readonly environment: string;
  } | null = null;

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input
          : input.url,
    );
    const method = init?.method ?? "GET";
    const path = accountPath(url.pathname);
    this.operations.push({ method, path });

    if (method === "GET" && path === "/workers/scripts")
      return apiResponse([...this.workers].map((id) => ({ id })));
    if (method === "GET" && path === "/access/apps/access-app-id")
      return apiResponse({ aud: "access-audience" });

    const script = scriptName(path);
    if (script !== null && method === "PUT" && path === scriptPath(script)) {
      if (!(init?.body instanceof FormData))
        throw new Error("worker upload must use FormData");
      const metadata = init.body.get("metadata");
      if (!(metadata instanceof Blob))
        throw new Error("worker metadata missing");
      this.uploads.set(
        script,
        JSON.parse(await metadata.text()) as Readonly<Record<string, unknown>>,
      );
      this.workers.add(script);
      const etag = `worker-version-${String(++this.workerVersionSequence)}`;
      this.workerVersions.set(script, etag);
      this.subdomains.set(script, {
        enabled: true,
        previews_enabled: true,
      });
      return apiResponse({ id: script });
    }
    if (script !== null && path === subdomainPath(script)) {
      if (method === "POST") {
        const body = jsonBody(init);
        this.subdomainWrites.push({ name: script, body });
        if (!this.refuseDisable.has(script))
          this.subdomains.set(script, {
            enabled: body["enabled"] === true,
            previews_enabled: body["previews_enabled"] === true,
          });
        return apiResponse(this.subdomains.get(script));
      }
      if (method === "GET") return apiResponse(this.subdomains.get(script));
    }
    if (script !== null && path === `${scriptPath(script)}/schedules`) {
      if (method === "PUT") {
        const body = jsonArrayBody(init) as readonly {
          readonly cron: string;
        }[];
        this.schedules = body;
      }
      return apiResponse({ schedules: this.schedules });
    }
    if (script !== null && path === `${scriptPath(script)}/versions`) {
      if (!this.workers.has(script)) return apiError(404);
      return apiResponse([{ id: this.workerVersions.get(script) }]);
    }
    if (script !== null && path === `${scriptPath(script)}/settings`) {
      if (!this.workers.has(script)) return apiError(404);
      return apiResponse({
        id: script,
        bindings: this.uploads.get(script)?.["bindings"] ?? [],
      });
    }
    if (script !== null && method === "DELETE" && path === scriptPath(script)) {
      if (!this.workers.has(script)) return apiError(404);
      this.workers.delete(script);
      this.subdomains.delete(script);
      this.workerVersions.delete(script);
      const component =
        script === coreName ? "core" : script === edgeName ? "edge" : null;
      if (this.delete404AfterRemoval === component) {
        this.delete404AfterRemoval = null;
        return apiError(404);
      }
      if (this.crashAfterDelete === component) {
        this.crashAfterDelete = null;
        throw new Error("synthetic crash after Worker deletion");
      }
      return apiResponse(null);
    }
    if (path === "/workers/domains") {
      if (method === "PUT") {
        const body = jsonBody(init);
        this.domain = {
          id: "domain-one",
          hostname: stringValue(body, "hostname"),
          service: stringValue(body, "service"),
          environment: stringValue(body, "environment"),
        };
        return apiResponse(this.domain);
      }
      if (method === "GET")
        return apiResponse(this.domain === null ? [] : [this.domain]);
    }
    if (method === "DELETE" && path === "/workers/domains/domain-one") {
      if (this.domain === null) return apiError(404);
      this.domain = null;
      if (this.delete404AfterRemoval === "domain") {
        this.delete404AfterRemoval = null;
        return apiError(404);
      }
      if (this.crashAfterDelete === "domain") {
        this.crashAfterDelete = null;
        throw new Error("synthetic crash after domain deletion");
      }
      return apiResponse(null);
    }
    if (method === "POST" && path === "/d1/database/database-id/query") {
      const body = jsonBody(init);
      const sql = stringValue(body, "sql");
      this.querySql.push(sql);
      if (sql.includes("FROM sqlite_master"))
        return d1Response(
          this.migrationTable ? [{ name: "mc_schema_migrations" }] : [],
        );
      if (sql.includes("SELECT version,step_id,checksum"))
        return d1Response(
          this.migrationMarker === null ? [] : [this.migrationMarker],
        );
      if (sql.startsWith("INSERT INTO mc_schema_migrations")) {
        if (this.migrationMarker !== null) return apiError(409);
        const params = Array.isArray(body["params"]) ? body["params"] : [];
        this.migrationMarker = {
          version: 1,
          step_id: String(params[0]),
          checksum: String(params[1]),
        };
        if (this.crashAfterMigrationInsert) {
          this.crashAfterMigrationInsert = false;
          throw new Error("synthetic crash after migration marker insert");
        }
        return d1Response([]);
      }
      this.migrationTable = true;
      this.migrationSqlApplications += 1;
      return d1Response([]);
    }
    throw new Error(`unhandled Cloudflare request: ${method} ${path}`);
  };

  operationIndex(method: string, path: string): number {
    return this.operations.findIndex(
      (operation) => operation.method === method && operation.path === path,
    );
  }

  seedWorker(name: string, ownership: string, version: string): void {
    this.workers.add(name);
    this.workerVersions.set(name, version);
    this.uploads.set(name, {
      bindings: [
        {
          type: "plain_text",
          name: "MEMORY_CORTEX_OWNERSHIP",
          text: ownership,
        },
      ],
    });
    this.subdomains.set(name, {
      enabled: false,
      previews_enabled: false,
    });
  }
}

function installJournal(providerReceipt?: string): InstallJournal {
  const base = {
    desiredHash: `sha256:${"a".repeat(64)}`,
    origin: "created" as const,
    ownershipTag: request.ownershipTag,
    revision: 1,
  };
  return {
    format: "memory-cortex/install-journal",
    version: 1,
    installId: request.installId,
    planHash: `sha256:${"b".repeat(64)}`,
    ownershipTag: request.ownershipTag,
    status: "applying",
    revision: 1,
    completedStepIds: [],
    providerReceipts:
      providerReceipt === undefined
        ? []
        : [
            {
              receiptVersion: 1,
              stepId: "worker",
              resourceKey: request.name,
              resourceKind: "worker",
              providerResourceId: providerReceipt,
              desiredHash: base.desiredHash,
              ownershipTag: request.ownershipTag,
              revision: 1,
            },
          ],
    resources: [
      {
        ...base,
        stepId: "d1",
        resourceKey: "ledger-database",
        resourceKind: "d1-database",
        providerResourceId: "database-id",
      },
      {
        ...base,
        stepId: "r2",
        resourceKey: "backup-bucket",
        resourceKind: "r2-bucket",
        providerResourceId: "bucket-provider-id",
      },
      {
        ...base,
        stepId: "access",
        resourceKey: "access-application",
        resourceKind: "access-application",
        providerResourceId: "access-app-id",
      },
    ],
  };
}

function accountPath(pathname: string): string {
  const marker = `/client/v4/accounts/${"a".repeat(32)}`;
  if (!pathname.startsWith(marker)) throw new Error("account path missing");
  return pathname.slice(marker.length);
}

function scriptPath(name: string): string {
  return `/workers/scripts/${name}`;
}

function subdomainPath(name: string): string {
  return `${scriptPath(name)}/subdomain`;
}

function scriptName(path: string): string | null {
  const match = /^\/workers\/scripts\/([^/]+)/u.exec(path);
  return match?.[1] === undefined ? null : decodeURIComponent(match[1]);
}

function jsonBody(
  init: RequestInit | undefined,
): Readonly<Record<string, unknown>> {
  if (typeof init?.body !== "string") throw new Error("JSON body missing");
  return JSON.parse(init.body) as Readonly<Record<string, unknown>>;
}

function jsonArrayBody(init: RequestInit | undefined): readonly unknown[] {
  if (typeof init?.body !== "string") throw new Error("JSON body missing");
  const value = JSON.parse(init.body) as unknown;
  if (!Array.isArray(value)) throw new Error("JSON array body missing");
  return value;
}

function stringValue(
  value: Readonly<Record<string, unknown>>,
  key: string,
): string {
  const item = value[key];
  if (typeof item !== "string") throw new Error(`${key} missing`);
  return item;
}

function plainTextBinding(
  metadata: Readonly<Record<string, unknown>> | undefined,
  name: string,
): string | null {
  const bindings = metadata?.["bindings"];
  if (!Array.isArray(bindings)) return null;
  for (const binding of bindings) {
    if (
      typeof binding === "object" &&
      binding !== null &&
      !Array.isArray(binding) &&
      (binding as Readonly<Record<string, unknown>>)["type"] === "plain_text" &&
      (binding as Readonly<Record<string, unknown>>)["name"] === name &&
      typeof (binding as Readonly<Record<string, unknown>>)["text"] === "string"
    )
      return String((binding as Readonly<Record<string, unknown>>)["text"]);
  }
  return null;
}

function decodeProviderReceipt(
  value: string,
): Readonly<Record<string, unknown>> {
  const encoded = value.slice("worker-deployment-v2:".length);
  return JSON.parse(
    Buffer.from(encoded, "base64url").toString("utf8"),
  ) as Readonly<Record<string, unknown>>;
}

function apiResponse(result: unknown): Response {
  return Response.json({ success: true, errors: [], messages: [], result });
}

function apiError(status: number): Response {
  return Response.json(
    { success: false, errors: [{ code: status }], messages: [], result: null },
    { status },
  );
}

function d1Response(
  results: readonly Readonly<Record<string, unknown>>[],
): Response {
  return apiResponse([{ success: true, results }]);
}
