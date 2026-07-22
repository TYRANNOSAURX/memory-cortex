import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  type CliInstallConfig,
  type CloudDeploymentPort,
  type CloudDeploymentRequest,
  type InstalledRuntimeConfig,
  type PersistentCredentialPort,
} from "../src/index.js";

const roots: string[] = [];
const KEYS = Object.freeze({
  interactive: "install.operations-test.space-1.interactive",
  backup: "install.operations-test.space-1.backup",
  installAdmin: "install.operations-test.space-1.install-admin",
  ingest: "install.operations-test.space-1.ingest",
  sessionMiner: "install.operations-test.space-1.session-miner",
});
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

class Credentials implements PersistentCredentialPort {
  readonly values = new Map<string, Uint8Array>();
  readonly reads: string[] = [];
  async put(key: string, value: Uint8Array): Promise<void> {
    this.values.set(key, Uint8Array.from(value));
  }
  async get(key: string): Promise<Uint8Array> {
    this.reads.push(key);
    const value = this.values.get(key);
    if (value === undefined) throw cliError("credential-unavailable");
    return Uint8Array.from(value);
  }
  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}

class Runner implements ChildProcessRunner {
  async run(_request: ChildProcessRequest): Promise<ChildProcessResult> {
    return { exitCode: 0, stdout: new Uint8Array() };
  }
}

class Deployment implements CloudDeploymentPort {
  async probe(): Promise<boolean> {
    return true;
  }
  async apply(
    request: CloudDeploymentRequest,
  ): Promise<{ readonly providerResourceId: string }> {
    return { providerResourceId: `deployment-${request.kind}` };
  }
  async verify(): Promise<boolean> {
    return true;
  }
  async inspectOwnership() {
    return "owned" as const;
  }
  async rollback(): Promise<void> {}
}

describe("backup and restore CLI operations", () => {
  it("creates a backup with only the installed space backup credential and never asks for provisioning auth", async () => {
    const setup = await operationFixture();
    let secretInputCalls = 0;
    const requests: Request[] = [];
    const result = await executeCloudCommand(
      ["backup", "--config", setup.configPath, "--space", "space-1"],
      {
        ...setup.dependencies,
        secretInput: {
          async read() {
            secretInputCalls += 1;
            throw new Error("provisioning auth must not be requested");
          },
        },
        fetch: async (input, init) => {
          requests.push(new Request(input, init));
          return backupResponse("create");
        },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      command: "backup",
      status: "created",
      spaceKey: "space-1",
      backup: { backupId: "backup:fixture", records: 12 },
    });
    expect(secretInputCalls).toBe(0);
    expect(setup.credentials.reads).toEqual([KEYS.backup]);
    expect(requests[0]?.headers.get("CF-Access-Client-ID")).toBe(
      "fixture-client-id",
    );
    expect(result.stdout).not.toContain("fixture-client-secret-value");
  });

  it("reports restore as a verified scratch drill with explicit reauthorization and no active mutation", async () => {
    const setup = await operationFixture();
    const result = await executeCloudCommand(
      ["restore", "--config", setup.configPath, "--space", "space-1"],
      {
        ...setup.dependencies,
        fetch: async () => backupResponse("verify-latest"),
      },
    );
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      command: "restore",
      status: "scratch-drill-verified",
      spaceKey: "space-1",
      activeDataModified: false,
      connectorAuthState: "reauth-required",
      evidence: {
        backupId: "backup:fixture",
        records: 12,
        storedBytes: 4096,
        chainHead: `sha256:${"a".repeat(64)}`,
      },
    });
  });

  it("rejects wrong spaces and extra arguments, redirects, and missing backup credentials with fixed codes", async () => {
    const setup = await operationFixture();
    const wrongSpace = await executeCloudCommand(
      ["backup", "--config", setup.configPath, "--space", "space-2"],
      setup.dependencies,
    );
    expect(wrongSpace.stdout).toBe('{"ok":false,"code":"state-invalid"}\n');

    const extra = await executeCloudCommand(
      ["backup", "--config", setup.configPath, "--space", "space-1", "--yes"],
      setup.dependencies,
    );
    expect(extra.stdout).toBe('{"ok":false,"code":"command-invalid"}\n');

    const redirected = await executeCloudCommand(
      ["restore", "--config", setup.configPath, "--space", "space-1"],
      {
        ...setup.dependencies,
        fetch: async () => new Response(null, { status: 302 }),
      },
    );
    expect(redirected.stdout).toBe(
      '{"ok":false,"code":"verification-failed"}\n',
    );

    setup.credentials.values.delete(KEYS.backup);
    const missing = await executeCloudCommand(
      ["backup", "--config", setup.configPath, "--space", "space-1"],
      setup.dependencies,
    );
    expect(missing.stdout).toBe(
      '{"ok":false,"code":"credential-unavailable"}\n',
    );
  });
});

