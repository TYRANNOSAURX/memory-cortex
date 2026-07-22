import { describe, expect, it, vi } from "vitest";

import {
  StreamableHttpHandler,
  createTrustedInvocationContext,
  runStdioTransport,
  type HttpCompositionInput,
  type McpMessageEngine,
  type StdioOutput,
  type TransportDiagnostic,
  type TrustedInvocationContext,
} from "../src/index.js";

const OBSERVED_AT = "2035-06-07T08:09:10.000Z";
const ACCEPT = "application/json, text/event-stream";

class SyntheticEngine implements McpMessageEngine {
  readonly invocations: (TrustedInvocationContext | undefined)[] = [];
  #state: "new" | "awaiting" | "ready" = "new";

  async handle(
    input: unknown,
    invocation?: TrustedInvocationContext,
  ): Promise<unknown | null> {
    this.invocations.push(invocation);
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }
    const message = input as Record<string, unknown>;
    const method = message["method"];
    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    if (method === "explode") {
      throw new Error(["provider", "transport", "canary"].join("-"));
    }
    if (method === "initialize" && hasId && this.#state === "new") {
      this.#state = "awaiting";
      const params = message["params"] as Record<string, unknown>;
      const requested = params["protocolVersion"];
      return {
        jsonrpc: "2.0",
        id: message["id"] as string | number | null,
        result: {
          protocolVersion:
            requested === "2025-06-18" ? "2025-06-18" : "2025-11-25",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "synthetic", version: "1" },
        },
      };
    }
    if (method === "notifications/initialized" && !hasId) {
      if (this.#state === "awaiting") this.#state = "ready";
      return null;
    }
    if (!hasId) return null;
    if (method !== "ping" && this.#state !== "ready") {
      return {
        jsonrpc: "2.0",
        id: message["id"] as string | number | null,
        error: { code: -32002, message: "Server is not initialized" },
      };
    }
    return {
      jsonrpc: "2.0",
      id: message["id"] as string | number | null,
      result: { method },
    };
  }
}

class SyntheticOutput implements StdioOutput {
  readonly chunks: string[] = [];
  drains = 0;
  failNext = false;
  backpressure = true;

  write(chunk: string): boolean {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("synthetic output failure");
    }
    this.chunks.push(chunk);
    const ready = this.backpressure;
    this.backpressure = true;
    return ready;
  }

  async waitForDrain(): Promise<void> {
    this.drains += 1;
  }
}

function byteInput(...values: string[]): AsyncIterable<Uint8Array> {
  return (async function* input() {
    for (const value of values) yield new TextEncoder().encode(value);
  })();
}

const invocation = createTrustedInvocationContext({
  invocationId: "transport-invocation",
  observedAt: OBSERVED_AT,
});

