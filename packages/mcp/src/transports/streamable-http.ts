import { assertTrustedInvocationContext } from "../invocation.js";
import type { TrustedInvocationContext } from "../types.js";
import type { McpMessageEngine } from "./types.js";

const MCP_SESSION_HEADER = "Mcp-Session-Id";
const MCP_VERSION_HEADER = "Mcp-Protocol-Version";
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_MAX_SESSIONS = 1_024;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1_000;
const SUPPORTED_PROTOCOLS = new Set(["2025-11-25", "2025-06-18"]);

interface SessionRecord {
  readonly id: string;
  engine: McpMessageEngine | null;
  readonly protocolVersion: string;
  readonly binding: string | null;
  lifecycle: HttpSessionLifecycle;
  expiresAt: number;
}

export type HttpSessionLifecycle = "awaiting-initialized" | "ready";

export interface PersistedHttpSession {
  readonly id: string;
  readonly protocolVersion: string;
  readonly binding: string;
  readonly lifecycle: HttpSessionLifecycle;
  readonly expiresAt: number;
}

export type PersistHttpSessionResult = "created" | "collision" | "capacity";

/** Durable metadata only. Engines are reconstructed by the composition root. */
export interface StreamableHttpSessionPersistence {
  load(sessionId: string, now: number): Promise<PersistedHttpSession | null>;
  create(
    session: PersistedHttpSession,
    now: number,
    maxSessions: number,
  ): Promise<PersistHttpSessionResult>;
  touch(
    sessionId: string,
    binding: string,
    lifecycle: HttpSessionLifecycle,
    expiresAt: number,
  ): Promise<boolean>;
  delete(sessionId: string, binding: string): Promise<boolean>;
  pruneExpired(now: number, limit: number): Promise<void>;
}

export interface HttpCompositionInput {
  readonly request: Request;
  readonly sessionId: string | null;
  readonly expectedEngine: McpMessageEngine | null;
  readonly expectedBinding: string | null;
  readonly restoredProtocolVersion: string | null;
  readonly restoredLifecycle: HttpSessionLifecycle | null;
}

export interface HttpCompositionResult {
  readonly engine: McpMessageEngine;
  readonly invocation: TrustedInvocationContext;
  /** Opaque immutable authentication/context binding for durable sessions. */
  readonly binding?: string;
}

export interface StreamableHttpOptions {
  readonly compose: (
    input: HttpCompositionInput,
  ) => Promise<HttpCompositionResult>;
  readonly isOriginAllowed: (
    origin: string,
    request: Request,
  ) => boolean | Promise<boolean>;
  readonly maxBodyBytes?: number;
  readonly maxSessions?: number;
  readonly sessionTtlMs?: number;
  readonly now?: () => number;
  readonly persistence?: StreamableHttpSessionPersistence;
}

type BodyResult =
  | { readonly status: "ok"; readonly value: unknown }
  | { readonly status: "invalid" }
  | { readonly status: "oversized" };

function jsonError(status: number, code: number, message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code, message },
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    },
  );
}

function methodNotAllowed(): Response {
  return new Response(null, {
    status: 405,
    headers: { Allow: "POST, GET, DELETE" },
  });
}

function sseNotSupported(): Response {
  return new Response(null, {
    status: 405,
    headers: { Allow: "POST, DELETE" },
  });
}

function hasMediaType(header: string | null, expected: string): boolean {
  if (header === null) return false;
  return header.split(",").some((part) => {
    const [rawType, ...parameters] = part.split(";");
    if (rawType?.trim().toLowerCase() !== expected) return false;
    const quality = parameters
      .map((parameter) => parameter.trim().toLowerCase())
      .find((parameter) => parameter.startsWith("q="));
    return quality === undefined || Number(quality.slice(2)) > 0;
  });
}

