import { describe, expect, it, vi } from "vitest";

import {
  ContractError,
  McpToolOutcomeSchema,
  createSpaceContext,
  type FactRecord,
  type AssertFactRequest,
  type LedgerCommandResult,
  type Provenance,
  type SearchDocument,
  type SpaceContext,
} from "@memory-cortex/contracts";

import {
  MCP_TOOLS,
  McpProtocolEngine,
  McpToolHost,
  createTrustedInvocationContext,
  type JsonRpcResponse,
  type McpToolHostDependencies,
} from "../src/index.js";

const OBSERVED_AT = "2034-05-06T07:08:09.000Z";

function space(spaceId: string): SpaceContext {
  return createSpaceContext({
    spaceId,
    principalId: `principal:${spaceId}`,
    authority: "interactive",
    capabilities: [
      "memory:read",
      "memory:write",
      "memory:promote",
      "operations:read",
    ],
  });
}

function fact(label: string): FactRecord {
  return {
    factId: "shared-fact-id",
    factUuid: `uuid:${label}`,
    entityId: "shared-entity-id",
    path: "/synthetic",
    attribute: "label",
    value: { type: "string", value: label },
    valueHash: `sha256:${label}`,
    authority: "interactive",
    confidence: 1,
    assertedAt: OBSERVED_AT,
    provenance: {
      kind: "interactive",
      sourceId: `source:${label}`,
      observedAt: OBSERVED_AT,
    },
    tombstone: false,
    chainSequence: 1,
    chainHash: `sha256:chain-${label}`,
  };
}

function applied(): LedgerCommandResult {
  return {
    protocolVersion: 1,
    status: "applied",
    commandId: "command-1",
    revision: "revision-1",
    chainSequence: 1,
    chainHash: "sha256:chain-1",
    generatedResourceIds: ["fact-1"],
  };
}

function document(label: string): SearchDocument {
  return {
    documentId: "shared-document-id",
    entityId: "shared-entity-id",
    title: "Synthetic document",
    excerpt: label,
    sourceKind: "fact",
    metadata: {},
    provenance: [
      {
        kind: "interactive",
        sourceId: `source:${label}`,
        observedAt: OBSERVED_AT,
      },
    ],
  };
}

function dependencies(
  context: SpaceContext,
  label: string,
  overrides: Partial<McpToolHostDependencies> = {},
): McpToolHostDependencies {
  const stored = fact(label);
  return {
    space: context,
    hasher: {
      digestJson: vi.fn(async () => "sha256:opaque-invocation"),
    },
    ledger: {
      isBoundTo: (candidate) => candidate === context,
      getFact: vi.fn(async () => stored),
      assertFact: vi.fn(async () => applied()),
      supersedeFact: vi.fn(async () => applied()),
      retractFact: vi.fn(async () => applied()),
      getProvenance: vi.fn(async () => ({
        root: stored,
        ancestors: [],
        complete: true,
      })),
      promoteFact: vi.fn(async () => applied()),
    },
    memoryQueries: {
      isBoundTo: (candidate) => candidate === context,
      pending: vi.fn(async () => ({ protocolVersion: 1 as const, facts: [] })),
    },
    search: {
      search: vi.fn(async () => ({
        protocolVersion: 1 as const,
        exact: [],
        semantic: [],
        partial: false,
        warnings: [],
      })),
      open: vi.fn(async () => document(label)),
      similar: vi.fn(async () => ({
        protocolVersion: 1 as const,
        semantic: [],
        partial: false,
        warnings: [],
      })),
    },
    health: {
      isBoundTo: (candidate) => candidate === context,
      health: vi.fn(async () => ({
        protocolVersion: 1 as const,
        status: "healthy" as const,
        components: [
          { name: "ledger", status: "healthy" as const, code: "ok" },
        ],
      })),
    },
    indexStatus: {
      isBoundTo: (candidate) => candidate === context,
      indexStatus: vi.fn(async () => ({
        protocolVersion: 1 as const,
        status: "ready" as const,
        lexical: { status: "ready" as const, code: "ok" },
        vector: null,
        code: "ok",
      })),
    },
    ...overrides,
  };
}

