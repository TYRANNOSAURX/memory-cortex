import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import {
  LEGACY_READ_ONLY_TOOLS,
  parseLegacyReadonlyBridgeArguments,
  runLegacyReadonlyBridge,
} from "../src/legacy-readonly-bridge.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("legacy read-only MCP bridge", () => {
  it("parses only an explicit absolute command and non-secret inherited environment names", () => {
    expect(
      parseLegacyReadonlyBridgeArguments([
        "--inherit-env",
        "CORTEX_REALM",
        "--",
        process.execPath,
        "/tmp/upstream.mjs",
        "mcp-proxy",
        "memory",
      ]),
    ).toEqual({
      command: process.execPath,
      args: ["/tmp/upstream.mjs", "mcp-proxy", "memory"],
      inheritEnvironment: ["CORTEX_REALM"],
    });

    for (const invalid of [
      [process.execPath],
      ["--", "node", "upstream.mjs"],
      ["--inherit-env", "CORTEX_REALM", process.execPath],
      ["--inherit-env", "UPSTREAM_TOKEN", "--", process.execPath],
      [
        "--inherit-env",
        "CORTEX_REALM",
        "--inherit-env",
        "CORTEX_REALM",
        "--",
        process.execPath,
      ],
      ["--", process.execPath, "line\nbreak"],
    ]) {
      expect(() => parseLegacyReadonlyBridgeArguments(invalid)).toThrow(
        TypeError,
      );
    }
  });

  it("filters tools/list, rejects mutations locally, and forwards lifecycle traffic over chunked NDJSON", async () => {
    const script = await upstreamScript();
    const requests = [
      rpc(1, "initialize", { protocolVersion: "2025-03-26" }),
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: "server-request",
        result: { roots: [] },
      },
      rpc("catalog", "tools/list", {}),
      rpc("read", "tools/call", {
        name: "health",
        arguments: { detail: "normal" },
      }),
      rpc("blocked", "tools/call", {
        name: "promote",
        arguments: { privateMarker: "MUST_NOT_LEAVE_CLIENT" },
      }),
      rpc("ping", "ping", {}),
    ];
    const bytes = Buffer.from(
      `${requests.map((request) => JSON.stringify(request)).join("\r\n")}\r\n`,
      "utf8",
    );
    const chunks = splitBytes(bytes, [1, 2, 5, 3, 11, 7, 17]);
    const stdout = capture();
    const stderr = capture();

    const exitCode = await runLegacyReadonlyBridge({
      command: process.execPath,
      args: [script],
      inheritEnvironment: ["CORTEX_REALM"],
      environment: {
        HOME: "/tmp/synthetic-home",
        PATH: process.env["PATH"],
        CORTEX_REALM: "work",
        UNRELATED_VALUE: "must-not-cross",
      },
      input: Readable.from(chunks),
      output: stdout.stream,
      error: stderr.stream,
    });

    expect(exitCode).toBe(0);
    const messages = parseOutput(stdout.text());
    const byId = new Map(
      messages
        .filter((message) => Object.hasOwn(message, "id"))
        .map((message) => [message["id"], message]),
    );
    expect(byId.get(1)?.["result"]).toMatchObject({
      protocolVersion: "2025-03-26",
    });
    expect(messages).toContainEqual({
      jsonrpc: "2.0",
      id: "server-callback",
      method: "roots/list",
    });

    const catalog = byId.get("catalog")?.["result"] as Record<string, unknown>;
    expect(catalog["nextCursor"]).toBe("opaque");
    expect(
      (catalog["tools"] as Record<string, unknown>[]).map(
        (tool) => tool["name"],
      ),
    ).toEqual(LEGACY_READ_ONLY_TOOLS);

    expect(byId.get("read")?.["result"]).toEqual({
      tool: "health",
      initialized: true,
      realm: "work",
      unrelatedEnvironmentPresent: false,
    });
    expect(byId.get("blocked")).toEqual({
      jsonrpc: "2.0",
      id: "blocked",
      error: {
        code: -32601,
        message: "Tool is unavailable through this read-only bridge",
      },
    });
    expect(byId.get("ping")?.["result"]).toEqual({
      initialized: true,
      clientResponseForwarded: true,
    });
    expect(stdout.text()).not.toContain("MUST_NOT_LEAVE_CLIENT");
    expect(stdout.text()).not.toContain("promote");
    expect(stderr.text()).toBe(
      "[memory-cortex] legacy_readonly_bridge_upstream_stderr\n",
    );
    expect(stderr.text()).not.toContain("UPSTREAM_PRIVATE_TEXT");
  });

  it("drops a rejected tools/call notification without disclosing it upstream", async () => {
    const script = await upstreamScript();
    const stdout = capture();
    const stderr = capture();
    const input = Readable.from([
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "remember", arguments: { value: "PRIVATE_VALUE" } },
      })}\n${JSON.stringify(rpc(1, "ping", {}))}\n`,
    ]);

    const exitCode = await runLegacyReadonlyBridge({
      command: process.execPath,
      args: [script],
      inheritEnvironment: [],
      input,
      output: stdout.stream,
      error: stderr.stream,
    });

    expect(exitCode).toBe(0);
    expect(parseOutput(stdout.text())).toHaveLength(1);
    expect(stdout.text()).not.toContain("PRIVATE_VALUE");
  });

  it("fails closed on an oversized client frame without logging its payload", async () => {
    const script = await upstreamScript();
    const marker = "OVERSIZED_PRIVATE_MARKER";
    const stdout = capture();
    const stderr = capture();
    const input = Readable.from([
      JSON.stringify(
        rpc(1, "tools/call", {
          name: "health",
          arguments: { value: `${marker}${"x".repeat(4 * 1024 * 1024)}` },
        }),
      ),
    ]);

    const exitCode = await runLegacyReadonlyBridge({
      command: process.execPath,
      args: [script],
      inheritEnvironment: [],
      input,
      output: stdout.stream,
      error: stderr.stream,
    });

    expect(exitCode).toBe(1);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toContain(
      "legacy_readonly_bridge_client_protocol_error",
    );
    expect(stderr.text()).not.toContain(marker);
  });

  it("fails closed on malformed upstream frames and reports no upstream bytes", async () => {
    const root = await fixtureRoot();
    const script = join(root, "malformed-upstream.mjs");
    await writeFile(
      script,
      "process.stdin.resume(); process.stdout.write('{\\\"private\\\":'); process.stdin.on('end', () => process.exit(0));",
      { mode: 0o600 },
    );
    const stdout = capture();
    const stderr = capture();

    const exitCode = await runLegacyReadonlyBridge({
      command: process.execPath,
      args: [script],
      inheritEnvironment: [],
      input: Readable.from([]),
      output: stdout.stream,
      error: stderr.stream,
    });

    expect(exitCode).toBe(1);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toContain(
      "legacy_readonly_bridge_upstream_protocol_error",
    );
    expect(stderr.text()).not.toContain("private");
  });

  it("returns a fixed failure for a missing executable and a nonzero child exit", async () => {
    const root = await fixtureRoot();
    const missing = capture();
    const missingCode = await runLegacyReadonlyBridge({
      command: join(root, "missing-executable"),
      args: [],
      inheritEnvironment: [],
      input: Readable.from([]),
      output: capture().stream,
      error: missing.stream,
    });
    expect(missingCode).toBe(1);
    expect(missing.text()).toContain(
      "legacy_readonly_bridge_upstream_start_failed",
    );
    expect(missing.text()).not.toContain(root);

    const script = join(root, "nonzero.mjs");
    await writeFile(
      script,
      "process.stdin.resume(); process.stdin.on('end', () => process.exit(7));",
      { mode: 0o600 },
    );
    const nonzero = capture();
    const nonzeroCode = await runLegacyReadonlyBridge({
      command: process.execPath,
      args: [script],
      inheritEnvironment: [],
      input: Readable.from([]),
      output: capture().stream,
      error: nonzero.stream,
    });
    expect(nonzeroCode).toBe(1);
    expect(nonzero.text()).toContain(
      "legacy_readonly_bridge_upstream_exit_failed",
    );
    expect(nonzero.text()).not.toContain("nonzero.mjs");
  });
});

async function upstreamScript(): Promise<string> {
  const root = await fixtureRoot();
  const path = join(root, "upstream.mjs");
  await writeFile(
    path,
    `
