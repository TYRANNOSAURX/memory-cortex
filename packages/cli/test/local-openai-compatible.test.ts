import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { credentialUnavailable } from "@memory-cortex/adapters-os-credentials";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLoadablePath } from "sqlite-vec";

import {
  executeLocalCommand,
  type LocalDurableRuntimePort,
  type LocalSchedulerPort,
} from "../src/local-cli-runner.js";
import { localProviderAuthRef } from "../src/local-runtime-config.js";
import { composeConfiguredLocalRuntime } from "../src/local-runtime-node.js";
import type {
  ChildProcessRequest,
  ChildProcessResult,
  ChildProcessRunner,
  PersistentCredentialPort,
} from "../src/os-credentials.js";
import type { SecretInput } from "../src/secret-input.js";

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("local OpenAI-compatible profile", () => {
  it("provisions masked auth into the OS-vault seam and selects independent providers", async () => {
    const fixture = await createFixture([
      "embedding-provider-secret",
      "extraction-provider-secret",
    ]);
    const requests: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        requests.push({
          url,
          authorization: new Headers(init?.headers).get("authorization"),
        });
        if (url === "https://embed.example.test/v1/embeddings") {
          const body = JSON.parse(String(init?.body)) as {
            readonly input: readonly string[];
          };
          return jsonResponse({
            data: body.input.map((_text, index) => ({
              index,
              embedding: [1, 0, 0],
            })),
          });
        }
        if (url === "https://extract.example.test/openai/chat/completions") {
          return jsonResponse({
            choices: [{ message: { content: '{"facts":[]}' } }],
          });
        }
        throw new Error("unexpected provider URL");
      }),
    );

    const result = await fixture.execute([
      "init",
      "local",
      "--install-id",
      "byo-test",
      "--profile",
      "bring-your-own",
      "--embedding-url",
      "https://embed.example.test/v1/",
      "--embedding-model",
      "embed-model",
      "--embedding-dimensions",
      "3",
      "--extraction-url",
      "https://extract.example.test/openai/",
      "--extraction-model",
      "extract-model",
      "--client",
      "generic-mcp",
      "--yes",
    ]);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      profile: "openai-compatible",
      models: { embedding: "embed-model", extraction: "extract-model" },
    });
    expect(fixture.secretInput.prompts).toEqual([
      "[memory-cortex] embedding provider API key: ",
      "[memory-cortex] extraction provider API key: ",
    ]);
    expect(requests).toContainEqual({
      url: "https://embed.example.test/v1/embeddings",
      authorization: "Bearer embedding-provider-secret",
    });
    expect(requests).toContainEqual({
      url: "https://extract.example.test/openai/chat/completions",
      authorization: "Bearer extraction-provider-secret",
    });

    const serialized = await readFile(
      join(fixture.state, "byo-test.local.json"),
      "utf8",
    );
    for (const secret of [
      "embedding-provider-secret",
      "extraction-provider-secret",
    ]) {
      expect(serialized).not.toContain(secret);
      expect(result.stdout).not.toContain(secret);
      expect(result.stderr).not.toContain(secret);
    }
    expect(JSON.parse(serialized)).toMatchObject({
      embedding: {
        provider: "openai-compatible",
        baseUrl: "https://embed.example.test/v1/",
        authRef: localProviderAuthRef("byo-test", "embedding"),
      },
      extraction: {
        provider: "openai-compatible",
        baseUrl: "https://extract.example.test/openai/",
        authRef: localProviderAuthRef("byo-test", "extraction"),
      },
    });
    expect([...fixture.credentials.values.keys()].sort()).toEqual(
      [
        localProviderAuthRef("byo-test", "embedding"),
        localProviderAuthRef("byo-test", "extraction"),
      ].sort(),
    );
  }, 30_000);

  it("reports missing or malformed provider credentials instead of claiming a healthy install", async () => {
    const fixture = await createFixture([
      "provider-health-embedding-key",
      "provider-health-extraction-key",
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://embed.example.test/v1/embeddings") {
          const body = JSON.parse(String(init?.body)) as {
            readonly input: readonly string[];
          };
          return jsonResponse({
            data: body.input.map((_text, index) => ({
              index,
              embedding: [1, 0, 0],
            })),
          });
        }
        if (url === "https://extract.example.test/v1/chat/completions") {
          return jsonResponse({
            choices: [{ message: { content: '{"facts":[]}' } }],
          });
        }
        throw new Error("unexpected provider URL");
      }),
    );
    const command = [
      "init",
      "local",
      "--install-id",
      "provider-health",
      "--profile",
      "openai-compatible",
      "--embedding-url",
      "https://embed.example.test/v1/",
      "--embedding-model",
      "embed-model",
      "--embedding-dimensions",
      "3",
      "--extraction-url",
      "https://extract.example.test/v1/",
      "--extraction-model",
      "extract-model",
      "--client",
      "generic-mcp",
      "--yes",
    ] as const;
    const initialized = await fixture.execute(command);
    expect(initialized.exitCode, initialized.stdout).toBe(0);

    const embeddingRef = localProviderAuthRef("provider-health", "embedding");
    fixture.credentials.values.delete(embeddingRef);
    const missing = await fixture.execute([
      "doctor",
      "local",
      "--install-id",
      "provider-health",
    ]);
    expect(missing.exitCode, missing.stdout).toBe(0);
    expect(JSON.parse(missing.stdout)).toMatchObject({
      report: {
        status: "unavailable",
        checks: expect.arrayContaining([
          {
            id: "local-provider-auth",
            status: "unavailable",
            code: "provider-auth-unavailable",
          },
        ]),
      },
    });
    const failedVerify = await fixture.execute([
      "verify",
      "local",
      "--install-id",
      "provider-health",
    ]);
    expect(JSON.parse(failedVerify.stdout)).toMatchObject({
      ok: false,
      code: "verification-failed",
    });

    const failedReentry = await fixture.execute(command);
    expect(JSON.parse(failedReentry.stdout)).toMatchObject({
      ok: false,
      code: "credential-unavailable",
    });

    fixture.credentials.values.set(embeddingRef, new Uint8Array(8).fill(0x7f));
    const malformed = await fixture.execute([
      "doctor",
      "local",
      "--install-id",
      "provider-health",
    ]);
    expect(malformed.exitCode, malformed.stdout).toBe(0);
    expect(JSON.parse(malformed.stdout)).toMatchObject({
      report: {
        status: "unavailable",
        checks: expect.arrayContaining([
          {
            id: "local-provider-auth",
            status: "unavailable",
            code: "provider-auth-unavailable",
          },
        ]),
      },
    });
  }, 30_000);

  it("re-enters valid-shape provider credentials after a provider rejects them", async () => {
    const fixture = await createFixture([
      "wrong-but-well-formed-embedding-key",
      "initial-extraction-provider-key",
      "replacement-embedding-provider-key",
      "replacement-extraction-provider-key",
    ]);
    const authorizations: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const authorization = new Headers(init?.headers).get("authorization");
        if (authorization !== null) authorizations.push(authorization);
        if (url === "https://embed.example.test/v1/embeddings") {
          if (authorization === "Bearer wrong-but-well-formed-embedding-key")
            return jsonResponse({ error: "unauthorized" }, 401);
          const body = JSON.parse(String(init?.body)) as {
            readonly input: readonly string[];
          };
          return jsonResponse({
            data: body.input.map((_text, index) => ({
              index,
              embedding: [1, 0, 0],
            })),
          });
        }
        if (url === "https://extract.example.test/v1/chat/completions") {
          return jsonResponse({
            choices: [{ message: { content: '{"facts":[]}' } }],
          });
        }
        throw new Error("unexpected provider URL");
      }),
    );
    const first = await fixture.execute([
      "init",
      "local",
      "--install-id",
      "provider-rotation",
      "--profile",
      "openai-compatible",
      "--embedding-url",
      "https://embed.example.test/v1/",
      "--embedding-model",
      "embed-model",
      "--embedding-dimensions",
      "3",
      "--extraction-url",
      "https://extract.example.test/v1/",
      "--extraction-model",
      "extract-model",
      "--client",
      "generic-mcp",
      "--yes",
    ]);
    expect(first.exitCode).toBe(1);
    expect(JSON.parse(first.stdout)).toMatchObject({
      ok: false,
      code: "deployment-unavailable",
    });

    const requestsBeforeRepair = authorizations.length;
    const repaired = await fixture.execute([
      "init",
      "local",
      "--install-id",
      "provider-rotation",
      "--reenter-provider-auth",
      "--yes",
    ]);
    expect(repaired.exitCode, repaired.stdout).toBe(0);
    expect(JSON.parse(repaired.stdout)).toMatchObject({
      status: "repaired",
      providerCredentialsReentered: true,
      report: { status: "healthy" },
    });
    expect(fixture.secretInput.prompts).toHaveLength(4);
    expect(authorizations).toContain(
      "Bearer wrong-but-well-formed-embedding-key",
    );
    expect(authorizations.length).toBeGreaterThan(requestsBeforeRepair);
    expect(
      authorizations
        .slice(requestsBeforeRepair)
        .every(
          (authorization) =>
            authorization === "Bearer replacement-embedding-provider-key" ||
            authorization === "Bearer replacement-extraction-provider-key",
        ),
    ).toBe(true);
    const embeddingRef = localProviderAuthRef("provider-rotation", "embedding");
    const extractionRef = localProviderAuthRef(
      "provider-rotation",
      "extraction",
    );
    expect(
      new TextDecoder().decode(fixture.credentials.values.get(embeddingRef)!),
    ).toBe("replacement-embedding-provider-key");
    expect(
      new TextDecoder().decode(fixture.credentials.values.get(extractionRef)!),
    ).toBe("replacement-extraction-provider-key");
  }, 30_000);

  it("rejects remote HTTP before prompting or publishing config", async () => {
    const fixture = await createFixture(["unused-provider-secret"]);
    const result = await fixture.execute([
      "init",
      "local",
      "--install-id",
      "insecure-byo",
      "--profile",
      "openai-compatible",
      "--embedding-url",
      "http://models.example.test/v1/",
      "--embedding-model",
      "embed",
      "--extraction-url",
      "https://models.example.test/v1/",
      "--extraction-model",
      "extract",
      "--client",
      "generic-mcp",
      "--yes",
    ]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      code: "command-invalid",
    });
    expect(fixture.secretInput.prompts).toEqual([]);
    await expect(
      readFile(join(fixture.state, "insecure-byo.local.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("validates provider keys before persistence and replaces invalid stored values", async () => {
    const fixture = await createFixture([
      "invalid key with spaces",
      "replacement-embedding-key",
      "replacement-extraction-key",
      "rotated-embedding-key",
    ]);
    const requests: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        requests.push({
          url,
          authorization: new Headers(init?.headers).get("authorization"),
        });
        if (url === "https://embed.example.test/v1/embeddings") {
          const body = JSON.parse(String(init?.body)) as {
            readonly input: readonly string[];
          };
          return jsonResponse({
            data: body.input.map((_text, index) => ({
              index,
              embedding: [1, 0, 0],
            })),
          });
        }
        if (url === "https://extract.example.test/v1/chat/completions") {
          return jsonResponse({
            choices: [{ message: { content: '{"facts":[]}' } }],
          });
        }
        throw new Error("unexpected provider URL");
      }),
    );
    const command = [
      "init",
      "local",
      "--install-id",
      "validated-keys",
      "--profile",
      "openai-compatible",
      "--embedding-url",
      "https://embed.example.test/v1/",
      "--embedding-model",
      "embed-model",
      "--embedding-dimensions",
      "3",
      "--extraction-url",
      "https://extract.example.test/v1/",
      "--extraction-model",
      "extract-model",
      "--client",
      "generic-mcp",
      "--yes",
    ] as const;
    const rejected = await fixture.execute(command);
    expect(rejected.exitCode).toBe(1);
    expect(JSON.parse(rejected.stdout)).toMatchObject({
      ok: false,
      code: "input-invalid",
    });
    expect(fixture.credentials.values.size).toBe(0);
    const serializedAfterRejection = await readFile(
      join(fixture.state, "validated-keys.local.json"),
      "utf8",
    );
    expect(serializedAfterRejection).not.toContain("invalid key with spaces");
    expect(rejected.stdout).not.toContain("invalid key with spaces");
    expect(rejected.stderr).not.toContain("invalid key with spaces");

    const repaired = await fixture.execute(command);
    expect(repaired.exitCode, repaired.stdout).toBe(0);
    const embeddingRef = localProviderAuthRef("validated-keys", "embedding");
    const extractionRef = localProviderAuthRef("validated-keys", "extraction");
    expect(
      new TextDecoder().decode(fixture.credentials.values.get(embeddingRef)!),
    ).toBe("replacement-embedding-key");
    expect(
      new TextDecoder().decode(fixture.credentials.values.get(extractionRef)!),
    ).toBe("replacement-extraction-key");

    fixture.credentials.values.set(embeddingRef, new Uint8Array(8).fill(0x7f));
    requests.splice(0);
    const rotated = await fixture.execute(command);
    expect(rotated.exitCode, rotated.stdout).toBe(0);
    expect(
      new TextDecoder().decode(fixture.credentials.values.get(embeddingRef)!),
    ).toBe("rotated-embedding-key");
    expect(fixture.secretInput.prompts).toHaveLength(4);
    expect(
      requests
        .filter(({ url }) => url.includes("embed.example.test"))
        .every(
          ({ authorization }) =>
            authorization === "Bearer rotated-embedding-key",
        ),
    ).toBe(true);
  }, 30_000);

  it("resumes exact activation after a provider rejects the second freshly-entered key", async () => {
    const fixture = await createFixture([
      "old-embedding-provider-key",
      "old-extraction-provider-key",
      "first-new-embedding-provider-key",
      "wrong-extraction-provider-key",
      "retry-embedding-provider-key",
      "new-extraction-provider-key",
    ]);
    const requests: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        requests.push({
          url,
          authorization: new Headers(init?.headers).get("authorization"),
        });
        if (url === "https://embed.example.test/v1/embeddings") {
          const body = JSON.parse(String(init?.body)) as {
            readonly input: readonly string[];
          };
          return jsonResponse({
            data: body.input.map((_text, index) => ({
              index,
              embedding: [1, 0, 0],
            })),
          });
        }
        if (url === "https://extract.example.test/v1/chat/completions") {
          if (
            new Headers(init?.headers).get("authorization") ===
            "Bearer wrong-extraction-provider-key"
          ) {
            return jsonResponse({ error: "unauthorized" }, 401);
          }
          return jsonResponse({
            choices: [{ message: { content: '{"facts":[]}' } }],
          });
        }
        throw new Error("unexpected provider URL");
      }),
    );
    const initialized = await fixture.execute([
      "init",
      "local",
      "--install-id",
      "byo-restore",
      "--profile",
      "openai-compatible",
      "--embedding-url",
      "https://embed.example.test/v1/",
      "--embedding-model",
      "embed-model",
      "--embedding-dimensions",
      "3",
      "--extraction-url",
      "https://extract.example.test/v1/",
      "--extraction-model",
      "extract-model",
      "--client",
      "generic-mcp",
      "--yes",
    ]);
    expect(initialized.exitCode, initialized.stdout).toBe(0);
    const snapshot = join(fixture.state, "byo-restore-snapshot");
    expect(
      (
        await fixture.execute([
          "backup",
          "local",
          "--install-id",
          "byo-restore",
          "--to",
          snapshot,
        ])
      ).exitCode,
    ).toBe(0);

    const embeddingRef = localProviderAuthRef("byo-restore", "embedding");
    const extractionRef = localProviderAuthRef("byo-restore", "extraction");
    fixture.credentials.values.set(
      embeddingRef,
      new TextEncoder().encode("stale-embedding-provider-key"),
    );
    fixture.credentials.values.set(
      extractionRef,
      new TextEncoder().encode("stale-extraction-provider-key"),
    );
    const configPath = join(fixture.state, "byo-restore.local.json");
    await unlink(configPath);
    requests.splice(0);

    const target = join(fixture.state, "recovered-byo-data");
    const preview = await fixture.execute([
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      target,
      "--activate",
    ]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    const previewed = JSON.parse(preview.stdout) as {
      activation: {
        approveWith: string;
        providers: {
          embedding: Record<string, unknown>;
          extraction: Record<string, unknown>;
        };
      };
    };
    expect(previewed.activation.providers).toEqual({
      embedding: expect.objectContaining({
        baseUrl: "https://embed.example.test/v1/",
        model: "embed-model",
        credentialReentryRequired: true,
      }),
      extraction: expect.objectContaining({
        baseUrl: "https://extract.example.test/v1/",
        model: "extract-model",
        credentialReentryRequired: true,
      }),
    });
    expect(requests).toEqual([]);
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });

    const interrupted = await fixture.execute([
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      target,
      "--activate",
      "--approve",
      previewed.activation.approveWith,
      "--yes",
    ]);
    expect(interrupted.exitCode).toBe(1);
    expect(JSON.parse(interrupted.stdout)).toMatchObject({
      ok: false,
      code: "deployment-unavailable",
    });
    expect(interrupted.stdout).not.toContain("wrong-extraction-provider-key");
    expect(interrupted.stderr).not.toContain("wrong-extraction-provider-key");
    await expect(stat(target)).resolves.toBeDefined();
    await expect(stat(configPath)).resolves.toBeDefined();
    expect(
      new TextDecoder().decode(fixture.credentials.values.get(embeddingRef)!),
    ).toBe("first-new-embedding-provider-key");
    expect(
      new TextDecoder().decode(fixture.credentials.values.get(extractionRef)!),
    ).toBe("wrong-extraction-provider-key");
    const requestsBeforeRetry = requests.length;

    const activated = await fixture.execute([
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      target,
      "--activate",
      "--approve",
      previewed.activation.approveWith,
      "--yes",
    ]);
    expect(activated.exitCode, activated.stdout).toBe(0);
    expect(JSON.parse(activated.stdout)).toMatchObject({
      status: "activated",
      installId: "byo-restore",
      profile: "openai-compatible",
      activationResumed: true,
      activationState: "complete",
      providerCredentialsRestored: false,
    });
    expect(fixture.secretInput.prompts).toHaveLength(6);
    const retryRequests = requests.slice(requestsBeforeRetry);
    expect(retryRequests.length).toBeGreaterThan(0);
    expect(
      retryRequests
        .filter(({ url }) => url.includes("embed.example.test"))
        .every(
          ({ authorization }) =>
            authorization === "Bearer retry-embedding-provider-key",
        ),
    ).toBe(true);
    expect(
      retryRequests
        .filter(({ url }) => url.includes("extract.example.test"))
        .every(
          ({ authorization }) =>
            authorization === "Bearer new-extraction-provider-key",
        ),
    ).toBe(true);
    const completedReplay = await fixture.execute([
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      target,
      "--activate",
      "--approve",
      previewed.activation.approveWith,
      "--yes",
    ]);
    expect(completedReplay.exitCode, completedReplay.stdout).toBe(0);
    expect(JSON.parse(completedReplay.stdout)).toMatchObject({
      status: "activated",
      activationResumed: true,
      activationState: "complete",
    });
    expect(fixture.secretInput.prompts).toHaveLength(6);
    const serialized = await readFile(configPath, "utf8");
    for (const secret of [
      "old-embedding-provider-key",
      "old-extraction-provider-key",
      "first-new-embedding-provider-key",
      "retry-embedding-provider-key",
      "new-extraction-provider-key",
      "wrong-extraction-provider-key",
      "stale-embedding-provider-key",
      "stale-extraction-provider-key",
    ]) {
      expect(serialized).not.toContain(secret);
      expect(activated.stdout).not.toContain(secret);
      expect(activated.stderr).not.toContain(secret);
    }
  }, 30_000);
});

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function createFixture(secrets: readonly string[]): Promise<{
  readonly state: string;
  readonly credentials: MemoryCredentials;
  readonly secretInput: QueueSecretInput;
  execute(argv: readonly string[]): ReturnType<typeof executeLocalCommand>;
}> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-local-byo-"));
  roots.push(root);
  await chmod(root, 0o700);
  const home = join(root, "home");
  const state = join(home, ".memory-cortex");
  await mkdir(home, { mode: 0o700 });
  const credentials = new MemoryCredentials();
  const secretInput = new QueueSecretInput(secrets);
  const durable = new SemanticDurable(join(state, "runtime", "bin.js"));
  const scheduler = new MemoryScheduler();
  return {
    state,
    credentials,
    secretInput,
    execute: (argv) =>
      executeLocalCommand(argv, {
        stateDirectory: state,
        homeDirectory: home,
        platform: "linux",
        processRunner: new UnavailableClientRunner(),
        durableRuntime: () => durable,
        compose: (config, spaceKey, role, vectorExtensionPath) =>
          composeConfiguredLocalRuntime(
            config,
            spaceKey,
            role,
            vectorExtensionPath,
            credentials,
          ),
        persistentCredentials: credentials,
        secretInput,
        scheduler: () => scheduler,
        now: () => new Date("2026-07-19T00:00:00.000Z"),
      }),
  };
}

