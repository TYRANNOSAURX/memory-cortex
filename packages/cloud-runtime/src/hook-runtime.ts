import type {
  CloudflareDurableObjectStateLike,
  DurableObjectBaseConstructor,
} from "@memory-cortex/adapters-cloudflare";
import type { SpaceContext } from "@memory-cortex/contracts";
import type { SearchDocumentRecord } from "@memory-cortex/core";
import {
  ClaudeHookRuntime,
  type HookCacheRecord,
  type HookCandidateResult,
  type HookDiagnosticCode,
  type HookRuntimeDependencies,
} from "@memory-cortex/hooks";

import {
  composeSpaceRuntime,
  type CloudRuntimeCompositionEnvironment,
  type ComposedSpaceRuntime,
} from "./compose.js";
import { SystemClock, WebCryptoHasher } from "./platform.js";
import {
  TRUSTED_CONTEXT_HEADER,
  contextFingerprint,
  decodeTrustedSpace,
} from "./runtime-objects.js";

export const HOOK_EXECUTE_PATH = "/hooks/v1/execute";
export const HOOK_EXTRACTIONS_PATH = "/hooks/v1/extractions";
export const MAX_HOOK_REQUEST_BYTES = 2 * 1_024 * 1_024;
export const MAX_HOOK_STDOUT_BYTES = 8 * 1_024;
export const MAX_HOOK_RESPONSE_BYTES = 16 * 1_024;

const PROVIDER_FAILURES = new Set<HookDiagnosticCode>([
  "cache-unavailable",
  "deadline-exceeded",
  "provider-unavailable",
  "spool-unavailable",
]);

export interface HookSessionEnvironment extends CloudRuntimeCompositionEnvironment {}

export function createHookSessionDurableObjectClass<
  Environment extends HookSessionEnvironment,
>(Base: DurableObjectBaseConstructor<Environment>) {
  return class MemoryCortexHookSessionDurableObject extends Base {
    readonly #state: CloudflareDurableObjectStateLike;
    readonly #environment: Environment;

    constructor(
      state: CloudflareDurableObjectStateLike,
      environment: Environment,
    ) {
      super(state, environment);
      this.#state = state;
      this.#environment = environment;
      initializeHookStorage(state);
    }

    async fetch(request: Request): Promise<Response> {
      if (
        request.method !== "POST" ||
        new URL(request.url).pathname !== HOOK_EXECUTE_PATH ||
        new URL(request.url).search !== ""
      ) {
        return fixedHookError(404, "hook-route-unavailable");
      }
      try {
        const space = decodeTrustedSpace(
          request.headers.get(TRUSTED_CONTEXT_HEADER),
        );
        pinHookContext(this.#state, space);
        const raw = await parseBoundedJson(request);
        const runtime = new ClaudeHookRuntime(
          hookDependencies(
            this.#state,
            space,
            composeSpaceRuntime(this.#environment, space),
          ),
        );
        const result = await runtime.execute(raw);
        if (result.diagnostics.includes("input-invalid"))
          return fixedHookError(400, "hook-input-invalid");
        if (result.diagnostics.some((code) => PROVIDER_FAILURES.has(code)))
          return fixedHookError(503, "hook-unavailable");
        if (utf8Length(result.stdout) > MAX_HOOK_STDOUT_BYTES)
          return fixedHookError(503, "hook-unavailable");
        const body = JSON.stringify({
          format: "memory-cortex/hook-result",
          version: 1,
          stdout: result.stdout,
        });
        if (utf8Length(body) > MAX_HOOK_RESPONSE_BYTES)
          return fixedHookError(503, "hook-unavailable");
        return new Response(body, {
          status: 200,
          headers: fixedJsonHeaders(),
        });
      } catch {
        return fixedHookError(503, "hook-unavailable");
      }
    }
  };
}

function hookDependencies(
  state: CloudflareDurableObjectStateLike,
  space: SpaceContext,
  runtime: ComposedSpaceRuntime,
): HookRuntimeDependencies {
  const hasher = new WebCryptoHasher();
  const clock = new SystemClock();
  return {
    clock,
    hasher,
    memory: new CloudHookMemory(space, runtime),
    cache: {
      async read(sessionKey) {
        const row = state.storage.sql
          .exec<{ readonly record_json: string }>(
            "SELECT record_json FROM mc_hook_cache WHERE session_key = ? LIMIT 1",
            sessionKey,
          )
          .toArray()[0];
        return row === undefined ? null : parseCacheRecord(row.record_json);
      },
      async write(sessionKey, record) {
        state.storage.sql.exec(
          "INSERT INTO mc_hook_cache(session_key, record_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_key) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at",
          sessionKey,
          JSON.stringify(record),
          clock.now().getTime(),
        );
      },
    },
    idempotency: {
      async claim(key) {
        return state.storage.transactionSync(() => {
          const inserted = state.storage.sql
            .exec<{ readonly claim_key: string }>(
              "INSERT INTO mc_hook_idempotency(claim_key, claimed_at) VALUES (?, ?) ON CONFLICT(claim_key) DO NOTHING RETURNING claim_key",
              key,
              clock.now().getTime(),
            )
            .toArray()[0];
          return inserted?.claim_key === key;
        });
      },
    },
    transcripts: {
      async register(input) {
        return hasher.digestJson(
          {
            domain: "memory-cortex:cloud-hook-transcript-ref:v1",
            sessionId: input.sessionId,
            transcriptPath: input.transcriptPath,
            cwd: input.cwd,
          },
          "sha-256",
        );
      },
    },
    spool: {
      async enqueue(record) {
        return state.storage.transactionSync(() => {
          const inserted = state.storage.sql
            .exec<{ readonly spool_id: string }>(
              "INSERT INTO mc_hook_spool(spool_id, record_json, created_at) VALUES (?, ?, ?) ON CONFLICT(spool_id) DO NOTHING RETURNING spool_id",
              record.spoolId,
              JSON.stringify(record),
              clock.now().getTime(),
            )
            .toArray()[0];
          return inserted === undefined ? "duplicate" : "created";
        });
      },
    },
  };
}

class CloudHookMemory {
  constructor(
    private readonly space: SpaceContext,
    private readonly runtime: ComposedSpaceRuntime,
  ) {}

  async sessionSnapshot(): Promise<HookCandidateResult> {
    return {
      records: await this.runtime.projections.listCurrent(this.space, 20),
      status: "ready",
      stale: false,
      partial: false,
    };
  }

  async retrieve(
    query: string,
    signal: AbortSignal,
  ): Promise<HookCandidateResult> {
    if (signal.aborted) throw new Error("Hook retrieval was aborted");
    const result = await this.runtime.search.search(this.space, {
      protocolVersion: 1,
      query,
      limit: 20,
      includeProvenance: true,
    });
    const ids = [
      ...new Set([
        ...result.exact.map(({ document }) => document.documentId),
        ...result.semantic.map(({ document }) => document.documentId),
      ]),
    ];
    const records: readonly SearchDocumentRecord[] =
      ids.length === 0
        ? []
        : await this.runtime.projections.getMany(this.space, ids);
    if (signal.aborted) throw new Error("Hook retrieval was aborted");
    return {
      records,
      status: result.partial ? "degraded" : "ready",
      stale: result.warnings.some((warning) => warning.includes("stale")),
      partial: result.partial,
    };
  }
}

function initializeHookStorage(state: CloudflareDurableObjectStateLike): void {
  state.storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS mc_hook_binding (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), fingerprint TEXT NOT NULL)",
  );
  state.storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS mc_hook_cache (session_key TEXT PRIMARY KEY, record_json TEXT NOT NULL, updated_at INTEGER NOT NULL CHECK (updated_at >= 0))",
  );
  state.storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS mc_hook_idempotency (claim_key TEXT PRIMARY KEY, claimed_at INTEGER NOT NULL CHECK (claimed_at >= 0))",
  );
  state.storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS mc_hook_spool (spool_id TEXT PRIMARY KEY, record_json TEXT NOT NULL, created_at INTEGER NOT NULL CHECK (created_at >= 0))",
  );
}

