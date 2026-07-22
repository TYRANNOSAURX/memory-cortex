import { describe, expect, it } from "vitest";

import {
  cloudRuntimeDeploymentIdentity,
  CloudflareProvisioningDriver,
  loadCloudRuntimeDeploymentBundle,
  NodeJsonHasher,
  type CloudDeploymentPort,
  type CloudDeploymentRequest,
  type CloudDeploymentTargetRequest,
  type CloudInstallConfig,
  type DisposableCredentialResolver,
  type PersistentCredentialPort,
} from "../src/index.js";
import type { JsonValue } from "@memory-cortex/contracts";
import type {
  AppliedResource,
  InstallJournal,
  InstallPlanStep,
  InstallStepContext,
  InstallerStateStore,
  ProviderResourceReceipt,
} from "@memory-cortex/installer";

const HASH = `sha256:${"a".repeat(64)}`;
const CREDENTIAL = { provider: "cloudflare", handle: "opaque" } as const;
const OWNERSHIP = "memory-cortex:receipt-test";

class Credentials implements DisposableCredentialResolver {
  async withCredential<T>(
    _ref: typeof CREDENTIAL,
    callback: (value: Uint8Array) => T | Promise<T>,
  ): Promise<T> {
    const bytes = new TextEncoder().encode("test-token");
    try {
      return await callback(bytes);
    } finally {
      bytes.fill(0);
    }
  }
  async releaseCredential(): Promise<void> {}
}

class Secrets implements PersistentCredentialPort {
  readonly values = new Map<string, Uint8Array>();
  async put(key: string, value: Uint8Array): Promise<void> {
    this.values.set(key, Uint8Array.from(value));
  }
  async get(key: string): Promise<Uint8Array> {
    const value = this.values.get(key);
    if (value === undefined) throw new Error("missing");
    return Uint8Array.from(value);
  }
  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}

class State implements InstallerStateStore {
  constructor(readonly value: InstallJournal) {}
  async load(): Promise<InstallJournal> {
    return this.value;
  }
  async compareAndSwap(): Promise<boolean> {
    return false;
  }
}

class Deployment implements CloudDeploymentPort {
  async probe(): Promise<boolean> {
    return true;
  }
  async apply(request: CloudDeploymentRequest) {
    await request.recordProviderReceipt(`deployment-${request.kind}`);
    return { providerResourceId: `deployment-${request.kind}` };
  }
  async verify(): Promise<boolean> {
    return true;
  }
  async inspectOwnership() {
    return "owned" as const;
  }
  async rollback(_request: CloudDeploymentTargetRequest): Promise<void> {}
}