function isJsonContentType(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

function visibleSessionId(value: string): boolean {
  return (
    value.length >= 32 &&
    value.length <= 256 &&
    [...value].every((character) => {
      const code = character.charCodeAt(0);
      return code >= 0x21 && code <= 0x7e;
    })
  );
}

function secureSessionId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInitializeRequest(value: unknown): boolean {
  return (
    record(value) &&
    value["method"] === "initialize" &&
    Object.prototype.hasOwnProperty.call(value, "id")
  );
}

function isNotification(value: unknown): boolean {
  return (
    record(value) &&
    typeof value["method"] === "string" &&
    !Object.prototype.hasOwnProperty.call(value, "id")
  );
}

function isInitializedNotification(value: unknown): boolean {
  return (
    record(value) &&
    value["jsonrpc"] === "2.0" &&
    value["method"] === "notifications/initialized" &&
    !Object.prototype.hasOwnProperty.call(value, "id") &&
    (value["params"] === undefined || record(value["params"])) &&
    Object.keys(value).every((key) =>
      ["jsonrpc", "method", "params"].includes(key),
    )
  );
}

function isJsonRpcResponse(value: unknown): boolean {
  return (
    record(value) &&
    typeof value["method"] !== "string" &&
    (Object.prototype.hasOwnProperty.call(value, "result") ||
      Object.prototype.hasOwnProperty.call(value, "error"))
  );
}

async function boundedBody(
  request: Request,
  maxBodyBytes: number,
): Promise<BodyResult> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null) {
    const bytes = Number(declared);
    if (!Number.isFinite(bytes) || bytes < 0) return { status: "invalid" };
    if (bytes > maxBodyBytes) return { status: "oversized" };
  }
  if (request.body === null) return { status: "invalid" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBodyBytes) {
        await reader.cancel();
        return { status: "oversized" };
      }
      chunks.push(next.value);
    }
  } catch {
    return { status: "invalid" };
  }
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(joined);
    return { status: "ok", value: JSON.parse(text) as unknown };
  } catch {
    return { status: "invalid" };
  }
}

function initializedVersion(response: unknown): string | null {
  if (!record(response) || !record(response["result"])) return null;
  const version = response["result"]["protocolVersion"];
  return typeof version === "string" && SUPPORTED_PROTOCOLS.has(version)
    ? version
    : null;
}

function isServerJsonRpcResponse(value: unknown): boolean {
  return (
    record(value) &&
    value["jsonrpc"] === "2.0" &&
    Object.prototype.hasOwnProperty.call(value, "id") &&
    Object.prototype.hasOwnProperty.call(value, "result") !==
      Object.prototype.hasOwnProperty.call(value, "error")
  );
}

function jsonRpcResponse(value: unknown): Response {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError("Invalid response");
    return new Response(encoded, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return jsonError(500, -32603, "Internal error");
  }
}

/** Stateful Web Request/Response adapter; deploy inside one durable session owner. */
export class StreamableHttpHandler {
  readonly #compose: StreamableHttpOptions["compose"];
  readonly #origin: StreamableHttpOptions["isOriginAllowed"];
  readonly #maxBodyBytes: number;
  readonly #maxSessions: number;
  readonly #sessionTtlMs: number;
  readonly #now: () => number;
  readonly #persistence: StreamableHttpSessionPersistence | null;
  readonly #sessions = new Map<string, SessionRecord>();
  readonly #pendingEngines = new Set<McpMessageEngine>();
  #pendingInitializations = 0;

