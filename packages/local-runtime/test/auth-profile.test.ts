import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAuthenticatedPrincipal } from "@memory-cortex/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LocalProcessAuthProvider,
  composeLocalRuntime,
  type LocalRuntimeIdentity,
} from "../src/index.js";

const roots: string[] = [];
const identity = localIdentity("a");

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("local-process authentication", () => {
  it("accepts only an uncredentialed local-process input and exact principal", async () => {
    const auth = new LocalProcessAuthProvider(identity);
    await expect(auth.authenticate({ kind: "bearer" })).rejects.toMatchObject({
      error: { code: "unauthenticated" },
    });
    await expect(
      auth.authenticate({ kind: "local-process", credential: "injected" }),
    ).rejects.toMatchObject({ error: { code: "unauthenticated" } });

    const principal = await auth.authenticate({ kind: "local-process" });
    await expect(auth.resolveSpace(principal)).resolves.toMatchObject({
      spaceId: identity.spaceId,
      principalId: identity.principalId,
    });
    await expect(
      auth.resolveSpace(
        createAuthenticatedPrincipal({
          principalId: identity.principalId,
          subject: "local-process",
          authority: identity.authority,
          capabilities: [...identity.capabilities],
        }),
      ),
    ).rejects.toMatchObject({ error: { code: "unauthenticated" } });

    auth.close();
    await expect(
      auth.authenticate({ kind: "local-process" }),
    ).rejects.toMatchObject({ error: { code: "unauthenticated" } });
  });
});

describe("injected semantic profiles", () => {
  it.each(["ollama-local", "codex-hybrid", "openai-compatible"] as const)(
    "composes %s without loading a provider package",
    async (profile) => {
      const root = await temporaryRoot();
      const extractor = { extract: vi.fn() } as never;
      const runtime = await composeLocalRuntime({
        root,
        identity,
        profile,
        embedder: {
          async identity() {
            return { model: "local-model", dimensions: 3, metric: "cosine" };
          },
          async embed() {
            return [];
          },
        },
        vectorStore: semanticVector("local-model", 3),
        factExtractor: extractor,
      });
      expect(runtime.profile).toBe(profile);
      expect(runtime.extractor).toBe(extractor);
      await runtime.close();
      await expect(runtime.close()).resolves.toBeUndefined();
    },
  );

  it("rejects incompatible semantic identities before opening persistence", async () => {
    const root = await temporaryRoot();
    await expect(
      composeLocalRuntime({
        root,
        identity,
        profile: "ollama-local",
        embedder: {
          async identity() {
            return { model: "embed-model", dimensions: 3, metric: "cosine" };
          },
          async embed() {
            return [];
          },
        },
        vectorStore: semanticVector("other-model", 3),
      }),
    ).rejects.toThrowError("Local semantic provider identity is incompatible");
  });
});

describe("local runtime close lifecycle", () => {
  it("refuses to close underneath an active stdio connection", async () => {
    const root = await temporaryRoot();
    const runtime = await composeLocalRuntime({
      root,
      identity,
      profile: "exact-only",
    });
    let releaseInput: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseInput = resolve;
    });
    const running = runtime.runStdio({
      input: (async function* input() {
        markStarted?.();
        await release;
        yield new Uint8Array();
      })(),
      output: { write: () => true, waitForDrain: async () => undefined },
      diagnostics: { report: () => undefined },
    });
    await started;

    await expect(runtime.close()).rejects.toThrowError(
      "Cannot close local runtime with active stdio",
    );
    releaseInput?.();
    await running;
    await expect(runtime.close()).resolves.toBeUndefined();
  });
});

function semanticVector(model: string, dimensions: number) {
  return {
    async describe() {
      return {
        model,
        dimensions,
        metric: "cosine" as const,
        generation: 1,
        visibility: "immediate" as const,
      };
    },
    async upsert() {
      return { accepted: 0, generation: 1, visibility: "immediate" as const };
    },
    async deleteExact() {
      return { accepted: 0, generation: 1, visibility: "immediate" as const };
    },
    async query() {
      return [];
    },
  };
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-local-runtime-"));
  roots.push(root);
  return root;
}

function localIdentity(seed: string): LocalRuntimeIdentity {
  return {
    spaceId: `spc-v1:${seed.repeat(64)}`,
    principalId: `local-${seed}`,
    authority: "interactive",
    capabilities: [
      "memory:read",
      "memory:write",
      "memory:promote",
      "operations:read",
    ],
  };
}