let buffered = "";
let initialized = false;
let clientResponseForwarded = false;
const toolNames = ${JSON.stringify([
      ...LEGACY_READ_ONLY_TOOLS,
      "remember",
      "update_memory",
      "assert_fact",
      "retract_fact",
      "pin",
      "unpin",
      "promote",
    ])};
function send(value) {
  const frame = JSON.stringify(value) + "\\n";
  const pivot = Math.max(1, Math.floor(frame.length / 3));
  process.stdout.write(frame.slice(0, pivot));
  process.stdout.write(frame.slice(pivot));
}
function respond(message) {
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} } } });
    send({ jsonrpc: "2.0", id: "server-callback", method: "roots/list" });
  } else if (message.method === "notifications/initialized") {
    initialized = true;
  } else if (message.id === "server-request" && message.result) {
    clientResponseForwarded = true;
  } else if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools: toolNames.map((name) => ({ name, description: name, inputSchema: { type: "object" } })), nextCursor: "opaque" } });
  } else if (message.method === "tools/call") {
    send({ jsonrpc: "2.0", id: message.id, result: { tool: message.params.name, initialized, realm: process.env.CORTEX_REALM ?? null, unrelatedEnvironmentPresent: process.env.UNRELATED_VALUE !== undefined } });
  } else if (message.method === "ping") {
    send({ jsonrpc: "2.0", id: message.id, result: { initialized, clientResponseForwarded } });
  }
}
process.stderr.write("UPSTREAM_PRIVATE_TEXT\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (;;) {
    const newline = buffered.indexOf("\\n");
    if (newline < 0) break;
    const line = buffered.slice(0, newline).replace(/\\r$/, "");
    buffered = buffered.slice(newline + 1);
    if (line.length > 0) respond(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    { mode: 0o600 },
  );
  return path;
}

function rpc(
  id: string | number,
  method: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method, params };
}

function splitBytes(
  bytes: Buffer,
  sizes: readonly number[],
): readonly Buffer[] {
  const chunks: Buffer[] = [];
  let offset = 0;
  let index = 0;
  while (offset < bytes.length) {
    const size = sizes[index % sizes.length] ?? 1;
    chunks.push(bytes.subarray(offset, Math.min(offset + size, bytes.length)));
    offset += size;
    index += 1;
  }
  return chunks;
}

function capture(): { readonly stream: Writable; text(): string } {
  const chunks: Buffer[] = [];
  return {
    stream: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
    }),
    text: () => Buffer.concat(chunks).toString("utf8"),
  };
}

function parseOutput(text: string): Record<string, unknown>[] {
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-legacy-bridge-"));
  roots.push(root);
  await mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}