function engine(
  label = "alpha",
  overrides: Partial<McpToolHostDependencies> = {},
): McpProtocolEngine {
  const context = space(`space:${label}`);
  return new McpProtocolEngine(
    new McpToolHost(dependencies(context, label, overrides)),
    { toolPageSize: 5 },
  );
}

async function initialize(value: McpProtocolEngine): Promise<void> {
  const response = await value.handle({
    jsonrpc: "2.0",
    id: "initialize-1",
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "synthetic-client", version: "1.0.0" },
    },
  });
  expect(response).toMatchObject({
    id: "initialize-1",
    result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } },
  });
  expect(
    await value.handle({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }),
  ).toBeNull();
}

function toolResult(response: JsonRpcResponse | null): Record<string, unknown> {
  expect(response).not.toBeNull();
  expect(response).toHaveProperty("result");
  return (response as { result: Record<string, unknown> }).result;
}

const invocation = createTrustedInvocationContext({
  invocationId: "invocation-1",
  observedAt: OBSERVED_AT,
});

describe("MCP JSON-RPC lifecycle", () => {
  it("enforces exact success and failure outcome invariants", () => {
    expect(
      McpToolOutcomeSchema.safeParse({
        protocolVersion: 1,
        tool: "memory.get",
        ok: true,
      }).success,
    ).toBe(false);
    expect(
      McpToolOutcomeSchema.safeParse({
        protocolVersion: 1,
        tool: "memory.get",
        ok: false,
        data: {},
        error: {
          protocolVersion: 1,
          code: "internal",
          message: "Synthetic",
          retryable: false,
        },
      }).success,
    ).toBe(false);
  });

  it("enforces initialize then initialized while allowing ping", async () => {
    const value = engine();
    expect(
      await value.handle({ jsonrpc: "2.0", id: 1, method: "ping" }),
    ).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {},
    });
    expect(
      await value.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ).toMatchObject({ error: { code: -32002 } });

    const init = await value.handle({
      jsonrpc: "2.0",
      id: null,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "client", version: "1" },
      },
    });
    expect(init).toMatchObject({
      id: null,
      result: { protocolVersion: "2025-06-18" },
    });
    expect(
      await value.handle({ jsonrpc: "2.0", id: "early", method: "tools/list" }),
    ).toMatchObject({ error: { code: -32002 } });
    expect(
      await value.handle({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    ).toBeNull();
    expect(
      await value.handle({
        jsonrpc: "2.0",
        id: "again",
        method: "initialize",
        params: {},
      }),
    ).toMatchObject({ error: { code: -32600 } });
  });

  it("preserves string, number, and null IDs exactly", async () => {
    for (const id of ["request-7", 7.25, null] as const) {
      const value = engine(String(id));
      const response = await value.handle({
        jsonrpc: "2.0",
        id,
        method: "ping",
      });
      expect(response).toHaveProperty("id", id);
      expect(typeof response?.id).toBe(typeof id);
    }
  });

  it("returns no response to notifications and rejects all batches", async () => {
    const value = engine();
    expect(
      await value.handle({ jsonrpc: "2.0", method: "unknown/notification" }),
    ).toBeNull();
    expect(await value.handle([])).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Batch requests are not supported" },
    });
    expect(
      await value.handle([{ jsonrpc: "2.0", id: 1, method: "ping" }]),
    ).toMatchObject({
      id: null,
      error: { code: -32600 },
    });
  });

  it("rejects hostile nesting before recursive schema validation", async () => {
    const value = engine();
    let nested: Record<string, unknown> = {};
    for (let depth = 0; depth < 40; depth += 1) nested = { nested };
    await expect(
      value.handle({ jsonrpc: "2.0", id: 9, method: "ping", params: nested }),
    ).resolves.toMatchObject({ id: null, error: { code: -32600 } });
  });
});