describe("direct stdio transport", () => {
  it("frames newline JSON, suppresses notification responses, and honors backpressure", async () => {
    const output = new SyntheticOutput();
    output.backpressure = false;
    const diagnostics: TransportDiagnostic[] = [];
    const createInvocation = vi.fn(() => invocation);
    await runStdioTransport(new SyntheticEngine(), {
      input: byteInput(
        '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
        '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
      ),
      output,
      diagnostics: {
        report: (value) => {
          diagnostics.push(value);
        },
      },
      createInvocation,
    });
    expect(output.chunks).toHaveLength(1);
    expect(JSON.parse(output.chunks[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { method: "ping" },
    });
    expect(output.drains).toBe(1);
    expect(createInvocation).toHaveBeenCalledOnce();
    expect(diagnostics).toEqual([]);
  });

  it("bounds lines, discards an oversized frame, and resumes at the next newline", async () => {
    const output = new SyntheticOutput();
    const diagnostics: TransportDiagnostic[] = [];
    const oversized = JSON.stringify({ value: "x".repeat(1_100) });
    await runStdioTransport(new SyntheticEngine(), {
      input: byteInput(
        `${oversized}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n`,
      ),
      output,
      diagnostics: {
        report: (value) => {
          diagnostics.push(value);
        },
      },
      createInvocation: () => invocation,
      maxLineBytes: 1_024,
    });
    expect(output.chunks).toHaveLength(1);
    expect(JSON.parse(output.chunks[0]!)).toMatchObject({ id: 2 });
    expect(diagnostics).toContainEqual({
      severity: "warning",
      code: "stdio_line_oversized",
    });
  });

  it("returns sanitized parse/internal errors and never writes diagnostics to stdout", async () => {
    const output = new SyntheticOutput();
    const canary = ["provider", "transport", "canary"].join("-");
    await runStdioTransport(new SyntheticEngine(), {
      input: byteInput(
        "not-json\n",
        '{"jsonrpc":"2.0","id":3,"method":"explode"}\n',
      ),
      output,
      diagnostics: { report: () => undefined },
      createInvocation: () => invocation,
    });
    expect(output.chunks).toHaveLength(2);
    expect(JSON.stringify(output.chunks)).not.toContain(canary);
    expect(JSON.parse(output.chunks[0]!)).toMatchObject({
      error: { code: -32700, message: "Parse error" },
    });
    expect(JSON.parse(output.chunks[1]!)).toMatchObject({
      error: { code: -32603, message: "Internal error" },
    });
  });

  it("handles invalid UTF-8, input failure, and incomplete EOF with fixed diagnostics", async () => {
    const output = new SyntheticOutput();
    const diagnostics: TransportDiagnostic[] = [];
    const input = (async function* brokenInput() {
      yield new Uint8Array([0xff, 0x0a]);
      yield new TextEncoder().encode("partial");
      throw new Error(["input", "canary"].join("-"));
    })();
    await runStdioTransport(new SyntheticEngine(), {
      input,
      output,
      diagnostics: {
        report: (value) => {
          diagnostics.push(value);
        },
      },
      createInvocation: () => invocation,
    });
    expect(JSON.parse(output.chunks[0]!)).toMatchObject({
      error: { code: -32700 },
    });
    expect(diagnostics).toEqual([
      { severity: "warning", code: "stdio_invalid_utf8" },
      { severity: "error", code: "stdio_input_failed" },
    ]);

    const eofDiagnostics: TransportDiagnostic[] = [];
    await runStdioTransport(new SyntheticEngine(), {
      input: byteInput("partial"),
      output: new SyntheticOutput(),
      diagnostics: {
        report: (value) => {
          eofDiagnostics.push(value);
        },
      },
      createInvocation: () => invocation,
    });
    expect(eofDiagnostics).toEqual([
      { severity: "warning", code: "stdio_incomplete_line" },
    ]);
  });
});

interface HttpFixture {
  readonly handler: StreamableHttpHandler;
  readonly engines: SyntheticEngine[];
  readonly compositions: HttpCompositionInput[];
}

function httpFixture(
  overrides: {
    readonly maxBodyBytes?: number;
    readonly maxSessions?: number;
    readonly sessionTtlMs?: number;
    readonly now?: () => number;
    readonly compose?: (input: HttpCompositionInput) => Promise<{
      readonly engine: McpMessageEngine;
      readonly invocation: TrustedInvocationContext;
    }>;
  } = {},
): HttpFixture {
  const engines: SyntheticEngine[] = [];
  const compositions: HttpCompositionInput[] = [];
  const handler = new StreamableHttpHandler({
    isOriginAllowed: (origin) => origin === "https://client.example",
    compose:
      overrides.compose ??
      (async (input) => {
        compositions.push(input);
        if (input.request.headers.get("Authorization") !== "Bearer synthetic") {
          throw new Error("synthetic authentication failure");
        }
        const engine =
          input.expectedEngine === null
            ? new SyntheticEngine()
            : input.expectedEngine;
        if (
          engine instanceof SyntheticEngine &&
          input.expectedEngine === null
        ) {
          engines.push(engine);
        }
        return { engine, invocation };
      }),
    ...(overrides.maxBodyBytes === undefined
      ? {}
      : { maxBodyBytes: overrides.maxBodyBytes }),
    ...(overrides.maxSessions === undefined
      ? {}
      : { maxSessions: overrides.maxSessions }),
    ...(overrides.sessionTtlMs === undefined
      ? {}
      : { sessionTtlMs: overrides.sessionTtlMs }),
    ...(overrides.now === undefined ? {} : { now: overrides.now }),
  });
  return { handler, engines, compositions };
}

function httpRequest(
  method: string,
  body?: unknown,
  headers: Readonly<Record<string, string>> = {},
): Request {
  return new Request("https://server.example/mcp", {
    method,
    headers: {
      Origin: "https://client.example",
      Authorization: "Bearer synthetic",
      ...(method === "POST"
        ? { Accept: ACCEPT, "Content-Type": "application/json" }
        : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function initializeHttp(
  handler: StreamableHttpHandler,
  id: string | number = 1,
): Promise<{ readonly response: Response; readonly sessionId: string }> {
  const response = await handler.handle(
    httpRequest("POST", {
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "synthetic", version: "1" },
      },
    }),
  );
  const sessionId = response.headers.get("Mcp-Session-Id");
  expect(response.status).toBe(200);
  expect(sessionId).toMatch(/^[a-f0-9]{64}$/);
  if (sessionId === null) throw new TypeError("Expected session ID");
  return { response, sessionId };
}

function sessionHeaders(
  sessionId: string,
  extra: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  return {
    "Mcp-Session-Id": sessionId,
    "Mcp-Protocol-Version": "2025-11-25",
    ...extra,
  };
}

describe("Streamable HTTP transport", () => {
  it("mints one session, accepts notifications, serves JSON requests, and terminates by DELETE", async () => {
    const { handler } = httpFixture();
    const { sessionId } = await initializeHttp(handler);
    expect(sessionId.length).toBeGreaterThanOrEqual(32);
    expect(handler.activeSessionCount).toBe(1);

    const initialized = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", method: "notifications/initialized" },
        sessionHeaders(sessionId),
      ),
    );
    expect(initialized.status).toBe(202);
    expect(await initialized.text()).toBe("");

    const ping = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", id: "ping-1", method: "ping" },
        sessionHeaders(sessionId),
      ),
    );
    expect(ping.status).toBe(200);
    expect(ping.headers.get("Content-Type")).toContain("application/json");
    await expect(ping.json()).resolves.toMatchObject({ id: "ping-1" });

    const deleted = await handler.handle(
      httpRequest("DELETE", undefined, sessionHeaders(sessionId)),
    );
    expect(deleted.status).toBe(204);
    expect(handler.activeSessionCount).toBe(0);
    const gone = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", id: 2, method: "ping" },
        sessionHeaders(sessionId),
      ),
    );
    expect(gone.status).toBe(404);
  });

  it("rejects session fixation, missing or mismatched versions, and unknown sessions", async () => {
    const { handler } = httpFixture();
    const fixed = await handler.handle(
      httpRequest(
        "POST",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "synthetic", version: "1" },
          },
        },
        { "Mcp-Session-Id": "attacker-session-id-that-is-long-enough-0001" },
      ),
    );
    expect(fixed.status).toBe(400);

    const { sessionId } = await initializeHttp(handler);
    const missingVersion = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", id: 2, method: "ping" },
        {
          "Mcp-Session-Id": sessionId,
        },
      ),
    );
    expect(missingVersion.status).toBe(400);
    const wrongVersion = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", id: 3, method: "ping" },
        sessionHeaders(sessionId, {
          "Mcp-Protocol-Version": "2025-03-26",
        }),
      ),
    );
    expect(wrongVersion.status).toBe(400);
    const unknown = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", id: 4, method: "ping" },
        sessionHeaders("session-unknown-000000000000000000000000"),
      ),
    );
    expect(unknown.status).toBe(404);
  });

  it("prevents cross-session engine substitution", async () => {
    let wrongEngine = false;
    const engines: McpMessageEngine[] = [];
    const { handler } = httpFixture({
      compose: async (input) => {
        if (input.expectedEngine === null) {
          const engine = new SyntheticEngine();
          engines.push(engine);
          return { engine, invocation };
        }
        return {
          engine: wrongEngine
            ? (engines[1] ?? new SyntheticEngine())
            : input.expectedEngine,
          invocation,
        };
      },
    });
    const first = await initializeHttp(handler, 1);
    const second = await initializeHttp(handler, 2);
    expect(first.sessionId).not.toBe(second.sessionId);
    wrongEngine = true;
    const crossed = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", id: 5, method: "ping" },
        sessionHeaders(first.sessionId),
      ),
    );
    expect(crossed.status).toBe(401);
  });

  it("prevents one engine from being initialized into multiple sessions", async () => {
    const shared = new SyntheticEngine();
    const { handler } = httpFixture({
      compose: async () => ({ engine: shared, invocation }),
    });
    await initializeHttp(handler, 1);
    const second = await handler.handle(
      httpRequest("POST", {
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "synthetic", version: "1" },
        },
      }),
    );
    expect(second.status).toBe(409);
    expect(handler.activeSessionCount).toBe(1);
  });

  it("reserves shared engine identity during concurrent initialization", async () => {
    let release: () => void = () => undefined;
    let markStarted: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const delegate = new SyntheticEngine();
    const shared: McpMessageEngine = {
      async handle(input, trustedInvocation) {
        markStarted();
        await gate;
        return delegate.handle(input, trustedInvocation);
      },
    };
    const { handler } = httpFixture({
      maxSessions: 2,
      compose: async () => ({ engine: shared, invocation }),
    });
    const first = initializeHttp(handler, 1);
    await started;
    const second = await handler.handle(
      httpRequest("POST", {
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "synthetic", version: "1" },
        },
      }),
    );
    expect(second.status).toBe(409);
    release();
    await expect(first).resolves.toBeDefined();
    expect(handler.activeSessionCount).toBe(1);
  });

  it("validates Origin, content negotiation, media type, and GET semantics", async () => {
    const { handler } = httpFixture();
    const denied = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", id: 1, method: "ping" },
        {
          Origin: "https://attacker.example",
        },
      ),
    );
    expect(denied.status).toBe(403);

    const badAccept = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", id: 1, method: "ping" },
        {
          Accept: "application/json",
        },
      ),
    );
    expect(badAccept.status).toBe(406);
    const badType = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", id: 1, method: "ping" },
        {
          "Content-Type": "text/plain",
        },
      ),
    );
    expect(badType.status).toBe(415);

    const { sessionId } = await initializeHttp(handler);
    const getWrongAccept = await handler.handle(
      httpRequest(
        "GET",
        undefined,
        sessionHeaders(sessionId, { Accept: "application/json" }),
      ),
    );
    expect(getWrongAccept.status).toBe(406);
    const get = await handler.handle(
      httpRequest(
        "GET",
        undefined,
        sessionHeaders(sessionId, {
          Accept: "text/event-stream",
          "Last-Event-ID": "unsupported-resume-cursor",
        }),
      ),
    );
    expect(get.status).toBe(405);
  });

  it("bounds and validates POST bodies and rejects client responses", async () => {
    const { handler } = httpFixture({ maxBodyBytes: 1_024 });
    const oversized = await handler.handle(
      httpRequest("POST", {
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
        padding: "x".repeat(1_100),
      }),
    );
    expect(oversized.status).toBe(413);
    const malformed = await handler.handle(
      new Request("https://server.example/mcp", {
        method: "POST",
        headers: {
          Origin: "https://client.example",
          Authorization: "Bearer synthetic",
          Accept: ACCEPT,
          "Content-Type": "application/json",
        },
        body: "{",
      }),
    );
    expect(malformed.status).toBe(400);
    const batch = await handler.handle(httpRequest("POST", []));
    expect(batch.status).toBe(400);

    const { sessionId } = await initializeHttp(handler);
    const clientResponse = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", id: 7, result: {} },
        sessionHeaders(sessionId),
      ),
    );
    expect(clientResponse.status).toBe(400);
  });

  it("sanitizes auth errors, rejects forged invocation contexts, and withholds JSON from composition", async () => {
    const canary = ["authorization", "error", "canary"].join("-");
    const seen: HttpCompositionInput[] = [];
    let forged = false;
    const engine = new SyntheticEngine();
    const { handler } = httpFixture({
      compose: async (input) => {
        seen.push(input);
        if (input.request.headers.get("X-Throw") === "yes") {
          throw new Error(canary);
        }
        return {
          engine: input.expectedEngine ?? engine,
          invocation: forged
            ? ({
                invocationId: "forged",
                observedAt: OBSERVED_AT,
              } as TrustedInvocationContext)
            : invocation,
        };
      },
    });
    const unauthorized = await handler.handle(
      httpRequest(
        "POST",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "synthetic", version: "1" },
          },
        },
        { "X-Throw": "yes" },
      ),
    );
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.text()).not.toContain(canary);

    forged = true;
    const rejected = await handler.handle(
      httpRequest("POST", {
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "synthetic", version: "1" },
          spaceId: "attacker-space",
        },
      }),
    );
    expect(rejected.status).toBe(401);
    expect(seen.every((input) => !("spaceId" in input))).toBe(true);
    expect(seen.every((input) => input.request.bodyUsed)).toBe(true);
  });

  it("contains unexpected injected clock failures at the public handler", async () => {
    const canary = ["clock", "failure", "canary"].join("-");
    const { handler } = httpFixture({
      now: () => {
        throw new Error(canary);
      },
    });
    const response = await handler.handle(
      httpRequest("POST", { jsonrpc: "2.0", id: 90, method: "ping" }),
    );
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(canary);
  });

  it("enforces session capacity and expiry", async () => {
    let now = 1_000;
    const { handler } = httpFixture({
      maxSessions: 1,
      sessionTtlMs: 1_000,
      now: () => now,
    });
    const first = await initializeHttp(handler);
    const full = await handler.handle(
      httpRequest("POST", {
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "synthetic", version: "1" },
        },
      }),
    );
    expect(full.status).toBe(503);
    now = 2_001;
    const expired = await handler.handle(
      httpRequest(
        "POST",
        { jsonrpc: "2.0", id: 3, method: "ping" },
        sessionHeaders(first.sessionId),
      ),
    );
    expect(expired.status).toBe(404);
    await expect(initializeHttp(handler, 4)).resolves.toBeDefined();
  });

  it("reserves session capacity across concurrent initialization", async () => {
    let release: () => void = () => undefined;
    let markStarted: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const { handler } = httpFixture({
      maxSessions: 1,
      compose: async (input) => {
        markStarted();
        await gate;
        return {
          engine: input.expectedEngine ?? new SyntheticEngine(),
          invocation,
        };
      },
    });
    const first = initializeHttp(handler, 1);
    await started;
    const second = await handler.handle(
      httpRequest("POST", {
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "synthetic", version: "1" },
        },
      }),
    );
    expect(second.status).toBe(503);
    release();
    await expect(first).resolves.toBeDefined();
    expect(handler.activeSessionCount).toBe(1);
  });
});
