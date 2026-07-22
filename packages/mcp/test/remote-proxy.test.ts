import { describe, expect, it, vi } from "vitest";

import {
  RemoteStreamableHttpClient,
  runRemoteStdioProxy,
  type RemoteFetch,
  type SecretCredentialHeaderProvider,
  type StdioOutput,
  type TransportDiagnostic,
} from "../src/index.js";

const ENDPOINT = "https://memory.example/mcp";
const SESSION = "a".repeat(64);

const initialize = {
  jsonrpc: "2.0",
  id: "initialize-1",
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "synthetic", version: "1" },
  },
};

function initResult(id: string | number | null = "initialize-1") {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      protocolVersion: "2025-11-25",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "synthetic", version: "1" },
    },
  };
}

function remoteResponse(
  body: BodyInit | null,
  options: {
    readonly status?: number;
    readonly contentType?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly url?: string;
    readonly redirected?: boolean;
  } = {},
): Response {
  const status = options.status ?? 200;
  const response = new Response(
    status === 204 || status === 202 ? null : body,
    {
      status,
      headers: {
        ...(options.contentType === undefined
          ? {}
          : { "Content-Type": options.contentType }),
        ...options.headers,
      },
    },
  );
  Object.defineProperty(response, "url", {
    configurable: true,
    value: options.url ?? ENDPOINT,
  });
  Object.defineProperty(response, "redirected", {
    configurable: true,
    value: options.redirected ?? false,
  });
  return response;
}

function jsonResponse(
  value: unknown,
  options: Parameters<typeof remoteResponse>[1] = {},
): Response {
  return remoteResponse(JSON.stringify(value), {
    contentType: "application/json",
    ...options,
  });
}

function initResponse(
  sessionId = SESSION,
  id: string | number | null = "initialize-1",
): Response {
  return jsonResponse(initResult(id), {
    headers: { "Mcp-Session-Id": sessionId },
  });
}

function diagnostics(): {
  readonly values: TransportDiagnostic[];
  readonly sink: { report(value: TransportDiagnostic): void };
} {
  const values: TransportDiagnostic[] = [];
  return {
    values,
    sink: {
      report(value) {
        values.push(value);
      },
    },
  };
}

function credentials(calls: boolean[] = []): SecretCredentialHeaderProvider {
  return {
    async authorize(headers, options) {
      calls.push(options.forceRefresh);
      headers.set("Authorization", "Bearer synthetic");
    },
  };
}

function client(
  fetch: RemoteFetch,
  overrides: Partial<{
    readonly credentials: SecretCredentialHeaderProvider;
    readonly diagnostics: ReturnType<typeof diagnostics>["sink"];
    readonly timeoutMs: number;
    readonly maxResponseBytes: number;
    readonly maxEventBytes: number;
    readonly maxEvents: number;
  }> = {},
): RemoteStreamableHttpClient {
  return new RemoteStreamableHttpClient({
    endpoint: ENDPOINT,
    fetch,
    credentials: overrides.credentials ?? credentials(),
    diagnostics: overrides.diagnostics ?? diagnostics().sink,
    ...(overrides.timeoutMs === undefined
      ? {}
      : { timeoutMs: overrides.timeoutMs }),
    ...(overrides.maxResponseBytes === undefined
      ? {}
      : { maxResponseBytes: overrides.maxResponseBytes }),
    ...(overrides.maxEventBytes === undefined
      ? {}
      : { maxEventBytes: overrides.maxEventBytes }),
    ...(overrides.maxEvents === undefined
      ? {}
      : { maxEvents: overrides.maxEvents }),
  });
}