class Provider {
  d1: Record<string, unknown> | null = null;
  r2: Record<string, unknown> | null = null;
  vector: Record<string, unknown> | null = null;
  app: Record<string, unknown> | null = {
    id: "app-dependency",
    name: "access-dependency",
    domain: "memory.example.com",
    tags: [OWNERSHIP],
  };
  token: Record<string, unknown> | null = null;
  policy: Record<string, unknown> | null = null;
  accessBinding: {
    readonly credential_key: string;
    readonly credential_kind: "service-token";
    readonly space_id: string;
    readonly role: string;
  } | null = null;
  readonly deletes: string[] = [];
  readonly r2ListUrls: string[] = [];
  readonly r2Objects = new Set<string>();
  failR2ObjectDeleteOnce: string | null = null;
  reappearR2Objects = false;
  replaceR2AfterEmptyList = false;

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl);
    const path = url.pathname;
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};

    if (path.endsWith("/d1/database")) {
      if (method === "POST") {
        this.d1 = { uuid: "d1-id", name: body["name"] };
        return ok(this.d1);
      }
      return ok([]);
    }
    if (/\/d1\/database\/[^/]+$/.test(path)) {
      if (method === "DELETE") {
        this.deletes.push(path);
        this.d1 = null;
        return ok(null);
      }
      return this.d1 === null ? missing() : ok(this.d1);
    }
    if (path.endsWith("/query")) {
      const sql = body["sql"];
      const params = body["params"];
      if (
        typeof sql === "string" &&
        sql.includes("INSERT INTO mc_access_bindings") &&
        Array.isArray(params) &&
        typeof params[0] === "string" &&
        typeof params[1] === "string" &&
        typeof params[2] === "string"
      )
        this.accessBinding = {
          credential_key: params[0],
          credential_kind: "service-token",
          space_id: params[1],
          role: params[2],
        };
      if (typeof sql === "string" && sql.includes("SELECT credential_key"))
        return ok([
          {
            success: true,
            results: this.accessBinding === null ? [] : [this.accessBinding],
          },
        ]);
      return ok([{ success: true }]);
    }

    if (path.endsWith("/r2/buckets")) {
      if (method === "POST") {
        this.r2 = {
          name: body["name"],
          creation_date: "2026-07-12T00:00:00.000Z",
        };
        return ok(this.r2);
      }
      return ok({ buckets: [] });
    }
    if (/\/r2\/buckets\/[^/]+\/objects$/.test(path) && method === "GET") {
      this.r2ListUrls.push(rawUrl);
      const items = [...this.r2Objects]
        .slice(0, Number(url.searchParams.get("per_page") ?? 0))
        .map((key) => ({ key }));
      if (items.length === 0 && this.replaceR2AfterEmptyList) {
        this.replaceR2AfterEmptyList = false;
        this.r2 = {
          name: this.r2?.["name"],
          creation_date: "2026-07-13T00:00:00.000Z",
        };
      }
      return ok(items);
    }
    if (path.includes("/objects/") && method === "DELETE") {
      const key = decodeObjectKey(
        path.slice(path.lastIndexOf("/objects/") + 9),
      );
      if (this.failR2ObjectDeleteOnce === key) {
        this.failR2ObjectDeleteOnce = null;
        return failed(503);
      }
      this.deletes.push(path);
      this.r2Objects.delete(key);
      if (this.reappearR2Objects) this.r2Objects.add(key);
      return ok({ key });
    }
    if (/\/r2\/buckets\/[^/]+$/.test(path)) {
      if (method === "DELETE") {
        this.deletes.push(path);
        this.r2 = null;
        return ok(null);
      }
      return this.r2 === null ? missing() : ok(this.r2);
    }

    if (path.endsWith("/vectorize/v2/indexes")) {
      if (method === "POST") {
        this.vector = {
          name: body["name"],
          description: body["description"],
        };
        return ok(this.vector);
      }
      return ok([]);
    }
    if (path.includes("/vectorize/v2/indexes/")) {
      if (method === "DELETE") {
        this.deletes.push(path);
        this.vector = null;
        return ok(null);
      }
      return this.vector === null ? missing() : ok(this.vector);
    }

    if (path.endsWith("/access/apps")) {
      if (method === "POST") {
        if (Object.hasOwn(body, "tags"))
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 12130 }] }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        this.app = {
          id: "app-id",
          name: body["name"],
          domain: body["domain"],
          tags: body["tags"],
        };
        return ok(this.app);
      }
      return ok([]);
    }
    if (/\/access\/apps\/[^/]+\/policies$/.test(path)) {
      if (method === "POST") {
        this.policy = {
          id: "policy-id",
          name: body["name"],
          include: body["include"],
        };
        return ok(this.policy);
      }
      return ok([]);
    }
    if (/\/access\/apps\/[^/]+\/policies\/[^/]+$/.test(path)) {
      if (method === "DELETE") {
        this.deletes.push(path);
        this.policy = null;
        return ok(null);
      }
      return this.policy === null ? missing() : ok(this.policy);
    }
    if (/\/access\/apps\/[^/]+$/.test(path)) {
      if (method === "DELETE") {
        this.deletes.push(path);
        this.app = null;
        return ok(null);
      }
      return this.app === null ? missing() : ok(this.app);
    }

    if (path.endsWith("/access/service_tokens")) {
      if (method === "POST") {
        this.token = {
          id: "token-id",
          name: body["name"],
          client_id: "client-id",
          client_secret: "client-secret",
        };
        return ok(this.token);
      }
      return ok([]);
    }
    if (/\/access\/service_tokens\/[^/]+$/.test(path)) {
      if (method === "DELETE") {
        this.deletes.push(path);
        this.token = null;
        return ok(null);
      }
      return this.token === null ? missing() : ok(this.token);
    }
    return ok([]);
  };
}