describe("MCP tool discovery and calls", () => {
  it("refuses a composition with services bound to a sibling space", () => {
    const context = space("space:composition");
    const base = dependencies(context, "composition");
    expect(
      () =>
        new McpToolHost({
          ...base,
          memoryQueries: {
            ...base.memoryQueries,
            isBoundTo: () => false,
          },
        }),
    ).toThrow("same ambient SpaceContext");
  });

  it("paginates the exact approved stable tool list with schemas", async () => {
    const value = engine();
    await initialize(value);
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const result = toolResult(
        await value.handle({
          jsonrpc: "2.0",
          id: `page:${found.length}`,
          method: "tools/list",
          params: cursor === undefined ? {} : { cursor },
        }),
      );
      const tools = result["tools"] as Array<Record<string, unknown>>;
      for (const tool of tools) {
        found.push(tool["name"] as string);
        expect(tool["inputSchema"]).toMatchObject({
          type: "object",
          additionalProperties: false,
        });
        expect(tool["outputSchema"]).toMatchObject({
          type: "object",
          additionalProperties: false,
        });
      }
      cursor = result["nextCursor"] as string | undefined;
    } while (cursor !== undefined);
    expect(found).toEqual(MCP_TOOLS.map(({ name }) => name));
    expect(found).toHaveLength(14);
  });

  it("returns deep-cloned and frozen discovery data", async () => {
    const value = engine();
    await initialize(value);
    const first = toolResult(
      await value.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    );
    const tools = first["tools"] as Array<Record<string, unknown>>;
    const schema = tools[0]?.["inputSchema"] as object;
    expect(Object.isFrozen(tools)).toBe(true);
    expect(Object.isFrozen(schema)).toBe(true);
    expect(() => Object.assign(schema, { type: "array" })).toThrow();
    const second = toolResult(
      await value.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    );
    expect(
      (
        (second["tools"] as Array<Record<string, unknown>>)[0]?.[
          "inputSchema"
        ] as Record<string, unknown>
      )["type"],
    ).toBe("object");
  });

  it("returns matching structuredContent and serialized text", async () => {
    const value = engine();
    await initialize(value);
    const result = toolResult(
      await value.handle(
        {
          jsonrpc: "2.0",
          id: "get-1",
          method: "tools/call",
          params: {
            name: "memory.get",
            arguments: { factId: "shared-fact-id" },
          },
        },
        invocation,
      ),
    );
    const structured = result["structuredContent"];
    expect(McpToolOutcomeSchema.parse(structured)).toMatchObject({
      tool: "memory.get",
      ok: true,
      data: { fact: { value: { value: "alpha" } } },
    });
    expect(
      JSON.parse((result["content"] as Array<{ text: string }>)[0]!.text),
    ).toEqual(structured);
  });

  it("isolates identical IDs in two ambient spaces", async () => {
    const alpha = engine("alpha");
    const beta = engine("beta");
    await Promise.all([initialize(alpha), initialize(beta)]);
    const request = {
      jsonrpc: "2.0",
      id: "same-id",
      method: "tools/call",
      params: { name: "memory.get", arguments: { factId: "shared-fact-id" } },
    };
    const [left, right] = await Promise.all([
      alpha.handle(request, invocation),
      beta.handle(request, invocation),
    ]);
    expect(JSON.stringify(left)).toContain('"value":"alpha"');
    expect(JSON.stringify(right)).toContain('"value":"beta"');
    expect(JSON.stringify(left)).not.toContain('"value":"beta"');
    expect(JSON.stringify(right)).not.toContain('"value":"alpha"');
  });

  it("rejects identity and space injection inside strict tool arguments", async () => {
    const value = engine();
    await initialize(value);
    const result = toolResult(
      await value.handle(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "memory.get",
            arguments: {
              factId: "shared-fact-id",
              spaceId: "other",
              principalId: "attacker",
            },
          },
        },
        invocation,
      ),
    );
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { ok: false, error: { code: "invalid_request" } },
    });
  });

  it("sanitizes provider exceptions and never leaks a generated canary", async () => {
    const canary = ["run", "time", "provider", "canary"].join("-");
    const context = space("space:error");
    const base = dependencies(context, "error");
    const value = new McpProtocolEngine(
      new McpToolHost({
        ...base,
        ledger: {
          ...base.ledger,
          getFact: vi.fn(async () => {
            throw new Error(canary);
          }),
        },
      }),
    );
    await initialize(value);
    const response = await value.handle(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory.get", arguments: { factId: "shared-fact-id" } },
      },
      invocation,
    );
    expect(JSON.stringify(response)).not.toContain(canary);
    expect(response).toMatchObject({
      result: {
        isError: true,
        structuredContent: {
          error: { code: "internal", message: "Tool execution failed" },
        },
      },
    });
  });

  it("sanitizes host hashing dependency failures", async () => {
    const canary = ["hash", "dependency", "canary"].join("-");
    const context = space("space:hash-error");
    const base = dependencies(context, "hash-error");
    const value = new McpProtocolEngine(
      new McpToolHost({
        ...base,
        hasher: {
          digestJson: vi.fn(async () => {
            throw new Error(canary);
          }),
        },
      }),
    );
    await initialize(value);
    const response = await value.handle(
      {
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: {
          name: "memory.get",
          arguments: { factId: "shared-fact-id" },
        },
      },
      invocation,
    );
    expect(JSON.stringify(response)).not.toContain(canary);
    expect(response).toMatchObject({
      result: {
        isError: true,
        structuredContent: {
          error: { code: "internal", message: "Tool execution failed" },
        },
      },
    });
  });

  it("converts forged invocation context to a bounded tool error", async () => {
    const value = engine();
    await initialize(value);
    await expect(
      value.handle(
        {
          jsonrpc: "2.0",
          id: 41,
          method: "tools/call",
          params: {
            name: "memory.get",
            arguments: { factId: "shared-fact-id" },
          },
        },
        { invocationId: "forged", observedAt: OBSERVED_AT },
      ),
    ).resolves.toMatchObject({
      id: 41,
      result: {
        isError: true,
        structuredContent: { error: { code: "internal" } },
      },
    });
  });

  it("hashes invocation IDs before provenance reaches the ledger", async () => {
    const canary = ["invocation", "ledger", "canary"].join("-");
    const context = space("space:hash");
    const base = dependencies(context, "hash");
    const assertFact = vi.fn(
      async (_fact: AssertFactRequest, _provenance: Provenance) => applied(),
    );
    const digestJson = vi.fn(async () => "sha256:domain-separated");
    const value = new McpProtocolEngine(
      new McpToolHost({
        ...base,
        hasher: { digestJson },
        ledger: { ...base.ledger, assertFact },
      }),
    );
    await initialize(value);
    const response = await value.handle(
      {
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "memory.assert_fact",
          arguments: {
            entityId: "entity-1",
            path: "/synthetic",
            attribute: "value",
            value: { type: "string", value: "synthetic" },
          },
        },
      },
      createTrustedInvocationContext({
        invocationId: canary,
        observedAt: OBSERVED_AT,
      }),
    );
    expect(digestJson).toHaveBeenCalledWith(
      {
        domain: "memory-cortex:mcp-invocation:v1",
        invocationId: canary,
      },
      "sha-256",
    );
    expect(assertFact.mock.calls[0]?.[1]).toMatchObject({
      sourceId: "mcp:sha256:domain-separated",
    });
    expect(JSON.stringify(assertFact.mock.calls[0])).not.toContain(canary);
    expect(JSON.stringify(response)).not.toContain(canary);
  });

  it("derives mutation provenance from the authenticated ambient authority", async () => {
    const context = createSpaceContext({
      spaceId: "space:session-miner",
      principalId: "principal:session-miner",
      authority: "session-miner",
      capabilities: ["memory:write"],
    });
    const base = dependencies(context, "session-miner");
    const assertFact = vi.fn(
      async (_fact: AssertFactRequest, _provenance: Provenance) => applied(),
    );
    const value = new McpProtocolEngine(
      new McpToolHost({
        ...base,
        ledger: { ...base.ledger, assertFact },
      }),
    );
    await initialize(value);

    await value.handle(
      {
        jsonrpc: "2.0",
        id: 43,
        method: "tools/call",
        params: {
          name: "memory.remember",
          arguments: {
            entityId: "entity-1",
            path: "/synthetic",
            attribute: "value",
            content: "synthetic",
          },
        },
      },
      createTrustedInvocationContext({
        invocationId: "session-miner-invocation",
        observedAt: OBSERVED_AT,
      }),
    );

    expect(assertFact.mock.calls[0]?.[1]).toMatchObject({ kind: "session" });
  });

  it("returns outputSchema-conforming envelopes for every approved tool", async () => {
    const value = engine();
    await initialize(value);
    const args: Readonly<Record<string, Record<string, unknown>>> = {
      "memory.get": { factId: "shared-fact-id" },
      "memory.search": { query: "synthetic" },
      "memory.remember": {
        entityId: "entity-1",
        path: "/synthetic",
        attribute: "value",
        content: "synthetic",
      },
      "memory.update": {
        factId: "shared-fact-id",
        value: { type: "string", value: "updated" },
      },
      "memory.assert_fact": {
        entityId: "entity-1",
        path: "/synthetic",
        attribute: "value",
        value: { type: "string", value: "synthetic" },
      },
      "memory.retract": { factId: "shared-fact-id", reason: "synthetic" },
      "memory.provenance": { factId: "shared-fact-id" },
      "memory.pending": {},
      "memory.promote": { factId: "shared-fact-id" },
      "memory.health": {},
      "search.search": { query: "synthetic" },
      "search.open": { documentId: "shared-document-id" },
      "search.similar": { query: "synthetic" },
      "search.index_status": {},
    };
    for (const [index, tool] of MCP_TOOLS.entries()) {
      const result = toolResult(
        await value.handle(
          {
            jsonrpc: "2.0",
            id: `tool:${index}`,
            method: "tools/call",
            params: { name: tool.name, arguments: args[tool.name] },
          },
          invocation,
        ),
      );
      const outcome = McpToolOutcomeSchema.parse(result["structuredContent"]);
      expect(outcome).toMatchObject({
        protocolVersion: 1,
        tool: tool.name,
        ok: true,
      });
      const schema = tool.outputSchema as {
        required: readonly string[];
        properties: Readonly<Record<string, unknown>>;
        additionalProperties: boolean;
      };
      expect(schema.required.every((key) => key in outcome)).toBe(true);
      expect(
        Object.keys(outcome).every((key) => key in schema.properties),
      ).toBe(true);
      expect(schema.additionalProperties).toBe(false);
    }
  });

  it("fails offline mutations honestly without queueing", async () => {
    const assertFact = vi.fn(async () => {
      throw new ContractError({
        protocolVersion: 1,
        code: "temporarily_unavailable",
        message: "The authoritative writer is unavailable",
        retryable: true,
      });
    });
    const context = space("space:offline");
    const base = dependencies(context, "offline");
    const value = new McpProtocolEngine(
      new McpToolHost({
        ...base,
        ledger: { ...base.ledger, assertFact },
      }),
    );
    await initialize(value);
    const response = await value.handle(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "memory.assert_fact",
          arguments: {
            entityId: "entity-1",
            path: "/synthetic",
            attribute: "value",
            value: { type: "string", value: "synthetic" },
          },
        },
      },
      invocation,
    );
    expect(assertFact).toHaveBeenCalledOnce();
    expect(response).toMatchObject({
      result: {
        isError: true,
        structuredContent: {
          error: { code: "temporarily_unavailable", retryable: true },
        },
      },
    });
  });

  it("supports pipelined independent calls", async () => {
    const context = space("space:pipeline");
    const base = dependencies(context, "pipeline");
    const getFact = vi.fn(async (id: string) => ({ ...fact(id), factId: id }));
    const value = new McpProtocolEngine(
      new McpToolHost({
        ...base,
        ledger: { ...base.ledger, getFact },
      }),
    );
    await initialize(value);
    const call = (id: number) =>
      value.handle(
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "memory.get", arguments: { factId: `fact-${id}` } },
        },
        createTrustedInvocationContext({
          invocationId: `invocation-${id}`,
          observedAt: OBSERVED_AT,
        }),
      );
    const responses = await Promise.all([call(11), call(12), call(13)]);
    expect(responses.map((response) => response?.id)).toEqual([11, 12, 13]);
    expect(getFact).toHaveBeenCalledTimes(3);
  });
});
