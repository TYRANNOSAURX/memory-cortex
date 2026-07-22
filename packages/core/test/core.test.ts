import { describe, expect, it } from "vitest";

import * as publicApi from "../src/index.js";
import {
  ChunkConfigurationError,
  evaluateFilename,
  prepareOutboundSource,
  scrubText,
  type ChunkHasher,
  type ChunkOptions,
  type OutboundSourceRequest,
  type PreparedChunk,
} from "../src/index.js";

const DEFAULT_OPTIONS: ChunkOptions = {
  targetChars: 72,
  maxChars: 96,
  overlapChars: 8,
  maxTableRows: 3,
};

class SyntheticHasher implements ChunkHasher {
  readonly inputs: string[] = [];

  async digestJson(value: unknown, algorithm: "sha-256"): Promise<string> {
    const serialized = JSON.stringify(value);
    this.inputs.push(serialized);
    let hash = 2_166_136_261;
    for (let index = 0; index < serialized.length; index += 1) {
      hash ^= serialized.charCodeAt(index);
      hash = Math.imul(hash, 16_777_619);
    }
    return `${algorithm}-${(hash >>> 0).toString(16).padStart(8, "0")}`;
  }
}

class ConstantHasher implements ChunkHasher {
  async digestJson(): Promise<string> {
    return "same digest/with unsafe spaces";
  }
}

function generatedCanary(seed: number, length = 48): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  let state = seed >>> 0;
  let output = "";
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    output += alphabet[state % alphabet.length];
  }
  return output;
}

function encodeBase64(input: string): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let output = "";
  for (let index = 0; index < input.length; index += 3) {
    const first = input.charCodeAt(index);
    const second = input.charCodeAt(index + 1);
    const third = input.charCodeAt(index + 2);
    const hasSecond = index + 1 < input.length;
    const hasThird = index + 2 < input.length;
    const value =
      (first << 16) | ((hasSecond ? second : 0) << 8) | (hasThird ? third : 0);
    output += alphabet[(value >>> 18) & 63];
    output += alphabet[(value >>> 12) & 63];
    output += hasSecond ? alphabet[(value >>> 6) & 63] : "=";
    output += hasThird ? alphabet[value & 63] : "=";
  }
  return output;
}

function proseRequest(
  text: string,
  overrides: Partial<OutboundSourceRequest> = {},
): OutboundSourceRequest {
  return {
    sourceId: "source-123",
    filename: "notes.txt",
    load: async () => ({ kind: "prose", text }),
    ...overrides,
  };
}

function assertBounded(chunks: readonly PreparedChunk[], max: number): void {
  for (const chunk of chunks) {
    expect(chunk.storedText.length).toBeLessThanOrEqual(max);
    expect(chunk.embeddingText.length).toBeLessThanOrEqual(max);
    expect(chunk.id).toMatch(/^[A-Za-z0-9._~-]+$/u);
    expect(chunk.id.length).toBeLessThanOrEqual(80);
  }
}

function assertCovered(
  length: number,
  ranges: readonly [number, number][],
): void {
  const covered = Array.from({ length }, () => false);
  for (const [start, endExclusive] of ranges) {
    for (let index = start; index < endExclusive; index += 1) {
      covered[index] = true;
    }
  }
  expect(covered.every(Boolean)).toBe(true);
}

describe("filename policy and outbound ordering", () => {
  it("does not expose a raw chunking entry point", () => {
    expect(Object.keys(publicApi)).not.toContain("chunkSanitizedContent");
    expect(Object.keys(publicApi)).not.toContain("validateChunkOptions");
  });

  it("denies sensitive filenames without invoking the content loader", async () => {
    let reads = 0;
    const result = await prepareOutboundSource(
      {
        sourceId: "source-1",
        filename: "config/.ENV.local",
        load: async () => {
          reads += 1;
          return { kind: "prose", text: "must not be read" };
        },
      },
      DEFAULT_OPTIONS,
      new SyntheticHasher(),
    );

    expect(result).toEqual({
      outcome: "denied",
      denial: { code: "denied-filename", category: "environment" },
      chunks: [],
    });
    expect(reads).toBe(0);
  });

  it("classifies credential files, stores, and private keys", () => {
    expect(evaluateFilename("home/.netrc")?.category).toBe("credential-config");
    expect(evaluateFilename("vault/primary.kdbx")?.category).toBe(
      "credential-store",
    );
    expect(evaluateFilename("keys/id_ed25519")?.category).toBe("private-key");
    expect(evaluateFilename("project/notes.txt")).toBeNull();
  });

  it("validates chunk limits before reading an allowed source", async () => {
    let reads = 0;
    await expect(
      prepareOutboundSource(
        {
          sourceId: "source-1",
          filename: "notes.txt",
          load: async () => {
            reads += 1;
            return { kind: "prose", text: "text" };
          },
        },
        { targetChars: 10, maxChars: 9, overlapChars: 0 },
        new SyntheticHasher(),
      ),
    ).rejects.toBeInstanceOf(ChunkConfigurationError);
    expect(reads).toBe(0);
  });
});

