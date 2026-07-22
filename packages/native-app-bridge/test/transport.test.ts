import { describe, expect, it, vi } from "vitest";

import {
  runNativeAppStdioTransport,
  success,
  type NativeAppDispatch,
} from "../src/index.js";

describe("native app supervised stdio transport", () => {
  it("emits exactly one response and then its ordered events", async () => {
    const handle = vi.fn(async (): Promise<NativeAppDispatch> => ({
      response: success("request-1", helloResult()),
      events: [
        {
          version: 1,
          event: "memory.changed",
          spaceSession: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          payload: {
            operation: "correct",
            status: "applied",
            previousFactId: "fact:one",
            currentFactId: "fact:two",
            headRevision: "revision:2",
            chainSequence: 2,
          },
        },
      ],
    }));
    const output = collector();
    await runNativeAppStdioTransport(
      { handle },
      {
        input: chunks(
          '{"id":"request-1","version":1,"method":"hello","params":{"supportedVersions":[1]}}\n',
        ),
        output,
        diagnostics: { report: vi.fn() },
      },
    );

    expect(handle).toHaveBeenCalledTimes(1);
    const lines = output.text.trim().split("\n").map(parse);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      id: "request-1",
      result: { protocol: "memory-cortex/native-app" },
    });
    expect(lines[1]).toMatchObject({ event: "memory.changed" });
  });

  it("fatal-closes invalid JSON instead of inventing a response ID", async () => {
    const handle = vi.fn();
    const output = collector();
    await runNativeAppStdioTransport(
      { handle },
      {
        input: chunks("not-json\n", validLine("never-called")),
        output,
        diagnostics: { report: vi.fn() },
      },
    );

    expect(handle).not.toHaveBeenCalled();
    expect(output.text.trim().split("\n").map(parse)).toEqual([
      {
        version: 1,
        event: "protocol.fatal",
        payload: { code: "invalid_frame" },
      },
    ]);
  });

  it("enforces the raw frame bound before parsing", async () => {
    const handle = vi.fn();
    const output = collector();
    const diagnostics = vi.fn();
    await runNativeAppStdioTransport(
      { handle },
      {
        input: chunks(`${"x".repeat(1_025)}\n`),
        output,
        diagnostics: { report: diagnostics },
        maxLineBytes: 1_024,
      },
    );

    expect(handle).not.toHaveBeenCalled();
    expect(diagnostics).toHaveBeenCalledWith({
      severity: "warning",
      code: "app_bridge_oversized_frame",
    });
    expect(parse(output.text.trim())).toMatchObject({
      event: "protocol.fatal",
    });
  });

  it("fatal-closes an unterminated frame at end of input", async () => {
    const handle = vi.fn();
    const output = collector();
    const diagnostics = vi.fn();
    await runNativeAppStdioTransport(
      { handle },
      {
        input: chunks(
          '{"id":"unterminated","version":1,"method":"hello","params":{}}',
        ),
        output,
        diagnostics: { report: diagnostics },
      },
    );

    expect(handle).not.toHaveBeenCalled();
    expect(diagnostics).toHaveBeenCalledWith({
      severity: "warning",
      code: "app_bridge_incomplete_line",
    });
    expect(parse(output.text.trim())).toEqual({
      version: 1,
      event: "protocol.fatal",
      payload: { code: "invalid_frame" },
    });
  });

  it("honors writable backpressure", async () => {
    const waits = vi.fn(async () => undefined);
    const writes: string[] = [];
    await runNativeAppStdioTransport(
      {
        async handle(): Promise<NativeAppDispatch> {
          return {
            response: success("backpressure", helloResult()),
            events: [],
          };
        },
      },
      {
        input: chunks(validLine("backpressure")),
        output: {
          write(value) {
            writes.push(value);
            return false;
          },
          waitForDrain: waits,
        },
        diagnostics: { report: vi.fn() },
      },
    );
    expect(writes).toHaveLength(1);
    expect(waits).toHaveBeenCalledTimes(1);
  });

  it("does not write a method-invalid alternate bridge result", async () => {
    const diagnostics = vi.fn();
    const output = collector();
    await runNativeAppStdioTransport(
      {
        async handle(): Promise<NativeAppDispatch> {
          return {
            response: success("malformed-result", { accepted: true }),
            events: [],
          };
        },
      },
      {
        input: chunks(validLine("malformed-result")),
        output,
        diagnostics: { report: diagnostics },
      },
    );

    expect(output.text.trim().split("\n").map(parse)).toEqual([
      {
        version: 1,
        event: "protocol.fatal",
        payload: { code: "output_failed" },
      },
    ]);
    expect(diagnostics).toHaveBeenCalledWith({
      severity: "error",
      code: "app_bridge_output_failed",
    });
  });

  it("writes the response but never a malformed alternate bridge event", async () => {
    const diagnostics = vi.fn();
    const output = collector();
    await runNativeAppStdioTransport(
      {
        async handle(): Promise<NativeAppDispatch> {
          return {
            response: success("malformed-event", helloResult()),
            events: [
              {
                version: 1,
                event: "memory.changed",
                spaceSession: "A".repeat(32),
                payload: {
                  operation: "correct",
                  status: "not-a-status",
                  previousFactId: "fact:one",
                  currentFactId: "fact:two",
                  headRevision: "revision:2",
                  chainSequence: 2,
                },
              },
            ],
          } as unknown as NativeAppDispatch;
        },
      },
      {
        input: chunks(validLine("malformed-event")),
        output,
        diagnostics: { report: diagnostics },
      },
    );

    const lines = output.text.trim().split("\n").map(parse);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ id: "malformed-event" });
    expect(lines[1]).toEqual({
      version: 1,
      event: "protocol.fatal",
      payload: { code: "output_failed" },
    });
    expect(diagnostics).toHaveBeenCalledWith({
      severity: "error",
      code: "app_bridge_output_failed",
    });
  });

  it("preserves the correlated internal-error fallback for oversized results", async () => {
    const diagnostics = vi.fn();
    const output = collector();
    await runNativeAppStdioTransport(
      {
        async handle(): Promise<NativeAppDispatch> {
          return {
            response: success("oversized-result", { blob: "x".repeat(2_000) }),
            events: [],
          };
        },
      },
      {
        input: chunks(validLine("oversized-result")),
        output,
        diagnostics: { report: diagnostics },
        maxLineBytes: 1_024,
      },
    );

    expect(parse(output.text.trim())).toEqual({
      id: "oversized-result",
      version: 1,
      error: {
        code: "internal",
        message: "The native app operation failed",
        retryable: false,
      },
    });
    expect(diagnostics).not.toHaveBeenCalled();
  });

  it("closes the channel after a strictly valid fatal event", async () => {
    const handle = vi.fn(async (): Promise<NativeAppDispatch> => ({
      response: success("fatal-source", helloResult()),
      events: [
        {
          version: 1,
          event: "protocol.fatal",
          payload: { code: "output_failed" },
        },
      ],
    }));
    const output = collector();
    await runNativeAppStdioTransport(
      { handle },
      {
        input: chunks(validLine("fatal-source"), validLine("never-handled")),
        output,
        diagnostics: { report: vi.fn() },
      },
    );

    expect(handle).toHaveBeenCalledTimes(1);
    const lines = output.text.trim().split("\n").map(parse);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ id: "fatal-source" });
    expect(lines[1]).toEqual({
      version: 1,
      event: "protocol.fatal",
      payload: { code: "output_failed" },
    });
  });
});

function collector() {
  const state = {
    text: "",
    write(value: string) {
      state.text += value;
      return true;
    },
    async waitForDrain() {},
  };
  return state;
}

async function* chunks(...values: string[]): AsyncIterable<Uint8Array> {
  for (const value of values) yield new TextEncoder().encode(value);
}

function validLine(id: string): string {
  return `${JSON.stringify({
    id,
    version: 1,
    method: "hello",
    params: { supportedVersions: [1] },
  })}\n`;
}

function helloResult() {
  return {
    protocol: "memory-cortex/native-app",
    protocolVersion: 1,
    bridgeVersion: "test-bridge",
    profile: "exact-only",
    spaces: [{ spaceHandle: "personal", displayName: "Personal" }],
    capabilities: [
      "spaces.sessions",
      "system.summary",
      "activity.recent",
      "memories.read",
      "memories.versioned-write",
      "review.pending",
      "hygiene.preview",
      "hygiene.atomic-single-fact",
    ],
    limitations: ["live-processing-unavailable", "atomic-merge-unavailable"],
  };
}

function parse(value: string): unknown {
  return JSON.parse(value) as unknown;
}
