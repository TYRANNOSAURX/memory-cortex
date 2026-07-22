import {
  D1ContextAttestationPersistence,
  DurableContextAttestationResolver,
  DurableSingleWriterObject,
  createD1DurableWriterRunner,
  createCloudflareD1LedgerTransactionRunner,
  systemAttestationClock,
  type CloudflareDurableObjectStateLike,
  type D1DatabaseLike,
  type DurableObjectBaseConstructor,
} from "@memory-cortex/adapters-cloudflare";
import {
  createSpaceContext,
  type SpaceContext,
} from "@memory-cortex/contracts";
import {
  StreamableHttpHandler,
  createTrustedInvocationContext,
  type PersistedHttpSession,
  type PersistHttpSessionResult,
  type StreamableHttpSessionPersistence,
} from "@memory-cortex/mcp";

import type { CloudRuntimeCompositionEnvironment } from "./compose.js";
import { composeSpaceRuntime } from "./compose.js";
import { WebCryptoHasher, sha256Bytes } from "./platform.js";

export const TRUSTED_CONTEXT_HEADER = "x-memory-cortex-trusted-context";
export const TRUSTED_INVOCATION_HEADER = "x-memory-cortex-trusted-invocation";

export interface McpSessionEnvironment extends CloudRuntimeCompositionEnvironment {
  readonly ALLOWED_ORIGINS: string;
}

export function createMcpSessionDurableObjectClass<
  Environment extends McpSessionEnvironment,
>(
  Base: DurableObjectBaseConstructor<Environment>,
  options: {
    readonly now?: () => number;
    readonly maxSessions?: number;
    readonly sessionTtlMs?: number;
  } = {},
) {
  return class MemoryCortexMcpSessionDurableObject extends Base {
    readonly #environment: Environment;
    readonly #allowedOrigins: ReadonlySet<string>;
    readonly #persistence: DurableSqlMcpSessionPersistence;

    constructor(
      state: CloudflareDurableObjectStateLike,
      environment: Environment,
    ) {
      super(state, environment);
      this.#environment = environment;
      this.#allowedOrigins = parseAllowedOrigins(environment.ALLOWED_ORIGINS);
      this.#persistence = new DurableSqlMcpSessionPersistence(state);
      this.#persistence.initialize();
    }

    fetch(request: Request): Promise<Response> {
      // Treat the engine as an eviction-prone cache. Recreating the handler on
      // every request continuously exercises the durable rehydration path.
      const handler = new StreamableHttpHandler({
        isOriginAllowed: (origin) => this.#allowedOrigins.has(origin),
        persistence: this.#persistence,
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.maxSessions === undefined
          ? {}
          : { maxSessions: options.maxSessions }),
        ...(options.sessionTtlMs === undefined
          ? {}
          : { sessionTtlMs: options.sessionTtlMs }),
        compose: async ({
          request: composedRequest,
          expectedBinding,
          restoredProtocolVersion,
          restoredLifecycle,
        }) => {
          const space = decodeTrustedSpace(
            composedRequest.headers.get(TRUSTED_CONTEXT_HEADER),
          );
          const binding = await durableContextBinding(space);
          if (expectedBinding !== null && expectedBinding !== binding)
            throw new TypeError("MCP session context changed");
          const engine = composeSpaceRuntime(this.#environment, space, {
            ...(restoredProtocolVersion === null
              ? {}
              : { restoredProtocolVersion }),
            ...(restoredLifecycle === null ? {} : { restoredLifecycle }),
          }).engine;
          const invocationId = composedRequest.headers.get(
            TRUSTED_INVOCATION_HEADER,
          );
          if (invocationId === null)
            throw new TypeError("Invocation is absent");
          return {
            engine,
            binding,
            invocation: createTrustedInvocationContext({
              invocationId,
              observedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
            }),
          };
        },
      });
      return handler.handle(request);
    }
  };
}

interface DurableMcpSessionRow {
  readonly session_id: string;
  readonly protocol_version: string;
  readonly context_binding: string;
  readonly lifecycle: "awaiting-initialized" | "ready";
  readonly expires_at: number;
}

export class DurableSqlMcpSessionPersistence implements StreamableHttpSessionPersistence {
  constructor(private readonly state: CloudflareDurableObjectStateLike) {}

