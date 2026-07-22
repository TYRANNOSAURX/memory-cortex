import { describe, expect, it } from "vitest";

import { RemoteIsolationSmoke } from "../src/isolation-smoke.js";
import { createPlatformCredentialStore } from "../src/os-credentials.js";
import { readRuntimeConfig } from "../src/runtime-config.js";

const runtimePath = process.env["MEMORY_CORTEX_ISOLATION_LIVE_RUNTIME"];

describe.runIf(runtimePath !== undefined)("live isolation smoke", () => {
  it("passes the deployed black-box isolation gate", async () => {
    if (runtimePath === undefined) throw new Error("live runtime is missing");
    const runtime = await readRuntimeConfig(runtimePath);
    const trace: TraceEntry[] = [];
    const tracedFetch: typeof globalThis.fetch = async (input, init) => {
      const started = Date.now();
      const response = await globalThis.fetch(input, init);
      trace.push({
        operation: operationName(init?.body),
        status: response.status,
        durationMs: Date.now() - started,
      });
      return response;
    };
    const smoke = new RemoteIsolationSmoke(
      createPlatformCredentialStore(),
      tracedFetch,
      {
        endpointTimeoutMs: 60_000,
        projectionTimeoutMs: 70_000,
        convergenceTimeoutMs: 75_000,
        attemptLimit: 1,
      },
    );

    try {
      await smoke.verify(runtime);
    } catch (error) {
      // Stage names, HTTP status, and timing are intentionally the only live
      // diagnostics. Request bodies, response bodies, IDs, and credentials are
      // never retained or printed.
      console.error(JSON.stringify(trace));
      throw error;
    }

    expect(trace.length).toBeGreaterThan(0);
  });
});

interface TraceEntry {
  readonly operation: string;
  readonly status: number;
  readonly durationMs: number;
}

function operationName(body: BodyInit | null | undefined): string {
  if (typeof body !== "string") return "transport";
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    return "invalid-json";
  }
  if (!record(value) || typeof value["method"] !== "string") return "unknown";
  if (value["method"] !== "tools/call") return value["method"];
  const params = value["params"];
  return record(params) && typeof params["name"] === "string"
    ? params["name"]
    : "tools/call";
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
