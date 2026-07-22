import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ExtractionInput,
  ExtractionResult,
  FactExtractor,
  VectorStore,
} from "@memory-cortex/contracts";
import {
  composeLocalRuntime,
  type ComposedLocalRuntime,
  type LocalRuntimeIdentity,
} from "@memory-cortex/local-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LocalSessionSpoolDrainer,
  type LocalSessionDrainResult,
} from "../src/index.js";

/**
 * A drain that destroys input must say why. These tests pin the two defects that
 * let a fleet discard 71 of 132 captures without emitting a diagnostic byte: the
 * drainer swallowed the caught error, and a size-driven `response-too-large` was
 * retried until it burned all five attempts.
 */
const OBSERVED_AT = "2035-06-07T08:09:10.000Z";
const LONG_LEASE_MS = 60 * 60_000;
/** Mirrors MAX_REASON_CODES in the drainer. */
const MAX_REASON_CODES = 8;
/** Every code the drainer is permitted to emit, plus its overflow bucket. */
const ALLOWED_REASONS: readonly string[] = [
  "cancelled",
  "cleanup-failed",
  "extraction-input-invalid",
  "extraction-provider-unavailable",
  "hook-state-invalid",
  "hook-state-unavailable",
  "input-invalid",
  "input-too-large",
  "other",
  "provider-failed",
  "provider-unavailable",
  "response-invalid",
  "response-too-large",
  "session-miner-required",
  "spool-claim-invalid",
  "timed-out",
  "transcript-refused",
];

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

/** Stands in for any extractor whose errors carry a stable `code`. */
class StubExtractorError extends Error {
  readonly code: string;

  constructor(code: string) {
    super("Stub extraction failed");
    this.name = "StubExtractorError";
    this.code = code;
  }
}

