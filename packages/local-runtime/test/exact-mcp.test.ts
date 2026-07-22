import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  composeLocalRuntime,
  type ComposedLocalRuntime,
  type LocalRuntimeIdentity,
} from "../src/index.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("exact-only local MCP", () => {
  it("isolates two spaces in one root and reopens their durable projections", async () => {
    const root = await temporaryRoot();
    const alphaIdentity = identity("a");
    const betaIdentity = identity("b");

    const alpha = await composeLocalRuntime({
      root,
      profile: "exact-only",
      identity: alphaIdentity,
    });
    const alphaFirst = await mcpSession(alpha, [
      rememberCall(2, "alpha-entity", "Alpha decision"),
      searchCall(3, "Alpha"),
    ]);
    expect(toolData(alphaFirst, 2)).toMatchObject({ status: "applied" });
    expect(exactContents(toolData(alphaFirst, 3))).toEqual(["Alpha decision"]);
    await alpha.close();

    const beta = await composeLocalRuntime({
      root,
      profile: "exact-only",
      identity: betaIdentity,
    });
    const betaFirst = await mcpSession(beta, [
      rememberCall(2, "beta-entity", "Beta decision"),
      searchCall(3, "Alpha"),
      searchCall(4, "Beta"),
    ]);
    expect(exactContents(toolData(betaFirst, 3))).toEqual([]);
    expect(exactContents(toolData(betaFirst, 4))).toEqual(["Beta decision"]);
    await beta.close();

    const alphaReopened = await composeLocalRuntime({
      root,
      profile: "exact-only",
      identity: alphaIdentity,
    });
    const reopenedAlpha = await mcpSession(alphaReopened, [
      searchCall(2, "Alpha"),
      searchCall(3, "Beta"),
    ]);
    expect(exactContents(toolData(reopenedAlpha, 2))).toEqual([
      "Alpha decision",
    ]);
    expect(exactContents(toolData(reopenedAlpha, 3))).toEqual([]);
    await alphaReopened.close();

    const betaReopened = await composeLocalRuntime({
      root,
      profile: "exact-only",
      identity: betaIdentity,
    });
    const reopenedBeta = await mcpSession(betaReopened, [
      searchCall(2, "Beta"),
      searchCall(3, "Alpha"),
    ]);
    expect(exactContents(toolData(reopenedBeta, 2))).toEqual(["Beta decision"]);
    expect(exactContents(toolData(reopenedBeta, 3))).toEqual([]);
    await betaReopened.close();
  });
});

async function mcpSession(
  runtime: ComposedLocalRuntime,
  calls: readonly Record<string, unknown>[],
): Promise<readonly JsonRpcResponse[]> {
  const messages = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "local-runtime-test", version: "1" },
      },
    },
    {
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    },
    ...calls,
  ];
  const chunks: string[] = [];
  const diagnostics: unknown[] = [];
  await runtime.runStdio({
    input: (async function* input() {
      for (const message of messages) {
        yield new TextEncoder().encode(`${JSON.stringify(message)}\n`);
      }
    })(),
    output: {
      write(chunk) {
        chunks.push(chunk);
        return true;
      },
      async waitForDrain() {},
    },
    diagnostics: {
      report: (value) => {
        diagnostics.push(value);
      },
    },
  });
  expect(diagnostics).toEqual([]);
  return chunks.map((chunk) => JSON.parse(chunk) as JsonRpcResponse);
}

function rememberCall(id: number, entityId: string, content: string) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name: "memory.remember",
      arguments: {
        entityId,
        path: "/profile",
        attribute: "decision",
        content,
      },
    },
  };
}

function searchCall(id: number, query: string) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name: "memory.search",
      arguments: { query, limit: 10, includeProvenance: true },
    },
  };
}

function toolData(
  responses: readonly JsonRpcResponse[],
  id: number,
): Record<string, unknown> {
  const response = responses.find((candidate) => candidate.id === id);
  if (response === undefined || !("result" in response))
    throw new Error(`Missing MCP response ${id}`);
  const structured = response.result["structuredContent"];
  if (!isRecord(structured) || structured["ok"] !== true)
    throw new Error(`MCP tool ${id} failed`);
  const data = structured["data"];
  if (!isRecord(data)) throw new Error(`MCP tool ${id} returned invalid data`);
  return data;
}

function exactContents(data: Record<string, unknown>): string[] {
  const exact = data["exact"];
  if (!Array.isArray(exact)) throw new Error("Search response is invalid");
  return exact.map((hit) => {
    if (!isRecord(hit) || !isRecord(hit["document"]))
      throw new Error("Search hit is invalid");
    const excerpt = hit["document"]["excerpt"];
    if (typeof excerpt !== "string")
      throw new Error("Search excerpt is invalid");
    return excerpt;
  });
}

interface JsonRpcResponse {
  readonly id: string | number | null;
  readonly result?: Readonly<Record<string, unknown>>;
  readonly error?: Readonly<Record<string, unknown>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-local-mcp-"));
  roots.push(root);
  return root;
}

function identity(seed: string): LocalRuntimeIdentity {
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