describe("Cloudflare pending provider receipts", () => {
  it("binds Worker and migration desired hashes to shipped deployment identity", async () => {
    const fixture = makeFixture();
    const request = {
      installId: "receipt-test",
      profile: "exact-only" as const,
      spaceDisplayNames: ["Personal"],
      connectors: [] as const,
      clients: ["generic-mcp" as const],
    };
    const steps = await fixture.driver.plan(request, { checks: [] }, OWNERSHIP);
    const bundle = await loadCloudRuntimeDeploymentBundle();
    const identity = cloudRuntimeDeploymentIdentity(bundle, "exact-only");
    const common = {
      format: "memory-cortex/cloud-resource",
      version: 1,
      accountId: cloudConfig().accountId,
      endpoint: cloudConfig().endpoint,
      accessDomain: cloudConfig().accessDomain,
      accessIssuer: cloudConfig().accessIssuer,
      profile: "exact-only",
      ownershipTag: OWNERSHIP,
    } as const;
    const hasher = new NodeJsonHasher();
    const worker = steps.find(({ id }) => id === "worker");
    const migration = steps.find(({ id }) => id === "durable-object");
    expect(worker?.desiredHash).toBe(
      await hasher.digestJson(
        {
          ...common,
          kind: "worker",
          name: "memory-cortex-receipt-test-api",
          deployment: identity.workers,
        } as unknown as JsonValue,
        "sha-256",
      ),
    );
    expect(migration?.desiredHash).toBe(
      await hasher.digestJson(
        {
          ...common,
          kind: "durable-object",
          name: "memory-cortex-receipt-test-writer",
          deployment: identity.migration,
        } as unknown as JsonValue,
        "sha-256",
      ),
    );
  });

  it("reports endpoint reachability without claiming write permission", async () => {
    const fixture = makeFixture();
    const report = await fixture.driver.probe(
      {
        installId: "receipt-test",
        profile: "exact-only",
        spaceDisplayNames: ["Personal"],
        connectors: [],
        clients: ["generic-mcp"],
      },
      CREDENTIAL,
    );

    expect(report.checks.map(({ id }) => id)).toEqual(
      expect.arrayContaining([
        "d1-endpoint",
        "r2-endpoint",
        "access-apps-endpoint",
        "access-service-tokens-endpoint",
        "workers-scripts-endpoint",
      ]),
    );
    expect(report.checks.some(({ id }) => id.endsWith("-write"))).toBe(false);
  });

  it.each([
    ["d1-database", "d1", "ledger"],
    ["r2-bucket", "r2", "objects"],
    ["vector-index", "vector", "vectors"],
    ["access-application", "access-app", "access"],
  ] as const)(
    "directly rolls back a %s side effect after the durable receipt wins the crash",
    async (resourceKind, id, resourceKey) => {
      const fixture = makeFixture();
      const step = makeStep(id, resourceKind, resourceKey);
      let receipt: ProviderResourceReceipt | null = null;
      const context = makeContext(
        async (providerResourceId, ownershipProof) => {
          receipt = receiptFor(step, providerResourceId, ownershipProof);
          throw new Error("crash after journal receipt");
        },
      );

      await expect(fixture.driver.apply(step, null, context)).rejects.toThrow(
        "crash after journal receipt",
      );
      expect(receipt).not.toBeNull();
      await expect(
        fixture.driver.verifyOwnership(
          step,
          receipt!,
          rollbackContext(receipt!),
        ),
      ).resolves.toBe("owned");
      await fixture.driver.rollback(step, receipt!, rollbackContext(receipt!));
      expect(fixture.provider.deletes).toHaveLength(1);
      if (resourceKind === "r2-bucket") {
        expect(fixture.provider.r2ListUrls).toHaveLength(1);
        expect(fixture.provider.r2ListUrls[0]).toContain(
          "/r2/buckets/objects/objects?per_page=100",
        );
      }
    },
  );

  it("drains a nonempty R2 bucket and safely encodes unusual object keys", async () => {
    const fixture = makeFixture();
    const step = makeStep("r2", "r2-bucket", "objects");
    const receipt = receiptFor(step, "objects", "2026-07-12T00:00:00.000Z");
    fixture.provider.r2 = {
      name: "objects",
      creation_date: "2026-07-12T00:00:00.000Z",
    };
    fixture.provider.r2Objects.add("plain.txt");
    fixture.provider.r2Objects.add("nested/a b/雪?!#%/file.txt");

    await expect(
      fixture.driver.verifyOwnership(step, receipt, rollbackContext(receipt)),
    ).resolves.toBe("owned");
    await fixture.driver.rollback(step, receipt, rollbackContext(receipt));

    expect(fixture.provider.r2Objects.size).toBe(0);
    expect(fixture.provider.r2).toBeNull();
    expect(fixture.provider.r2ListUrls).toHaveLength(2);
    const encoded = fixture.provider.deletes.find((path) =>
      path.includes("/objects/nested/"),
    );
    expect(encoded).toContain(
      "/objects/nested/a%20b/%E9%9B%AA%3F%21%23%25/file.txt",
    );
    expect(encoded).not.toContain("%2F");
  });

  it("repeats the first 100-object page until a large R2 bucket is empty", async () => {
    const fixture = makeFixture();
    const step = makeStep("r2", "r2-bucket", "objects");
    const receipt = receiptFor(step, "objects", "2026-07-12T00:00:00.000Z");
    fixture.provider.r2 = {
      name: "objects",
      creation_date: "2026-07-12T00:00:00.000Z",
    };
    for (let index = 0; index < 1_001; index += 1)
      fixture.provider.r2Objects.add(`backup/${index}.json`);

    await fixture.driver.rollback(step, receipt, rollbackContext(receipt));

    expect(fixture.provider.r2Objects.size).toBe(0);
    expect(fixture.provider.r2ListUrls).toHaveLength(12);
    expect(new Set(fixture.provider.r2ListUrls).size).toBe(1);
    const listed = new URL(fixture.provider.r2ListUrls[0]!);
    expect([...listed.searchParams]).toEqual([["per_page", "100"]]);
  });

  it("keeps a bucket when its first page never shrinks", async () => {
    const fixture = makeFixture();
    const step = makeStep("r2", "r2-bucket", "objects");
    const receipt = receiptFor(step, "objects", "2026-07-12T00:00:00.000Z");
    fixture.provider.r2 = {
      name: "objects",
      creation_date: "2026-07-12T00:00:00.000Z",
    };
    fixture.provider.r2Objects.add("reappearing.json");
    fixture.provider.reappearR2Objects = true;

    await expect(
      fixture.driver.rollback(step, receipt, rollbackContext(receipt)),
    ).rejects.toMatchObject({
      name: "CliRuntimeError",
      code: "cloud-api-failed",
      retryable: true,
    });
    expect(fixture.provider.r2).not.toBeNull();
    expect(fixture.provider.r2Objects).toEqual(new Set(["reappearing.json"]));
    expect(
      fixture.provider.deletes.some((path) =>
        /\/r2\/buckets\/[^/]+$/u.test(path),
      ),
    ).toBe(false);
  });

  it("rechecks bucket identity after draining and preserves a replacement", async () => {
    const fixture = makeFixture();
    const step = makeStep("r2", "r2-bucket", "objects");
    const receipt = receiptFor(step, "objects", "2026-07-12T00:00:00.000Z");
    fixture.provider.r2 = {
      name: "objects",
      creation_date: "2026-07-12T00:00:00.000Z",
    };
    fixture.provider.replaceR2AfterEmptyList = true;

    await expect(
      fixture.driver.rollback(step, receipt, rollbackContext(receipt)),
    ).rejects.toMatchObject({
      name: "CliRuntimeError",
      code: "cloud-api-failed",
      retryable: true,
    });
    expect(fixture.provider.r2).toMatchObject({
      creation_date: "2026-07-13T00:00:00.000Z",
    });
    expect(fixture.provider.deletes).toEqual([]);
  });

  it("preserves an R2 rollback target after an object delete failure and resumes from the remainder", async () => {
    const fixture = makeFixture();
    const step = makeStep("r2", "r2-bucket", "objects");
    const receipt = receiptFor(step, "objects", "2026-07-12T00:00:00.000Z");
    fixture.provider.r2 = {
      name: "objects",
      creation_date: "2026-07-12T00:00:00.000Z",
    };
    fixture.provider.r2Objects.add("one");
    fixture.provider.r2Objects.add("two");
    fixture.provider.r2Objects.add("three");
    fixture.provider.failR2ObjectDeleteOnce = "two";

    await expect(
      fixture.driver.rollback(step, receipt, rollbackContext(receipt)),
    ).rejects.toMatchObject({
      name: "CliRuntimeError",
      code: "cloud-api-failed",
    });
    expect(fixture.provider.r2).not.toBeNull();
    expect([...fixture.provider.r2Objects]).toEqual(["two"]);

    await expect(
      fixture.driver.verifyOwnership(step, receipt, rollbackContext(receipt)),
    ).resolves.toBe("owned");
    await fixture.driver.rollback(step, receipt, rollbackContext(receipt));
    expect(fixture.provider.r2Objects.size).toBe(0);
    expect(fixture.provider.r2).toBeNull();
  });

  it("fails closed without deleting a bucket whose object key contains a dot segment", async () => {
    const fixture = makeFixture();
    const step = makeStep("r2", "r2-bucket", "objects");
    const receipt = receiptFor(step, "objects", "2026-07-12T00:00:00.000Z");
    fixture.provider.r2 = {
      name: "objects",
      creation_date: "2026-07-12T00:00:00.000Z",
    };
    fixture.provider.r2Objects.add("safe/../preserve.json");

    await expect(
      fixture.driver.rollback(step, receipt, rollbackContext(receipt)),
    ).rejects.toMatchObject({
      name: "CliRuntimeError",
      code: "cloud-api-failed",
    });
    expect(fixture.provider.r2Objects).toEqual(
      new Set(["safe/../preserve.json"]),
    );
    expect(fixture.provider.r2).not.toBeNull();
    expect(fixture.provider.deletes).toEqual([]);
  });

  it.each([1, 2])(
    "rolls back Access service-token checkpoint %i by exact token/policy ids",
    async (checkpoint) => {
      const fixture = makeFixture();
      const step = makeStep(
        "access-1-interactive",
        "access-credential",
        "access-token",
      );
      let calls = 0;
      let receipt: ProviderResourceReceipt | null = null;
      const context = makeContext(async (providerResourceId) => {
        calls += 1;
        receipt = receiptFor(step, providerResourceId);
        if (calls === checkpoint)
          throw new Error("crash after journal receipt");
      });

      await expect(fixture.driver.apply(step, null, context)).rejects.toThrow(
        "crash after journal receipt",
      );
      await expect(
        fixture.driver.verifyOwnership(
          step,
          receipt!,
          rollbackContext(receipt!),
        ),
      ).resolves.toBe("owned");
      await fixture.driver.rollback(step, receipt!, rollbackContext(receipt!));
      expect(fixture.provider.token).toBeNull();
      expect(fixture.provider.policy).toBeNull();
      expect(fixture.secrets.values.size).toBe(0);
      expect(
        fixture.provider.deletes.every(
          (path) => !path.includes("access-token"),
        ),
      ).toBe(true);
    },
  );

  it("preserves a foreign R2 replacement with the same name", async () => {
    const fixture = makeFixture();
    const step = makeStep("r2", "r2-bucket", "objects");
    const receipt = receiptFor(step, "objects", "2026-07-12T00:00:00.000Z");
    fixture.provider.r2 = {
      name: "objects",
      creation_date: "2026-07-13T00:00:00.000Z",
    };
    await expect(
      fixture.driver.verifyOwnership(step, receipt, rollbackContext(receipt)),
    ).resolves.toBe("foreign");
    expect(fixture.provider.deletes).toEqual([]);
  });

  it("fails Access verification when its policy or D1 binding is absent", async () => {
    const fixture = makeFixture();
    await fixture.driver.plan(
      {
        installId: "receipt-test",
        profile: "cloud-native",
        spaceDisplayNames: ["Personal"],
        connectors: [],
        clients: ["generic-mcp"],
      },
      { checks: [] },
      OWNERSHIP,
    );
    const step = makeStep(
      "access-1-interactive",
      "access-credential",
      "access-token",
    );
    const applied = await fixture.driver.apply(
      step,
      null,
      makeContext(async () => {}),
    );

    await expect(
      fixture.driver.verify(
        step,
        applied,
        makeContext(async () => {}),
      ),
    ).resolves.toBe(true);
    const policy = fixture.provider.policy;
    fixture.provider.policy = null;
    await expect(
      fixture.driver.verify(
        step,
        applied,
        makeContext(async () => {}),
      ),
    ).resolves.toBe(false);
    fixture.provider.policy = policy;
    fixture.provider.accessBinding = null;
    await expect(
      fixture.driver.verify(
        step,
        applied,
        makeContext(async () => {}),
      ),
    ).resolves.toBe(false);
  });
});

