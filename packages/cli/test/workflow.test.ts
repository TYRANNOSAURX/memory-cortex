import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  cliError,
  executeCloudCommand,
  InProcessCredentialVault,
  type ChildProcessRequest,
  type ChildProcessResult,
  type ChildProcessRunner,
  type CloudDeploymentPort,
  type CloudDeploymentRequest,
  type CloudDeploymentTargetRequest,
  type CloudflareVectorConvergenceOptions,
  type InstalledRuntimeConfig,
  type IsolationSmokePort,
  type PersistentCredentialPort,
} from "../src/index.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

class MemoryCredentials implements PersistentCredentialPort {
  readonly values = new Map<string, Uint8Array>();
  crashPutKeyOnce: string | null = null;
  crashDeleteKeyOnce: string | null = null;
  crashCleanup?: () => void;
  async put(key: string, value: Uint8Array) {
    this.values.set(key, Uint8Array.from(value));
    if (this.crashPutKeyOnce === key) {
      this.crashPutKeyOnce = null;
      this.crashCleanup?.();
      throw new Error("synthetic credential-store crash after side effect");
    }
  }
  async get(key: string) {
    const value = this.values.get(key);
    if (value === undefined) throw cliError("credential-unavailable");
    return Uint8Array.from(value);
  }
  async delete(key: string) {
    this.values.delete(key);
    if (this.crashDeleteKeyOnce === key) {
      this.crashDeleteKeyOnce = null;
      throw new Error("synthetic credential delete crash after side effect");
    }
  }
}

class NoopRunner implements ChildProcessRunner {
  readonly requests: ChildProcessRequest[] = [];
  async run(request: ChildProcessRequest): Promise<ChildProcessResult> {
    this.requests.push(request);
    return { exitCode: 1, stdout: new Uint8Array() };
  }
}

class SyntheticDeployment implements CloudDeploymentPort {
  readonly applied: CloudDeploymentRequest[] = [];
  readonly rolledBack: string[] = [];
  ownership: "absent" | "foreign" | "owned" | "unknown" = "owned";
  async probe() {
    return true;
  }
  async apply(request: CloudDeploymentRequest) {
    this.applied.push(request);
    return { providerResourceId: `deployment-${request.kind}` };
  }
  async verify() {
    return true;
  }
  async inspectOwnership() {
    return this.ownership;
  }
  async rollback(request: CloudDeploymentTargetRequest) {
    this.rolledBack.push(request.kind);
  }
}

class SyntheticIsolation implements IsolationSmokePort {
  multi = 0;
  single = 0;
  constructor(private readonly credentials: MemoryCredentials) {}
  async verify(config: InstalledRuntimeConfig) {
    if (config.spaces.length > 1) this.multi += 1;
  }
  async verifySingleSpace(
    _config: InstalledRuntimeConfig,
    temporary: { readonly interactiveCredentialKey: string },
  ) {
    expect(
      this.credentials.values.has(temporary.interactiveCredentialKey),
    ).toBe(true);
    this.single += 1;
  }
}