  constructor(options: StreamableHttpOptions) {
    this.#compose = options.compose;
    this.#origin = options.isOriginAllowed;
    this.#maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.#maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.#sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.#now = options.now ?? Date.now;
    this.#persistence = options.persistence ?? null;
    if (
      !Number.isSafeInteger(this.#maxBodyBytes) ||
      this.#maxBodyBytes < 1_024 ||
      this.#maxBodyBytes > 4_194_304 ||
      !Number.isSafeInteger(this.#maxSessions) ||
      this.#maxSessions < 1 ||
      this.#maxSessions > 10_000 ||
      !Number.isSafeInteger(this.#sessionTtlMs) ||
      this.#sessionTtlMs < 1_000
    ) {
      throw new TypeError("Streamable HTTP bounds are invalid");
    }
  }

  get activeSessionCount(): number {
    this.#expireLocal(this.#now());
    return this.#sessions.size;
  }

  async handle(request: Request): Promise<Response> {
    try {
      return await this.#handle(request);
    } catch {
      return jsonError(500, -32603, "Internal error");
    }
  }

  async #handle(request: Request): Promise<Response> {
    const origin = request.headers.get("Origin");
    if (origin !== null) {
      let allowed = false;
      try {
        allowed = await this.#origin(origin, request);
      } catch {
        allowed = false;
      }
      if (!allowed) return jsonError(403, -32001, "Forbidden");
    }
    await this.#expire();
    if (request.method === "POST") return this.#post(request);
    if (request.method === "GET") return this.#get(request);
    if (request.method === "DELETE") return this.#delete(request);
    return methodNotAllowed();
  }

  async #post(request: Request): Promise<Response> {
    const accept = request.headers.get("Accept");
    if (
      !hasMediaType(accept, "application/json") ||
      !hasMediaType(accept, "text/event-stream")
    ) {
      return jsonError(406, -32600, "Not Acceptable");
    }
    if (!isJsonContentType(request.headers.get("Content-Type"))) {
      return jsonError(415, -32600, "Unsupported Media Type");
    }
    const body = await boundedBody(request, this.#maxBodyBytes);
    if (body.status === "oversized") {
      return jsonError(413, -32600, "Request body is too large");
    }
    if (body.status === "invalid" || Array.isArray(body.value)) {
      return jsonError(400, -32700, "Parse error");
    }

    const suppliedSessionId = request.headers.get(MCP_SESSION_HEADER);
    if (isInitializeRequest(body.value)) {
      if (suppliedSessionId !== null) {
        return jsonError(400, -32600, "Initialization cannot reuse a session");
      }
      if (
        this.#sessions.size + this.#pendingInitializations >=
        this.#maxSessions
      ) {
        return jsonError(503, -32003, "Session capacity is unavailable");
      }
      this.#pendingInitializations += 1;
      try {
        return await this.#initialize(request, body.value);
      } finally {
        this.#pendingInitializations -= 1;
      }
    }
    if (isJsonRpcResponse(body.value)) {
      return jsonError(400, -32600, "Client response was not accepted");
    }

    const session = await this.#session(suppliedSessionId);
    if (session instanceof Response) return session;
    const versionFailure = this.#versionFailure(request, session);
    if (versionFailure !== null) return versionFailure;
    const composition = await this.#authorize(
      request,
      session.id,
      session.engine,
      session.binding,
      session.engine === null ? session.protocolVersion : null,
      session.engine === null ? session.lifecycle : null,
    );
    if (composition === null) return jsonError(401, -32001, "Unauthorized");
    session.engine = composition.engine;
    let result: unknown | null;
    try {
      result = await session.engine.handle(body.value, composition.invocation);
    } catch {
      return jsonError(500, -32603, "Internal error");
    }
    if (result === null && isInitializedNotification(body.value))
      session.lifecycle = "ready";
    session.expiresAt = this.#now() + this.#sessionTtlMs;
    if (!(await this.#touch(session))) {
      this.#sessions.delete(session.id);
      return jsonError(404, -32004, "Session not found");
    }
    if (isNotification(body.value)) {
      return result === null
        ? new Response(null, { status: 202 })
        : jsonError(400, -32600, "Notification was not accepted");
    }
    if (result === null)
      return jsonError(400, -32600, "Request was not accepted");
    if (!isServerJsonRpcResponse(result)) {
      return jsonError(500, -32603, "Internal error");
    }
    return jsonRpcResponse(result);
  }

  async #initialize(request: Request, message: unknown): Promise<Response> {
    const composition = await this.#authorize(
      request,
      null,
      null,
      null,
      null,
      null,
    );
    if (composition === null) return jsonError(401, -32001, "Unauthorized");
    if (
      [...this.#sessions.values()].some(
        (session) => session.engine === composition.engine,
      ) ||
      this.#pendingEngines.has(composition.engine)
    ) {
      return jsonError(409, -32005, "Session engine is already bound");
    }
    this.#pendingEngines.add(composition.engine);
    try {
      return await this.#initializeReserved(composition, message);
    } finally {
      this.#pendingEngines.delete(composition.engine);
    }
  }