function makeFixture() {
  const provider = new Provider();
  const secrets = new Secrets();
  const state = new State(journal());
  return {
    provider,
    secrets,
    driver: new CloudflareProvisioningDriver({
      config: cloudConfig(),
      credentials: new Credentials(),
      persistentCredentials: secrets,
      deployment: new Deployment(),
      fetch: provider.fetch,
      state,
      isolationSmoke: {
        async verify() {},
        async verifySingleSpace() {},
      },
    }),
  };
}

function makeStep(
  id: string,
  resourceKind: InstallPlanStep["resourceKind"],
  resourceKey: string,
): InstallPlanStep {
  return {
    id,
    resourceKind,
    resourceKey,
    action: "create",
    desiredHash: HASH,
    dependsOn: [],
    reversible: true,
  };
}

function makeContext(
  recordProviderReceipt: InstallStepContext["recordProviderReceipt"],
): InstallStepContext {
  return {
    installId: "receipt-test",
    ownershipTag: OWNERSHIP,
    operation: "apply",
    operationId: "operation-apply",
    idempotencyKey: HASH,
    credential: CREDENTIAL,
    providerReceipt: null,
    recordProviderReceipt,
  };
}

function rollbackContext(receipt: ProviderResourceReceipt): InstallStepContext {
  return {
    ...makeContext(async () => {
      throw new Error("rollback cannot journal provider receipts");
    }),
    operation: "rollback",
    operationId: "operation-rollback",
    providerReceipt: receipt,
  };
}