class SyntheticCloudflare {
  readonly methods: string[] = [];
  readonly urls: string[] = [];
  readonly bodies: string[] = [];
  d1: { id: string; name: string } | null = null;
  d1CreateCount = 0;
  d1PageTwoCollision: { id: string; name: string } | null = null;
  r2: { name: string; creation_date: string } | null = null;
  r2CreateCount = 0;
  readonly r2Objects = new Set<string>();
  failR2ObjectDeleteOnce: string | null = null;
  vector: { name: string; description: string } | null = null;
  vectorCreateCount = 0;
  vectorDeletePending = false;
  vectorDeletePollCount = 0;
  vectorDeleteVisibleReads = 0;
  vectorDeleteSnapshot: { name: string; description: string } | null = null;
  vectorDeletingTombstoneReads = 0;
  vectorDeletingTombstoneReadCount = 0;
  vectorMetadataTombstoneReads = 0;
  vectorMetadataTombstoneReadCount = 0;
  vectorNameReservedCreates = 0;
  vectorTombstoneReadsAfterCreateFailure = 0;
  vectorForeignOnCreateConflict: {
    name: string;
    description: string;
  } | null = null;
  readonly vectorMetadata = new Map<string, "number" | "string">();
  readonly pendingVectorMetadata = new Map<
    string,
    { indexType: "number" | "string"; remainingLists: number }
  >();
  metadataMismatch = false;
  metadataNeverReady = false;
  metadataVisibilityLagLists = 0;
  crashMetadataCreateOnce = false;
  app: {
    id: string;
    name: string;
    aud: string;
    domain: string;
    tags: string[];
  } | null = null;
  readonly tokens = new Map<string, { id: string; name: string }>();
  readonly policies = new Map<
    string,
    {
      id: string;
      name: string;
      tokenId: string;
      include: { service_token: { token_id: string } }[];
    }
  >();
  readonly credentialKeys = new Set<string>();
  tokenSequence = 0;
  policySequence = 0;
  crashD1Once = false;
  failCanaryDeleteOnce = false;
  failCanaryBindingDeleteOnce = false;
  failCanaryPolicyDeleteOnce = false;
  crashAccessAtOnce: "binding" | "policy" | "service-token" | "space" | null =
    null;
  preserveCrashArtifacts = false;
  failAccessCleanupOnce = false;
  crashAccess(point: Exclude<SyntheticCloudflare["crashAccessAtOnce"], null>) {
    if (this.crashAccessAtOnce !== point) return;
    this.crashAccessAtOnce = null;
    if (this.preserveCrashArtifacts) this.failAccessCleanupOnce = true;
    throw new Error(`synthetic ${point} crash after side effect`);
  }
  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input
          : input.url,
    );
    const method = init?.method ?? "GET";
    this.methods.push(method);
    this.urls.push(url.toString());
    if (typeof init?.body === "string") this.bodies.push(init.body);
    if (method === "GET" && url.pathname.endsWith("/workers/scripts"))
      return response([]);
    if (url.pathname.endsWith("/d1/database")) {
      if (method === "POST") {
        this.d1CreateCount += 1;
        const body = parseBody(init);
        this.d1 = { id: "database-id", name: stringValue(body, "name") };
        if (this.crashD1Once) {
          this.crashD1Once = false;
          throw new Error("provider-canary-after-side-effect");
        }
        return response({ uuid: this.d1.id, name: this.d1.name });
      }
      if (this.d1PageTwoCollision !== null) {
        if (url.searchParams.get("page") === "1")
          return response(
            Array.from({ length: 100 }, (_, index) => ({
              uuid: `filler-${index}`,
              name: `filler-${index}`,
            })),
          );
        return response([
          {
            uuid: this.d1PageTwoCollision.id,
            name: this.d1PageTwoCollision.name,
          },
        ]);
      }
      return response(
        this.d1 === null ? [] : [{ uuid: this.d1.id, name: this.d1.name }],
      );
    }
    if (url.pathname.includes("/d1/database/")) {
      if (url.pathname.endsWith("/query") && method === "POST") {
        const body = parseBody(init);
        const sql = stringValue(body, "sql");
        const params = Array.isArray(body["params"]) ? body["params"] : [];
        if (
          this.failCanaryBindingDeleteOnce &&
          sql.includes("DELETE FROM mc_access_bindings")
        ) {
          this.failCanaryBindingDeleteOnce = false;
          throw new Error("synthetic interrupted canary binding cleanup");
        }
        if (
          this.failAccessCleanupOnce &&
          sql.includes("DELETE FROM mc_access_bindings")
        ) {
          this.failAccessCleanupOnce = false;
          throw new Error("synthetic cleanup interruption");
        }
        if (sql.includes("INSERT INTO mc_spaces")) this.crashAccess("space");
        if (sql.includes("INSERT INTO mc_access_bindings")) {
          if (typeof params[0] === "string") this.credentialKeys.add(params[0]);
          this.crashAccess("binding");
        }
        if (sql.includes("DELETE FROM mc_access_bindings")) {
          if (typeof params[0] === "string")
            this.credentialKeys.delete(params[0]);
        }
        if (sql.includes("SELECT credential_key")) {
          const key = typeof params[0] === "string" ? params[0] : "";
          return response([
            {
              results: !this.credentialKeys.has(key)
                ? []
                : [
                    {
                      credential_key: key,
                      credential_kind: "service-token",
                      space_id: params[1],
                      role: params[2],
                    },
                  ],
            },
          ]);
        }
        return response([{ success: true }]);
      }
      if (method === "DELETE") {
        this.d1 = null;
        return response(null);
      }
      return response(
        this.d1 === null ? null : { uuid: this.d1.id, name: this.d1.name },
      );
    }
    if (url.pathname.endsWith("/r2/buckets")) {
      if (method === "POST") {
        this.r2CreateCount += 1;
        const body = parseBody(init);
        this.r2 = {
          name: stringValue(body, "name"),
          creation_date: "2026-07-12T00:00:00.000Z",
        };
        return response(this.r2);
      }
      return response({ buckets: this.r2 === null ? [] : [this.r2] });
    }
    if (
      /\/r2\/buckets\/[^/]+\/objects$/.test(url.pathname) &&
      method === "GET"
    ) {
      return response(
        [...this.r2Objects]
          .slice(0, Number(url.searchParams.get("per_page") ?? 0))
          .map((key) => ({ key })),
      );
    }
    if (url.pathname.includes("/objects/") && method === "DELETE") {
      const key = decodeObjectKey(
        url.pathname.slice(url.pathname.lastIndexOf("/objects/") + 9),
      );
      if (this.failR2ObjectDeleteOnce === key) {
        this.failR2ObjectDeleteOnce = null;
        return responseFailure(503);
      }
      this.r2Objects.delete(key);
      return response({ key });
    }
    if (/\/r2\/buckets\/[^/]+$/.test(url.pathname)) {
      if (method === "DELETE") this.r2 = null;
      return response(this.r2);
    }
    if (url.pathname.endsWith("/vectorize/v2/indexes")) {
      if (method === "POST") {
        this.vectorCreateCount += 1;
        if (this.vectorNameReservedCreates > 0) {
          this.vectorNameReservedCreates -= 1;
          this.vectorDeletingTombstoneReads +=
            this.vectorTombstoneReadsAfterCreateFailure;
          this.vectorTombstoneReadsAfterCreateFailure = 0;
          if (this.vectorForeignOnCreateConflict !== null) {
            this.vector = this.vectorForeignOnCreateConflict;
            this.vectorForeignOnCreateConflict = null;
          }
          return responseFailure(400, [409]);
        }
        const body = parseBody(init);
        this.vector = {
          name: stringValue(body, "name"),
          description: stringValue(body, "description"),
        };
        // Cloudflare permits immediate name reuse once GET reports the
        // deleted 410/3005 state. A successful create replaces that state.
        this.vectorDeletePending = false;
        this.vectorDeleteVisibleReads = 0;
        this.vectorDeleteSnapshot = null;
        this.vectorDeletingTombstoneReads = 0;
        return response(this.vector);
      }
      return response(this.vector === null ? [] : [this.vector]);
    }
    if (url.pathname.endsWith("/metadata_index/list")) {
      if (this.vectorMetadataTombstoneReads > 0) {
        this.vectorMetadataTombstoneReads -= 1;
        this.vectorMetadataTombstoneReadCount += 1;
        return responseFailure(410, [40027]);
      }
      for (const [propertyName, pending] of this.pendingVectorMetadata) {
        if (pending.remainingLists <= 1) {
          this.vectorMetadata.set(propertyName, pending.indexType);
          this.pendingVectorMetadata.delete(propertyName);
        } else {
          this.pendingVectorMetadata.set(propertyName, {
            ...pending,
            remainingLists: pending.remainingLists - 1,
          });
        }
      }
      return response(
        [...this.vectorMetadata].map(([propertyName, indexType]) => ({
          propertyName,
          // Cloudflare accepts lowercase create values but returns title-case
          // enum values from the live list endpoint.
          indexType: indexType === "string" ? "String" : "Number",
        })),
      );
    }
    if (url.pathname.endsWith("/metadata_index/create")) {
      const body = parseBody(init);
      const propertyName = stringValue(body, "propertyName");
      const indexType = stringValue(body, "indexType");
      if (!this.metadataNeverReady) {
        const normalized =
          this.metadataMismatch && propertyName === "mc_model"
            ? "number"
            : indexType === "number"
              ? "number"
              : "string";
        if (this.metadataVisibilityLagLists > 0)
          this.pendingVectorMetadata.set(propertyName, {
            indexType: normalized,
            remainingLists: this.metadataVisibilityLagLists,
          });
        else this.vectorMetadata.set(propertyName, normalized);
      }
      if (this.crashMetadataCreateOnce) {
        this.crashMetadataCreateOnce = false;
        throw new Error("synthetic interrupted metadata create");
      }
      return response({ mutationId: `metadata-${propertyName}` });
    }
    if (url.pathname.includes("/vectorize/v2/indexes/")) {
      if (method === "DELETE") {
        this.vectorDeleteSnapshot = this.vector;
        this.vectorDeletePending = true;
        this.vector = null;
        this.vectorMetadata.clear();
        return response(null);
      }
      if (this.vectorDeletePending) {
        this.vectorDeletePollCount += 1;
        if (
          this.vectorDeleteSnapshot !== null &&
          this.vectorDeleteVisibleReads > 0
        ) {
          this.vectorDeleteVisibleReads -= 1;
          return response(this.vectorDeleteSnapshot);
        }
        if (this.vectorDeletingTombstoneReads > 0) {
          this.vectorDeletingTombstoneReads -= 1;
          this.vectorDeletingTombstoneReadCount += 1;
          return responseFailure(410, [3005]);
        }
        this.vectorDeletePending = false;
        this.vectorDeleteSnapshot = null;
        return responseFailure(404, [3000]);
      }
      if (this.vector === null && this.vectorDeletingTombstoneReads > 0) {
        this.vectorDeletingTombstoneReads -= 1;
        this.vectorDeletingTombstoneReadCount += 1;
        return responseFailure(410, [3005]);
      }
      return this.vector === null
        ? responseFailure(404, [3000])
        : response(this.vector);
    }
    if (url.pathname.endsWith("/access/apps")) {
      if (method === "POST") {
        const body = parseBody(init);
        this.app = {
          id: "app-id",
          name: stringValue(body, "name"),
          aud: "access-audience",
          domain: stringValue(body, "domain"),
          tags: Array.isArray(body["tags"])
            ? body["tags"].filter(
                (value): value is string => typeof value === "string",
              )
            : [],
        };
        return response(this.app);
      }
      return response(this.app === null ? [] : [this.app]);
    }
    if (/\/access\/apps\/[^/]+\/policies$/.test(url.pathname)) {
      if (method === "GET") return response([...this.policies.values()]);
      const body = parseBody(init);
      const include = Array.isArray(body["include"]) ? body["include"] : [];
      const first = include[0];
      const serviceToken =
        typeof first === "object" && first !== null
          ? (first as Record<string, unknown>)["service_token"]
          : null;
      const tokenId =
        typeof serviceToken === "object" && serviceToken !== null
          ? (serviceToken as Record<string, unknown>)["token_id"]
          : null;
      if (typeof tokenId !== "string") throw new Error("test policy invalid");
      const policy = {
        id: `policy-${++this.policySequence}`,
        name: stringValue(body, "name"),
        tokenId,
        include: [{ service_token: { token_id: tokenId } }],
      };
      this.policies.set(policy.id, policy);
      this.crashAccess("policy");
      return response(policy);
    }
    if (/\/access\/apps\/[^/]+\/policies\/[^/]+$/.test(url.pathname)) {
      const id = url.pathname.split("/").at(-1) ?? "";
      if (method === "DELETE") {
        if (
          this.failCanaryPolicyDeleteOnce &&
          this.policies.get(id)?.name.includes("isolation-canary") === true
        ) {
          this.failCanaryPolicyDeleteOnce = false;
          throw new Error("synthetic interrupted canary policy cleanup");
        }
        if (this.failAccessCleanupOnce) {
          this.failAccessCleanupOnce = false;
          throw new Error("synthetic cleanup interruption");
        }
        this.policies.delete(id);
        return response(null);
      }
      const policy = this.policies.get(id);
      return policy === undefined ? responseFailure(404) : response(policy);
    }
    if (/\/access\/apps\/[^/]+$/.test(url.pathname)) {
      if (method === "DELETE") {
        this.app = null;
        return response(null);
      }
      return response(this.app);
    }
    if (url.pathname.endsWith("/access/service_tokens")) {
      if (method === "POST") {
        const body = parseBody(init);
        const token = {
          id: `token-${++this.tokenSequence}`,
          name: stringValue(body, "name"),
        };
        this.tokens.set(token.id, token);
        this.crashAccess("service-token");
        return response({
          ...token,
          client_id: `access-client-${token.id}`,
          client_secret: `access-secret-${token.id}`,
        });
      }
      return response([...this.tokens.values()]);
    }
    if (/\/access\/service_tokens\/[^/]+$/.test(url.pathname)) {
      const id = url.pathname.split("/").at(-1) ?? "";
      if (method === "DELETE") {
        if (
          this.failAccessCleanupOnce &&
          this.tokens.get(id)?.name.includes("isolation-canary") !== true
        ) {
          this.failAccessCleanupOnce = false;
          throw new Error("synthetic cleanup interruption");
        }
        if (
          this.failCanaryDeleteOnce &&
          this.tokens.get(id)?.name.includes("isolation-canary") === true
        ) {
          this.failCanaryDeleteOnce = false;
          throw new Error("synthetic interrupted canary cleanup");
        }
        this.tokens.delete(id);
        return response(null);
      }
      const token = this.tokens.get(id);
      return token === undefined ? responseFailure(404) : response(token);
    }
    return response([]);
  };
}