  async #initializeReserved(
    composition: HttpCompositionResult,
    message: unknown,
  ): Promise<Response> {
    let result: unknown | null;
    try {
      result = await composition.engine.handle(message, composition.invocation);
    } catch {
      return jsonError(500, -32603, "Internal error");
    }
    if (!isServerJsonRpcResponse(result)) {
      return jsonError(500, -32603, "Internal error");
    }
    const protocolVersion = initializedVersion(result);
    if (protocolVersion === null) return jsonRpcResponse(result);
    const binding = this.#binding(composition);
    if (this.#persistence !== null && binding === null)
      return jsonError(500, -32603, "Internal error");
    const reserved = await this.#reserveSession(protocolVersion, binding);
    if (reserved === null)
      return jsonError(503, -32003, "Session capacity is unavailable");
    const sessionId = reserved.id;
    const response = jsonRpcResponse(result);
    if (response.status !== 200) return response;
    this.#sessions.set(sessionId, {
      id: sessionId,
      engine: composition.engine,
      protocolVersion,
      binding,
      lifecycle: "awaiting-initialized",
      expiresAt: this.#now() + this.#sessionTtlMs,
    });
    response.headers.set(MCP_SESSION_HEADER, sessionId);
    return response;
  }

  async #get(request: Request): Promise<Response> {
    if (!hasMediaType(request.headers.get("Accept"), "text/event-stream")) {
      return jsonError(406, -32600, "Not Acceptable");
    }
    const session = await this.#session(
      request.headers.get(MCP_SESSION_HEADER),
    );
    if (session instanceof Response) return session;
    const versionFailure = this.#versionFailure(request, session);
    if (versionFailure !== null) return versionFailure;
    const composition = await this.#authorize(
      request,
      session.id,
      session.engine,
      session.binding,
      session.engine === null ? session.protocolVersion : null,
      session.engine === null ? session.lifecycle : null,
    );
    if (composition === null) return jsonError(401, -32001, "Unauthorized");
    return sseNotSupported();
  }

  async #delete(request: Request): Promise<Response> {
    const session = await this.#session(
      request.headers.get(MCP_SESSION_HEADER),
    );
    if (session instanceof Response) return session;
    const versionFailure = this.#versionFailure(request, session);
    if (versionFailure !== null) return versionFailure;
    const composition = await this.#authorize(
      request,
      session.id,
      session.engine,
      session.binding,
      session.engine === null ? session.protocolVersion : null,
      session.engine === null ? session.lifecycle : null,
    );
    if (composition === null) return jsonError(401, -32001, "Unauthorized");
    if (
      session.binding !== null &&
      this.#persistence !== null &&
      !(await this.#persistence.delete(session.id, session.binding))
    ) {
      this.#sessions.delete(session.id);
      return jsonError(404, -32004, "Session not found");
    }
    this.#sessions.delete(session.id);
    return new Response(null, { status: 204 });
  }

  async #authorize(
    request: Request,
    sessionId: string | null,
    expectedEngine: McpMessageEngine | null,
    expectedBinding: string | null,
    restoredProtocolVersion: string | null,
    restoredLifecycle: HttpSessionLifecycle | null,
  ): Promise<HttpCompositionResult | null> {
    try {
      const result = await this.#compose({
        request,
        sessionId,
        expectedEngine,
        expectedBinding,
        restoredProtocolVersion,
        restoredLifecycle,
      });
      assertTrustedInvocationContext(result.invocation);
      if (expectedEngine !== null && result.engine !== expectedEngine)
        return null;
      const binding = this.#binding(result);
      if (
        expectedBinding !== null &&
        (binding === null || binding !== expectedBinding)
      )
        return null;
      return result;
    } catch {
      return null;
    }
  }

  async #session(sessionId: string | null): Promise<SessionRecord | Response> {
    if (sessionId === null || !visibleSessionId(sessionId)) {
      return jsonError(400, -32600, "A valid session ID is required");
    }
    const session = this.#sessions.get(sessionId);
    if (session !== undefined) return session;
    if (this.#persistence === null)
      return jsonError(404, -32004, "Session not found");
    const persisted = await this.#persistence.load(sessionId, this.#now());
    if (persisted === null || !this.#validPersistedSession(persisted))
      return jsonError(404, -32004, "Session not found");
    const restored: SessionRecord = {
      id: persisted.id,
      engine: null,
      protocolVersion: persisted.protocolVersion,
      binding: persisted.binding,
      lifecycle: persisted.lifecycle,
      expiresAt: persisted.expiresAt,
    };
    this.#sessions.set(sessionId, restored);
    return restored;
  }

  #versionFailure(request: Request, session: SessionRecord): Response | null {
    const version = request.headers.get(MCP_VERSION_HEADER);
    return version === session.protocolVersion &&
      SUPPORTED_PROTOCOLS.has(version)
      ? null
      : jsonError(400, -32600, "Invalid protocol version");
  }

  #uniqueSessionId(): string {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const candidate = secureSessionId();
      if (visibleSessionId(candidate) && !this.#sessions.has(candidate)) {
        return candidate;
      }
    }
    throw new TypeError("Unable to allocate a session ID");
  }

  async #expire(): Promise<void> {
    const now = this.#now();
    this.#expireLocal(now);
    if (this.#persistence !== null)
      await this.#persistence.pruneExpired(now, 100);
  }

  #expireLocal(now: number): void {
    for (const [sessionId, session] of this.#sessions) {
      if (session.expiresAt <= now) this.#sessions.delete(sessionId);
    }
  }

  async #reserveSession(
    protocolVersion: string,
    binding: string | null,
  ): Promise<{
    readonly id: string;
    readonly protocolVersion: string;
    readonly binding: string | null;
    readonly expiresAt: number;
  } | null> {
    const now = this.#now();
    const expiresAt = now + this.#sessionTtlMs;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const id = this.#uniqueSessionId();
      const record = {
        id,
        protocolVersion,
        binding,
        lifecycle: "awaiting-initialized" as const,
        expiresAt,
      };
      if (this.#persistence === null) return record;
      if (binding === null) return null;
      const result = await this.#persistence.create(
        { ...record, binding },
        now,
        this.#maxSessions,
      );
      if (result === "created") return record;
      if (result === "capacity") return null;
    }
    return null;
  }

  async #touch(session: SessionRecord): Promise<boolean> {
    if (this.#persistence === null) return true;
    if (session.binding === null) return false;
    return this.#persistence.touch(
      session.id,
      session.binding,
      session.lifecycle,
      session.expiresAt,
    );
  }

  #binding(composition: HttpCompositionResult): string | null {
    const binding = composition.binding;
    if (this.#persistence === null && binding === undefined) return null;
    return typeof binding === "string" &&
      binding.length >= 1 &&
      binding.length <= 1_024
      ? binding
      : null;
  }

  #validPersistedSession(session: PersistedHttpSession): boolean {
    return (
      visibleSessionId(session.id) &&
      SUPPORTED_PROTOCOLS.has(session.protocolVersion) &&
      session.binding.length >= 1 &&
      session.binding.length <= 1_024 &&
      (session.lifecycle === "awaiting-initialized" ||
        session.lifecycle === "ready") &&
      Number.isSafeInteger(session.expiresAt) &&
      session.expiresAt > this.#now()
    );
  }
}
