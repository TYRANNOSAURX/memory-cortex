import { describe, expect, it } from "vitest";

import { McpProtocolEngine, type McpToolHost } from "../src/index.js";

describe("Phase 3.6 MCP version negotiation", () => {
  it("retains a supported older protocol and advertises latest for an unknown one", async () => {
    const older = engine();
    await expect(initialize(older, "2025-06-18")).resolves.toMatchObject({
      result: { protocolVersion: "2025-06-18" },
    });

    const unknown = engine();
    await expect(initialize(unknown, "2099-01-01")).resolves.toMatchObject({
      result: { protocolVersion: "2025-11-25" },
    });
  });

  it("rejects rehydrating a session recorded with an incompatible protocol", () => {
    expect(
      () =>
        new McpProtocolEngine(unusedHost(), {
          restoredProtocolVersion: "2099-01-01",
          restoredLifecycle: "ready",
        }),
    ).toThrow("unsupported");
  });
});

function engine(): McpProtocolEngine {
  return new McpProtocolEngine(unusedHost());
}

function unusedHost(): McpToolHost {
  return Object.create(null) as McpToolHost;
}

async function initialize(engine: McpProtocolEngine, protocolVersion: string) {
  return engine.handle({
    jsonrpc: "2.0",
    id: "phase36-initialize",
    method: "initialize",
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "phase36-client", version: "1.0.0" },
    },
  });
}