function receiptFor(
  step: InstallPlanStep,
  providerResourceId: string,
  ownershipProof?: string,
): ProviderResourceReceipt {
  return {
    receiptVersion: 1,
    stepId: step.id,
    resourceKey: step.resourceKey,
    resourceKind: step.resourceKind,
    providerResourceId,
    ...(ownershipProof === undefined ? {} : { ownershipProof }),
    desiredHash: step.desiredHash,
    ownershipTag: OWNERSHIP,
    revision: 1,
  };
}

function journal(): InstallJournal {
  const base = {
    desiredHash: HASH,
    ownershipTag: OWNERSHIP,
    revision: 1,
    origin: "created" as const,
  };
  const resources: AppliedResource[] = [
    {
      ...base,
      stepId: "d1-dependency",
      resourceKey: "ledger-dependency",
      resourceKind: "d1-database",
      providerResourceId: "d1-dependency",
    },
    {
      ...base,
      stepId: "app-dependency",
      resourceKey: "access-dependency",
      resourceKind: "access-application",
      providerResourceId: "app-dependency",
    },
  ];
  return {
    format: "memory-cortex/install-journal",
    version: 1,
    installId: "receipt-test",
    planHash: HASH,
    ownershipTag: OWNERSHIP,
    status: "ready",
    revision: 1,
    completedStepIds: resources.map(({ stepId }) => stepId),
    resources,
    providerReceipts: [],
  };
}

function cloudConfig(): CloudInstallConfig {
  return {
    accountId: "a".repeat(32),
    accessDomain: "memory.example.com",
    accessIssuer: "https://team.cloudflareaccess.com/",
    endpoint: "https://memory.example.com/mcp",
    resourcePrefix: "memory-cortex",
    embeddingModel: "@cf/baai/bge-m3",
    extractionModel: "@cf/meta/llama-3.2-3b-instruct",
    vectorDimensions: 1024,
  };
}

function ok(result: unknown): Response {
  return new Response(JSON.stringify({ success: true, result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function missing(): Response {
  return new Response(JSON.stringify({ success: false, result: null }), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  });
}

function failed(status: number): Response {
  return new Response(JSON.stringify({ success: false, result: null }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function decodeObjectKey(path: string): string {
  return path
    .split("/")
    .map((segment) => decodeURIComponent(segment))
    .join("/");
}
