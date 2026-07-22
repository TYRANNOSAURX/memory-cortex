import { once } from "node:events";
import type { Readable, Writable } from "node:stream";

import { CodexCliFactExtractor } from "@memory-cortex/adapters-codex-cli";
import { SqliteVecVectorStore } from "@memory-cortex/adapters-local-vector";
import {
  OllamaEmbedder,
  OllamaFactExtractor,
} from "@memory-cortex/adapters-ollama";
import {
  OpenAiCompatibleEmbedder,
  OpenAiCompatibleFactExtractor,
  type OpenAiCompatibleCredential,
} from "@memory-cortex/adapters-openai-compatible";
import type { PersistentCredentialPort } from "@memory-cortex/adapters-os-credentials";
import type { Capability } from "@memory-cortex/contracts";
import { readLocalReconciliationMarker } from "@memory-cortex/local-backup";
import {
  composeLocalRuntime,
  reconcileRestoredLocalProjections,
  type ComposedLocalRuntime,
  type ReconcileRestoredLocalProjectionsResult,
} from "@memory-cortex/local-runtime";
import type { TransportDiagnostic } from "@memory-cortex/mcp/local";

import {
  localRuntimeSpace,
  type InstalledLocalRuntimeConfig,
} from "./local-runtime-config.js";

export type LocalRuntimeRole =
  "admin" | "connector" | "interactive" | "session-miner";

export interface ConfiguredLocalRuntime {
  readonly runtime: ComposedLocalRuntime;
  close(): Promise<void>;
}

/** Reconcile all configured spaces before exposing any normal local runtime. */
export async function reconcileConfiguredLocalRestore(
  config: InstalledLocalRuntimeConfig,
  vectorExtensionPath?: string | undefined,
  credentials?: PersistentCredentialPort | undefined,
): Promise<ReconcileRestoredLocalProjectionsResult> {
  if ((await readLocalReconciliationMarker(config.dataRoot)) === null) {
    return {
      status: "not-required",
      rebuildId: null,
      passes: 0,
      spaces: [],
    };
  }

  const configured: ConfiguredLocalRuntime[] = [];
  let result: ReconcileRestoredLocalProjectionsResult | undefined;
  let operationFailed = false;
  let operationError: unknown;
  try {
    for (const space of config.spaces) {
      configured.push(
        await composeConfiguredLocalRuntime(
          config,
          space.key,
          "admin",
          vectorExtensionPath,
          credentials,
        ),
      );
    }
    result = await reconcileRestoredLocalProjections({
      root: config.dataRoot,
      runtimes: configured.map(({ runtime }) => runtime),
    });
    if (result.status === "incomplete") {
      throw new Error("Local projection reconciliation is incomplete");
    }
  } catch (error) {
    operationFailed = true;
    operationError = error;
  }

  let closeError: unknown;
  for (const runtime of configured.reverse()) {
    try {
      await runtime.close();
    } catch (error) {
      closeError ??= error;
    }
  }
  if (operationFailed) throw operationError;
  if (closeError !== undefined) throw closeError;
  if (result === undefined) {
    throw new Error("Local projection reconciliation result is unavailable");
  }
  return result;
}

/** Builds one space-bound local composition without importing any cloud runtime. */
export async function composeConfiguredLocalRuntime(
  config: InstalledLocalRuntimeConfig,
  spaceKey: string,
  role: LocalRuntimeRole,
  vectorExtensionPath?: string | undefined,
  credentials?: PersistentCredentialPort | undefined,
): Promise<ConfiguredLocalRuntime> {
  const space = localRuntimeSpace(config, spaceKey);
  const identity = {
    spaceId: space.spaceId,
    principalId: `local:${config.installId}:${space.key}:${role}`,
    authority: role,
    capabilities: capabilitiesFor(role),
  } as const;

  if (config.profile === "exact-only") {
    const runtime = await composeLocalRuntime({
      root: config.dataRoot,
      profile: "exact-only",
      identity,
    });
    return closeConfigured(runtime);
  }

  const embedding = config.embedding;
  const extraction = config.extraction;
  if (embedding === undefined || extraction === undefined)
    throw new TypeError("Local semantic runtime configuration is incomplete");
  const embedder =
    embedding.provider === "ollama"
      ? new OllamaEmbedder({
          baseUrl: embedding.baseUrl,
          model: embedding.model,
          expectedDimensions: embedding.dimensions,
        })
      : new OpenAiCompatibleEmbedder({
          baseUrl: embedding.baseUrl,
          model: embedding.model,
          expectedDimensions: embedding.dimensions,
          ...providerCredential(embedding.authRef, credentials),
        });
  const factExtractor =
    extraction.provider === "ollama"
      ? new OllamaFactExtractor({
          baseUrl: extraction.baseUrl,
          model: extraction.model,
        })
      : extraction.provider === "codex-cli"
        ? new CodexCliFactExtractor({
            model: extraction.model,
            reasoningEffort: extraction.reasoningEffort,
          })
        : new OpenAiCompatibleFactExtractor({
            baseUrl: extraction.baseUrl,
            model: extraction.model,
            ...providerCredential(extraction.authRef, credentials),
          });
  const vectorStore = new SqliteVecVectorStore({
    root: config.dataRoot,
    model: embedding.model,
    dimensions: embedding.dimensions,
    generation: embedding.generation,
    ...(vectorExtensionPath === undefined
      ? {}
      : { extensionPath: vectorExtensionPath }),
  });
  try {
    const runtime = await composeLocalRuntime({
      root: config.dataRoot,
      profile: config.profile,
      identity,
      embedder,
      vectorStore,
      factExtractor,
    });
    return closeConfigured(runtime, () => vectorStore.close());
  } catch (error) {
    vectorStore.close();
    throw error;
  }
}