describe("session drain failure reasons", () => {
  it("surfaces the extractor's real reason instead of collapsing it", async () => {
    const { drainer, extract } = await drainerWith("a", ["provider-failed"]);
    await enqueue(drainer, "The provider failed on this capture.");

    const outcome = await drainer.drain({ maxItems: 1 });

    expect(extract).toHaveBeenCalledTimes(1);
    // Before the fix every extractor failure arrived as the opaque ingest code
    // `extraction-provider-unavailable`, so the real cause was unrecoverable.
    expect(outcome.failureReasons).toEqual({ "provider-failed": 1 });
    expect(outcome.retried).toBe(1);
  });

  it("attributes every dead-letter to a reason code", async () => {
    const { drainer } = await drainerWith("b", ["response-too-large"]);
    await enqueue(drainer, "This capture is oversized for the extractor.");

    const outcome = await drainer.drain({ maxItems: 1 });

    expect(outcome.deadLettered).toBe(1);
    expect(outcome.deadLetterReasons).toEqual({ "response-too-large": 1 });
    expect(outcome.failureReasons).toEqual({ "response-too-large": 1 });
  });

  it("dead-letters a size-driven response-too-large on the first attempt", async () => {
    const { drainer, extract } = await drainerWith("c", [
      "response-too-large",
      "response-too-large",
      "response-too-large",
      "response-too-large",
      "response-too-large",
    ]);
    await enqueue(drainer, "An oversized transcript cannot shrink on retry.");

    const outcome = await drainer.drain({ maxItems: 1 });

    // The spooled source text is byte-identical on every attempt, so four more
    // extractor invocations could only burn attempts. Attempt one is terminal.
    expect(outcome).toMatchObject({
      claimed: 1,
      deadLettered: 1,
      retried: 0,
      completed: 0,
    });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(drainer.state.counts()).toMatchObject({
      deadLetter: 1,
      pending: 0,
      processing: 0,
    });

    // No work remains, so a second pass claims nothing rather than retrying.
    const second = await drainer.drain({ maxItems: 1 });
    expect(second.claimed).toBe(0);
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("keeps time-dependent extractor failures retryable", async () => {
    const { drainer } = await drainerWith("d", ["timed-out"]);
    await enqueue(drainer, "A timeout may clear before the next attempt.");

    const outcome = await drainer.drain({ maxItems: 1 });

    // A timeout is a function of provider load, not of the immutable input.
    expect(outcome).toMatchObject({ retried: 1, deadLettered: 0 });
    expect(outcome.failureReasons).toEqual({ "timed-out": 1 });
    expect(drainer.state.counts()).toMatchObject({ deadLetter: 0, pending: 1 });
  });

  it("bounds the summary in distinct keys and serialized size", async () => {
    // Twelve genuinely distinct, genuinely allowlisted extractor codes: the
    // overflow must be driven by the key budget, not by the allowlist.
    const codes = [
      "cancelled",
      "cleanup-failed",
      "input-invalid",
      "input-too-large",
      "provider-failed",
      "provider-unavailable",
      "response-invalid",
      "response-too-large",
      "timed-out",
      "extraction-input-invalid",
      "session-miner-required",
      "extraction-provider-unavailable",
    ];
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.length).toBeGreaterThan(MAX_REASON_CODES);
    const { drainer } = await drainerWith("e", codes);
    for (let index = 0; index < codes.length; index += 1) {
      await enqueue(drainer, `Distinct capture number ${index} for the spool.`);
    }

    const outcome = await drainer.drain({ maxItems: codes.length });

    expect(outcome.claimed).toBe(codes.length);
    const keys = Object.keys(outcome.failureReasons);
    expect(keys.length).toBeLessThanOrEqual(MAX_REASON_CODES);
    // Overflow is folded rather than dropped: the counts still total the failures.
    expect(
      Object.values(outcome.failureReasons).reduce(
        (total, count) => total + count,
        0,
      ),
    ).toBe(codes.length);
    expect(keys).toContain("other");
    for (const key of keys) expect(ALLOWED_REASONS).toContain(key);
    expect(JSON.stringify(outcome.failureReasons).length).toBeLessThan(512);
  });

  it("never emits user data, prompts, or path strings", async () => {
    const hostile = [
      "/Users/operator/Library/CloudStorage/Dropbox/client-budget.xlsx",
      "Alex approved the vendor risk position on the transformer order",
      "sk-live-0123456789abcdef",
      "C:\\Users\\operator\\transcript.jsonl",
      "RESPONSE_TOO_LARGE",
      "a".repeat(4_096),
    ];
    const { drainer } = await drainerWith("f", hostile);
    for (let index = 0; index < hostile.length; index += 1) {
      await enqueue(drainer, `Capture ${index} holds confidential material.`);
    }

    const outcome = await drainer.drain({ maxItems: hostile.length });

    const serialized = JSON.stringify({
      failureReasons: outcome.failureReasons,
      deadLetterReasons: outcome.deadLetterReasons,
    });
    for (const value of hostile) expect(serialized).not.toContain(value);
    expect(serialized).not.toContain("/");
    expect(serialized).not.toContain("\\");
    expect(serialized).not.toContain(" ");
    for (const key of Object.keys(outcome.failureReasons)) {
      expect(ALLOWED_REASONS).toContain(key);
    }
    // Unusable codes collapse onto the ingest error's own code, not onto text.
    expect(outcome.failureReasons).toEqual({
      "extraction-provider-unavailable": hostile.length,
    });
  });

  it("reports empty summaries when nothing failed", async () => {
    const { drainer } = await drainerWith("g", []);

    const outcome: LocalSessionDrainResult = await drainer.drain({
      maxItems: 1,
    });

    expect(outcome.failureReasons).toEqual({});
    expect(outcome.deadLetterReasons).toEqual({});
  });
});

async function enqueue(
  drainer: LocalSessionSpoolDrainer,
  sourceText: string,
): Promise<void> {
  await expect(
    drainer.state.enqueueSanitizedSession({
      sessionId: `raw-session-${sourceText.length}-${sourceText}`,
      sourceText,
      observedAt: OBSERVED_AT,
    }),
  ).resolves.toBe("created");
}

async function drainerWith(
  seed: string,
  codes: readonly string[],
): Promise<{
  readonly drainer: LocalSessionSpoolDrainer;
  readonly extract: ReturnType<typeof vi.fn>;
}> {
  const queue = [...codes];
  const extract = vi.fn(
    async (_input: ExtractionInput): Promise<ExtractionResult> => {
      throw new StubExtractorError(queue.shift() ?? "provider-failed");
    },
  );
  const root = await temporaryRoot();
  const runtime = await minerRuntime(root, seed, { extract });
  return {
    drainer: tracked(
      new LocalSessionSpoolDrainer({
        root,
        runtime,
        leaseMilliseconds: LONG_LEASE_MS,
        now: () => new Date(OBSERVED_AT),
      }),
    ),
    extract,
  };
}

async function minerRuntime(
  root: string,
  seed: string,
  factExtractor: FactExtractor,
): Promise<ComposedLocalRuntime> {
  return tracked(
    await composeLocalRuntime({
      root,
      profile: "ollama-local",
      identity: identity(seed),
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
      return { accepted: ids.length, generation: 1, visibility: "immediate" };
    },
    async query() {
      return [];
    },
  };
}

function identity(seed: string): LocalRuntimeIdentity {
  return {
    spaceId: `spc-v1:${seed.repeat(64)}`,
    principalId: `local-session-miner-${seed}`,
    authority: "session-miner",
    capabilities: ["memory:read", "memory:write", "operations:read"],
  };
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-drain-reason-"));
  roots.push(root);
  return root;
}

function tracked<T extends { close(): unknown | Promise<unknown> }>(
  value: T,
): T {
  resources.push(value);
  return value;
}
