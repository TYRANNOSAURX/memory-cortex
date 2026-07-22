import { createHash } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  LinuxSecretServiceCredentialStore,
  MacOsKeychainCredentialStore,
  type ChildProcessRequest,
  type ChildProcessResult,
  type ChildProcessRunner,
} from "../src/os-credentials.js";

import { CliRuntimeError } from "../src/errors.js";
import {
  localProviderAuthRef,
  localRuntimeConfigPath,
  localRuntimeSpace,
  readLocalRuntimeConfig,
  recoverLocalRuntimeConfig,
  replaceLocalRuntimeConfig,
  writeLocalRuntimeConfig,
  type InstalledLocalRuntimeConfig,
} from "../src/local-runtime-config.js";

describe("installed local runtime config", () => {
  it("uses provider credential references accepted by native OS stores", async () => {
    const reference = localProviderAuthRef("byo-native-store", "embedding");
    expect(reference).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);
    expect(reference).not.toContain(":");
    const secret = new TextEncoder().encode("provider-secret-value");
    for (const Store of [
      MacOsKeychainCredentialStore,
      LinuxSecretServiceCredentialStore,
    ] as const) {
      await expect(
        new Store(new SuccessfulRunner()).put(reference, secret),
      ).resolves.toBeUndefined();
    }
    secret.fill(0);
  });

  it("round-trips a private Ollama-local configuration", async () => {
    const root = await temporaryRoot();
    const path = join(root, "state", "local-one.local.json");
    const input = ollamaConfig(join(root, "data"));

    await writeLocalRuntimeConfig(path, input);
    const result = await readLocalRuntimeConfig(path);

    expect(result).toEqual(input);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.spaces)).toBe(true);
    expect(localRuntimeSpace(result, "space-1").spaceId).toBe(
      "local:local-one:space-1",
    );
    expect((await readFile(path, "utf8")).endsWith("\n")).toBe(true);
  });

  it("accepts exact-only without model providers", async () => {
    const root = await temporaryRoot();
    const config: InstalledLocalRuntimeConfig = {
      format: "memory-cortex/local-runtime-config",
      version: 1,
      installId: "exact-one",
      profile: "exact-only",
      dataRoot: join(root, "data"),
      createdAt: "2030-01-02T03:04:05.000Z",
      spaces: [
        {
          key: "space-1",
          displayName: "Personal",
          spaceId: "local:exact-one:space-1",
        },
      ],
      clients: ["generic-mcp"],
      transcriptRoots: [],
      folders: [],
    };
    const path = join(root, "exact.local.json");
    await writeLocalRuntimeConfig(path, config);
    expect((await readLocalRuntimeConfig(path)).profile).toBe("exact-only");
  });

  it("validates snapshot recovery metadata and changes only its data root", async () => {
    const root = await temporaryRoot();
    const original = ollamaConfig(join(root, "original"));
    const destination = join(root, "restored");
    const recovered = recoverLocalRuntimeConfig(original, destination);

    expect(recovered).toEqual({ ...original, dataRoot: destination });
    expect(recovered.spaces).toEqual(original.spaces);
    expect(recovered.folders).toEqual(original.folders);
    expect(recovered.dataRoot).toBe(destination);
    expect(original.dataRoot).not.toBe(destination);
    expect(Object.isFrozen(recovered)).toBe(true);
    expect(() =>
      recoverLocalRuntimeConfig(
        { ...original, installId: "invalid/id" },
        destination,
      ),
    ).toThrowError();
    expect(() =>
      recoverLocalRuntimeConfig(original, "relative/path"),
    ).toThrowError();
  });

  it("round-trips independent OpenAI-compatible providers with only opaque auth refs", async () => {
    const root = await temporaryRoot();
    const embeddingSecret = "embedding-secret-canary";
    const extractionSecret = "extraction-secret-canary";
    const config: InstalledLocalRuntimeConfig = {
      format: "memory-cortex/local-runtime-config",
      version: 1,
      installId: "byo-one",
      profile: "openai-compatible",
      dataRoot: join(root, "data"),
      createdAt: "2030-01-02T03:04:05.000Z",
      spaces: [
        {
          key: "space-1",
          displayName: "Personal",
          spaceId: "local:byo-one:space-1",
        },
      ],
      clients: ["generic-mcp"],
      embedding: {
        provider: "openai-compatible",
        baseUrl: "https://embeddings.example.test/v1/",
        model: "embed-v1",
        dimensions: 1_024,
        generation: 0,
        authRef: localProviderAuthRef("byo-one", "embedding"),
      },
      extraction: {
        provider: "openai-compatible",
        baseUrl: "https://extraction.example.test/openai/v1/",
        model: "extract-v2",
        authRef: localProviderAuthRef("byo-one", "extraction"),
      },
      transcriptRoots: [],
      folders: [],
    };
    const path = join(root, "byo.local.json");
    await writeLocalRuntimeConfig(path, config);

    expect(await readLocalRuntimeConfig(path)).toEqual(config);
    const serialized = await readFile(path, "utf8");
    expect(serialized).not.toContain(embeddingSecret);
    expect(serialized).not.toContain(extractionSecret);
    expect(serialized).toContain(localProviderAuthRef("byo-one", "embedding"));
    expect(serialized).toContain(localProviderAuthRef("byo-one", "extraction"));
  });

  it("rejects insecure remote compatible endpoints and missing remote auth refs", async () => {
    const root = await temporaryRoot();
    const base: InstalledLocalRuntimeConfig = {
      format: "memory-cortex/local-runtime-config",
      version: 1,
      installId: "byo-invalid",
      profile: "openai-compatible",
      dataRoot: join(root, "data"),
      createdAt: "2030-01-02T03:04:05.000Z",
      spaces: [
        {
          key: "space-1",
          displayName: "Personal",
          spaceId: "local:byo-invalid:space-1",
        },
      ],
      clients: ["generic-mcp"],
      embedding: {
        provider: "openai-compatible",
        baseUrl: "https://models.example.test/v1/",
        model: "embed",
        dimensions: 3,
        generation: 0,
        authRef: localProviderAuthRef("byo-invalid", "embedding"),
      },
      extraction: {
        provider: "openai-compatible",
        baseUrl: "https://models.example.test/v1/",
        model: "extract",
        authRef: localProviderAuthRef("byo-invalid", "extraction"),
      },
      transcriptRoots: [],
      folders: [],
    };
    await expect(
      writeLocalRuntimeConfig(join(root, "http.local.json"), {
        ...base,
        embedding: {
          ...base.embedding!,
          baseUrl: "http://models.example.test/v1/",
        },
      }),
    ).rejects.toMatchObject({ code: "state-invalid" });
    await expect(
      writeLocalRuntimeConfig(join(root, "missing-auth.local.json"), {
        ...base,
        embedding: {
          provider: "openai-compatible",
          baseUrl: "https://models.example.test/v1/",
          model: "embed",
          dimensions: 3,
          generation: 0,
        },
      }),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it("rejects provider/profile mismatch and remote Ollama endpoints", async () => {
    const root = await temporaryRoot();
    const path = join(root, "invalid.local.json");
    const config = ollamaConfig(join(root, "data"));
    await expect(
      writeLocalRuntimeConfig(path, {
        ...config,
        profile: "exact-only",
      }),
    ).rejects.toMatchObject({ code: "state-invalid" });
    await expect(
      writeLocalRuntimeConfig(path, {
        ...config,
        embedding: {
          ...config.embedding,
          baseUrl: "https://models.example.test/",
        },
      }),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it("publishes configuration create-only and preserves the first writer", async () => {
    const root = await temporaryRoot();
    const path = join(root, "local.local.json");
    const first = ollamaConfig(join(root, "data-one"));
    await writeLocalRuntimeConfig(path, first);

    await expect(
      writeLocalRuntimeConfig(path, {
        ...first,
        dataRoot: join(root, "data-two"),
      }),
    ).rejects.toMatchObject({ code: "client-config-conflict" });
    expect(await readLocalRuntimeConfig(path)).toEqual(first);
  });

  it("atomically selects one of four concurrent first writers", async () => {
    const root = await temporaryRoot();
    const path = join(root, "local.local.json");
    const candidates = Array.from({ length: 4 }, (_, index) => ({
      ...ollamaConfig(join(root, `data-${String(index)}`)),
      dataRoot: join(root, `data-${String(index)}`),
    }));
    const outcomes = await Promise.allSettled(
      candidates.map((config) => writeLocalRuntimeConfig(path, config)),
    );
    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      outcomes.filter((outcome) => outcome.status === "rejected"),
    ).toHaveLength(3);
    const installed = await readLocalRuntimeConfig(path);
    expect(candidates).toContainEqual(installed);
    expect((await readdir(root)).sort()).toEqual(["local.local.json"]);
  });

  it("cleans marker-bound partial stages but preserves markerless empty lookalikes", async () => {
    const root = await temporaryRoot();
    const state = join(root, "state");
    const path = join(state, "local.local.json");
    const config = ollamaConfig(join(root, "data"));
    await mkdir(state, { mode: 0o700 });
    await createInterruptedConfigStage(state, path, config, {
      nonce: "11111111-1111-4111-8111-111111111111",
      payload: "partial",
    });
    await createInterruptedConfigStage(state, path, config, {
      nonce: "22222222-2222-4222-8222-222222222222",
      payload: "absent",
    });
    const markerless =
      ".local-config-create-local-one-33333333-3333-4333-8333-333333333333.tmp";
    await mkdir(join(state, markerless), { mode: 0o700 });

    await writeLocalRuntimeConfig(path, config);
    expect(await readLocalRuntimeConfig(path)).toEqual(config);
    expect((await readdir(state)).sort()).toEqual([
      markerless,
      "local.local.json",
    ]);
  });

  it("finishes cleanup after a crash between no-replace link and temp removal", async () => {
    const root = await temporaryRoot();
    const state = join(root, "state");
    const path = join(state, "local.local.json");
    const config = ollamaConfig(join(root, "data"));
    await mkdir(state, { mode: 0o700 });
    await createInterruptedConfigStage(state, path, config, {
      nonce: "44444444-4444-4444-8444-444444444444",
      payload: "complete-linked",
    });
    expect((await stat(path)).nlink).toBe(2);

    const readers = await Promise.all(
      Array.from({ length: 8 }, () => readLocalRuntimeConfig(path)),
    );
    expect(readers).toEqual(Array.from({ length: 8 }, () => config));
    expect((await stat(path)).nlink).toBe(1);
    expect(await readdir(state)).toEqual(["local.local.json"]);
  });

  it("rejects an unowned two-link final instead of adopting it", async () => {
    const root = await temporaryRoot();
    const state = join(root, "state");
    const source = join(state, "foreign-source.json");
    const path = join(state, "local.local.json");
    const config = ollamaConfig(join(root, "data"));
    await mkdir(state, { mode: 0o700 });
    await writeFile(source, `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o600,
    });
    await link(source, path);

    await expect(readLocalRuntimeConfig(path)).rejects.toMatchObject({
      code: "state-permissions",
    });
    expect((await stat(source)).nlink).toBe(2);
    expect((await stat(path)).nlink).toBe(2);
  });

  it("preserves foreign lookalike staging while publishing safely", async () => {
    const root = await temporaryRoot();
    const state = join(root, "state");
    const path = join(state, "local.local.json");
    const foreign = join(
      state,
      ".local-config-create-local-one-55555555-5555-4555-8555-555555555555.tmp",
    );
    await mkdir(foreign, { recursive: true, mode: 0o700 });
    await writeFile(join(foreign, "foreign.txt"), "preserve\n", {
      mode: 0o600,
    });
    const config = ollamaConfig(join(root, "data"));

    await writeLocalRuntimeConfig(path, config);
    expect(await readLocalRuntimeConfig(path)).toEqual(config);
    expect(await readFile(join(foreign, "foreign.txt"), "utf8")).toBe(
      "preserve\n",
    );
  });

  it("keeps compare-and-swap replacement semantics", async () => {
    const root = await temporaryRoot();
    const path = join(root, "local.local.json");
    const first = ollamaConfig(join(root, "data-one"));
    const next = { ...first, dataRoot: join(root, "data-two") };
    await writeLocalRuntimeConfig(path, first);
    await replaceLocalRuntimeConfig(path, first, next);
    expect(await readLocalRuntimeConfig(path)).toEqual(next);
    await expect(
      replaceLocalRuntimeConfig(path, first, {
        ...next,
        dataRoot: join(root, "data-three"),
      }),
    ).rejects.toMatchObject({ code: "state-busy" });
    expect(await readLocalRuntimeConfig(path)).toEqual(next);
  });

  it("rejects a shared or symlinked state-directory boundary", async () => {
    const root = await temporaryRoot();
    const shared = join(root, "shared");
    await mkdir(shared, { mode: 0o700 });
    await chmod(shared, 0o777);
    await expect(
      writeLocalRuntimeConfig(
        join(shared, "unsafe.local.json"),
        ollamaConfig(join(root, "data")),
      ),
    ).rejects.toMatchObject({ code: "state-permissions" });

    const realState = join(root, "real-state");
    await mkdir(realState, { mode: 0o700 });
    const linkedState = join(root, "linked-state");
    await symlink(realState, linkedState);
    await expect(
      writeLocalRuntimeConfig(
        join(linkedState, "unsafe.local.json"),
        ollamaConfig(join(root, "data")),
      ),
    ).rejects.toMatchObject({ code: "state-permissions" });
  });

  it("rejects unsafe permissions and symlinked state", async () => {
    const root = await temporaryRoot();
    const real = join(root, "real.local.json");
    await writeLocalRuntimeConfig(real, ollamaConfig(join(root, "data")));
    await chmod(real, 0o644);
    await expect(readLocalRuntimeConfig(real)).rejects.toMatchObject({
      code: "state-permissions",
    });

    await chmod(real, 0o600);
    const linked = join(root, "linked.local.json");
    await symlink(real, linked);
    await expect(readLocalRuntimeConfig(linked)).rejects.toBeInstanceOf(
      CliRuntimeError,
    );
  });

  it("rejects folder connectors outside a configured space", async () => {
    const root = await temporaryRoot();
    const config = ollamaConfig(join(root, "data"));
    await expect(
      writeLocalRuntimeConfig(join(root, "invalid.local.json"), {
        ...config,
        folders: [
          {
            ...config.folders[0],
            spaceKey: "space-99",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it("builds a deterministic per-install state path", async () => {
    const root = await temporaryRoot();
    expect(localRuntimeConfigPath(root, "local-one")).toBe(
      join(root, "local-one.local.json"),
    );
    expect(() => localRuntimeConfigPath(root, "../escape")).toThrow(
      CliRuntimeError,
    );
  });
});

class SuccessfulRunner implements ChildProcessRunner {
  async run(request: ChildProcessRequest): Promise<ChildProcessResult> {
    const missingKeychainAccount =
      request.command === "/usr/bin/security" &&
      request.args[0] === "find-generic-password";
    return {
      exitCode: missingKeychainAccount ? 44 : 0,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
    };
  }
}

async function createInterruptedConfigStage(
  state: string,
  finalPath: string,
  config: InstalledLocalRuntimeConfig,
  options: {
    readonly nonce: string;
    readonly payload: "absent" | "complete-linked" | "partial";
  },
): Promise<void> {
  const stage = join(
    state,
    `.local-config-create-${config.installId}-${options.nonce}.tmp`,
  );
  await mkdir(stage, { mode: 0o700 });
  const bytes = Buffer.from(`${JSON.stringify(config, null, 2)}\n`, "utf8");
  await writeFile(
    join(stage, ".owner.json"),
    `${JSON.stringify(
      {
        format: "memory-cortex/local-runtime-config-create",
        version: 1,
        installId: config.installId,
        finalName: basename(finalPath),
        nonce: options.nonce,
        configSha256: `sha256:${createHash("sha256")
          .update(bytes)
          .digest("hex")}`,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  if (options.payload === "absent") return;
  const payload = join(stage, "config.json");
  await writeFile(
    payload,
    options.payload === "partial" ? bytes.subarray(0, 17) : bytes,
    { mode: 0o600 },
  );
  if (options.payload === "complete-linked") await link(payload, finalPath);
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-local-config-"));
  await mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}

function ollamaConfig(dataRoot: string): InstalledLocalRuntimeConfig & {
  readonly embedding: NonNullable<InstalledLocalRuntimeConfig["embedding"]>;
  readonly folders: readonly [
    NonNullable<InstalledLocalRuntimeConfig["folders"][number]>,
  ];
} {
  return {
    format: "memory-cortex/local-runtime-config",
    version: 1,
    installId: "local-one",
    profile: "ollama-local",
    dataRoot,
    createdAt: "2030-01-02T03:04:05.000Z",
    spaces: [
      {
        key: "space-1",
        displayName: "Personal",
        spaceId: "local:local-one:space-1",
      },
    ],
    clients: ["claude-code", "codex"],
    transcriptRoots: [],
    embedding: {
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434/",
      model: "embeddinggemma:latest",
      dimensions: 768,
      generation: 0,
    },
    extraction: {
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434/",
      model: "qwen3.5:4b",
    },
    folders: [
      {
        spaceKey: "space-1",
        config: {
          connectorInstanceId: "folder-documents",
          allowedRoots: [join(dataRoot, "source")],
          source: "local-folder",
          extensions: [".md", ".txt"],
          maxFileBytes: 8 * 1_024 * 1_024,
        },
        approval: {
          formatVersion: 1,
          approved: true,
          approvalId: "a".repeat(48),
          spaceId: "local:local-one:space-1",
          connectorInstanceId: "folder-documents",
          source: "local-folder",
          policyFingerprint: "b".repeat(64),
          bindingDigest: "c".repeat(64),
        },
        schedule: { enabled: true, intervalMs: 300_000 },
      },
    ],
  };
}