describe("complete-source secret gate", () => {
  it("scrubs body, metadata, labels, filenames, errors, and embedding context", async () => {
    const canaries = Array.from({ length: 6 }, (_, index) =>
      generatedCanary(100 + index),
    );
    const hasher = new SyntheticHasher();
    const body = `${"ordinary prose ".repeat(20)} authorization: bearer ${canaries[0]} tail`;
    const result = await prepareOutboundSource(
      {
        sourceId: "source-ordinary",
        filename: `notes-token=${canaries[1]}.txt`,
        label: `api_key=${canaries[2]}`,
        errorSummary: `cookie: session=${canaries[3]}`,
        metadata: {
          client_secret: canaries[4]!,
          nested: { detail: `password=${canaries[5]}` },
        },
        load: async () => ({
          kind: "prose",
          text: body,
          contextHeader: `access_token=${generatedCanary(200)}`,
        }),
      },
      DEFAULT_OPTIONS,
      hasher,
    );

    expect(result.outcome).toBe("prepared");
    if (result.outcome !== "prepared") return;
    const completeOutput = JSON.stringify(result);
    for (const canary of canaries) expect(completeOutput).not.toContain(canary);
    for (const input of hasher.inputs) {
      for (const canary of canaries) expect(input).not.toContain(canary);
    }
    expect(result.findings.length).toBeGreaterThanOrEqual(7);
    expect(result.chunks[0]?.storedText).not.toContain("access_token");
    expect(result.chunks[0]?.embeddingText).toContain("[REDACTED:");
  });

  it("finds a credential spanning an expected raw chunk boundary", async () => {
    const canary = generatedCanary(301, 60);
    const raw = `${"x".repeat(61)} token: ${canary} ${"tail ".repeat(40)}`;
    const result = await prepareOutboundSource(
      proseRequest(raw),
      DEFAULT_OPTIONS,
      new SyntheticHasher(),
    );

    expect(result.outcome).toBe("prepared");
    if (result.outcome !== "prepared") return;
    expect(JSON.stringify(result.chunks)).not.toContain(canary);
    expect(result.findings.length).toBeGreaterThan(0);
    expect(
      result.chunks.some((chunk) => chunk.storedText.includes("[REDACTED:")),
    ).toBe(true);
  });

  it("quarantines a complete session when one turn contains key material", async () => {
    const marker = ["-----BEGIN ", "PRIVATE", " KEY-----"].join("");
    const endMarker = ["-----END ", "PRIVATE", " KEY-----"].join("");
    const keyBody = generatedCanary(401, 64).replaceAll("_", "A");
    const hasher = new SyntheticHasher();
    const result = await prepareOutboundSource(
      {
        sourceId: "session-1",
        filename: "session.jsonl",
        load: async () => ({
          kind: "session",
          turns: [
            { role: "user", text: "ordinary first turn" },
            {
              role: "assistant",
              text: `${marker}\n${keyBody}\n${endMarker}`,
            },
            { role: "user", text: "ordinary later turn" },
          ],
        }),
      },
      DEFAULT_OPTIONS,
      hasher,
    );

    expect(result.outcome).toBe("quarantined");
    expect(result.chunks).toEqual([]);
    expect(hasher.inputs).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(keyBody);
  });

  it("does not let a sensitive metadata key downgrade key-block quarantine", async () => {
    const marker = ["-----BEGIN ", "PRIVATE", " KEY-----"].join("");
    const endMarker = ["-----END ", "PRIVATE", " KEY-----"].join("");
    const keyBody = generatedCanary(450, 64).replaceAll("_", "B");
    const result = await prepareOutboundSource(
      proseRequest("ordinary", {
        metadata: {
          private_key: `${marker}\n${keyBody}\n${endMarker}`,
        },
      }),
      DEFAULT_OPTIONS,
      new SyntheticHasher(),
    );
    expect(result.outcome).toBe("quarantined");
    expect(result.chunks).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(keyBody);
  });

  it("detects generated credential classes and preserves clean identifiers", () => {
    const token = generatedCanary(501);
    const encoded = encodeBase64(`password=${generatedCanary(502)}`);
    const secretCases = [
      `api_key=${token}`,
      `authorization: bearer ${generatedCanary(503)}`,
      `cookie: session=${generatedCanary(504)}`,
      `dbproto://operator:${generatedCanary(505)}@database.invalid/data`,
      `service_token_${generatedCanary(506)}`,
      `The token is ${generatedCanary(507)}`,
      encoded,
    ];
    let detected = 0;
    for (const value of secretCases) {
      const result = scrubText(value, "body");
      if (result.findings.length > 0 && !result.text.includes(value))
        detected += 1;
      expect(result.text).not.toContain(token);
    }
    expect(detected / secretCases.length).toBe(1);

    const cleanCases = [
      "A normal sentence about project decisions.",
      "018f47a2-6b2d-4a31-8f77-10d2387e2a11",
      "a3f0c1d2e4b5678901234567890abcdef1234567890abcdef1234567890abcd",
      "2026-07-12T14:22:31-07:00",
      "source_A7k9pQ3xL5vN8mR2dF6hJ0wZ",
    ];
    for (const value of cleanCases) {
      expect(scrubText(value, "body")).toEqual({
        text: value,
        findings: [],
        quarantined: false,
      });
    }
  });

  it("checks every encoded candidate without stateful-regex misses", () => {
    const encodedCandidates = Array.from({ length: 6 }, (_, index) =>
      encodeBase64(`client_secret=${generatedCanary(800 + index)}`),
    );
    const result = scrubText(encodedCandidates.join(" ordinary "), "body");
    expect(result.findings).toHaveLength(encodedCandidates.length);
    for (const candidate of encodedCandidates) {
      expect(result.text).not.toContain(candidate);
    }
  });
});