class MemoryCredentials implements PersistentCredentialPort {
  readonly values = new Map<string, Uint8Array>();

  async put(key: string, value: Uint8Array): Promise<void> {
    this.values.set(key, Uint8Array.from(value));
  }

  async get(key: string): Promise<Uint8Array> {
    const value = this.values.get(key);
    if (value === undefined) throw credentialUnavailable();
    return Uint8Array.from(value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}

class QueueSecretInput implements SecretInput {
  readonly prompts: string[] = [];
  readonly #values: string[];

  constructor(values: readonly string[]) {
    this.#values = [...values];
  }

  async read(prompt: string): Promise<Uint8Array> {
    this.prompts.push(prompt);
    const value = this.#values.shift();
    if (value === undefined) throw credentialUnavailable();
    return new TextEncoder().encode(value);
  }
}

class UnavailableClientRunner implements ChildProcessRunner {
  async run(_request: ChildProcessRequest): Promise<ChildProcessResult> {
    return { exitCode: 1, stdout: new Uint8Array(), stderr: new Uint8Array() };
  }
}

class SemanticDurable implements LocalDurableRuntimePort {
  constructor(private readonly script: string) {}

  async install() {
    return this.launch();
  }

  async repair() {
    return this.launch();
  }

  async update() {
    return this.launch();
  }

  async verify() {
    return true;
  }

  async uninstall() {}

  launch() {
    return { command: process.execPath, argsPrefix: [this.script] as const };
  }

  vectorExtensionPath(): string {
    return getLoadablePath();
  }
}

class MemoryScheduler implements LocalSchedulerPort {
  installed = false;

  async install() {
    this.installed = true;
  }

  async repair() {
    this.installed = true;
  }

  async verify() {
    return this.installed;
  }

  async uninstall() {
    this.installed = false;
  }
}
