import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type {
  ExtractedFact,
  ExtractionInput,
  ExtractionResult,
  FactExtractor,
  VectorStore,
} from "@memory-cortex/contracts";
import {
  LocalHasher,
  composeLocalRuntime,
  type ComposedLocalRuntime,
  type LocalRuntimeIdentity,
} from "@memory-cortex/local-runtime";
import { ExtractionIngestService } from "@memory-cortex/runtime-common";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LocalClaudeHookRuntime,
  LocalHookStateStore,
  LocalSessionSpoolDrainer,
} from "../src/index.js";

const OBSERVED_AT = "2035-06-07T08:09:10.000Z";
const roots: string[] = [];
const resources: { close(): unknown | Promise<unknown> }[] = [];

afterEach(async () => {
  for (const resource of resources.splice(0).reverse()) {
    await resource.close();
  }
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("local Claude hook runtime", () => {
  it("retrieves, caches, reinjects, and deduplicates prompts after reopen", async () => {
    const root = await temporaryRoot();
    const runtime = await exactRuntime(root, identity("a", "interactive"));
    await remember(runtime, "alpha", "Blueprint decision is approved");
    const hook = tracked(
      new LocalClaudeHookRuntime({
        root,
        runtime,
        transcriptRoots: [root],
        now: () => new Date(OBSERVED_AT),
      }),
    );
    const start = await hook.execute({
      ...common("SessionStart"),
      source: "startup",
    });
    expect(context(start.stdout)).toContain("Blueprint decision is approved");
    const prompt = {
      ...common("UserPromptSubmit"),
      prompt: "What was the Blueprint decision?",
    };
    const first = await hook.execute(prompt);
    expect(context(first.stdout)).toContain("Blueprint decision is approved");
    await expect(hook.execute(prompt)).resolves.toMatchObject({ stdout: "" });
    hook.close();

    const reopened = tracked(
      new LocalClaudeHookRuntime({
        root,
        runtime,
        transcriptRoots: [root],
        now: () => new Date(OBSERVED_AT),
      }),
    );
    const compact = await reopened.execute({
      ...common("PreCompact"),
      trigger: "auto",
    });
    expect(compact.stdout).toContain("Blueprint decision is approved");
    await expect(reopened.execute(prompt)).resolves.toMatchObject({
      stdout: "",
    });
  });

  it("keeps cache and prompt claims isolated across two spaces", async () => {
    const root = await temporaryRoot();
    const alpha = await exactRuntime(root, identity("a", "interactive"));
    const beta = await exactRuntime(root, identity("b", "interactive"));
    await remember(alpha, "alpha", "Decision belongs only to Alpha");
    await remember(beta, "beta", "Decision belongs only to Beta");
    const alphaHook = tracked(
      new LocalClaudeHookRuntime({
        root,
        runtime: alpha,
        transcriptRoots: [root],
      }),
    );
    const betaHook = tracked(
      new LocalClaudeHookRuntime({
        root,
        runtime: beta,
        transcriptRoots: [root],
      }),
    );
    const input = { ...common("UserPromptSubmit"), prompt: "Decision belongs" };

    const alphaOutput = context((await alphaHook.execute(input)).stdout);
    const betaOutput = context((await betaHook.execute(input)).stdout);
    expect(alphaOutput).toContain("Alpha");
    expect(alphaOutput).not.toContain("Beta");
    expect(betaOutput).toContain("Beta");
    expect(betaOutput).not.toContain("Alpha");
  });

  it("persists only an opaque spool identity and sanitized source text", async () => {
    const root = await temporaryRoot();
    const runtime = await semanticRuntime(
      root,
      identity("c", "interactive"),
      extractor(),
    );
    const path = join(root, "raw-session-name.jsonl");
    const secret = privateKey();
    await transcript(path, [
      turn("user", "Retain the safe launch fact"),
      turn("user", secret),
    ]);
    const hook = tracked(
      new LocalClaudeHookRuntime({
        root,
        runtime,
        transcriptRoots: [root],
        now: () => new Date(OBSERVED_AT),
      }),
    );
    const rawSession = "raw-session-identifier-never-persist";
    const output = await hook.execute({
      ...common("SessionEnd", {
        session_id: rawSession,
        transcript_path: path,
      }),
      reason: "other",
    });
    expect(output).toEqual({ exitCode: 0, stdout: "", diagnostics: [] });
    expect(hook.state.counts()).toMatchObject({ pending: 1 });

    const database = new DatabaseSync(join(root, "cortex.sqlite"));
    try {
      const row = database
        .prepare(
          `SELECT spool_id, source_text FROM local_hook_spool
           WHERE space_key = ?`,
        )
        .get(runtime.space.spaceId) as Record<string, unknown>;
      const serialized = JSON.stringify(row);
      expect(row["spool_id"]).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(row["source_text"]).toContain("Retain the safe launch fact");
      expect(serialized).not.toContain(rawSession);
      expect(serialized).not.toContain(path);
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain("PRIVATE KEY");
      const columns = database
        .prepare("PRAGMA table_info(local_hook_spool)")
        .all()
        .map((value) => (value as { name: string }).name);
      expect(columns).not.toEqual(
        expect.arrayContaining([
          "session_id",
          "session_key",
          "transcript_path",
          "transcript_ref",
        ]),
      );
    } finally {
      database.close();
    }
  });

  it("requeues sanitized SessionEnd text with the live hook identity and deduplicates it", async () => {
    const root = await temporaryRoot();
    const runtime = await exactRuntime(root, identity("r", "interactive"));
    const state = tracked(
      new LocalHookStateStore({
        root,
        space: runtime.space,
        hasher: new LocalHasher(),
        now: () => new Date(OBSERVED_AT),
      }),
    );
    const input = {
      sessionId: "ephemeral-session-identity",
      sourceText: "User: Retain the bounded migration fact",
      observedAt: OBSERVED_AT,
    } as const;

    await expect(state.enqueueSanitizedSession(input)).resolves.toBe("created");
    await expect(state.enqueueSanitizedSession(input)).resolves.toBe(
      "duplicate",
    );
    expect(state.counts()).toMatchObject({ pending: 1 });

    const database = new DatabaseSync(join(root, "cortex.sqlite"));
    try {
      const row = database
        .prepare(
          `SELECT spool_id, source_text FROM local_hook_spool
           WHERE space_key = ?`,
        )
        .get(runtime.space.spaceId) as Record<string, unknown>;
      expect(row["spool_id"]).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(row["source_text"]).toBe(input.sourceText);
      expect(JSON.stringify(row)).not.toContain(input.sessionId);
    } finally {
      database.close();
    }
  });

  it("fails open with a fixed diagnostic when transcript intake is refused", async () => {
    const root = await temporaryRoot();
    const runtime = await semanticRuntime(
      root,
      identity("h", "interactive"),
      extractor(),
    );
    const hook = tracked(
      new LocalClaudeHookRuntime({
        root,
        runtime,
        transcriptRoots: [root],
      }),
    );
    const missing = join(root, "private-path-must-not-leak.jsonl");
    const output = await hook.execute({
      ...common("SessionEnd", { transcript_path: missing }),
      reason: "other",
    });
    expect(output).toEqual({
      exitCode: 0,
      stdout: "",
      diagnostics: ["spool-unavailable"],
    });
    expect(JSON.stringify(output)).not.toContain(missing);
  });

  it("makes exact-only SessionEnd and mining true no-ops", async () => {
    const root = await temporaryRoot();
    const interactive = await exactRuntime(root, identity("d", "interactive"));
    const path = join(root, "does-not-need-to-exist.jsonl");
    let now = new Date(OBSERVED_AT);
    const hook = tracked(
      new LocalClaudeHookRuntime({
        root,
        runtime: interactive,
        transcriptRoots: [root],
        now: () => now,
      }),
    );
    const ended = await hook.execute({
      ...common("SessionEnd", { transcript_path: path }),
      reason: "other",
    });
    expect(ended).toEqual({ exitCode: 0, stdout: "", diagnostics: [] });
    expect(hook.state.counts()).toMatchObject({ pending: 0 });

    const hasher = new LocalHasher();
    const sessionKey = await hasher.digestJson(
      { domain: "exact-prune-session" },
      "sha-256",
    );
    const claimKey = await hasher.digestJson(
      { domain: "exact-prune-claim" },
      "sha-256",
    );
    await hook.state.write(sessionKey, {
      context: "expired exact-only cache",
      generatedAt: OBSERVED_AT,
      status: "ready",
      stale: false,
      partial: false,
    });
    await hook.state.claim(claimKey);
    now = new Date(Date.parse(OBSERVED_AT) + 31 * 24 * 60 * 60_000);
    await hook.execute({
      ...common("SessionEnd", { transcript_path: path }),
      reason: "other",
    });
    const database = new DatabaseSync(join(root, "cortex.sqlite"), {
      readOnly: true,
    });
    try {
      const count = database
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM local_hook_cache WHERE space_key = ?) +
             (SELECT COUNT(*) FROM local_hook_idempotency WHERE space_key = ?)
               AS count`,
        )
        .get(interactive.space.spaceId, interactive.space.spaceId) as {
        count: number;
      };
      expect(count.count).toBe(0);
    } finally {
      database.close();
    }

    const miner = await exactRuntime(root, identity("d", "session-miner"));
    const drainer = tracked(
      new LocalSessionSpoolDrainer({ root, runtime: miner }),
    );
    await expect(drainer.drain()).resolves.toMatchObject({
      exactOnly: true,
      claimed: 0,
      completed: 0,
    });
  });

  it("bounds maintenance state with per-space retention pruning", async () => {
    const root = await temporaryRoot();
    const runtime = await exactRuntime(root, identity("i", "interactive"));
    const hasher = new LocalHasher();
    const state = tracked(
      new LocalHookStateStore({
        root,
        space: runtime.space,
        hasher,
        transcriptRoots: [root],
        now: () => new Date(OBSERVED_AT),
      }),
    );
    const sessionKey = await hasher.digestJson(
      { domain: "test-session", value: "one" },
      "sha-256",
    );
    const claimKey = await hasher.digestJson(
      { domain: "test-prompt", value: "one" },
      "sha-256",
    );
    await state.write(sessionKey, {
      context: "safe cached context",
      generatedAt: OBSERVED_AT,
      status: "ready",
      stale: false,
      partial: false,
    });
    await state.claim(claimKey);

    const path = join(root, "completed.jsonl");
    await transcript(path, [turn("user", "completed source")]);
    const transcriptRef = await state.transcripts.register({
      sessionId: "completed-session",
      transcriptPath: path,
      cwd: root,
    });
    const spoolId = await hasher.digestJson(
      { domain: "test-spool", transcriptRef },
      "sha-256",
    );
    await state.enqueue({
      protocolVersion: 1,
      spoolId,
      sessionKey,
      transcriptRef,
      observedAt: OBSERVED_AT,
      reason: "other",
      deferMining: false,
    });
    const spoolClaim = state.claimNext(new Date(OBSERVED_AT), 1_000);
    expect(spoolClaim).not.toBeNull();
    state.complete(spoolClaim!, new Date(OBSERVED_AT));

    const future = new Date(Date.parse(OBSERVED_AT) + 2 * 60 * 60_000);
    expect(
      state.prune({
        now: future,
        cacheRetentionMs: 60 * 60_000,
        idempotencyRetentionMs: 60 * 60_000,
        completedRetentionMs: 60 * 60_000,
        deadLetterRetentionMs: 60 * 60_000,
      }),
    ).toEqual({ cache: 1, idempotency: 1, completed: 1, deadLetter: 0 });
    expect(state.counts()).toMatchObject({ completed: 0 });
  });
});

describe("local session spool drainer", () => {
  it("extracts, writes, projects, and makes the fact immediately searchable", async () => {
    const root = await temporaryRoot();
    const extract = extractor(
      "Retain the safe launch fact",
      "Launch is Tuesday",
    );
    const interactive = await semanticRuntime(
      root,
      identity("e", "interactive"),
      extract,
    );
    const miner = await semanticRuntime(
      root,
      identity("e", "session-miner"),
      extract,
    );
    const hook = tracked(
      new LocalClaudeHookRuntime({
        root,
        runtime: interactive,
        transcriptRoots: [root],
        now: () => new Date(OBSERVED_AT),
      }),
    );
    const path = join(root, "session.jsonl");
    await transcript(path, [turn("user", "Retain the safe launch fact")]);
    await hook.execute({
      ...common("SessionEnd", {
        session_id: "drain-session-one",
        transcript_path: path,
      }),
      reason: "other",
    });
    await hook.execute({
      ...common("SessionEnd", {
        session_id: "drain-session-two",
        transcript_path: path,
      }),
      reason: "other",
    });
    const drainer = tracked(
      new LocalSessionSpoolDrainer({
        root,
        runtime: miner,
        now: () => new Date(OBSERVED_AT),
      }),
    );
    await expect(drainer.drain({ maxItems: 1 })).resolves.toMatchObject({
      claimed: 1,
      completed: 1,
      accepted: 1,
    });
    expect(drainer.state.counts()).toMatchObject({ completed: 1, pending: 1 });
    const found = await interactive.search.search(interactive.space, {
      protocolVersion: 1,
      query: "Tuesday",
      limit: 10,
      includeProvenance: true,
    });
    expect(found.exact.map((hit) => hit.document.excerpt)).toEqual([
      "Launch is Tuesday",
    ]);
  });

  it("recovers an expired crash lease and remains ledger-idempotent", async () => {
    const root = await temporaryRoot();
    const extract = extractor("Remember recovery", "Recovered once");
    const interactive = await semanticRuntime(
      root,
      identity("f", "interactive"),
      extract,
    );
    const miner = await semanticRuntime(
      root,
      identity("f", "session-miner"),
      extract,
    );
    const path = join(root, "recovery.jsonl");
    await transcript(path, [turn("user", "Remember recovery")]);
    const hook = tracked(
      new LocalClaudeHookRuntime({
        root,
        runtime: interactive,
        transcriptRoots: [root],
        now: () => new Date(OBSERVED_AT),
      }),
    );
    await hook.execute({
      ...common("SessionEnd", { transcript_path: path }),
      reason: "other",
    });
    hook.close();

    const crashed = new LocalHookStateStore({
      root,
      space: miner.space,
      hasher: new LocalHasher(),
      now: () => new Date(OBSERVED_AT),
    });
    const claim = crashed.claimNext(new Date(OBSERVED_AT), 1_000);
    expect(claim).not.toBeNull();
    const service = new ExtractionIngestService({
      space: miner.space,
      ledger: miner.ledger,
      hasher: new LocalHasher(),
      extractor: miner.extractor,
    });
    await service.ingest({
      sessionId: claim!.spoolId,
      observedAt: claim!.observedAt,
      sourceText: claim!.sourceText,
      extraction: { kind: "provider" },
    });
    crashed.close(); // Simulated crash after ledger commit, before completion.

    // The expiry under test belongs to the crashed 1_000 ms claim above. The
    // recovering drainer keeps its own default lease, which must stay long
    // enough to cover a full batch of 120 s extractions.
    const recoveredAt = new Date(Date.parse(OBSERVED_AT) + 1_001);
    const drainer = tracked(
      new LocalSessionSpoolDrainer({
        root,
        runtime: miner,
        now: () => recoveredAt,
      }),
    );
    await expect(drainer.drain()).resolves.toMatchObject({
      claimed: 1,
      completed: 1,
      accepted: 1,
    });
    const found = await interactive.search.search(interactive.space, {
      protocolVersion: 1,
      query: "Recovered",
      limit: 10,
      includeProvenance: true,
    });
    expect(found.exact).toHaveLength(1);
    expect(extract.extract).toHaveBeenCalledTimes(2);
  });

  it("retries transient extraction failures and dead-letters at the bound", async () => {
    const root = await temporaryRoot();
    const interactive = await semanticRuntime(
      root,
      identity("g", "interactive"),
      extractor(),
    );
    const failing: FactExtractor = {
      extract: vi.fn(async () => {
        throw new Error("private provider failure");
      }),
    };
    const miner = await semanticRuntime(
      root,
      identity("g", "session-miner"),
      failing,
    );
    const path = join(root, "failure.jsonl");
    await transcript(path, [turn("user", "Remember failure")]);
    const hook = tracked(
      new LocalClaudeHookRuntime({
        root,
        runtime: interactive,
        transcriptRoots: [root],
        now: () => new Date(OBSERVED_AT),
      }),
    );
    await hook.execute({
      ...common("SessionEnd", { transcript_path: path }),
      reason: "other",
    });
    let timestamp = Date.parse(OBSERVED_AT);
    const drainer = tracked(
      new LocalSessionSpoolDrainer({
        root,
        runtime: miner,
        now: () => new Date(timestamp),
      }),
    );
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const outcome = await drainer.drain({ maxItems: 1 });
      expect(outcome).toMatchObject({ claimed: 1, retried: 1 });
      timestamp += 31 * 60_000;
    }
    await expect(drainer.drain({ maxItems: 1 })).resolves.toMatchObject({
      claimed: 1,
      deadLettered: 1,
    });
    expect(drainer.state.counts()).toMatchObject({
      deadLetter: 1,
      pending: 0,
      processing: 0,
    });
    const database = new DatabaseSync(join(root, "cortex.sqlite"));
    try {
      const row = database
        .prepare(
          `SELECT source_text FROM local_hook_spool
           WHERE space_key = ? AND status = 'dead-letter'`,
        )
        .get(miner.space.spaceId) as { source_text: string };
      expect(row.source_text).toBe("");
      const schema = database
        .prepare(
          `SELECT sql FROM sqlite_master
           WHERE type = 'table' AND name = 'local_hook_spool'`,
        )
        .get() as { sql: string };
      expect(schema.sql).toContain(
        "status NOT IN ('completed','dead-letter') OR source_text = ''",
      );
    } finally {
      database.close();
    }
    expect(failing.extract).toHaveBeenCalledTimes(5);
  });
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-local-hooks-"));
  roots.push(root);
  return root;
}

function tracked<T extends { close(): unknown | Promise<unknown> }>(
  value: T,
): T {
  resources.push(value);
  return value;
}

async function exactRuntime(
  root: string,
  runtimeIdentity: LocalRuntimeIdentity,
): Promise<ComposedLocalRuntime> {
  return tracked(
    await composeLocalRuntime({
      root,
      profile: "exact-only",
      identity: runtimeIdentity,
    }),
  );
}

async function semanticRuntime(
  root: string,
  runtimeIdentity: LocalRuntimeIdentity,
  factExtractor: FactExtractor,
): Promise<ComposedLocalRuntime> {
  return tracked(
    await composeLocalRuntime({
      root,
      profile: "ollama-local",
      identity: runtimeIdentity,
      embedder: {
        async identity() {
          return { model: "test-embedder", dimensions: 3, metric: "cosine" };
        },
        async embed(texts) {
          return texts.map(() => new Float32Array([1, 0, 0]));
        },
      },
      vectorStore: vectorStore(),
      factExtractor,
    }),
  );
}

function vectorStore(): VectorStore {
  return {
    async describe() {
      return {
        model: "test-embedder",
        dimensions: 3,
        metric: "cosine",
        generation: 1,
        visibility: "immediate",
      };
    },
    async upsert(_space, records) {
      return {
        accepted: records.length,
        generation: 1,
        visibility: "immediate",
      };
    },
    async deleteExact(_space, ids) {
      return {
        accepted: ids.length,
        generation: 1,
        visibility: "immediate",
      };
    },
    async query() {
      return [];
    },
  };
}

async function remember(
  runtime: ComposedLocalRuntime,
  suffix: string,
  value: string,
): Promise<void> {
  const outcome = await runtime.ledger.assertFact(
    {
      entityId: `entity:${suffix}`,
      path: "/decision",
      attribute: "value",
      value: { type: "string", value },
      confidence: 1,
    },
    {
      kind: "interactive",
      sourceId: `source:${suffix}`,
      observedAt: OBSERVED_AT,
    },
  );
  expect(outcome.status).toBe("applied");
}

function extractor(
  evidence = "Retain the safe launch fact",
  value = "Launch is Tuesday",
): FactExtractor & { readonly extract: ReturnType<typeof vi.fn> } {
  const facts: ExtractedFact[] = [
    {
      fact: {
        entityId: "entity:session",
        path: "/decision",
        attribute: "value",
        value: { type: "string", value },
      },
      confidence: 0.9,
      evidence,
      provenance: {
        kind: "connector",
        sourceId: "model-authored-provenance-is-ignored",
        observedAt: OBSERVED_AT,
      },
    },
  ];
  const extract = vi.fn(
    async (_input: ExtractionInput): Promise<ExtractionResult> => ({
      model: "test-extractor",
      facts,
      warnings: [],
    }),
  );
  return { extract };
}

function identity(
  seed: string,
  authority: "interactive" | "session-miner",
): LocalRuntimeIdentity {
  return {
    spaceId: `spc-v1:${seed.repeat(64)}`,
    principalId: `local-${authority}-${seed}`,
    authority,
    capabilities:
      authority === "interactive"
        ? ["memory:read", "memory:write", "memory:promote", "operations:read"]
        : ["memory:read", "memory:write", "operations:read"],
  };
}

function common(
  event: string,
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    session_id: "shared-raw-session",
    transcript_path: "/private/transcript.jsonl",
    cwd: "/private/workspace",
    hook_event_name: event,
    ...overrides,
  };
}

function context(stdout: string): string {
  const parsed = JSON.parse(stdout) as {
    hookSpecificOutput: { additionalContext: string };
  };
  return parsed.hookSpecificOutput.additionalContext;
}

async function transcript(
  path: string,
  lines: readonly string[],
): Promise<void> {
  await writeFile(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}

function turn(role: "assistant" | "user", text: string): string {
  return JSON.stringify({
    type: role,
    ...(role === "user" ? { userType: "external" } : {}),
    message: { role, content: text },
  });
}

function privateKey(): string {
  return [
    "-----BEGIN ",
    "PRIVATE KEY-----",
    "A".repeat(96),
    "-----END ",
    "PRIVATE KEY-----",
  ].join("");
}