  initialize(): void {
    this.state.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS mc_mcp_sessions (session_id TEXT PRIMARY KEY, protocol_version TEXT NOT NULL, context_binding TEXT NOT NULL, lifecycle TEXT NOT NULL CHECK (lifecycle IN ('awaiting-initialized','ready')), expires_at INTEGER NOT NULL CHECK (expires_at >= 0))",
    );
    this.state.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS mc_mcp_sessions_expiry_idx ON mc_mcp_sessions(expires_at)",
    );
  }

  async load(
    sessionId: string,
    now: number,
  ): Promise<PersistedHttpSession | null> {
    return this.state.storage.transactionSync(() => {
      this.state.storage.sql.exec(
        "DELETE FROM mc_mcp_sessions WHERE session_id = ? AND expires_at <= ?",
        sessionId,
        now,
      );
      const row = this.state.storage.sql
        .exec<DurableMcpSessionRow>(
          "SELECT session_id, protocol_version, context_binding, lifecycle, expires_at FROM mc_mcp_sessions WHERE session_id = ? LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      return row === undefined
        ? null
        : {
            id: row.session_id,
            protocolVersion: row.protocol_version,
            binding: row.context_binding,
            lifecycle: row.lifecycle,
            expiresAt: row.expires_at,
          };
    });
  }

  async create(
    session: PersistedHttpSession,
    now: number,
    maxSessions: number,
  ): Promise<PersistHttpSessionResult> {
    return this.state.storage.transactionSync(() => {
      this.state.storage.sql.exec(
        "DELETE FROM mc_mcp_sessions WHERE expires_at <= ?",
        now,
      );
      const existing = this.state.storage.sql
        .exec<{ readonly present: number }>(
          "SELECT 1 AS present FROM mc_mcp_sessions WHERE session_id = ? LIMIT 1",
          session.id,
        )
        .toArray()[0];
      if (existing !== undefined) return "collision";
      const count = this.state.storage.sql
        .exec<{ readonly count: number }>(
          "SELECT COUNT(*) AS count FROM mc_mcp_sessions",
        )
        .toArray()[0]?.count;
      if (count === undefined || count >= maxSessions) return "capacity";
      this.state.storage.sql.exec(
        "INSERT INTO mc_mcp_sessions(session_id, protocol_version, context_binding, lifecycle, expires_at) VALUES (?, ?, ?, ?, ?)",
        session.id,
        session.protocolVersion,
        session.binding,
        session.lifecycle,
        session.expiresAt,
      );
      return "created";
    });
  }

  async touch(
    sessionId: string,
    binding: string,
    lifecycle: "awaiting-initialized" | "ready",
    expiresAt: number,
  ): Promise<boolean> {
    return (
      this.state.storage.sql
        .exec<{ readonly session_id: string }>(
          "UPDATE mc_mcp_sessions SET lifecycle = ?, expires_at = ? WHERE session_id = ? AND context_binding = ? RETURNING session_id",
          lifecycle,
          expiresAt,
          sessionId,
          binding,
        )
        .toArray()[0]?.session_id === sessionId
    );
  }

  async delete(sessionId: string, binding: string): Promise<boolean> {
    return (
      this.state.storage.sql
        .exec<{ readonly session_id: string }>(
          "DELETE FROM mc_mcp_sessions WHERE session_id = ? AND context_binding = ? RETURNING session_id",
          sessionId,
          binding,
        )
        .toArray()[0]?.session_id === sessionId
    );
  }

  async pruneExpired(now: number, limit: number): Promise<void> {
    this.state.storage.sql.exec(
      "DELETE FROM mc_mcp_sessions WHERE session_id IN (SELECT session_id FROM mc_mcp_sessions WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?)",
      now,
      limit,
    );
  }
}

async function durableContextBinding(space: SpaceContext): Promise<string> {
  return sha256Bytes(
    new TextEncoder().encode(
      `memory-cortex:mcp-context:v1\0${contextFingerprint(space)}`,
    ),
  );
}

export function createSpaceWriterDurableObjectClass<
  Environment extends { readonly DB: D1DatabaseLike },
>(Base: DurableObjectBaseConstructor<Environment>) {
  return class MemoryCortexSpaceWriterDurableObject extends Base {
    readonly #writer: DurableSingleWriterObject;

    constructor(
      state: CloudflareDurableObjectStateLike,
      environment: Environment,
    ) {
      super(state, environment);
      const objectName = state.id.name;
      if (typeof objectName !== "string" || !/^[a-f0-9]{64}$/.test(objectName))
        throw new TypeError("Durable Object name is invalid");
      this.#writer = new DurableSingleWriterObject(
        new DurableContextAttestationResolver(
          new D1ContextAttestationPersistence(environment.DB),
          objectName,
          systemAttestationClock(),
        ),
        createD1DurableWriterRunner(
          environment.DB,
          createCloudflareD1LedgerTransactionRunner(new WebCryptoHasher()),
        ),
      );
    }

    submitSerialized(request: string): Promise<string> {
      return this.#writer.submitSerialized(request);
    }
  };
}

export function encodeTrustedSpace(space: SpaceContext): string {
  const encoded = new TextEncoder().encode(
    JSON.stringify({
      spaceId: space.spaceId,
      principalId: space.principalId,
      authority: space.authority,
      capabilities: [...space.capabilities].sort(),
    }),
  );
  let binary = "";
  for (const byte of encoded) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

export function decodeTrustedSpace(value: string | null): SpaceContext {
  if (value === null || !/^[A-Za-z0-9_-]+$/.test(value))
    throw new TypeError("Trusted context is invalid");
  try {
    const base64 = `${value.replaceAll("-", "+").replaceAll("_", "/")}${"=".repeat((4 - (value.length % 4)) % 4)}`;
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (character) =>
      character.charCodeAt(0),
    );
    return createSpaceContext(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      ) as unknown,
    );
  } catch {
    throw new TypeError("Trusted context is invalid");
  }
}

export function contextFingerprint(space: SpaceContext): string {
  return JSON.stringify([
    space.spaceId,
    space.principalId,
    space.authority,
    [...space.capabilities].sort(),
  ]);
}

function parseAllowedOrigins(serialized: string): ReadonlySet<string> {
  try {
    const raw = JSON.parse(serialized) as unknown;
    if (
      !Array.isArray(raw) ||
      raw.length > 20 ||
      raw.some((value) => {
        if (typeof value !== "string") return true;
        const url = new URL(value);
        return (
          url.protocol !== "https:" ||
          url.origin !== value ||
          url.username !== "" ||
          url.password !== ""
        );
      })
    ) {
      throw new TypeError();
    }
    return new Set(raw);
  } catch {
    throw new TypeError("Allowed origins configuration is invalid");
  }
}