describe("portable deterministic chunking", () => {
  it("is byte-identical for small clean prose and separates embedding context", async () => {
    const text = "One compact, ordinary paragraph.";
    const result = await prepareOutboundSource(
      {
        ...proseRequest(text),
        load: async () => ({
          kind: "prose",
          text,
          contextHeader: "Project notebook",
        }),
      },
      { targetChars: 100, maxChars: 120, overlapChars: 10 },
      new SyntheticHasher(),
    );

    expect(result.outcome).toBe("prepared");
    if (result.outcome !== "prepared") return;
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0]?.storedText).toBe(text);
    expect(result.chunks[0]?.embeddingText).toBe(`Project notebook\n\n${text}`);
  });

  it("covers every prose character with bounded overlap and hard maxima", async () => {
    const text = Array.from(
      { length: 80 },
      (_, index) => `word-${index.toString().padStart(2, "0")}`,
    ).join(" ");
    const result = await prepareOutboundSource(
      proseRequest(text),
      DEFAULT_OPTIONS,
      new SyntheticHasher(),
    );

    expect(result.outcome).toBe("prepared");
    if (result.outcome !== "prepared") return;
    const ranges = result.chunks.map((chunk): [number, number] => {
      if (chunk.location.kind !== "prose") throw new Error("wrong kind");
      expect(chunk.storedText).toBe(
        text.slice(chunk.location.start, chunk.location.endExclusive),
      );
      return [chunk.location.start, chunk.location.endExclusive];
    });
    assertCovered(text.length, ranges);
    assertBounded(result.chunks, DEFAULT_OPTIONS.maxChars);
  });

  it("returns deterministic empty prose output", async () => {
    const first = await prepareOutboundSource(
      proseRequest(""),
      DEFAULT_OPTIONS,
      new SyntheticHasher(),
    );
    const second = await prepareOutboundSource(
      proseRequest(""),
      DEFAULT_OPTIONS,
      new SyntheticHasher(),
    );
    expect(first).toEqual(second);
    expect(first.outcome).toBe("prepared");
    expect(first.chunks).toEqual([]);
  });

  it("repeats table headers, bounds row counts, and subdivides oversized rows", async () => {
    const rows = [
      "one|short",
      "two|short",
      "three|short",
      generatedCanary(601, 190),
      "five|short",
    ];
    const header = "name|value";
    const options = {
      targetChars: 54,
      maxChars: 64,
      overlapChars: 0,
      maxTableRows: 2,
    };
    const result = await prepareOutboundSource(
      {
        sourceId: "table-1",
        filename: "table.csv",
        load: async () => ({ kind: "table", header, rows }),
      },
      options,
      new SyntheticHasher(),
    );

    expect(result.outcome).toBe("prepared");
    if (result.outcome !== "prepared") return;
    const spansByRow = rows.map((): [number, number][] => []);
    for (const chunk of result.chunks) {
      expect(chunk.storedText.startsWith(`${header}\n`)).toBe(true);
      expect(chunk.location.kind).toBe("table");
      if (chunk.location.kind !== "table") continue;
      expect(chunk.location.rows.length).toBeLessThanOrEqual(2);
      for (const span of chunk.location.rows) {
        spansByRow[span.rowIndex]?.push([span.start, span.endExclusive]);
      }
    }
    rows.forEach((row, index) =>
      assertCovered(row.length, spansByRow[index] ?? []),
    );
    expect(
      result.chunks.filter(
        (chunk) =>
          chunk.location.kind === "table" &&
          chunk.location.rows.some((span) => span.rowIndex === 3),
      ).length,
    ).toBeGreaterThan(1);
    assertBounded(result.chunks, options.maxChars);
  });

  it("represents an empty table with its bounded header", async () => {
    const result = await prepareOutboundSource(
      {
        sourceId: "table-empty",
        filename: "empty.csv",
        load: async () => ({
          kind: "table",
          header: "column-a|column-b",
          rows: [],
        }),
      },
      DEFAULT_OPTIONS,
      new SyntheticHasher(),
    );
    expect(result.outcome).toBe("prepared");
    if (result.outcome !== "prepared") return;
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0]?.storedText).toBe("column-a|column-b");
    assertBounded(result.chunks, DEFAULT_OPTIONS.maxChars);
  });

  it("keeps user and assistant turns ordered and subdivides oversized turns", async () => {
    const turns = [
      { role: "user" as const, text: "short question" },
      {
        role: "assistant" as const,
        text: Array.from({ length: 30 }, (_, index) => `answer${index}`).join(
          " ",
        ),
      },
      { role: "user" as const, text: "" },
    ];
    const result = await prepareOutboundSource(
      {
        sourceId: "session-2",
        filename: "conversation.jsonl",
        load: async () => ({ kind: "session", turns }),
      },
      DEFAULT_OPTIONS,
      new SyntheticHasher(),
    );

    expect(result.outcome).toBe("prepared");
    if (result.outcome !== "prepared") return;
    const turnOrder = result.chunks.map((chunk) => {
      if (chunk.location.kind !== "session") throw new Error("wrong kind");
      expect(chunk.storedText.startsWith(`${chunk.location.role}:`)).toBe(true);
      return chunk.location.turnIndex;
    });
    expect(turnOrder).toEqual(
      [...turnOrder].sort((left, right) => left - right),
    );
    turns.forEach((turn, turnIndex) => {
      const ranges = result.chunks.flatMap((chunk): [number, number][] =>
        chunk.location.kind === "session" &&
        chunk.location.turnIndex === turnIndex
          ? [[chunk.location.start, chunk.location.endExclusive]]
          : [],
      );
      assertCovered(turn.text.length, ranges);
    });
    expect(result.chunks.at(-1)?.storedText).toBe("user:");
    assertBounded(result.chunks, DEFAULT_OPTIONS.maxChars);
  });

  it("disambiguates hash collisions with deterministic bounded identifiers", async () => {
    const text = "z".repeat(300);
    const first = await prepareOutboundSource(
      proseRequest(text),
      { targetChars: 40, maxChars: 50, overlapChars: 5 },
      new ConstantHasher(),
    );
    const second = await prepareOutboundSource(
      proseRequest(text),
      { targetChars: 40, maxChars: 50, overlapChars: 5 },
      new ConstantHasher(),
    );

    expect(first).toEqual(second);
    expect(first.outcome).toBe("prepared");
    if (first.outcome !== "prepared") return;
    const ids = first.chunks.map((chunk) => chunk.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe("chunk-same-digest-with-unsafe-spaces");
    expect(ids[1]).toBe("chunk-same-digest-with-unsafe-spaces~2");
    assertBounded(first.chunks, 50);
  });

  it.each([
    { targetChars: 0, maxChars: 10, overlapChars: 0 },
    { targetChars: 11, maxChars: 10, overlapChars: 0 },
    { targetChars: 10, maxChars: 10, overlapChars: -1 },
    { targetChars: 10, maxChars: 10, overlapChars: 10 },
    { targetChars: 10.5, maxChars: 20, overlapChars: 0 },
    { targetChars: 10, maxChars: 20, overlapChars: 0, maxTableRows: 0 },
  ])(
    "rejects invalid public chunk configuration: $targetChars/$maxChars/$overlapChars",
    async (options) => {
      await expect(
        prepareOutboundSource(
          proseRequest("ordinary"),
          options,
          new SyntheticHasher(),
        ),
      ).rejects.toMatchObject({ code: "invalid-chunk-configuration" });
    },
  );
});
