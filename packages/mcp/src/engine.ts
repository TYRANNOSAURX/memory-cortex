import { McpToolNameSchema, type JsonValue } from "@memory-cortex/contracts";

import { MCP_TOOLS } from "./catalog.js";
import { isBoundedJson } from "./bounds.js";
import { McpToolHost } from "./tool-host.js";
import type {
  JsonRpcFailure,
  JsonRpcId,
  JsonRpcResponse,
  JsonRpcSuccess,
  TrustedInvocationContext,
} from "./types.js";

const LATEST_PROTOCOL = "2025-11-25";
const SUPPORTED_PROTOCOLS = new Set([LATEST_PROTOCOL, "2025-06-18"]);
const JSON_RPC_KEYS = new Set(["jsonrpc", "id", "method", "params"]);

export type McpLifecycle = "new" | "awaiting-initialized" | "ready";

export interface McpEngineOptions {
  readonly toolPageSize?: number;
  readonly serverName?: string;
  readonly serverVersion?: string;
  /** Rehydrates a previously initialized durable transport session. */
  readonly restoredProtocolVersion?: string;
  readonly restoredLifecycle?: Exclude<McpLifecycle, "new">;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requestId(value: unknown): JsonRpcId | undefined {
  if (value === null || typeof value === "string") return value;
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function keysOnly(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function success(id: JsonRpcId, result: JsonValue): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

function failure(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: JsonValue,
): JsonRpcFailure {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

function cloneAndFreeze(value: JsonValue): JsonValue {
  const cloned = JSON.parse(JSON.stringify(value)) as JsonValue;
  const pending: object[] = [];
  if (typeof cloned === "object" && cloned !== null) pending.push(cloned);
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) continue;
    for (const nested of Object.values(current)) {
      if (typeof nested === "object" && nested !== null) pending.push(nested);
    }
    Object.freeze(current);
  }
  return cloned;
}

export class McpProtocolEngine {
  readonly #host: McpToolHost;
  readonly #pageSize: number;
  readonly #serverName: string;
  readonly #serverVersion: string;
  #lifecycle: McpLifecycle = "new";

  constructor(host: McpToolHost, options: McpEngineOptions = {}) {
    this.#host = host;
    this.#pageSize = options.toolPageSize ?? 8;
    if (!Number.isSafeInteger(this.#pageSize) || this.#pageSize <= 0) {
      throw new TypeError("toolPageSize must be a positive integer");
    }
    this.#serverName = options.serverName ?? "memory-cortex";
    this.#serverVersion = options.serverVersion ?? "1.0.0";
    if (
      (options.restoredProtocolVersion === undefined) !==
      (options.restoredLifecycle === undefined)
    ) {
      throw new TypeError("Restored MCP state is incomplete");
    }
    if (
      options.restoredProtocolVersion !== undefined &&
      options.restoredLifecycle !== undefined
    ) {
      if (!SUPPORTED_PROTOCOLS.has(options.restoredProtocolVersion))
        throw new TypeError("Restored MCP protocol version is unsupported");
      if (
        options.restoredLifecycle !== "awaiting-initialized" &&
        options.restoredLifecycle !== "ready"
      )
        throw new TypeError("Restored MCP lifecycle is unsupported");
      this.#lifecycle = options.restoredLifecycle;
    }
  }

  async handle(
    input: unknown,
    invocation?: TrustedInvocationContext,
  ): Promise<JsonRpcResponse | null> {
    if (Array.isArray(input)) {
      return failure(null, -32600, "Batch requests are not supported");
    }
    let bounded = false;
    try {
      bounded = isBoundedJson(input);
    } catch {
      bounded = false;
    }
    if (!bounded) {
      return failure(null, -32600, "Invalid Request");
    }
    if (!record(input) || !keysOnly(input, JSON_RPC_KEYS)) {
      return failure(null, -32600, "Invalid Request");
    }
    const hasId = Object.prototype.hasOwnProperty.call(input, "id");
    const id = hasId ? requestId(input["id"]) : undefined;
    if (
      input["jsonrpc"] !== "2.0" ||
      typeof input["method"] !== "string" ||
      (hasId && id === undefined)
    ) {
      return hasId ? failure(id ?? null, -32600, "Invalid Request") : null;
    }
    const method = input["method"];
    if (!hasId) {
      this.#notification(method, input["params"]);
      return null;
    }
    const responseId: JsonRpcId = id === undefined ? null : id;

    if (method === "ping") return success(responseId, {});
    if (method === "initialize")
      return this.#initialize(responseId, input["params"]);
    if (this.#lifecycle !== "ready") {
      return failure(responseId, -32002, "Server is not initialized");
    }
    if (method === "tools/list")
      return this.#listTools(responseId, input["params"]);
    if (method === "tools/call") {
      return this.#callTool(responseId, input["params"], invocation);
    }
    return failure(responseId, -32601, "Method not found");
  }

  #notification(method: string, params: unknown): void {
    if (
      method === "notifications/initialized" &&
      this.#lifecycle === "awaiting-initialized" &&
      (params === undefined || record(params))
    ) {
      this.#lifecycle = "ready";
    }
  }

  #initialize(id: JsonRpcId, params: unknown): JsonRpcResponse {
    if (this.#lifecycle !== "new") {
      return failure(id, -32600, "Initialize may only be requested once");
    }
    if (!record(params))
      return failure(id, -32602, "Invalid initialize parameters");
    const version = params["protocolVersion"];
    const capabilities = params["capabilities"];
    const clientInfo = params["clientInfo"];
    if (
      typeof version !== "string" ||
      !record(capabilities) ||
      !record(clientInfo) ||
      typeof clientInfo["name"] !== "string" ||
      typeof clientInfo["version"] !== "string"
    ) {
      return failure(id, -32602, "Invalid initialize parameters");
    }
    const negotiated = SUPPORTED_PROTOCOLS.has(version)
      ? version
      : LATEST_PROTOCOL;
    this.#lifecycle = "awaiting-initialized";
    return success(id, {
      protocolVersion: negotiated,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: this.#serverName, version: this.#serverVersion },
      instructions:
        "Memory and space scope come from the authenticated host, never tool arguments.",
    });
  }

  #listTools(id: JsonRpcId, params: unknown): JsonRpcResponse {
    if (params !== undefined && !record(params)) {
      return failure(id, -32602, "Invalid tools/list parameters");
    }
    if (record(params) && !keysOnly(params, new Set(["cursor", "_meta"]))) {
      return failure(id, -32602, "Invalid tools/list parameters");
    }
    const cursor = record(params) ? params["cursor"] : undefined;
    const offset = cursor === undefined ? 0 : this.#decodeCursor(cursor);
    if (offset === null) return failure(id, -32602, "Invalid cursor");
    const tools = MCP_TOOLS.slice(offset, offset + this.#pageSize);
    const nextOffset = offset + tools.length;
    return success(id, {
      tools: cloneAndFreeze(tools as unknown as JsonValue),
      ...(nextOffset < MCP_TOOLS.length
        ? { nextCursor: this.#encodeCursor(nextOffset) }
        : {}),
    });
  }

  async #callTool(
    id: JsonRpcId,
    params: unknown,
    invocation: TrustedInvocationContext | undefined,
  ): Promise<JsonRpcResponse> {
    if (
      !record(params) ||
      !keysOnly(params, new Set(["name", "arguments", "_meta"])) ||
      typeof params["name"] !== "string"
    ) {
      return failure(id, -32602, "Invalid tools/call parameters");
    }
    const name = McpToolNameSchema.safeParse(params["name"]);
    if (!name.success) return failure(id, -32602, "Unknown tool");
    if (invocation === undefined) {
      return failure(id, -32603, "Trusted invocation context is unavailable");
    }
    try {
      const result = await this.#host.call(
        name.data,
        params["arguments"],
        invocation,
      );
      return success(id, result as unknown as JsonValue);
    } catch {
      return failure(id, -32603, "Internal error");
    }
  }

  #encodeCursor(offset: number): string {
    return `mc-tools-v1:${offset}`;
  }

  #decodeCursor(value: unknown): number | null {
    if (typeof value !== "string") return null;
    const match = /^mc-tools-v1:(\d+)$/.exec(value);
    if (match === null) return null;
    const offset = Number(match[1]);
    return Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset < MCP_TOOLS.length
      ? offset
      : null;
  }
}
