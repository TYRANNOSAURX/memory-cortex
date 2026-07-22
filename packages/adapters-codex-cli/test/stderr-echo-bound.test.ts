import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtractionInput } from "@memory-cortex/contracts";
import { describe, expect, it } from "vitest";

import {
  CodexCliFactExtractor,
  type ProcessRunner,
  type ProcessRunRequest,
  type ProcessRunResult,
} from "../src/index.js";

/**
 * Codex CLI echoes the whole prompt on stderr, so the stderr bound has to scale
 * with the input bound. Regression guard for captures that were dead-lettered
 * after a fixed 16 KiB cap SIGTERMed the extraction sub-second.
 */
const DEFAULT_MAX_INPUT_BYTES = 512 * 1_024;
const STDERR_ECHO_HEADROOM_BYTES = 256 * 1_024;

const SUCCESS: ProcessRunResult = {
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  timedOut: false,
  aborted: false,
  outputLimitExceeded: false,
};

class RecordingRunner implements ProcessRunner {
  readonly requests: ProcessRunRequest[] = [];

  async run(request: ProcessRunRequest): Promise<ProcessRunResult> {
    this.requests.push(request);
    await writeFile(
      argumentValue(request, "--output-last-message"),
      JSON.stringify({ facts: [] }),
      { mode: 0o600 },
    );
    return SUCCESS;
  }
}

describe("codex stderr echo bound", () => {
  it("defaults the stderr bound above the prompt it must absorb", async () => {
    const runner = new RecordingRunner();
    await extract(runner, {});

    const request = firstRequest(runner);
    expect(request.maxStderrBytes).toBe(
      DEFAULT_MAX_INPUT_BYTES + STDERR_ECHO_HEADROOM_BYTES,
    );
    // The runner never accepts more stdin than this, and codex mirrors it.
    expect(request.maxStderrBytes).toBeGreaterThan(request.maxStdinBytes);
  });

  it("tracks a custom input bound so the invariant survives retuning", async () => {
    for (const maxInputBytes of [
      64 * 1_024,
      1_024 * 1_024,
      4 * 1_024 * 1_024,
    ]) {
      const runner = new RecordingRunner();
      await extract(runner, { maxInputBytes });

      const request = firstRequest(runner);
      expect(request.maxStderrBytes).toBe(
        maxInputBytes + STDERR_ECHO_HEADROOM_BYTES,
      );
      expect(request.maxStderrBytes).toBeGreaterThan(request.maxStdinBytes);
    }
  });

  it("still honours an explicit stderr bound", async () => {
    const runner = new RecordingRunner();
    await extract(runner, { maxStderrBytes: 3 * 1_024 * 1_024 });

    expect(firstRequest(runner).maxStderrBytes).toBe(3 * 1_024 * 1_024);
  });

  it("allows an explicit bound large enough for the largest input", async () => {
    const runner = new RecordingRunner();
    await extract(runner, {
      maxInputBytes: 4 * 1_024 * 1_024,
      maxStderrBytes: 8 * 1_024 * 1_024,
    });

    expect(firstRequest(runner).maxStderrBytes).toBe(8 * 1_024 * 1_024);
  });

  it("rejects an explicit stderr bound over the ceiling", async () => {
    await expect(
      extract(new RecordingRunner(), {
        maxStderrBytes: 8 * 1_024 * 1_024 + 1,
      }),
    ).rejects.toThrow();
  });
});

async function extract(
  runner: ProcessRunner,
  overrides: Readonly<Record<string, number>>,
): Promise<unknown> {
  const fixtureRoot = await mkdtemp(
    join(tmpdir(), "memory-cortex-codex-stderr-bound-"),
  );
  try {
    const temporaryRoot = join(fixtureRoot, "work");
    const codexHome = join(fixtureRoot, "codex-home");
    await Promise.all([
      mkdir(temporaryRoot, { mode: 0o700 }),
      mkdir(codexHome, { mode: 0o700 }),
    ]);
    await writeFile(
      join(codexHome, "auth.json"),
      JSON.stringify({ authMode: "synthetic-test" }),
      { mode: 0o600 },
    );

    const extractor = new CodexCliFactExtractor({
      binary: "codex",
      model: "public-codex-model",
      reasoningEffort: "low",
      runner,
      temporaryRoot,
      codexHome,
      ...overrides,
    });
    return await extractor.extract(input);
  } finally {
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}

function firstRequest(runner: RecordingRunner): ProcessRunRequest {
  const request = runner.requests[0];
  if (request === undefined) throw new Error("extractor never ran a process");
  return request;
}

function argumentValue(request: ProcessRunRequest, flag: string): string {
  const index = request.args.indexOf(flag);
  const value = request.args[index + 1];
  if (index < 0 || value === undefined) {
    throw new Error(`missing codex argument ${flag}`);
  }
  return value;
}

const input: ExtractionInput = {
  sourceId: "session-123",
  sourceKind: "session",
  text: "user: we decided the lease is fifteen minutes.",
  observedAt: "2030-01-02T03:04:05.000Z",
  maxFacts: 25,
};