function posted(init: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

describe("remote Streamable HTTP client", () => {
  it("captures initialization session/version and sends both on later messages", async () => {
    const requests: RequestInit[] = [];
    const fetch: RemoteFetch = vi.fn(async (url, init) => {
      expect(url).toBe(ENDPOINT);
      requests.push(init);
      const message = posted(init);
      if (message["method"] === "initialize") return initResponse();
      if (!Object.prototype.hasOwnProperty.call(message, "id")) {
        return remoteResponse(null, { status: 202 });
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: message["id"],
        result: { ok: true },
      });
    });
    const value = client(fetch, {
      credentials: {
        async authorize(headers) {
          headers.set("Authorization", "Bearer synthetic");
          headers.set("Mcp-Session-Id", "attacker-fixed-session".repeat(2));
          headers.set("Mcp-Protocol-Version", "attacker-version");
        },
      },
    });
    await expect(value.forward(initialize)).resolves.toEqual([initResult()]);
    await expect(
      value.forward({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    ).resolves.toEqual([]);
    await expect(
      value.forward({ jsonrpc: "2.0", id: 2, method: "ping" }),
    ).resolves.toMatchObject([{ id: 2, result: { ok: true } }]);

    const firstHeaders = new Headers(requests[0]?.headers);
    expect(firstHeaders.has("Mcp-Session-Id")).toBe(false);
    expect(firstHeaders.has("Mcp-Protocol-Version")).toBe(false);
    for (const request of requests.slice(1)) {
      const headers = new Headers(request.headers);
      expect(headers.get("Mcp-Session-Id")).toBe(SESSION);
      expect(headers.get("Mcp-Protocol-Version")).toBe("2025-11-25");
      expect(headers.get("Authorization")).toBe("Bearer synthetic");
      expect(request.redirect).toBe("manual");
    }
  });

  it("refreshes credentials once on 401 and never retries a second 401", async () => {
    const refreshes: boolean[] = [];
    let calls = 0;
    const value = client(
      async () => {
        calls += 1;
        return calls === 1
          ? remoteResponse(null, { status: 401 })
          : initResponse();
      },
      { credentials: credentials(refreshes) },
    );
    await expect(value.forward(initialize)).resolves.toEqual([initResult()]);
    expect(refreshes).toEqual([false, true]);
    expect(calls).toBe(2);

    let deniedCalls = 0;
    const denied = client(
      async () => {
        deniedCalls += 1;
        return remoteResponse(null, { status: 401 });
      },
      { credentials: credentials() },
    );
    const result = await denied.forward(initialize);
    expect(result).toMatchObject([
      { id: "initialize-1", error: { code: -32001 } },
    ]);
    expect(deniedCalls).toBe(2);
  });

  it("reports 404 session loss honestly and never queues or retries later writes", async () => {
    let calls = 0;
    const value = client(async (_url, init) => {
      calls += 1;
      const message = posted(init);
      if (message["method"] === "initialize") return initResponse();
      if (!Object.prototype.hasOwnProperty.call(message, "id")) {
        return remoteResponse(null, { status: 202 });
      }
      return remoteResponse(null, { status: 404 });
    });
    await value.forward(initialize);
    await value.forward({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    const lost = await value.forward({
      jsonrpc: "2.0",
      id: "write-1",
      method: "tools/call",
      params: { name: "memory.remember", arguments: {} },
    });
    expect(lost).toMatchObject([{ id: "write-1", error: { code: -32004 } }]);
    const unavailable = await value.forward({
      jsonrpc: "2.0",
      id: "write-2",
      method: "tools/call",
      params: { name: "memory.remember", arguments: {} },
    });
    expect(unavailable).toMatchObject([
      { id: "write-2", error: { code: -32004 } },
    ]);
    expect(calls).toBe(3);
  });

  it("surfaces 429 Retry-After without retrying", async () => {
    let calls = 0;
    const value = client(async (_url, init) => {
      calls += 1;
      const message = posted(init);
      if (message["method"] === "initialize") return initResponse();
      if (!Object.prototype.hasOwnProperty.call(message, "id")) {
        return remoteResponse(null, { status: 202 });
      }
      return remoteResponse(null, {
        status: 429,
        headers: { "Retry-After": "3" },
      });
    });
    await value.forward(initialize);
    await value.forward({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    const result = await value.forward({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "memory.get", arguments: { factId: "fact-1" } },
    });
    expect(result).toMatchObject([
      {
        id: 9,
        error: { code: -32029, data: { retryAfterMs: 3_000 } },
      },
    ]);
    expect(calls).toBe(3);
  });

  it("denies redirects and hostile final URLs before accepting responses", async () => {
    const inits: RequestInit[] = [];
    const redirecting = client(async (_url, init) => {
      inits.push(init);
      return remoteResponse(null, {
        status: 302,
        headers: { Location: "https://attacker.example/mcp" },
      });
    });
    const redirected = await redirecting.forward(initialize);
    expect(redirected).toMatchObject([
      { id: "initialize-1", error: { code: -32009 } },
    ]);
    expect(inits[0]?.redirect).toBe("manual");

    const hostile = client(async () =>
      remoteResponse(JSON.stringify(initResult()), {
        contentType: "application/json",
        headers: { "Mcp-Session-Id": SESSION },
        url: "https://attacker.example/mcp",
      }),
    );
    const wrongOrigin = await hostile.forward(initialize);
    expect(wrongOrigin).toMatchObject([
      { id: "initialize-1", error: { code: -32009 } },
    ]);
  });

  it("supports bounded SSE with a priming event and multiple server messages", async () => {
    let initialized = false;
    const value = client(async (_url, init) => {
      const message = posted(init);
      if (message["method"] === "initialize") return initResponse();
      if (message["method"] === "notifications/initialized") {
        initialized = true;
        return remoteResponse(null, { status: 202 });
      }
      expect(initialized).toBe(true);
      const serverNotification = {
        jsonrpc: "2.0",
        method: "notifications/message",
        params: { level: "info", data: "synthetic" },
      };
      const correlated = {
        jsonrpc: "2.0",
        id: message["id"],
        result: { ok: true },
      };
      const body = [
        "id: prime",
        "data:",
        "",
        `data: ${JSON.stringify(serverNotification)}`,
        "",
        `data: ${JSON.stringify(correlated)}`,
        "",
        "",
      ].join("\n");
      return remoteResponse(body, { contentType: "text/event-stream" });
    });
    await value.forward(initialize);
    await value.forward({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    const messages = await value.forward({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/list",
    });
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ method: "notifications/message" });
    expect(messages[1]).toMatchObject({ id: 22, result: { ok: true } });
  });

  it("rejects malformed, oversized, mis-correlated, and rotated responses", async () => {
    const malformedCanary = ["malformed", "response", "canary"].join("-");
    const cases: Response[] = [
      remoteResponse(`data: ${malformedCanary}\n\n`, {
        contentType: "text/event-stream",
      }),
      remoteResponse(
        `data: ${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          result: { padding: "x".repeat(600) },
        })}\n\n`,
        { contentType: "text/event-stream" },
      ),
      jsonResponse({ jsonrpc: "2.0", id: 999, result: {} }),
      remoteResponse("x".repeat(1_100), {
        contentType: "application/json",
      }),
      remoteResponse(JSON.stringify({ jsonrpc: "2.0", id: 3, result: {} }), {
        contentType: "text/plain",
      }),
    ];
    for (const response of cases) {
      let initialized = false;
      const value = client(
        async (_url, _init) => {
          if (!initialized) {
            initialized = true;
            return initResponse();
          }
          if (!Object.prototype.hasOwnProperty.call(posted(_init), "id")) {
            return remoteResponse(null, { status: 202 });
          }
          return response;
        },
        { maxResponseBytes: 1_024, maxEventBytes: 512 },
      );
      await value.forward(initialize);
      await value.forward({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      const result = await value.forward({
        jsonrpc: "2.0",
        id: 3,
        method: "ping",
      });
      expect(result).toMatchObject([{ id: 3, error: { code: -32603 } }]);
      expect(JSON.stringify(result)).not.toContain(malformedCanary);
    }

    let first = true;
    const rotating = client(async (_url, init) => {
      if (first) {
        first = false;
        return initResponse();
      }
      if (!Object.prototype.hasOwnProperty.call(posted(init), "id")) {
        return remoteResponse(null, { status: 202 });
      }
      return jsonResponse(
        { jsonrpc: "2.0", id: 4, result: {} },
        { headers: { "Mcp-Session-Id": "b".repeat(64) } },
      );
    });
    await rotating.forward(initialize);
    await rotating.forward({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    const rotated = await rotating.forward({
      jsonrpc: "2.0",
      id: 4,
      method: "ping",
    });
    expect(rotated).toMatchObject([{ id: 4, error: { code: -32004 } }]);

    const fixed = client(async () => initResponse("short-session"));
    const fixedResult = await fixed.forward(initialize);
    expect(fixedResult).toMatchObject([
      { id: "initialize-1", error: { code: -32603 } },
    ]);
  });

  it("sanitizes credential and fetch exception canaries", async () => {
    const credentialCanary = ["credential", "provider", "canary"].join("-");
    const credentialDiagnostics = diagnostics();
    const badCredential = client(async () => initResponse(), {
      diagnostics: credentialDiagnostics.sink,
      credentials: {
        async authorize() {
          throw new Error(credentialCanary);
        },
      },
    });
    const credentialResult = await badCredential.forward(initialize);
    expect(JSON.stringify(credentialResult)).not.toContain(credentialCanary);
    expect(credentialDiagnostics.values).toContainEqual({
      severity: "error",
      code: "remote_credential_failed",
    });

    const fetchCanary = ["fetch", "provider", "canary"].join("-");
    const fetchDiagnostics = diagnostics();
    const badFetch = client(
      async () => {
        throw new Error(fetchCanary);
      },
      { diagnostics: fetchDiagnostics.sink },
    );
    const fetchResult = await badFetch.forward(initialize);
    expect(JSON.stringify(fetchResult)).not.toContain(fetchCanary);
    expect(fetchDiagnostics.values).toContainEqual({
      severity: "error",
      code: "remote_fetch_failed",
    });
  });

  it("aborts timed-out fetches with one fixed error", async () => {
    let observedAbort = false;
    const value = client(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            observedAbort = true;
            reject(new Error(["timeout", "canary"].join("-")));
          });
        }),
      { timeoutMs: 100 },
    );
    const result = await value.forward(initialize);
    expect(observedAbort).toBe(true);
    expect(result).toMatchObject([
      { id: "initialize-1", error: { code: -32008 } },
    ]);
  });
});

class ProxyOutput implements StdioOutput {
  readonly chunks: string[] = [];
  drains = 0;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return this.chunks.length > 1;
  }

  async waitForDrain(): Promise<void> {
    this.drains += 1;
  }
}

function inputLines(values: readonly unknown[]): AsyncIterable<Uint8Array> {
  const encoded = new TextEncoder().encode(
    `${values.map((value) => JSON.stringify(value)).join("\n")}\n`,
  );
  return (async function* input() {
    yield encoded;
  })();
}

describe("local stdio to remote proxy", () => {
  it("uses an initialization barrier, allows bounded out-of-order completion, and serializes stdout", async () => {
    let releaseSlow: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const fetch: RemoteFetch = async (_url, init) => {
      const message = posted(init);
      if (message["method"] === "initialize") return initResponse();
      const headers = new Headers(init.headers);
      expect(headers.get("Mcp-Session-Id")).toBe(SESSION);
      expect(headers.get("Mcp-Protocol-Version")).toBe("2025-11-25");
      if (!Object.prototype.hasOwnProperty.call(message, "id")) {
        return remoteResponse(null, { status: 202 });
      }
      if (message["id"] === 2) await slow;
      if (message["id"] === 3) setTimeout(releaseSlow, 0);
      return jsonResponse({
        jsonrpc: "2.0",
        id: message["id"],
        result: { ok: true },
      });
    };
    const remote = client(fetch);
    const output = new ProxyOutput();
    const values = [
      initialize,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "ping" },
    ];
    await runRemoteStdioProxy(remote, {
      input: inputLines(values),
      output,
      diagnostics: diagnostics().sink,
      maxInFlight: 4,
    });
    const messages = output.chunks.map(
      (chunk) => JSON.parse(chunk) as Record<string, unknown>,
    );
    expect(messages.map(({ id }) => id)).toEqual(["initialize-1", 3, 2]);
    expect(output.drains).toBe(1);
    expect(output.chunks.every((chunk) => chunk.endsWith("\n"))).toBe(true);
  });

  it("suppresses notification output and emits bounded parse errors", async () => {
    const remote = client(async () => initResponse());
    const output = new ProxyOutput();
    const raw = new TextEncoder().encode(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n{\n',
    );
    await runRemoteStdioProxy(remote, {
      input: (async function* input() {
        yield raw;
      })(),
      output,
      diagnostics: diagnostics().sink,
    });
    expect(output.chunks).toHaveLength(1);
    expect(JSON.parse(output.chunks[0]!)).toMatchObject({
      id: null,
      error: { code: -32700 },
    });
  });
});