export async function runLocalMcpNode(options: {
  readonly config: InstalledLocalRuntimeConfig;
  readonly spaceKey: string;
  readonly input: Readable;
  readonly output: Writable;
  readonly error: Writable;
  readonly vectorExtensionPath?: string | undefined;
  readonly credentials?: PersistentCredentialPort | undefined;
}): Promise<void> {
  await reconcileConfiguredLocalRestore(
    options.config,
    options.vectorExtensionPath,
    options.credentials,
  );
  const configured = await composeConfiguredLocalRuntime(
    options.config,
    options.spaceKey,
    "interactive",
    options.vectorExtensionPath,
    options.credentials,
  );
  try {
    await configured.runtime.runStdio({
      input: nodeInput(options.input),
      output: {
        write(chunk) {
          return options.output.write(chunk);
        },
        async waitForDrain() {
          await once(options.output, "drain");
        },
      },
      diagnostics: {
        report(diagnostic: TransportDiagnostic) {
          options.error.write(`[memory-cortex] ${diagnostic.code}\n`);
        },
      },
    });
  } finally {
    await configured.close();
  }
}

function providerCredential(
  authRef: string | undefined,
  credentials: PersistentCredentialPort | undefined,
): Readonly<{ credential?: OpenAiCompatibleCredential }> {
  if (authRef === undefined) return {};
  if (credentials === undefined) {
    throw new TypeError("Local provider credential store is unavailable");
  }
  return {
    credential: Object.freeze({
      async withApiKey<T>(
        callback: (apiKey: Uint8Array) => Promise<T>,
      ): Promise<T> {
        const bytes = await credentials.get(authRef);
        try {
          return await callback(bytes);
        } finally {
          bytes.fill(0);
        }
      },
    }),
  };
}

async function* nodeInput(input: Readable): AsyncIterable<Uint8Array> {
  for await (const chunk of input)
    yield typeof chunk === "string"
      ? new TextEncoder().encode(chunk)
      : Uint8Array.from(chunk as Uint8Array);
}

function closeConfigured(
  runtime: ComposedLocalRuntime,
  closeProvider?: (() => void) | undefined,
): ConfiguredLocalRuntime {
  let closePromise: Promise<void> | undefined;
  return Object.freeze({
    runtime,
    close(): Promise<void> {
      closePromise ??= (async () => {
        try {
          await runtime.close();
        } finally {
          closeProvider?.();
        }
      })();
      return closePromise;
    },
  });
}

function capabilitiesFor(role: LocalRuntimeRole): readonly Capability[] {
  switch (role) {
    case "interactive":
      return Object.freeze([
        "memory:read",
        "memory:write",
        "memory:promote",
        "operations:read",
      ]);
    case "session-miner":
      return Object.freeze(["memory:read", "memory:write"]);
    case "connector":
      return Object.freeze([
        "memory:read",
        "memory:write",
        "source:read",
        "source:manage",
        "operations:read",
      ]);
    case "admin":
      return Object.freeze([
        "memory:read",
        "memory:write",
        "memory:promote",
        "source:read",
        "source:manage",
        "backup:read",
        "backup:write",
        "operations:read",
        "operations:admin",
      ]);
  }
}