describe("composed doctor CLI", () => {
  it("projects fixed installed, provisioning, client, credential, runtime, and scratch-backup health", async () => {
    const setup = await operationFixture();
    await installAllRuntimeCredentials(setup.credentials, false);
    const dependencies = doctorDependencies(setup, false);
    const result = await executeCloudCommand(
      ["doctor", "--config", setup.configPath],
      dependencies,
    );
    const output = JSON.parse(result.stdout) as {
      report: {
        status: string;
        checks: readonly { id: string; code: string }[];
      };
      supportBundle: {
        format: string;
        doctor: { status: string; checks: { total: number } };
        flags: { semanticEnabled: boolean };
        counts: { configuredSpaces: number };
      };
    };
    expect(result.exitCode).toBe(0);
    expect(output.report.status).toBe("healthy");
    expect(
      Object.fromEntries(
        output.report.checks.map((item) => [item.id, item.code]),
      ),
    ).toEqual({
      "provisioning-prerequisites": "prerequisites-ready",
      "installed-runtime": "runtime-pinned",
      "installed-credentials": "credentials-ready",
      "durable-runtime": "durable-runtime-ready",
      "registered-clients": "clients-ready",
      "backup-evidence": "backup-scratch-verified",
    });
    expect(output.supportBundle).toMatchObject({
      format: "memory-cortex/support-bundle",
      doctor: { status: "healthy", checks: { total: 6 } },
      flags: { semanticEnabled: false },
      counts: { configuredSpaces: 1 },
    });
    expect(JSON.stringify(output.supportBundle)).not.toContain(
      "memory.example.test",
    );
  });

  it("includes fixed connector scheduler and reauthorization projections", async () => {
    const setup = await operationFixture(true);
    await installAllRuntimeCredentials(setup.credentials, true);
    const dependencies = doctorDependencies(setup, true);
    const result = await executeCloudCommand(
      ["doctor", "--config", setup.configPath],
      dependencies,
    );
    expect(result.stdout).toContain('"code":"scheduler-drift"');
    expect(result.stdout).toContain('"code":"connector-reauth-required"');
    expect(result.stdout).not.toContain("fixture-client-secret-value");
  });

  it("reports semantic spool and maintenance health without connectors", async () => {
    const setup = await operationFixture(false, "cloud-native");
    await installAllRuntimeCredentials(setup.credentials, false, true);
    const result = await executeCloudCommand(
      ["doctor", "--config", setup.configPath],
      doctorDependencies(setup, false),
    );
    const output = JSON.parse(result.stdout) as {
      report: {
        status: string;
        checks: readonly { id: string; code: string }[];
      };
      supportBundle: {
        doctor: { checks: { total: number } };
        flags: { schedulerEnabled: boolean; semanticEnabled: boolean };
      };
    };
    expect(output.report.status).toBe("healthy");
    expect(
      Object.fromEntries(
        output.report.checks.map((item) => [item.id, item.code]),
      ),
    ).toMatchObject({
      "session-spool": "session-spool-ready",
      "maintenance-scheduler": "scheduler-ready",
    });
    expect(output.supportBundle).toMatchObject({
      doctor: { checks: { total: 8 } },
      flags: { schedulerEnabled: true, semanticEnabled: true },
    });
  });

  it("discards raw provider exceptions and response data", async () => {
    const setup = await operationFixture();
    await installAllRuntimeCredentials(setup.credentials, false);
    const canary = "private-provider-diagnostic-canary";
    const dependencies = doctorDependencies(setup, false);
    const result = await executeCloudCommand(
      ["doctor", "--config", setup.configPath],
      {
        ...dependencies,
        fetch: async () => {
          throw new Error(canary);
        },
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('"code":"prerequisites-unavailable"');
    expect(result.stdout).not.toContain(canary);
    expect(result.stdout).not.toContain("memory.example.test");
  });
});

async function operationFixture(
  connectors = false,
  profile: Exclude<
    CliInstallConfig["profile"],
    "bring-your-own"
  > = "exact-only",
) {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-operations-"));
  roots.push(root);
  await chmod(root, 0o700);
  const configPath = join(root, "input.json");
  const config = cliConfig(connectors, profile);
  const runtime = runtimeConfig(connectors, profile);
  await writeFile(configPath, `${JSON.stringify(config)}\n`, { mode: 0o600 });
  await writeFile(
    join(root, `${config.installId}.runtime.json`),
    `${JSON.stringify(runtime)}\n`,
    { mode: 0o600 },
  );
  const credentials = new Credentials();
  await credentials.put(
    KEYS.backup,
    new TextEncoder().encode(
      JSON.stringify({
        clientId: "fixture-client-id",
        clientSecret: "fixture-client-secret-value",
      }),
    ),
  );
  const dependencies = {
    stateDirectory: root,
    vault: new InProcessCredentialVault(),
    persistentCredentials: credentials,
    processRunner: new Runner(),
    secretInput: {
      async read() {
        throw new Error("unexpected provisioning auth");
      },
    },
    fetch: async () => backupResponse("create"),
  };
  return { root, configPath, config, runtime, credentials, dependencies };
}

function doctorDependencies(
  setup: Awaited<ReturnType<typeof operationFixture>>,
  connectors: boolean,
) {
  const vault = new InProcessCredentialVault();
  const credentialRef = vault.store(
    "cloudflare",
    new TextEncoder().encode("synthetic-provisioning-token"),
  );
  return {
    ...setup.dependencies,
    vault,
    credentialRef,
    deployment: new Deployment(),
    isolationSmoke: {
      async verify() {},
      async verifySingleSpace() {},
    },
    fetch: async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input
            : input.url,
      );
      if (url.pathname === "/backups/v1/execute")
        return backupResponse("verify-latest");
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result: [],
      });
    },
    durableRuntime: () => ({
      async install() {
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
    clientRegistrationHealth: {
      async verify() {
        return true;
      },
    },
    ...(connectors || setup.config.profile !== "exact-only"
      ? {
          connectorScheduler: () => ({
            async install() {},
            async repair() {},
            async uninstall() {},
            async verify() {
              return !connectors;
            },
          }),
        }
      : {}),
    ...(setup.config.profile === "exact-only"
      ? {}
      : {
          sessionSpool: () => ({
            async install() {},
            async repair() {},
            async uninstall() {},
            async verify() {
              return true;
            },
          }),
        }),
    ...(connectors
      ? {
          connectorAuthHealth: {
            async inspect() {
              return "reauth-required" as const;
            },
          },
        }
      : {}),
  };
}

async function installAllRuntimeCredentials(
  credentials: Credentials,
  connectors: boolean,
  semantic = false,
): Promise<void> {
  for (const key of [
    KEYS.interactive,
    KEYS.installAdmin,
    ...(semantic ? [KEYS.sessionMiner] : []),
    ...(connectors ? [KEYS.ingest] : []),
  ])
    await credentials.put(
      key,
      new TextEncoder().encode(
        JSON.stringify({
          clientId: "runtime-client-id",
          clientSecret: "runtime-client-secret-value",
        }),
      ),
    );
}

function backupResponse(action: "create" | "verify-latest"): Response {
  return Response.json({
    format: "memory-cortex/backup-result",
    version: 1,
    action,
    backupId: "backup:fixture",
    ...(action === "create"
      ? { manifestObjectKey: "backups/fixture/manifest.json" }
      : { connectorAuthState: "reauth-required" }),
    records: 12,
    storedBytes: 4_096,
    chainHead: `sha256:${"a".repeat(64)}`,
  });
}

function cliConfig(
  connectors: boolean,
  profile: Exclude<CliInstallConfig["profile"], "bring-your-own">,
): CliInstallConfig {
  return {
    format: "memory-cortex/cli-config",
    version: 1,
    installId: "operations-test",
    profile,
    spaceDisplayNames: ["Primary"],
    connectors: connectors ? ["gmail"] : [],
    clients: ["generic-mcp"],
    connectorConfigs: connectors
      ? [
          {
            kind: "gmail",
            connectorInstanceId: "gmail-1",
            spaceKey: "space-1",
            source: "gmail",
            clientId: "public-client-id",
            userId: "me",
            labelId: "INBOX",
          },
        ]
      : [],
    cloud: {
      accountId: "a".repeat(32),
      accessDomain: "memory.example.test",
      accessIssuer: "https://team.cloudflareaccess.com/",
      endpoint: "https://memory.example.test/mcp",
      resourcePrefix: "memory-cortex",
      ...(profile === "exact-only"
        ? {}
        : {
            embeddingModel: "@cf/baai/bge-m3",
            extractionModel: "@cf/meta/llama-3.2-3b-instruct",
            vectorDimensions: 1024,
          }),
    },
  };
}

function runtimeConfig(
  connectors: boolean,
  profile: Exclude<CliInstallConfig["profile"], "bring-your-own">,
): InstalledRuntimeConfig {
  return {
    format: "memory-cortex/runtime-config",
    version: 2,
    accessDomain: "memory.example.test",
    installId: "operations-test",
    endpoint: "https://memory.example.test/mcp",
    profile,
    ...(profile === "exact-only"
      ? {}
      : { extractionModel: "@cf/meta/llama-3.2-3b-instruct" }),
    spaces: [
      {
        key: "space-1",
        displayName: "Primary",
        credentialKeys: {
          interactive: KEYS.interactive,
          ...(profile === "exact-only"
            ? {}
            : { sessionMiner: KEYS.sessionMiner }),
          backup: KEYS.backup,
          installAdmin: KEYS.installAdmin,
          ...(connectors ? { ingest: KEYS.ingest } : {}),
        },
      },
    ],
  };
}