describe("user-facing cloud workflow", () => {
  it("plans, applies, resumes, repairs, verifies, rolls back, and uninstalls without secret traces", async () => {
    const setup = await fixture();
    const plan = await setup.run("plan");
    expect(plan.exitCode).toBe(0);
    expect(plan.stdout).not.toContain(setup.canary);
    for (const command of ["apply", "resume", "repair", "verify"] as const) {
      const result = await setup.run(command, "--yes");
      expect(result, `${command}: ${result.stdout}`).toMatchObject({
        exitCode: 0,
      });
      expect(result.stdout).not.toContain(setup.canary);
    }
    expect(setup.deployment.applied.map(({ kind }) => kind)).toEqual([
      "durable-object",
      "worker",
    ]);
    expect(setup.cloud.bodies.join("\n")).toContain("service-token");
    expect(setup.cloud.bodies.join("\n")).not.toContain("access-client-id");
    const journalText = await readFile(
      join(setup.directory, "state", "install-test.json"),
      "utf8",
    );
    expect(journalText).not.toContain(setup.canary);
    expect(JSON.stringify(setup.runner.requests)).not.toContain(setup.canary);
    expect(setup.isolation.single).toBeGreaterThan(0);
    expect(
      [...setup.persistent.values.keys()].some((key) =>
        key.includes("isolation-canary"),
      ),
    ).toBe(false);

    const resumed = await setup.run("rollback", "--yes");
    expect(resumed, resumed.stdout).toMatchObject({ exitCode: 0 });
    await expect(setup.run("uninstall", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(setup.cloud.d1).toBeNull();
    expect(setup.cloud.r2).toBeNull();
    expect(setup.cloud.vector).toBeNull();
    expect(setup.cloud.app).toBeNull();
    expect(setup.cloud.tokens.size).toBe(0);
  }, 10_000);

  it("owns the semantic session spool and maintenance scheduler lifecycle without connectors", async () => {
    const setup = await fixture();
    const events: string[] = [];
    const deployment: CloudDeploymentPort = {
      probe: () => setup.deployment.probe(),
      apply: (request) => setup.deployment.apply(request),
      verify: () => setup.deployment.verify(),
      inspectOwnership: () => setup.deployment.inspectOwnership(),
      async rollback(request) {
        events.push("cloud-rollback");
        await setup.deployment.rollback(request);
      },
    };
    const durable = {
      async install() {
        events.push("durable-install");
        return this.launch();
      },
      async repair() {
        events.push("durable-repair");
        return this.launch();
      },
      async verify() {
        events.push("durable-verify");
        return true;
      },
      async uninstall() {
        events.push("durable-uninstall");
      },
      launch() {
        return {
          command: "/usr/bin/node",
          argsPrefix: ["/opt/memory-cortex/bin.js"] as const,
        };
      },
    };
    const sessionSpool = () => ({
      async install() {
        events.push("spool-install");
      },
      async repair() {
        events.push("spool-repair");
      },
      async verify() {
        events.push("spool-verify");
        return true;
      },
      async uninstall() {
        events.push("spool-uninstall");
      },
    });
    const connectorScheduler = () => ({
      async install() {
        events.push("scheduler-install");
      },
      async repair() {
        events.push("scheduler-repair");
      },
      async verify() {
        events.push("scheduler-verify");
        return true;
      },
      async uninstall() {
        events.push("scheduler-uninstall");
      },
    });
    const dependencies = () => ({
      ...setup.dependencies(),
      deployment,
      durableRuntime: () => durable,
      sessionSpool,
      connectorScheduler,
      connectorCleanup: {
        async cleanup() {
          events.push("connector-cleanup");
        },
      },
    });

    await expect(
      executeCloudCommand(
        ["apply", "--config", setup.configPath, "--yes"],
        dependencies(),
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(events).toEqual([
      "durable-install",
      "spool-install",
      "scheduler-install",
    ]);

    events.length = 0;
    await expect(
      executeCloudCommand(
        ["repair", "--config", setup.configPath, "--yes"],
        dependencies(),
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(events).toEqual([
      "durable-repair",
      "spool-repair",
      "scheduler-repair",
    ]);

    events.length = 0;
    await expect(
      executeCloudCommand(
        ["update", "--config", setup.configPath, "--yes"],
        dependencies(),
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(events).toEqual([
      "durable-repair",
      "spool-repair",
      "scheduler-repair",
    ]);

    events.length = 0;
    await expect(
      executeCloudCommand(
        ["verify", "--config", setup.configPath, "--yes"],
        dependencies(),
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(events).toEqual([
      "durable-verify",
      "spool-verify",
      "scheduler-verify",
    ]);

    events.length = 0;
    await expect(
      executeCloudCommand(
        ["uninstall", "--config", setup.configPath, "--yes"],
        dependencies(),
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    const scheduler = events.indexOf("scheduler-uninstall");
    const cloud = events.indexOf("cloud-rollback");
    const connectorCleanup = events.indexOf("connector-cleanup");
    const spool = events.indexOf("spool-uninstall");
    const durableCleanup = events.indexOf("durable-uninstall");
    expect(scheduler).toBeGreaterThanOrEqual(0);
    expect(cloud).toBeGreaterThan(scheduler);
    expect(connectorCleanup).toBeGreaterThan(cloud);
    expect(spool).toBeGreaterThan(connectorCleanup);
    expect(durableCleanup).toBeGreaterThan(spool);
  });

  it("never creates a session spool or scheduler for exact-only without connectors", async () => {
    const setup = await fixture({ profile: "exact-only" });
    let spoolCalls = 0;
    let schedulerCalls = 0;
    const dependencies = () => ({
      ...setup.dependencies(),
      sessionSpool: () => {
        spoolCalls += 1;
        throw new Error("exact-only must not create a spool");
      },
      connectorScheduler: () => {
        schedulerCalls += 1;
        throw new Error("exact-only must not create a scheduler");
      },
    });
    for (const command of ["apply", "repair", "verify"] as const) {
      const result = await executeCloudCommand(
        [command, "--config", setup.configPath, "--yes"],
        dependencies(),
      );
      expect(result, `${command}: ${result.stdout}`).toMatchObject({
        exitCode: 0,
      });
      if (command === "apply") {
        expect(result.stdout).toContain(
          '"name":"memory-cortex-install-test-space-1"',
        );
        expect(result.stdout).not.toContain('"name":"memory-cortex-space-1"');
      }
    }
    await expect(
      executeCloudCommand(
        ["uninstall", "--config", setup.configPath, "--yes"],
        dependencies(),
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect({ spoolCalls, schedulerCalls }).toEqual({
      spoolCalls: 0,
      schedulerCalls: 0,
    });
  });

  it("keeps semantic spool and scheduler state across a resumable cloud rollback", async () => {
    const setup = await fixture();
    let spoolUninstalls = 0;
    let schedulerUninstalls = 0;
    const dependencies = () => ({
      ...setup.dependencies(),
      sessionSpool: () => ({
        async install() {},
        async repair() {},
        async verify() {
          return true;
        },
        async uninstall() {
          spoolUninstalls += 1;
        },
      }),
      connectorScheduler: () => ({
        async install() {},
        async repair() {},
        async verify() {
          return true;
        },
        async uninstall() {
          schedulerUninstalls += 1;
        },
      }),
    });
    await expect(
      executeCloudCommand(
        ["apply", "--config", setup.configPath, "--yes"],
        dependencies(),
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    await expect(
      executeCloudCommand(
        ["rollback", "--config", setup.configPath, "--yes"],
        dependencies(),
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect({ spoolUninstalls, schedulerUninstalls }).toEqual({
      spoolUninstalls: 0,
      schedulerUninstalls: 0,
    });
    await expect(
      readFile(join(setup.directory, "install-test.runtime.json"), "utf8"),
    ).resolves.toContain('"installId": "install-test"');
    await expect(
      executeCloudCommand(
        ["resume", "--config", setup.configPath, "--yes"],
        dependencies(),
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  it("retries uninstall until absent provider credentials and local envelope state are removed", async () => {
    const setup = await fixture({ profile: "exact-only" });
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    const internalKey = "install.install-test.internal-envelope";
    await setup.persistent.put(
      internalKey,
      new TextEncoder().encode("synthetic-internal-envelope"),
    );
    setup.cloud.tokens.clear();
    setup.cloud.policies.clear();
    setup.cloud.credentialKeys.clear();
    setup.deployment.ownership = "absent";
    setup.persistent.crashDeleteKeyOnce =
      "install.install-test.space-1.interactive";

    const interrupted = await setup.run("uninstall", "--yes");
    expect(interrupted.stdout).toContain("rollback-failed");
    await expect(
      readFile(join(setup.directory, "install-test.config.json"), "utf8"),
    ).resolves.toContain('"installId": "install-test"');
    await expect(
      readFile(join(setup.directory, "install-test.runtime.json"), "utf8"),
    ).resolves.toContain('"installId": "install-test"');

    const completed = await setup.run("uninstall", "--yes");
    expect(completed, completed.stdout).toMatchObject({ exitCode: 0 });
    expect(setup.persistent.values.size).toBe(0);
  });

  it("fails semantic verification when either spool or maintenance health drifts", async () => {
    const setup = await fixture();
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    const spoolDrift = await executeCloudCommand(
      ["verify", "--config", setup.configPath, "--yes"],
      {
        ...setup.dependencies(),
        sessionSpool: () => ({
          async install() {},
          async repair() {},
          async verify() {
            return false;
          },
          async uninstall() {},
        }),
      },
    );
    expect(spoolDrift.stdout).toBe(
      '{"ok":false,"code":"client-config-invalid"}\n',
    );
    const schedulerDrift = await executeCloudCommand(
      ["verify", "--config", setup.configPath, "--yes"],
      {
        ...setup.dependencies(),
        connectorScheduler: () => ({
          async install() {},
          async repair() {},
          async verify() {
            return false;
          },
          async uninstall() {},
        }),
      },
    );
    expect(schedulerDrift.stdout).toBe(
      '{"ok":false,"code":"client-config-invalid"}\n',
    );
  });

  it("retains installed config and runtime when semantic spool cleanup fails", async () => {
    const setup = await fixture();
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    let failCleanup = true;
    const dependencies = () => ({
      ...setup.dependencies(),
      sessionSpool: () => ({
        async install() {},
        async repair() {},
        async verify() {
          return true;
        },
        async uninstall() {
          if (failCleanup) throw new Error("synthetic spool drift");
        },
      }),
    });
    const interrupted = await executeCloudCommand(
      ["uninstall", "--config", setup.configPath, "--yes"],
      dependencies(),
    );
    expect(interrupted.stdout).toBe('{"ok":false,"code":"operation-failed"}\n');
    await expect(
      readFile(join(setup.directory, "install-test.config.json"), "utf8"),
    ).resolves.toContain('"installId": "install-test"');
    await expect(
      readFile(join(setup.directory, "install-test.runtime.json"), "utf8"),
    ).resolves.toContain('"installId": "install-test"');

    failCleanup = false;
    await expect(
      executeCloudCommand(
        ["uninstall", "--config", setup.configPath, "--yes"],
        dependencies(),
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  it("preserves the rollback journal after a partial R2 drain and resumes the remaining objects", async () => {
    const setup = await fixture({ profile: "exact-only" });
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    setup.cloud.r2Objects.add("backup/one.json");
    setup.cloud.r2Objects.add("backup/two.json");
    setup.cloud.r2Objects.add("backup/three.json");
    setup.cloud.failR2ObjectDeleteOnce = "backup/two.json";

    const interrupted = await setup.run("rollback", "--yes");
    expect(interrupted).toMatchObject({ exitCode: 1 });
    expect(interrupted.stdout).toBe('{"ok":false,"code":"rollback-failed"}\n');
    expect(setup.cloud.r2).not.toBeNull();
    expect([...setup.cloud.r2Objects]).toEqual(["backup/two.json"]);
    const interruptedJournal = await readFile(
      join(setup.directory, "state", "install-test.json"),
      "utf8",
    );
    expect(interruptedJournal).toContain('"stepId":"r2"');

    const resumed = await setup.run("rollback", "--yes");
    expect(resumed, resumed.stdout).toMatchObject({ exitCode: 0 });
    expect(setup.cloud.r2Objects.size).toBe(0);
    expect(setup.cloud.r2).toBeNull();
  });

  it("provisions all required Vectorize metadata indexes once and verifies reruns", async () => {
    const setup = await fixture();
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(Object.fromEntries(setup.cloud.vectorMetadata)).toEqual({
      mc_model: "string",
      mc_generation: "number",
      authority: "string",
      source_kind: "string",
      entity_id: "string",
    });
    const creates = () =>
      setup.cloud.urls.filter((url) => url.endsWith("/metadata_index/create"))
        .length;
    expect(creates()).toBe(5);
    await expect(setup.run("verify", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    await expect(setup.run("resume", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(creates()).toBe(5);
  });

  it("submits all missing Vectorize metadata mutations before polling visibility", async () => {
    const setup = await fixture({
      vectorConvergence: fastVectorConvergence(),
    });
    setup.cloud.metadataVisibilityLagLists = 2;

    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });

    const operations = setup.cloud.urls
      .filter((url) => url.includes("/metadata_index/"))
      .map((url) => (url.endsWith("/create") ? "create" : "list"));
    expect(operations.slice(0, 6)).toEqual([
      "list",
      "create",
      "create",
      "create",
      "create",
      "create",
    ]);
    expect(setup.cloud.vectorMetadata.size).toBe(5);
  });

  it("accepts a Vectorize deleting tombstone as terminal rollback state", async () => {
    const setup = await fixture({
      vectorConvergence: fastVectorConvergence(),
    });
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    setup.cloud.vectorDeleteVisibleReads = 2;
    setup.cloud.vectorDeletingTombstoneReads = 2;

    const rolledBack = await setup.run("rollback", "--yes");

    expect(rolledBack, rolledBack.stdout).toMatchObject({ exitCode: 0 });
    expect(setup.cloud.vectorDeletePollCount).toBe(3);
    expect(setup.cloud.vectorDeletingTombstoneReadCount).toBe(1);
    expect(setup.cloud.vectorDeletePending).toBe(true);
    expect(setup.cloud.vector).toBeNull();
  });

  it("resumes rollback when the prior delete becomes a Vectorize tombstone", async () => {
    const setup = await fixture({
      vectorConvergence: fastVectorConvergence(),
    });
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    setup.cloud.vectorDeleteVisibleReads = 10;

    const interrupted = await setup.run("rollback", "--yes");
    expect(interrupted.stdout).toContain("rollback-failed");
    expect(setup.cloud.vectorDeleteVisibleReads).toBe(2);

    setup.cloud.vectorDeleteVisibleReads = 0;
    setup.cloud.vectorDeletingTombstoneReads = 10;

    const resumed = await setup.run("rollback", "--yes");
    expect(resumed, resumed.stdout).toMatchObject({ exitCode: 0 });
    expect(setup.cloud.vectorDeletingTombstoneReads).toBe(9);
    expect(setup.cloud.vectorDeletePending).toBe(true);
  });

  it("reuses a Vectorize name after one terminal 410/3005 tombstone read", async () => {
    const setup = await fixture({
      vectorConvergence: fastVectorConvergence(),
    });
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    setup.cloud.vectorDeletingTombstoneReads = 2;
    await expect(setup.run("rollback", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    setup.cloud.vectorMetadataTombstoneReads = 2;
    const operationsBeforeResume = setup.cloud.urls.length;

    const resumed = await setup.run("resume", "--yes");

    expect(resumed, resumed.stdout).toMatchObject({ exitCode: 0 });
    expect(setup.cloud.vectorDeletingTombstoneReadCount).toBe(2);
    expect(setup.cloud.vectorDeletePollCount).toBe(2);
    expect(setup.cloud.vectorCreateCount).toBe(2);
    expect(setup.cloud.vectorDeletePending).toBe(false);
    expect(setup.cloud.vectorDeletingTombstoneReads).toBe(0);
    expect(setup.cloud.vectorMetadataTombstoneReads).toBe(0);
    expect(setup.cloud.vectorMetadataTombstoneReadCount).toBe(2);
    const operations = vectorLifecycleOperations(
      setup.cloud,
      operationsBeforeResume,
    );
    const terminalRead = operations.indexOf("GET item");
    expect(terminalRead).toBeGreaterThanOrEqual(0);
    expect(operations.slice(terminalRead, terminalRead + 2)).toEqual([
      "GET item",
      "POST collection",
    ]);
  });

  it("treats a 410/3005 read after a failed create as terminal absence", async () => {
    const setup = await fixture({
      vectorConvergence: fastVectorConvergence(),
    });
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    await expect(setup.run("rollback", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    setup.cloud.vectorNameReservedCreates = 1;
    setup.cloud.vectorTombstoneReadsAfterCreateFailure = 1;
    const operationsBeforeResume = setup.cloud.urls.length;

    const resumed = await setup.run("resume", "--yes");

    expect(resumed, resumed.stdout).toMatchObject({ exitCode: 0 });
    expect(setup.cloud.vectorDeletingTombstoneReadCount).toBe(1);
    expect(setup.cloud.vectorCreateCount).toBe(3);
    expect(setup.cloud.vectorDeletingTombstoneReads).toBe(0);
    const operations = vectorLifecycleOperations(
      setup.cloud,
      operationsBeforeResume,
    );
    const preCreateRead = operations.indexOf("GET item");
    expect(preCreateRead).toBeGreaterThanOrEqual(0);
    expect(operations.slice(preCreateRead, preCreateRead + 4)).toEqual([
      "GET item",
      "POST collection",
      "GET item",
      "POST collection",
    ]);
    expect(setup.cloud.vector).toMatchObject({
      name: "memory-cortex-install-test-vectors",
      description: "memory-cortex:install-test",
    });
  });

  it("retries an absent Vectorize name while deletion still reserves it", async () => {
    const setup = await fixture({
      vectorConvergence: fastVectorConvergence(),
    });
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    await expect(setup.run("rollback", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    setup.cloud.vectorNameReservedCreates = 2;

    const resumed = await setup.run("resume", "--yes");

    expect(resumed, resumed.stdout).toMatchObject({ exitCode: 0 });
    expect(setup.cloud.d1CreateCount).toBe(2);
    expect(setup.cloud.r2CreateCount).toBe(2);
    expect(setup.cloud.vectorCreateCount).toBe(4);
    expect(setup.cloud.vector).toMatchObject({
      name: "memory-cortex-install-test-vectors",
      description: "memory-cortex:install-test",
    });
  });

  it("fails closed when a create conflict reveals a live same-name Vectorize index", async () => {
    const setup = await fixture({
      vectorConvergence: fastVectorConvergence(),
    });
    const foreign = {
      name: "memory-cortex-install-test-vectors",
      description: "foreign-owner",
    };
    setup.cloud.vectorNameReservedCreates = 1;
    setup.cloud.vectorForeignOnCreateConflict = foreign;

    const result = await setup.run("apply", "--yes");

    expect(result).toMatchObject({ exitCode: 1 });
    expect(result.stdout).toContain("resource-collision");
    expect(setup.cloud.vectorCreateCount).toBe(1);
    expect(setup.cloud.vector).toEqual(foreign);
  });

  it("retains completed prerequisites when Vectorize convergence exhausts and resumes", async () => {
    const setup = await fixture({
      vectorConvergence: fastVectorConvergence(2),
    });
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    await expect(setup.run("rollback", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    setup.cloud.vectorNameReservedCreates = 3;

    const interrupted = await setup.run("resume", "--yes");

    expect(interrupted).toMatchObject({ exitCode: 1 });
    expect(interrupted.stdout).toContain("provisioning-failed");
    expect(setup.cloud.d1CreateCount).toBe(2);
    expect(setup.cloud.r2CreateCount).toBe(2);
    const journal = JSON.parse(
      await readFile(
        join(setup.directory, "state", "install-test.json"),
        "utf8",
      ),
    ) as {
      readonly completedStepIds: readonly string[];
      readonly providerReceipts: readonly { readonly stepId: string }[];
    };
    expect(journal.completedStepIds).toEqual(["d1", "r2"]);
    expect(
      journal.providerReceipts.some(({ stepId }) => stepId === "vector"),
    ).toBe(false);

    const resumed = await setup.run("resume", "--yes");

    expect(resumed, resumed.stdout).toMatchObject({ exitCode: 0 });
    expect(setup.cloud.d1CreateCount).toBe(2);
    expect(setup.cloud.r2CreateCount).toBe(2);
    expect(setup.cloud.vectorCreateCount).toBe(5);
  });

  it("fails closed on Vectorize metadata type mismatch and async timeout", async () => {
    const mismatched = await fixture();
    mismatched.cloud.metadataMismatch = true;
    const mismatch = await mismatched.run("apply", "--yes");
    expect(mismatch).toMatchObject({ exitCode: 1 });
    expect(mismatch.stdout).toContain("provisioning-failed");

    const timedOut = await fixture({
      vectorConvergence: fastVectorConvergence(3),
    });
    timedOut.cloud.metadataNeverReady = true;
    const timeout = await timedOut.run("apply", "--yes");
    expect(timeout).toMatchObject({ exitCode: 1 });
    expect(timeout.stdout).toContain("provisioning-failed");
  }, 15_000);

  it("converges Vectorize metadata creation after a provider response race", async () => {
    const setup = await fixture();
    setup.cloud.crashMetadataCreateOnce = true;
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(setup.cloud.vectorMetadata.size).toBe(5);
    expect(setup.cloud.vector).not.toBeNull();
  });

  it("rejects a fresh resource collision", async () => {
    const collided = await fixture();
    collided.cloud.d1 = {
      id: "foreign-database",
      name: "memory-cortex-install-test-ledger",
    };
    const result = await collided.run("apply", "--yes");
    expect(result).toMatchObject({ exitCode: 1 });
    expect(result.stdout).toContain("resource-collision");
  });

  it("detects a same-name collision on page two", async () => {
    const setup = await fixture();
    setup.cloud.d1PageTwoCollision = {
      id: "foreign-page-two",
      name: "memory-cortex-install-test-ledger",
    };
    const result = await setup.run("apply", "--yes");
    expect(result.stdout).toContain("resource-collision");
    expect(setup.cloud.d1).toBeNull();
  });

  it("returns fixed cancellation and rejects credentials in argv", async () => {
    const setup = await fixture();
    const rejected = await executeCloudCommand(
      ["plan", "--config", setup.configPath, "--token", setup.canary],
      setup.dependencies(),
    );
    expect(rejected).toEqual({
      exitCode: 1,
      stdout: '{"ok":false,"code":"command-invalid"}\n',
      stderr: "",
    });
    expect(rejected.stdout).not.toContain(setup.canary);
    const cancelled = await executeCloudCommand(
      ["plan", "--config", setup.configPath],
      {
        ...setup.dependencies(false),
        secretInput: {
          async read() {
            throw cliError("input-cancelled");
          },
        },
      },
    );
    expect(cancelled.stdout).toBe('{"ok":false,"code":"input-cancelled"}\n');
  });

  it("creates unique role credentials for duplicate-named spaces and reruns without drift", async () => {
    const setup = await fixture({ spaceDisplayNames: ["Shared", "Shared"] });
    const applied = await setup.run("apply", "--yes");
    expect(applied, applied.stdout).toMatchObject({ exitCode: 0 });
    expect(accessSecretKeys(setup.persistent)).toEqual([
      "install.install-test.space-1.backup",
      "install.install-test.space-1.install-admin",
      "install.install-test.space-1.interactive",
      "install.install-test.space-1.session-miner",
      "install.install-test.space-2.backup",
      "install.install-test.space-2.install-admin",
      "install.install-test.space-2.interactive",
      "install.install-test.space-2.session-miner",
    ]);
    expect(
      new Set(
        [...setup.persistent.values]
          .filter(([key]) => !key.endsWith(".provisioning-receipt"))
          .map(([, value]) => new TextDecoder().decode(value)),
      ).size,
    ).toBe(8);
    expect(setup.cloud.tokens.size).toBe(8);
    await expect(setup.run("resume", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    await expect(setup.run("verify", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(setup.cloud.tokens.size).toBe(8);
    const retry = await setup.run("rollback", "--yes");
    expect(retry, retry.stdout).toMatchObject({ exitCode: 0 });
    expect(setup.cloud.tokens.size).toBe(0);
    expect(setup.cloud.policies.size).toBe(0);
    expect(setup.persistent.values.size).toBe(0);
    expect(setup.isolation.multi).toBeGreaterThan(0);
  });

  it("shapes exact-only resources without Vectorize, Workers AI, or miner credentials", async () => {
    const setup = await fixture({ profile: "exact-only" });
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(setup.cloud.vector).toBeNull();
    expect(setup.cloud.urls.some((url) => url.includes("/vectorize/"))).toBe(
      false,
    );
    expect(setup.cloud.urls.some((url) => url.includes("/ai/run/"))).toBe(
      false,
    );
    expect(accessSecretKeys(setup.persistent)).toEqual([
      "install.install-test.space-1.backup",
      "install.install-test.space-1.install-admin",
      "install.install-test.space-1.interactive",
    ]);
    const runtime = await readFile(
      join(setup.directory, "install-test.runtime.json"),
      "utf8",
    );
    expect(runtime).not.toContain("sessionMiner");
    expect(runtime).not.toContain("extractionModel");
  });

  it("fails OAuth cancellation closed, then resumes without duplicating cloud resources", async () => {
    const setup = await fixture({ connectors: ["gmail"] });
    const cancelled = await executeCloudCommand(
      ["apply", "--config", setup.configPath, "--yes"],
      {
        ...setup.dependencies(),
        connectorAuthorization: {
          async authorize() {
            return "cancelled" as const;
          },
        },
      },
    );
    expect(cancelled.stdout).toBe('{"ok":false,"code":"input-cancelled"}\n');
    const tokenCount = setup.cloud.tokens.size;
    const resumed = await executeCloudCommand(
      ["resume", "--config", setup.configPath, "--yes"],
      {
        ...setup.dependencies(),
        connectorAuthorization: {
          async authorize() {
            return "ready" as const;
          },
        },
      },
    );
    expect(resumed).toMatchObject({ exitCode: 0 });
    expect(setup.cloud.tokens.size).toBe(tokenCount);
    expect([...setup.persistent.values.keys()]).toContain(
      "install.install-test.space-1.ingest",
    );
  });

  it("runs authorization and initial sync before scheduler activation and reports fixed health", async () => {
    const setup = await fixture({ connectors: ["gmail"] });
    const events: string[] = [];
    const result = await executeCloudCommand(
      ["apply", "--config", setup.configPath, "--yes"],
      {
        ...setup.dependencies(),
        connectorAuthorization: {
          async authorize() {
            events.push("authorize");
            return "ready" as const;
          },
        },
        connectorSync: {
          async sync(config) {
            events.push("initial-sync");
            return config.connectorConfigs.map(({ connectorInstanceId }) => ({
              connectorInstanceId,
              status: "ready" as const,
              code: "connector-ready" as const,
            }));
          },
        },
        connectorScheduler: () => ({
          async install() {
            events.push("scheduler");
          },
          async verify() {
            return true;
          },
          async repair() {
            events.push("scheduler");
          },
          async uninstall() {},
        }),
      },
    );
    expect(result.exitCode).toBe(0);
    expect(events).toEqual(["authorize", "initial-sync", "scheduler"]);
    expect(result.stdout).toContain('"status":"ready"');
    expect(result.stdout).toContain('"code":"connector-ready"');
  });

  it("fails closed with a fixed reauthorization diagnostic before scheduling", async () => {
    const setup = await fixture({ connectors: ["gmail"] });
    let scheduled = false;
    const result = await executeCloudCommand(
      ["apply", "--config", setup.configPath, "--yes"],
      {
        ...setup.dependencies(),
        connectorAuthorization: {
          async authorize() {
            return "ready" as const;
          },
        },
        connectorSync: {
          async sync(config) {
            return config.connectorConfigs.map(({ connectorInstanceId }) => ({
              connectorInstanceId,
              status: "reauth-required" as const,
              code: "connector-reauth-required" as const,
            }));
          },
        },
        connectorScheduler: () => ({
          async install() {
            scheduled = true;
          },
          async verify() {
            return true;
          },
          async repair() {
            scheduled = true;
          },
          async uninstall() {},
        }),
      },
    );
    expect(result.stdout).toBe(
      '{"ok":false,"code":"connector-reauth-required"}\n',
    );
    expect(scheduled).toBe(false);
  });

  it("runs update through confirmed provisioning and resumably repairs durable runtime and connector scheduling", async () => {
    const setup = await fixture({ connectors: ["gmail"] });
    let durableRepairs = 0;
    let schedulerRepairs = 0;
    const durable = {
      async install() {
        return this.launch();
      },
      async repair() {
        durableRepairs += 1;
        return this.launch();
      },
      async verify() {
        return true;
      },
      async uninstall() {},
      launch() {
        return {
          command: "/usr/bin/node",
          argsPrefix: ["/opt/memory-cortex/bin.js"] as const,
        };
      },
    };
    const dependencies = () => ({
      ...setup.dependencies(),
      durableRuntime: () => durable,
      connectorAuthorization: {
        async authorize() {
          return "ready" as const;
        },
      },
      connectorScheduler: () => ({
        async install() {},
        async verify() {
          return true;
        },
        async repair() {
          schedulerRepairs += 1;
        },
        async uninstall() {},
      }),
    });
    const unconfirmed = await executeCloudCommand(
      ["update", "--config", setup.configPath],
      dependencies(),
    );
    expect(unconfirmed.stdout).toBe(
      '{"ok":false,"code":"confirmation-required"}\n',
    );

    const first = await executeCloudCommand(
      ["update", "--config", setup.configPath, "--yes"],
      dependencies(),
    );
    const tokenCount = setup.cloud.tokens.size;
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toContain('"command":"update"');
    const resumed = await executeCloudCommand(
      ["update", "--config", setup.configPath, "--yes"],
      dependencies(),
    );
    expect(resumed.exitCode).toBe(0);
    expect(setup.cloud.tokens.size).toBe(tokenCount);
    expect(durableRepairs).toBe(2);
    expect(schedulerRepairs).toBe(2);
  });

  it("runs backup smoke before isolation and both before durable registration", async () => {
    const setup = await fixture();
    const events: string[] = [];
    const result = await executeCloudCommand(
      ["apply", "--config", setup.configPath, "--yes"],
      {
        ...setup.dependencies(),
        isolationSmoke: {
          async verify() {
            events.push("isolation");
          },
          async verifySingleSpace() {},
        },
        installBackupSmoke: {
          async run(_config, runtime) {
            events.push("backup-smoke");
            return runtime.spaces.map(({ key }) => ({
              spaceKey: key,
              status: "created-and-scratch-verified" as const,
              connectorAuthState: "reauth-required" as const,
            }));
          },
        },
        durableRuntime: () => ({
          async install() {
            events.push("durable-runtime");
            return this.launch();
          },
          async repair() {
            return this.launch();
          },
          async verify() {
            return true;
          },
          async uninstall() {},
          launch() {
            return {
              command: "/usr/bin/node",
              argsPrefix: ["/opt/memory-cortex/bin.js"] as const,
            };
          },
        }),
      },
    );
    expect(result.exitCode).toBe(0);
    expect(events).toEqual(["backup-smoke", "isolation", "durable-runtime"]);
    expect(result.stdout).toContain('"status":"created-and-scratch-verified"');
    expect(result.stdout).toContain('"connectorAuthState":"reauth-required"');
  });

  it("uses the remote backup create and scratch drill for every installed space by default", async () => {
    const setup = await fixture({ spaceDisplayNames: ["One", "Two"] });
    const { installBackupSmoke: _fixtureSmoke, ...dependencies } =
      setup.dependencies();
    const actions: string[] = [];
    const result = await executeCloudCommand(
      ["apply", "--config", setup.configPath, "--yes"],
      {
        ...dependencies,
        fetch: async (input, init) => {
          const url = new URL(
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input
                : input.url,
          );
          if (url.pathname === "/backups/v1/execute") {
            const body = JSON.parse(String(init?.body)) as { action: string };
            actions.push(body.action);
            return Response.json({
              format: "memory-cortex/backup-result",
              version: 1,
              action: body.action,
              backupId: `backup:${actions.length}`,
              ...(body.action === "create"
                ? {
                    manifestObjectKey: `backups/${actions.length}/manifest.json`,
                  }
                : { connectorAuthState: "reauth-required" }),
              records: 1,
              storedBytes: 128,
              chainHead: `sha256:${"a".repeat(64)}`,
            });
          }
          return setup.cloud.fetch(input, init);
        },
      },
    );
    expect(result.exitCode).toBe(0);
    expect(actions).toEqual([
      "create",
      "verify-latest",
      "create",
      "verify-latest",
    ]);
  });

  it("stops before durable and client registration when install backup smoke fails", async () => {
    const setup = await fixture();
    let durableInstalled = false;
    const result = await executeCloudCommand(
      ["apply", "--config", setup.configPath, "--yes"],
      {
        ...setup.dependencies(),
        installBackupSmoke: {
          async run() {
            throw new Error("private backup provider detail");
          },
        },
        durableRuntime: () => ({
          async install() {
            durableInstalled = true;
            return this.launch();
          },
          async repair() {
            return this.launch();
          },
          async verify() {
            return true;
          },
          async uninstall() {},
          launch() {
            return {
              command: "/usr/bin/node",
              argsPrefix: ["/opt/memory-cortex/bin.js"] as const,
            };
          },
        }),
      },
    );
    expect(result.stdout).toBe('{"ok":false,"code":"verification-failed"}\n');
    expect(durableInstalled).toBe(false);
    await expect(
      readFile(join(setup.directory, "install-test.clients.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resumes deterministic cleanup after an interrupted single-space canary revoke", async () => {
    const setup = await fixture();
    setup.cloud.failCanaryDeleteOnce = true;
    const interrupted = await setup.run("apply", "--yes");
    expect(interrupted.stdout).toContain("verification-failed");
    expect(
      [...setup.persistent.values.keys()].some((key) =>
        key.endsWith("isolation-canary.receipt"),
      ),
    ).toBe(true);
    await expect(setup.run("resume", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(
      [...setup.persistent.values.keys()].some((key) =>
        key.includes("isolation-canary"),
      ),
    ).toBe(false);
    expect(
      [...setup.cloud.tokens.values()].some(({ name }) =>
        name.includes("isolation-canary"),
      ),
    ).toBe(false);
  });

  it.each(["binding", "policy", "service-token", "local-key"] as const)(
    "uninstall finalizes an interrupted isolation canary %s cleanup",
    async (failure) => {
      const setup = await fixture();
      if (failure === "binding") setup.cloud.failCanaryBindingDeleteOnce = true;
      if (failure === "policy") setup.cloud.failCanaryPolicyDeleteOnce = true;
      if (failure === "service-token") setup.cloud.failCanaryDeleteOnce = true;
      if (failure === "local-key")
        setup.persistent.crashDeleteKeyOnce =
          "install.install-test.isolation-canary.interactive";

      const interrupted = await setup.run("apply", "--yes");
      expect(interrupted.stdout).toContain("verification-failed");
      expect(
        [...setup.persistent.values.keys()].some((key) =>
          key.endsWith("isolation-canary.receipt"),
        ),
      ).toBe(true);

      const completed = await setup.run("uninstall", "--yes");
      expect(completed, completed.stdout).toMatchObject({ exitCode: 0 });
      expect(
        [...setup.cloud.tokens.values()].some(({ name }) =>
          name.includes("isolation-canary"),
        ),
      ).toBe(false);
      expect(
        [...setup.cloud.policies.values()].some(({ name }) =>
          name.includes("isolation-canary"),
        ),
      ).toBe(false);
      expect(setup.cloud.credentialKeys.size).toBe(0);
      expect(
        [...setup.persistent.values.keys()].some((key) =>
          key.includes("isolation-canary"),
        ),
      ).toBe(false);
    },
  );

  it("journals Access ownership outside the secret store and rolls it back by exact id", async () => {
    const setup = await fixture({ profile: "exact-only" });
    setup.persistent.crashPutKeyOnce =
      "install.install-test.space-1.interactive";
    await expect(setup.run("apply", "--yes")).resolves.toMatchObject({
      exitCode: 1,
    });
    expect(
      [...setup.persistent.values.keys()].some((key) =>
        key.endsWith(".provisioning-receipt"),
      ),
    ).toBe(false);
    const state = JSON.parse(
      await readFile(
        join(setup.directory, "state", "install-test.json"),
        "utf8",
      ),
    ) as { providerReceipts: { stepId: string }[] };
    expect(
      state.providerReceipts.some(
        ({ stepId }) => stepId === "access-1-interactive",
      ),
    ).toBe(true);
    await expect(setup.run("rollback", "--yes")).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(setup.cloud.tokens.size).toBe(0);
    expect(setup.cloud.policies.size).toBe(0);
    expect(setup.cloud.credentialKeys.size).toBe(0);
    expect(setup.persistent.values.size).toBe(0);
  });

  it("never adopts or deletes a same-named service token without an ownership receipt", async () => {
    const setup = await fixture({ profile: "exact-only" });
    const foreign = {
      id: "foreign-token",
      name: "memory-cortex-install-test-mcp-s1-interactive",
    };
    setup.cloud.tokens.set(foreign.id, foreign);
    const result = await setup.run("apply", "--yes");
    expect(result.stdout).toContain("resource-collision");
    expect(setup.cloud.tokens.get(foreign.id)).toEqual(foreign);
    expect(setup.cloud.policies.size).toBe(0);
    expect(setup.cloud.credentialKeys.size).toBe(0);
    expect(setup.persistent.values.size).toBe(0);
  });

  it("never adopts or deletes a same-named Access policy without an ownership receipt", async () => {
    const setup = await fixture({ profile: "exact-only" });
    const foreign = {
      id: "foreign-policy",
      name: "memory-cortex-install-test-mcp-s1-interactive-policy",
      tokenId: "foreign-token",
      include: [{ service_token: { token_id: "foreign-token" } }],
    };
    setup.cloud.policies.set(foreign.id, foreign);
    const result = await setup.run("apply", "--yes");
    expect(result.stdout).toContain("resource-collision");
    expect(setup.cloud.policies.get(foreign.id)).toEqual(foreign);
    expect(setup.cloud.tokens.size).toBe(0);
    expect(setup.cloud.credentialKeys.size).toBe(0);
    expect(setup.persistent.values.size).toBe(0);
  });
});

async function fixture(
  options: {
    readonly profile?: "cloud-native" | "codex-hybrid" | "exact-only";
    readonly spaceDisplayNames?: readonly string[];
    readonly connectors?: readonly ("gmail" | "imap" | "microsoft-graph")[];
    readonly vectorConvergence?: CloudflareVectorConvergenceOptions | undefined;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "memory-cortex-workflow-"));
  roots.push(directory);
  await chmod(directory, 0o700);
  const configPath = join(directory, "config.json");
  await writeFile(configPath, JSON.stringify(config(options)), { mode: 0o600 });
  const cloud = new SyntheticCloudflare();
  const deployment = new SyntheticDeployment();
  const persistent = new MemoryCredentials();
  const runner = new NoopRunner();
  const isolation = new SyntheticIsolation(persistent);
  const canary = "cloudflare-token-canary-never-persist";
  const durableLaunch = Object.freeze({
    command: "/fixture/node",
    argsPrefix: Object.freeze(["/fixture/memory-cortex.js"] as const),
  });
  const dependencies = (withCredential = true) => {
    const vault = new InProcessCredentialVault();
    const credentialRef = withCredential
      ? vault.store("cloudflare", new TextEncoder().encode(canary))
      : undefined;
    return {
      stateDirectory: directory,
      vault,
      persistentCredentials: persistent,
      deployment,
      processRunner: runner,
      secretInput: {
        async read() {
          return new TextEncoder().encode(canary);
        },
      },
      fetch: cloud.fetch,
      isolationSmoke: isolation,
      cloudflareVectorConvergence: options.vectorConvergence,
      durableRuntime: () => ({
        async install() {
          return durableLaunch;
        },
        async repair() {
          return durableLaunch;
        },
        async verify() {
          return true;
        },
        async uninstall() {},
        launch() {
          return durableLaunch;
        },
      }),
      clientRegistrationHealth: {
        async verify() {
          return true;
        },
      },
      sessionSpool: () => ({
        async install() {},
        async repair() {},
        async verify() {
          return true;
        },
        async uninstall() {},
      }),
      connectorScheduler: () => ({
        async install() {},
        async repair() {},
        async verify() {
          return true;
        },
        async uninstall() {},
      }),
      connectorSync: {
        async sync(config: {
          readonly connectorConfigs: readonly {
            readonly connectorInstanceId: string;
          }[];
        }) {
          return config.connectorConfigs.map(({ connectorInstanceId }) => ({
            connectorInstanceId,
            status: "ready" as const,
            code: "connector-ready" as const,
          }));
        },
      },
      installBackupSmoke: {
        async run(_config: unknown, runtime: InstalledRuntimeConfig) {
          return runtime.spaces.map(({ key }) => ({
            spaceKey: key,
            status: "created-and-scratch-verified" as const,
            connectorAuthState: "reauth-required" as const,
          }));
        },
      },
      ...(credentialRef === undefined ? {} : { credentialRef }),
    };
  };
  return {
    directory,
    configPath,
    cloud,
    deployment,
    persistent,
    runner,
    isolation,
    canary,
    dependencies,
    async run(command: string, option?: string) {
      const args = [
        command,
        "--config",
        configPath,
        ...(option === undefined ? [] : [option]),
      ];
      return executeCloudCommand(args, dependencies());
    },
  };
}

function fastVectorConvergence(
  attemptLimit = 8,
): CloudflareVectorConvergenceOptions {
  let now = 1_000;
  return {
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
    timeoutMs: 10_000,
    initialDelayMs: 1,
    maximumDelayMs: 4,
    attemptLimit,
  };
}

function vectorLifecycleOperations(
  cloud: SyntheticCloudflare,
  offset: number,
): string[] {
  return cloud.urls.slice(offset).flatMap((url, index) => {
    const pathname = new URL(url).pathname;
    const method = cloud.methods[offset + index];
    if (pathname.endsWith("/vectorize/v2/indexes"))
      return [`${method} collection`];
    if (/\/vectorize\/v2\/indexes\/[^/]+$/.test(pathname))
      return [`${method} item`];
    return [];
  });
}

function config(
  options: {
    readonly profile?: "cloud-native" | "codex-hybrid" | "exact-only";
    readonly spaceDisplayNames?: readonly string[];
    readonly connectors?: readonly ("gmail" | "imap" | "microsoft-graph")[];
  } = {},
) {
  const profile = options.profile ?? "cloud-native";
  return {
    format: "memory-cortex/cli-config",
    version: 1,
    installId: "install-test",
    profile,
    spaceDisplayNames: options.spaceDisplayNames ?? ["Primary"],
    connectors: options.connectors ?? [],
    connectorConfigs: (options.connectors ?? []).map((kind, index) => {
      const base = {
        connectorInstanceId: `${kind}-${index + 1}`,
        kind,
        source: kind,
        spaceKey: "space-1",
      } as const;
      if (kind === "gmail")
        return {
          ...base,
          clientId: "public-client-id",
          userId: "me",
          labelId: "INBOX",
        };
      if (kind === "microsoft-graph")
        return {
          ...base,
          clientId: "public-client-id",
          mailbox: "me" as const,
          folderId: "inbox",
        };
      return {
        ...base,
        host: "imap.example.test",
        port: 993,
        account: "fixture-account",
        folders: ["INBOX"],
        authMode: "app-password" as const,
      };
    }),
    clients: ["generic-mcp"],
    cloud: {
      accountId: "a".repeat(32),
      accessDomain: "memory.example.com",
      accessIssuer: "https://team.cloudflareaccess.com/",
      endpoint: "https://memory.example.com/mcp",
      resourcePrefix: "memory-cortex",
      ...(profile === "exact-only"
        ? {}
        : {
            embeddingModel: "@cf/baai/bge-m3",
            extractionModel:
              profile === "cloud-native"
                ? "@cf/meta/llama-3.2-3b-instruct"
                : "gpt-5.4-mini",
            vectorDimensions: 1024,
          }),
    },
  };
}
function response(result: unknown): Response {
  return new Response(
    JSON.stringify({ success: true, errors: [], messages: [], result }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}
function responseFailure(
  status: number,
  providerCodes: readonly number[] = [],
): Response {
  return new Response(
    JSON.stringify({
      success: false,
      errors: providerCodes.map((code) => ({ code })),
      messages: [],
      result: null,
    }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}
function decodeObjectKey(path: string): string {
  return path
    .split("/")
    .map((segment) => decodeURIComponent(segment))
    .join("/");
}
function parseBody(init: RequestInit | undefined): Record<string, unknown> {
  if (typeof init?.body !== "string") return {};
  return JSON.parse(init.body) as Record<string, unknown>;
}
function stringValue(value: Record<string, unknown>, key: string): string {
  const item = value[key];
  if (typeof item !== "string") throw new Error("test body invalid");
  return item;
}

function accessSecretKeys(credentials: MemoryCredentials): string[] {
  return [...credentials.values.keys()]
    .filter((key) => !key.endsWith(".provisioning-receipt"))
    .sort();
}