function pinHookContext(
  state: CloudflareDurableObjectStateLike,
  space: SpaceContext,
): void {
  const fingerprint = contextFingerprint(space);
  state.storage.transactionSync(() => {
    const existing = state.storage.sql
      .exec<{ readonly fingerprint: string }>(
        "SELECT fingerprint FROM mc_hook_binding WHERE singleton = 1 LIMIT 1",
      )
      .toArray()[0];
    if (existing === undefined) {
      state.storage.sql.exec(
        "INSERT INTO mc_hook_binding(singleton, fingerprint) VALUES (1, ?)",
        fingerprint,
      );
    } else if (existing.fingerprint !== fingerprint) {
      throw new TypeError("Hook session context changed");
    }
  });
}

async function parseBoundedJson(request: Request): Promise<unknown> {
  const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim();
  if (type?.toLowerCase() !== "application/json") throw new TypeError();
  const declared = request.headers.get("content-length");
  if (
    declared !== null &&
    (!/^\d+$/.test(declared) || Number(declared) > MAX_HOOK_REQUEST_BYTES)
  ) {
    throw new RangeError();
  }
  if (request.body === null) throw new TypeError();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    length += next.value.byteLength;
    if (length > MAX_HOOK_REQUEST_BYTES) {
      await reader.cancel();
      throw new RangeError();
    }
    chunks.push(next.value);
  }
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(joined),
  ) as unknown;
}

function parseCacheRecord(serialized: string): HookCacheRecord {
  const raw = JSON.parse(serialized) as unknown;
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    Object.keys(raw).sort().join(",") !==
      "context,generatedAt,partial,stale,status"
  ) {
    throw new TypeError();
  }
  const record = raw as Readonly<Record<string, unknown>>;
  if (
    typeof record["context"] !== "string" ||
    utf8Length(record["context"]) > MAX_HOOK_STDOUT_BYTES ||
    typeof record["generatedAt"] !== "string" ||
    !Number.isFinite(Date.parse(record["generatedAt"])) ||
    !["ready", "degraded", "offline"].includes(String(record["status"])) ||
    typeof record["stale"] !== "boolean" ||
    typeof record["partial"] !== "boolean"
  ) {
    throw new TypeError();
  }
  return record as unknown as HookCacheRecord;
}

function fixedHookError(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: fixedJsonHeaders(),
  });
}

function fixedJsonHeaders(): HeadersInit {
  return {
    "content-type": "application/json",
    "cache-control": "no-store",
  };
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
