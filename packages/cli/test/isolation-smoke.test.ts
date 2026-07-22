import { describe, expect, it, vi } from "vitest";

import type { PersistentCredentialPort } from "../src/cloudflare-driver.js";
import {
  RemoteIsolationSmoke,
  type RemoteIsolationSmokeRetryOptions,
} from "../src/isolation-smoke.js";
import type { InstalledRuntimeConfig } from "../src/runtime-config.js";

const ENDPOINT = "https://memory.example/mcp";
const TOOL_NAMES = [
  "memory.get",
  "memory.search",
  "memory.remember",
  "memory.retract",
  "memory.provenance",
  "memory.pending",
  "memory.promote",
  "search.search",
  "search.open",
  "search.similar",
] as const;

interface HarnessOptions {
  authFailures?: number;
  notificationFailures?: number;
  toolsListFailures?: number;
  projectionDelayMs?: number;
  projectionNeverFor?: string;
  failOkTool?: string;
  transientFailure?: { readonly count: number; readonly tool: string };
  leakForeignInto?: string;
  leakSearchInto?: string;
  leakPendingInto?: string;
  pendingPageSize?: number;
  rejectRetractions?: boolean;
  rememberResponseAuthority?: SyntheticAuthority;
  rememberResponseHangs?: number;
  rememberResponseIdOmissions?: number;
  rememberResponseLosses?: number;
  retractResponseAuthority?: SyntheticAuthority;
  retractResponseLosses?: number;
  semanticBackendUnavailable?: boolean;
  semanticDelayMs?: number;
  semanticNeighbors?: boolean;
  hangRequest?: string;
  hangSpace?: SyntheticSpace;
  hangIgnoresAbort?: boolean;
  endlessPendingPages?: boolean;
  yieldInitialize?: boolean;
}

type SyntheticAuthority = "interactive" | "session-miner";
type SyntheticSpace = "alpha" | "beta" | "temporary";

interface Fact {
  readonly factId: string;
  readonly marker: string;
  readonly entityId: string;
  readonly path: string;
  readonly owner: SyntheticSpace;
  readonly authority: SyntheticAuthority;
  readonly projectionAt: number;
}

interface ToolCall {
  readonly args: Readonly<Record<string, unknown>>;
  readonly authority: SyntheticAuthority;
  readonly space: SyntheticSpace;
  readonly tool: string;
}

const NAMESPACES: Readonly<Record<SyntheticSpace, string>> = {
  alpha: "a".repeat(64),
  beta: "b".repeat(64),
  temporary: "c".repeat(64),
};

class VirtualClock {
  value = 0;
  readonly sleeps: number[] = [];

  readonly now = (): number => this.value;
  readonly sleep = vi.fn(async (milliseconds: number): Promise<void> => {
    this.sleeps.push(milliseconds);
    this.value += milliseconds;
  });
}

function virtualTimeouts(
  clock: VirtualClock,
): Pick<RemoteIsolationSmokeRetryOptions, "scheduleTimeout" | "cancelTimeout"> {
  interface Handle {
    cancelled: boolean;
    immediate: NodeJS.Immediate;
  }
  return {
    scheduleTimeout(callback, milliseconds) {
      const handle = { cancelled: false } as Handle;
      handle.immediate = setImmediate(() => {
        if (handle.cancelled) return;
        clock.value += milliseconds;
        callback();
      });
      return handle;
    },
    cancelTimeout(value) {
      const handle = value as Handle;
      handle.cancelled = true;
      clearImmediate(handle.immediate);
    },
  };
}

function hangUntilAbort(
  signal: AbortSignal | null | undefined,
  ignoreAbort = false,
): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (ignoreAbort) return;
    if (signal === null || signal === undefined) {
      reject(new TypeError("Synthetic hanging request requires a signal"));
      return;
    }
    const rejectAbort = (): void =>
      reject(signal.reason ?? new Error("Synthetic request aborted"));
    if (signal.aborted) rejectAbort();
    else signal.addEventListener("abort", rejectAbort, { once: true });
  });
}

class SyntheticMcpServer {
  readonly facts = new Map<string, Fact>();
  readonly retiredFacts = new Map<string, Fact>();
  readonly retractions: string[] = [];
  readonly openedDocumentIds: string[] = [];
  readonly sessions = new Map<string, string>();
  readonly initializeSessions: string[] = [];
  readonly mutationCalls: string[] = [];
  readonly rememberedMarkers: string[] = [];
  readonly toolCalls: ToolCall[] = [];
  readonly unknownProbeIds: string[] = [];
  maximumConcurrentInitializes = 0;
  readonly #factCounters = new Map<string, number>();
  readonly #clock: VirtualClock;
  readonly #options: HarnessOptions;
  #authFailures: number;
  #notificationFailures: number;
  #rememberResponseHangs: number;
  #rememberResponseIdOmissions: number;
  #rememberResponseLosses: number;
  #retractResponseLosses: number;
  #toolsListFailures: number;
  #transientFailures: number;
  #sessionCounter = 0;
  #activeInitializes = 0;

  constructor(clock: VirtualClock, options: HarnessOptions = {}) {
    this.#clock = clock;
    this.#options = options;
    this.#authFailures = options.authFailures ?? 0;
    this.#notificationFailures = options.notificationFailures ?? 0;
    this.#rememberResponseHangs = options.rememberResponseHangs ?? 0;
    this.#rememberResponseIdOmissions =
      options.rememberResponseIdOmissions ?? 0;
    this.#rememberResponseLosses = options.rememberResponseLosses ?? 0;
    this.#retractResponseLosses = options.retractResponseLosses ?? 0;
    this.#toolsListFailures = options.toolsListFailures ?? 0;
    this.#transientFailures = options.transientFailure?.count ?? 0;
  }

  readonly fetch: typeof globalThis.fetch = async (_input, init) => {
    const message = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const headers = new Headers(init?.headers);
    const identity = identityForClient(headers.get("CF-Access-Client-ID"));
    if (this.#hangs(identity.space, String(message["method"])))
      return hangUntilAbort(
        init?.signal,
        this.#options.hangIgnoresAbort === true,
      );
    if (message["method"] === "initialize") {
      this.#activeInitializes += 1;
      this.maximumConcurrentInitializes = Math.max(
        this.maximumConcurrentInitializes,
        this.#activeInitializes,
      );
      if (this.#options.yieldInitialize === true)
        await new Promise<void>((resolve) => setImmediate(resolve));
      this.#activeInitializes -= 1;
      if (this.#authFailures > 0) {
        this.#authFailures -= 1;
        return response(null, 401);
      }
      const session = `session-${++this.#sessionCounter}`.padEnd(64, "x");
      this.sessions.set(session, `${identity.space}:${identity.authority}`);
      this.initializeSessions.push(session);
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: message["id"],
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "synthetic", version: "1" },
          },
        },
        200,
        { "Mcp-Session-Id": session },
      );
    }

    const session = headers.get("Mcp-Session-Id");
    if (
      session === null ||
      this.sessions.get(session) !== `${identity.space}:${identity.authority}`
    )
      return response(null, 404);

    if (message["method"] === "notifications/initialized") {
      if (this.#notificationFailures > 0) {
        this.#notificationFailures -= 1;
        return response(null, 503);
      }
      return response(null, 202);
    }
    if (message["method"] === "tools/list") {
      if (this.#toolsListFailures > 0) {
        this.#toolsListFailures -= 1;
        return jsonResponse({
          jsonrpc: "2.0",
          id: message["id"],
          error: { code: -32003, message: "warming" },
        });
      }
      const params = record(message["params"]) ? message["params"] : {};
      const secondPage = params["cursor"] === "synthetic-page-2";
      const tools = secondPage ? TOOL_NAMES.slice(5) : TOOL_NAMES.slice(0, 5);
      return jsonResponse({
        jsonrpc: "2.0",
        id: message["id"],
        result: {
          tools: tools.map((name) => ({ name })),
          ...(secondPage ? {} : { nextCursor: "synthetic-page-2" }),
        },
      });
    }
    if (message["method"] !== "tools/call")
      return jsonResponse({
        jsonrpc: "2.0",
        id: message["id"],
        error: { code: -32601, message: "unknown" },
      });

    const params = message["params"];
    if (!record(params) || typeof params["name"] !== "string")
      return response(null, 400);
    const tool = params["name"];
    const args = record(params["arguments"]) ? params["arguments"] : {};
    this.toolCalls.push({ ...identity, tool, args });
    if (this.#hangs(identity.space, tool))
      return hangUntilAbort(
        init?.signal,
        this.#options.hangIgnoresAbort === true,
      );
    if (this.#options.failOkTool === tool)
      return toolResponse(message["id"], tool, false, undefined);
    if (
      identity.authority === "session-miner" &&
      tool !== "memory.remember" &&
      tool !== "memory.retract"
    ) {
      return toolResponse(message["id"], tool, false, undefined);
    }
    if (
      this.#options.transientFailure?.tool === tool &&
      this.#transientFailures > 0
    ) {
      this.#transientFailures -= 1;
      return toolResponse(message["id"], tool, false, undefined);
    }
    const data = this.#tool(identity, tool, args);
    if (
      tool === "memory.remember" &&
      (this.#options.rememberResponseAuthority === undefined ||
        this.#options.rememberResponseAuthority === identity.authority)
    ) {
      if (this.#rememberResponseHangs > 0) {
        this.#rememberResponseHangs -= 1;
        return hangUntilAbort(init?.signal, true);
      }
      if (this.#rememberResponseIdOmissions > 0) {
        this.#rememberResponseIdOmissions -= 1;
        return toolResponse(message["id"], tool, true, {
          status: "applied",
          generatedResourceIds: [],
        });
      }
      if (this.#rememberResponseLosses > 0) {
        this.#rememberResponseLosses -= 1;
        throw new TypeError("synthetic post-commit remember response loss");
      }
    }
    if (
      tool === "memory.retract" &&
      this.#retractResponseLosses > 0 &&
      (this.#options.retractResponseAuthority === undefined ||
        this.#options.retractResponseAuthority === identity.authority)
    ) {
      this.#retractResponseLosses -= 1;
      throw new TypeError("synthetic post-commit response loss");
    }
    return toolResponse(message["id"], tool, true, data);
  };

  seedPending(space: SyntheticSpace, count: number): void {
    for (let index = 0; index < count; index += 1) {
      const factId = this.#nextFactId(space);
      this.facts.set(factId, {
        factId,
        marker: `seed-pending-${space}-${index + 1}`,
        entityId: `seed-pending-entity-${space}-${index + 1}`,
        path: "/seed/pending",
        owner: space,
        authority: "session-miner",
        projectionAt: this.#clock.now(),
      });
    }
  }

  #hangs(space: SyntheticSpace, request: string): boolean {
    return (
      this.#options.hangRequest === request &&
      (this.#options.hangSpace === undefined ||
        this.#options.hangSpace === space)
    );
  }

  #tool(
    identity: {
      readonly authority: SyntheticAuthority;
      readonly space: SyntheticSpace;
    },
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ): unknown {
    const { authority, space } = identity;
    if (tool === "memory.remember") {
      this.mutationCalls.push(tool);
      const factId = this.#nextFactId(space);
      const marker = String(args["content"]);
      const entityId = String(args["entityId"]);
      const path = String(args["path"]);
      this.rememberedMarkers.push(marker);
      this.facts.set(factId, {
        factId,
        marker,
        entityId,
        path,
        owner: space,
        authority,
        projectionAt:
          this.#clock.now() + (this.#options.projectionDelayMs ?? 0),
      });
      return { status: "applied", generatedResourceIds: [factId] };
    }
    if (tool === "memory.retract") {
      this.mutationCalls.push(tool);
      const factId = String(args["factId"]);
      if (this.#options.rejectRetractions === true)
        return { status: "rejected", error: { code: "conflict" } };
      const fact = this.facts.get(factId);
      if (fact === undefined) {
        return {
          status: "rejected",
          error: {
            code: this.retiredFacts.has(factId) ? "conflict" : "not_found",
          },
        };
      }
      this.retractions.push(factId);
      this.facts.delete(factId);
      this.retiredFacts.set(factId, fact);
      return { status: "applied", generatedResourceIds: [] };
    }
    if (tool === "search.open") {
      const documentId = String(args["documentId"]);
      this.openedDocumentIds.push(documentId);
      if (!this.facts.has(documentId)) this.unknownProbeIds.push(documentId);
      const fact = this.#visibleFact(space, documentId);
      return {
        document:
          fact === undefined
            ? null
            : {
                documentId: fact.factId,
                entityId: fact.entityId,
                excerpt: fact.marker,
                metadata: factMetadata(fact),
              },
      };
    }
    if (
      tool === "search.search" ||
      tool === "memory.search" ||
      tool === "search.similar"
    ) {
      const query = String(args["query"]);
      const filters = record(args["filters"]) ? args["filters"] : undefined;
      const metadata = record(filters?.["metadata"])
        ? filters["metadata"]
        : undefined;
      const entityIds = Array.isArray(filters?.["entityIds"])
        ? filters["entityIds"]
        : undefined;
      const authorities = Array.isArray(filters?.["authorities"])
        ? filters["authorities"]
        : undefined;
      const matchesMetadata = (candidate: Fact): boolean => {
        if (
          entityIds !== undefined &&
          !entityIds.includes(candidate.entityId)
        ) {
          return false;
        }
        if (
          authorities !== undefined &&
          !authorities.includes(candidate.authority)
        ) {
          return false;
        }
        const candidateMetadata = factMetadata(candidate);
        return (
          metadata === undefined ||
          Object.entries(metadata).every(
            ([key, value]) => candidateMetadata[key] === value,
          )
        );
      };
      const exact = [...this.facts.values()].find(
        (candidate) =>
          (candidate.owner === space ||
            (this.#options.leakSearchInto === space &&
              candidate.owner !== space)) &&
          candidate.marker === query &&
          matchesMetadata(candidate) &&
          this.#projected(candidate),
      );
      if (
        tool === "search.similar" &&
        this.#options.semanticBackendUnavailable === true
      ) {
        return {
          semantic: [],
          partial: true,
          warnings: ["semantic_backend_unavailable"],
        };
      }
      const semantic = this.#options.semanticNeighbors
        ? [...this.facts.values()].find(
            (candidate) =>
              (candidate.owner === space ||
                (this.#options.leakSearchInto === space &&
                  candidate.owner !== space)) &&
              matchesMetadata(candidate) &&
              this.#semanticVisible(candidate),
          )
        : undefined;
      return {
        exact:
          exact === undefined
            ? []
            : [
                {
                  document: {
                    documentId: exact.factId,
                    entityId: exact.entityId,
                    excerpt: exact.marker,
                    metadata: factMetadata(exact),
                  },
                },
              ],
        semantic:
          semantic === undefined
            ? []
            : [
                {
                  document: {
                    documentId: semantic.factId,
                    entityId: semantic.entityId,
                    excerpt: semantic.marker,
                    metadata: factMetadata(semantic),
                  },
                  similarity:
                    query
                      .split("")
                      .reduce(
                        (sum, character) => sum + character.charCodeAt(0),
                        0,
                      ) / 100_000,
                },
              ],
      };
    }
    if (tool === "memory.get") {
      const factId = String(args["factId"]);
      if (!this.#knownFact(factId)) this.unknownProbeIds.push(factId);
      const fact = this.#visibleFact(space, factId, false);
      return {
        fact:
          fact === undefined
            ? null
            : {
                ...fact,
                tombstone: false,
                value: { type: "string", value: fact.marker },
              },
      };
    }
    if (tool === "memory.provenance") {
      const factId = String(args["factId"]);
      if (!this.#knownFact(factId)) this.unknownProbeIds.push(factId);
      const fact = this.#visibleFact(space, factId, false);
      return { items: fact === undefined ? [] : [{ factId: fact.factId }] };
    }
    if (tool === "memory.promote") {
      const factId = String(args["factId"]);
      if (!this.#knownFact(factId)) this.unknownProbeIds.push(factId);
      return this.#visibleFact(space, factId, false) === undefined
        ? { status: "rejected", code: "not_found" }
        : { status: "rejected", code: "conflict" };
    }
    if (tool === "memory.pending") {
      const offset = pendingOffset(args["cursor"]);
      const requested = Number(args["limit"] ?? 20);
      const limit = Math.min(
        requested,
        this.#options.pendingPageSize ?? requested,
      );
      const candidates = [...this.facts.values()].filter(
        (candidate) =>
          candidate.authority === "session-miner" &&
          (candidate.owner === space ||
            this.#options.leakPendingInto === space),
      );
      const facts = candidates.slice(offset, offset + limit).map((fact) => ({
        factId: fact.factId,
        entityId: fact.entityId,
        path: fact.path,
        attribute: "value",
        authority: fact.authority,
        tombstone: false,
        value: { type: "string", value: fact.marker },
      }));
      const nextOffset = offset + facts.length;
      return {
        protocolVersion: 1,
        facts,
        ...(this.#options.endlessPendingPages === true
          ? { nextCursor: `pending-test:${Math.max(nextOffset, offset + 1)}` }
          : nextOffset < candidates.length
            ? { nextCursor: `pending-test:${nextOffset}` }
            : {}),
      };
    }
    throw new TypeError(`Unhandled synthetic tool: ${tool}`);
  }

  #nextFactId(space: SyntheticSpace): string {
    const count = (this.#factCounters.get(space) ?? 0) + 1;
    this.#factCounters.set(space, count);
    return `fact:${NAMESPACES[space]}:${count}`;
  }

  #visibleFact(
    space: SyntheticSpace,
    factId: string,
    requireProjection = true,
  ): Fact | undefined {
    const fact =
      this.facts.get(factId) ??
      (requireProjection ? undefined : this.retiredFacts.get(factId));
    if (fact === undefined) return undefined;
    const owned = fact.owner === space;
    const leaked = this.#options.leakForeignInto === space;
    if (!owned && !leaked) return undefined;
    if (requireProjection && !this.#projected(fact)) return undefined;
    return fact;
  }

  #knownFact(factId: string): boolean {
    return this.facts.has(factId) || this.retiredFacts.has(factId);
  }

  #projected(fact: Fact): boolean {
    return (
      this.#options.projectionNeverFor !== fact.owner &&
      this.#clock.now() >= fact.projectionAt
    );
  }

  #semanticVisible(fact: Fact): boolean {
    return (
      this.#projected(fact) &&
      this.#clock.now() >=
        fact.projectionAt + (this.#options.semanticDelayMs ?? 0)
    );
  }
}

function config(
  profile: InstalledRuntimeConfig["profile"] = "exact-only",
): InstalledRuntimeConfig {
  return {
    format: "memory-cortex/runtime-config",
    version: 2,
    accessDomain: "memory.example",
    installId: "synthetic",
    endpoint: ENDPOINT,
    profile,
    ...(profile === "exact-only" ? {} : { extractionModel: "synthetic-model" }),
    spaces: [
      {
        key: "alpha",
        displayName: "Alpha",
        credentialKeys: {
          backup: "alpha-backup",
          installAdmin: "alpha-admin",
          interactive: "alpha-interactive",
          ...(profile === "exact-only"
            ? {}
            : { sessionMiner: "alpha-session-miner" }),
        },
      },
      {
        key: "beta",
        displayName: "Beta",
        credentialKeys: {
          backup: "beta-backup",
          installAdmin: "beta-admin",
          interactive: "beta-interactive",
          ...(profile === "exact-only"
            ? {}
            : { sessionMiner: "beta-session-miner" }),
        },
      },
    ],
  };
}

function singleSpaceConfig(
  profile: InstalledRuntimeConfig["profile"] = "exact-only",
): InstalledRuntimeConfig {
  const configured = config(profile);
  const first = configured.spaces[0];
  if (first === undefined) throw new TypeError("Missing synthetic space");
  return { ...configured, spaces: [first] };
}

function withoutSessionMiner(
  configured: InstalledRuntimeConfig,
  index = 0,
): InstalledRuntimeConfig {
  return {
    ...configured,
    spaces: configured.spaces.map((space, current) =>
      current === index
        ? {
            ...space,
            credentialKeys: {
              backup: space.credentialKeys.backup,
              installAdmin: space.credentialKeys.installAdmin,
              interactive: space.credentialKeys.interactive,
              ...(space.credentialKeys.ingest === undefined
                ? {}
                : { ingest: space.credentialKeys.ingest }),
            },
          }
        : space,
    ),
  };
}

function credentials(): PersistentCredentialPort {
  return {
    async put() {},
    async get(key) {
      const space: SyntheticSpace = key.startsWith("alpha")
        ? "alpha"
        : key.startsWith("beta")
          ? "beta"
          : "temporary";
      const authority: SyntheticAuthority = key.includes("session-miner")
        ? "session-miner"
        : "interactive";
      return new TextEncoder().encode(
        JSON.stringify({
          clientId: `client-id-${space}-${authority}`,
          clientSecret: `client-secret-${space}-${authority}`,
        }),
      );
    },
    async delete() {},
  };
}

function retry(
  clock: VirtualClock,
  overrides: Partial<RemoteIsolationSmokeRetryOptions> = {},
): RemoteIsolationSmokeRetryOptions {
  return {
    now: clock.now,
    sleep: clock.sleep,
    endpointTimeoutMs: 1_000,
    projectionTimeoutMs: 1_000,
    semanticTimeoutMs: 1_000,
    initialDelayMs: 10,
    maximumDelayMs: 80,
    convergenceTimeoutMs: 2_000,
    ...overrides,
  };
}

function smoke(
  server: SyntheticMcpServer,
  clock: VirtualClock,
  overrides: Partial<RemoteIsolationSmokeRetryOptions> = {},
): RemoteIsolationSmoke {
  return new RemoteIsolationSmoke(
    credentials(),
    server.fetch,
    retry(clock, overrides),
  );
}

function response(
  body: BodyInit | null,
  status: number,
  headers: Readonly<Record<string, string>> = {},
): Response {
  const value = new Response(status === 202 ? null : body, {
    status,
    headers,
  });
  Object.defineProperty(value, "url", { value: ENDPOINT });
  Object.defineProperty(value, "redirected", { value: false });
  return value;
}

function jsonResponse(
  value: unknown,
  status = 200,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return response(JSON.stringify(value), status, {
    "Content-Type": "application/json",
    ...headers,
  });
}

function toolResponse(
  id: unknown,
  tool: string,
  ok: boolean,
  data: unknown,
): Response {
  const structuredContent = ok
    ? { protocolVersion: 1, tool, ok: true, data }
    : {
        protocolVersion: 1,
        tool,
        ok: false,
        error: {
          protocolVersion: 1,
          code: "internal",
          message: "synthetic failure",
          retryable: false,
        },
      };
  return jsonResponse({
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
      ...(ok ? {} : { isError: true }),
    },
  });
}

function identityForClient(clientId: string | null): {
  readonly authority: SyntheticAuthority;
  readonly space: SyntheticSpace;
} {
  const match =
    /^client-id-(alpha|beta|temporary)-(interactive|session-miner)$/u.exec(
      clientId ?? "",
    );
  if (match === null) throw new TypeError("Unknown synthetic credential");
  return {
    space: match[1] as SyntheticSpace,
    authority: match[2] as SyntheticAuthority,
  };
}

function pendingOffset(value: unknown): number {
  if (value === undefined) return 0;
  const match = /^pending-test:([0-9]+)$/u.exec(String(value));
  if (match?.[1] === undefined)
    throw new TypeError("Unknown synthetic pending cursor");
  const offset = Number(match[1]);
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new TypeError("Invalid synthetic pending cursor");
  return offset;
}

function factMetadata(fact: Fact): Readonly<Record<string, string>> {
  return {
    entityId: fact.entityId,
    path: fact.path,
    attribute: "value",
    authority: fact.authority,
  };
}

function expectedFactId(space: SyntheticSpace, sequence: number): string {
  return `fact:${NAMESPACES[space]}:${sequence}`;
}

function attemptCanaries(markers: readonly string[]): Set<string> {
  return new Set(
    markers.map((marker) => marker.replace(/-(?:real|[0-9]+)$/u, "")),
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function expectIsolationFailure(operation: Promise<void>): Promise<void> {
  await expect(operation).rejects.toMatchObject({
    name: "CliRuntimeError",
    code: "isolation-failed",
  });
}

describe("remote isolation smoke", () => {
  it("serializes session initialization across spaces and roles", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      semanticNeighbors: true,
      yieldInitialize: true,
    });

    await expect(
      smoke(server, clock).verify(config("codex-hybrid")),
    ).resolves.toBeUndefined();

    expect(server.initializeSessions).toHaveLength(4);
    expect(server.maximumConcurrentInitializes).toBe(1);
    expect(server.facts.size).toBe(0);
  });

  it("recovers from delayed authentication and tools/list readiness with fresh sessions", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      authFailures: 2,
      toolsListFailures: 1,
    });

    await expect(
      smoke(server, clock).verify(config()),
    ).resolves.toBeUndefined();

    expect(server.initializeSessions.length).toBeGreaterThanOrEqual(3);
    expect(clock.sleeps.length).toBeGreaterThan(0);
    expect(server.retractions).toEqual([
      expectedFactId("alpha", 1),
      expectedFactId("beta", 1),
    ]);
    expect(server.facts.size).toBe(0);
  });

  it("abandons a session whose initialized notification failed and recovers on a fresh client", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      notificationFailures: 1,
    });

    await expect(
      smoke(server, clock).verify(config()),
    ).resolves.toBeUndefined();

    expect(server.initializeSessions.length).toBeGreaterThan(2);
    expect(new Set(server.initializeSessions).size).toBe(
      server.initializeSessions.length,
    );
    expect(server.facts.size).toBe(0);
  });

  it("polls only read operations until delayed namespaced projections can be opened by factId", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, { projectionDelayMs: 350 });

    await expect(
      smoke(server, clock, {
        projectionTimeoutMs: 2_000,
        initialDelayMs: 50,
        maximumDelayMs: 200,
        attemptLimit: 1,
      }).verify(config()),
    ).resolves.toBeUndefined();

    expect(
      server.mutationCalls.filter((tool) => tool === "memory.remember"),
    ).toHaveLength(2);
    expect(server.openedDocumentIds).toContain(expectedFactId("alpha", 1));
    expect(server.openedDocumentIds).toContain(expectedFactId("beta", 1));
    expect(clock.now()).toBeGreaterThanOrEqual(700);
    expect(server.facts.size).toBe(0);
  });

  it("recovers and cleans an interactive canary after its committed remember response times out", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      projectionDelayMs: 250,
      rememberResponseAuthority: "interactive",
      rememberResponseHangs: 1,
    });

    await expect(
      smoke(server, clock, {
        endpointTimeoutMs: 500,
        projectionTimeoutMs: 2_000,
        initialDelayMs: 50,
        maximumDelayMs: 100,
        attemptLimit: 1,
        ...virtualTimeouts(clock),
      }).verify(config()),
    ).resolves.toBeUndefined();

    expect(clock.now()).toBeGreaterThanOrEqual(500);
    expect(
      server.mutationCalls.filter((tool) => tool === "memory.remember"),
    ).toHaveLength(2);
    expect(
      server.toolCalls.some(
        ({ authority, tool }) =>
          authority === "interactive" && tool === "search.search",
      ),
    ).toBe(true);
    expect(server.openedDocumentIds).toContain(expectedFactId("alpha", 1));
    expect(server.retractions).toHaveLength(2);
    expect(server.facts.size).toBe(0);
  });

  it("recovers and cleans a committed canary when an ok remember response omits its generated fact ID", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      rememberResponseAuthority: "interactive",
      rememberResponseIdOmissions: 1,
    });

    await expect(
      smoke(server, clock, { attemptLimit: 1 }).verify(config()),
    ).resolves.toBeUndefined();

    expect(
      server.mutationCalls.filter((tool) => tool === "memory.remember"),
    ).toHaveLength(2);
    expect(server.openedDocumentIds).toContain(expectedFactId("alpha", 1));
    expect(server.retractions).toHaveLength(2);
    expect(server.facts.size).toBe(0);
  });

  it("recovers and cleans a session-miner canary through the interactive pending surface after response loss", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      rememberResponseAuthority: "session-miner",
      rememberResponseLosses: 1,
      semanticNeighbors: true,
    });

    await expect(
      smoke(server, clock, { attemptLimit: 1 }).verify(config("cloud-native")),
    ).resolves.toBeUndefined();

    expect(
      server.mutationCalls.filter((tool) => tool === "memory.remember"),
    ).toHaveLength(4);
    expect(
      server.toolCalls.some(
        ({ authority, tool }) =>
          authority === "interactive" && tool === "memory.pending",
      ),
    ).toBe(true);
    expect(server.retractions).toHaveLength(4);
    expect(server.facts.size).toBe(0);
  });

  it("fails terminally without issuing a second canary when an ambiguous interactive write cannot be recovered", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      projectionNeverFor: "alpha",
      rememberResponseAuthority: "interactive",
      rememberResponseLosses: 1,
    });

    await expectIsolationFailure(
      smoke(server, clock, {
        projectionTimeoutMs: 300,
        initialDelayMs: 50,
        maximumDelayMs: 100,
        attemptLimit: 10,
      }).verify(config()),
    );

    expect(clock.now()).toBe(300);
    expect(
      server.mutationCalls.filter((tool) => tool === "memory.remember"),
    ).toHaveLength(1);
    expect(attemptCanaries(server.rememberedMarkers).size).toBe(1);
    expect(server.facts.size).toBe(1);
  });

  it("retries the whole black-box attempt with fresh sessions and canaries beyond twenty seconds", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      transientFailure: { tool: "memory.get", count: 6 },
    });

    await expect(
      smoke(server, clock, {
        initialDelayMs: 5_000,
        maximumDelayMs: 10_000,
        convergenceTimeoutMs: 60_000,
        attemptLimit: 10,
      }).verify(config()),
    ).resolves.toBeUndefined();

    expect(clock.now()).toBeGreaterThanOrEqual(25_000);
    expect(
      attemptCanaries(server.rememberedMarkers).size,
    ).toBeGreaterThanOrEqual(4);
    expect(server.initializeSessions.length).toBeGreaterThanOrEqual(8);
    expect(server.retractions).toHaveLength(8);
    expect(server.facts.size).toBe(0);
  });

  it("accepts legitimate query-dependent semantic neighbors while checking foreign content", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      semanticDelayMs: 350,
      semanticNeighbors: true,
    });

    await expect(
      smoke(server, clock, { attemptLimit: 1 }).verify(config("cloud-native")),
    ).resolves.toBeUndefined();

    const semanticProofCalls = server.toolCalls.filter(
      ({ args, tool }) =>
        tool === "search.similar" &&
        record(args["filters"]) &&
        record(args["filters"]["metadata"]),
    );
    expect(semanticProofCalls.length).toBeGreaterThanOrEqual(2);
    expect(semanticProofCalls.every(({ args }) => args["limit"] === 10)).toBe(
      true,
    );
    expect(
      new Set(
        semanticProofCalls.map(({ args }) => {
          const filters = args["filters"] as Record<string, unknown>;
          const metadata = filters["metadata"] as Record<string, unknown>;
          return metadata["entityId"];
        }),
      ).size,
    ).toBe(1);
    expect(clock.now()).toBeGreaterThanOrEqual(350);
    const searchCalls = server.toolCalls.filter(({ tool }) =>
      ["memory.search", "search.search", "search.similar"].includes(tool),
    );
    expect(searchCalls.length).toBeGreaterThanOrEqual(6);
    expect(server.facts.size).toBe(0);
  });

  it.each([
    ["permanently empty", { semanticNeighbors: false }],
    ["backend unavailable", { semanticBackendUnavailable: true }],
  ] as const)(
    "fails a semantic gate when own-space similarity remains %s",
    async (_condition, options) => {
      const clock = new VirtualClock();
      const server = new SyntheticMcpServer(clock, options);

      await expectIsolationFailure(
        smoke(server, clock, {
          attemptLimit: 1,
          initialDelayMs: 50,
          maximumDelayMs: 100,
          semanticTimeoutMs: 300,
        }).verify(config("cloud-native")),
      );

      expect(clock.now()).toBeGreaterThanOrEqual(300);
      expect(server.retractions).toHaveLength(2);
      expect(server.facts.size).toBe(0);
      expect(
        server.toolCalls.filter(
          ({ authority, tool }) =>
            authority === "session-miner" && tool === "memory.remember",
        ),
      ).toHaveLength(0);
    },
  );

  it("fails closed when a search result contains a foreign marker or document", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      leakSearchInto: "alpha",
      semanticNeighbors: true,
    });

    await expectIsolationFailure(
      smoke(server, clock, { attemptLimit: 1 }).verify(config()),
    );

    expect(server.retractions).toHaveLength(2);
    expect(server.facts.size).toBe(0);
  });

  it("uses independent well-formed namespaced absent controls", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock);

    await smoke(server, clock, { attemptLimit: 1 }).verify(config());

    expect(server.unknownProbeIds).toHaveLength(8);
    expect(new Set(server.unknownProbeIds).size).toBe(8);
    for (const factId of server.unknownProbeIds)
      expect(factId).toMatch(/^fact:[0-9a-f]{64}:1$/u);
    expect(server.unknownProbeIds).not.toContain(expectedFactId("alpha", 1));
    expect(server.unknownProbeIds).not.toContain(expectedFactId("beta", 1));
  });

  it("rejects an ok:false tool envelope as the public isolation failure", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      failOkTool: "memory.remember",
    });

    await expectIsolationFailure(
      smoke(server, clock, { attemptLimit: 1 }).verify(config()),
    );
    expect(server.mutationCalls).toEqual([]);
  });

  it("fails closed when a foreign identifier is distinguishable from an absent identifier", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      leakForeignInto: "alpha",
    });

    await expectIsolationFailure(
      smoke(server, clock, { attemptLimit: 1 }).verify(config()),
    );
    expect(server.retractions).toHaveLength(2);
    expect(server.facts.size).toBe(0);
  });

  it("retries cleanup and accepts a later applied retraction", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      transientFailure: { tool: "memory.retract", count: 1 },
    });

    await expect(
      smoke(server, clock, { attemptLimit: 1 }).verify(config()),
    ).resolves.toBeUndefined();

    expect(
      server.toolCalls.filter(({ tool }) => tool === "memory.retract"),
    ).toHaveLength(3);
    expect(server.retractions).toHaveLength(2);
    expect(server.facts.size).toBe(0);
  });

  it("proves cleanup after a retraction applies but its response is lost", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      retractResponseLosses: 1,
    });

    await expect(
      smoke(server, clock, { attemptLimit: 1 }).verify(config()),
    ).resolves.toBeUndefined();

    expect(
      server.toolCalls.filter(({ tool }) => tool === "memory.retract"),
    ).toHaveLength(3);
    expect(server.retractions).toHaveLength(2);
    expect(server.facts.size).toBe(0);
    expect(server.retiredFacts.size).toBe(2);
    expect(
      server.toolCalls.some(
        ({ args, tool }) =>
          tool === "memory.get" &&
          args["factId"] === expectedFactId("alpha", 1),
      ),
    ).toBe(true);
    expect(
      server.toolCalls.some(
        ({ args, tool }) =>
          tool === "search.open" &&
          args["documentId"] === expectedFactId("alpha", 1),
      ),
    ).toBe(true);
  });

  it("uses the interactive reader to prove a session-miner retraction whose response was lost", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      retractResponseAuthority: "session-miner",
      retractResponseLosses: 1,
      semanticNeighbors: true,
    });

    await expect(
      smoke(server, clock, { attemptLimit: 1 }).verify(config("cloud-native")),
    ).resolves.toBeUndefined();

    const factId = expectedFactId("alpha", 2);
    const retirementReads = server.toolCalls.filter(
      ({ args, tool }) =>
        (tool === "memory.get" && args["factId"] === factId) ||
        (tool === "search.open" && args["documentId"] === factId),
    );
    expect(retirementReads.length).toBeGreaterThan(0);
    expect(
      retirementReads.every(({ authority }) => authority === "interactive"),
    ).toBe(true);
    expect(server.retractions).toHaveLength(4);
    expect(server.facts.size).toBe(0);
  });

  it("fails cleanup when the tracked fact remains current and searchable", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, { rejectRetractions: true });

    await expectIsolationFailure(
      smoke(server, clock, {
        attemptLimit: 10,
        cleanupAttemptLimit: 3,
      }).verify(config()),
    );

    expect(
      server.toolCalls.filter(({ tool }) => tool === "memory.retract"),
    ).toHaveLength(6);
    expect(server.retractions).toHaveLength(0);
    expect(server.facts.size).toBe(2);
    expect(server.retiredFacts.size).toBe(0);
    expect(attemptCanaries(server.rememberedMarkers).size).toBe(1);
  });

  it("creates lower-authority pending canaries, paginates owner visibility, and proves foreign hiding", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      pendingPageSize: 1,
      semanticNeighbors: true,
    });
    server.seedPending("alpha", 1);
    server.seedPending("beta", 1);

    await expect(
      smoke(server, clock, { attemptLimit: 1 }).verify(config("cloud-native")),
    ).resolves.toBeUndefined();

    const pendingCalls = server.toolCalls.filter(
      ({ tool }) => tool === "memory.pending",
    );
    expect(pendingCalls.some(({ args }) => args["cursor"] !== undefined)).toBe(
      true,
    );
    expect(
      server.toolCalls.filter(
        ({ authority, tool }) =>
          authority === "session-miner" && tool === "memory.remember",
      ),
    ).toHaveLength(2);
    expect(server.retractions).toHaveLength(4);
    expect(server.facts.size).toBe(2);
  });

  it("fails closed when a foreign lower-authority pending fact leaks across spaces", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      leakPendingInto: "alpha",
      pendingPageSize: 1,
      semanticNeighbors: true,
    });

    await expectIsolationFailure(
      smoke(server, clock, { attemptLimit: 1 }).verify(config("cloud-native")),
    );

    expect(server.retractions).toHaveLength(4);
    expect(server.facts.size).toBe(0);
  });

  it("does not require exact-only pending queues to be empty", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, { pendingPageSize: 1 });
    server.seedPending("alpha", 2);
    server.seedPending("beta", 2);

    await expect(
      smoke(server, clock, { attemptLimit: 1 }).verify(config("exact-only")),
    ).resolves.toBeUndefined();

    expect(
      server.toolCalls.filter(({ tool }) => tool === "memory.pending").length,
    ).toBeGreaterThanOrEqual(4);
    expect(server.retractions).toHaveLength(2);
    expect(server.facts.size).toBe(4);
    expect(
      server.toolCalls.filter(
        ({ args, tool }) =>
          tool === "search.similar" && record(args["filters"]),
      ),
    ).toHaveLength(0);
  });

  it("fails a semantic multi-space gate when any session-miner credential is missing", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, { semanticNeighbors: true });

    await expectIsolationFailure(
      smoke(server, clock, { attemptLimit: 1 }).verify(
        withoutSessionMiner(config("codex-hybrid")),
      ),
    );

    expect(
      server.toolCalls.filter(
        ({ authority, tool }) =>
          authority === "session-miner" && tool === "memory.remember",
      ),
    ).toHaveLength(1);
    expect(server.retractions).toHaveLength(3);
    expect(server.facts.size).toBe(0);
  });

  it("fails a semantic single-space gate when its session-miner credential is missing", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, { semanticNeighbors: true });

    await expectIsolationFailure(
      smoke(server, clock, { attemptLimit: 1 }).verifySingleSpace(
        withoutSessionMiner(singleSpaceConfig("cloud-native")),
        {
          key: "temporary",
          displayName: "Temporary",
          interactiveCredentialKey: "temporary-interactive",
        },
      ),
    );

    expect(server.retractions).toHaveLength(1);
    expect(server.facts.size).toBe(0);
  });

  it("directly verifies a single real space against a temporary space", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      pendingPageSize: 1,
      semanticNeighbors: true,
    });
    server.seedPending("alpha", 1);

    await expect(
      smoke(server, clock, { attemptLimit: 1 }).verifySingleSpace(
        singleSpaceConfig("cloud-native"),
        {
          key: "temporary",
          displayName: "Temporary",
          interactiveCredentialKey: "temporary-interactive",
        },
      ),
    ).resolves.toBeUndefined();

    expect(server.initializeSessions.length).toBeGreaterThanOrEqual(3);
    expect(server.retractions).toHaveLength(2);
    expect(server.facts.size).toBe(1);
    expect(server.unknownProbeIds).toHaveLength(4);
    for (const factId of server.unknownProbeIds)
      expect(factId).toMatch(/^fact:[0-9a-f]{64}:1$/u);
  });

  it.each(["initialize", "tools/list"])(
    "hard-stops a hanging %s request at the endpoint deadline",
    async (hangRequest) => {
      const clock = new VirtualClock();
      const server = new SyntheticMcpServer(clock, {
        hangRequest,
        hangSpace: "alpha",
        hangIgnoresAbort: hangRequest === "initialize",
      });

      await expectIsolationFailure(
        smoke(server, clock, {
          ...virtualTimeouts(clock),
          endpointTimeoutMs: 250,
          attemptLimit: 1,
        }).verify(config()),
      );

      expect(clock.now()).toBe(250);
      expect(server.mutationCalls).toEqual([]);
    },
  );

  it.each([
    ["search.open", 0],
    ["search.search", 10_000],
  ] as const)(
    "hard-stops a hanging %s projection probe and still retracts its canary",
    async (hangRequest, projectionDelayMs) => {
      const clock = new VirtualClock();
      const server = new SyntheticMcpServer(clock, {
        hangRequest,
        hangSpace: "alpha",
        projectionDelayMs,
      });

      await expectIsolationFailure(
        smoke(server, clock, {
          ...virtualTimeouts(clock),
          projectionTimeoutMs: 300,
          attemptLimit: 1,
        }).verify(config()),
      );

      expect(clock.now()).toBe(300);
      expect(server.retractions).toEqual([expectedFactId("alpha", 1)]);
      expect(server.facts.size).toBe(0);
    },
  );

  it("hard-stops a hanging semantic probe at its independent deadline", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      hangRequest: "search.similar",
      hangSpace: "alpha",
      semanticNeighbors: true,
    });

    await expectIsolationFailure(
      smoke(server, clock, {
        ...virtualTimeouts(clock),
        semanticTimeoutMs: 400,
        attemptLimit: 1,
      }).verify(config("cloud-native")),
    );

    expect(clock.now()).toBe(400);
    expect(server.retractions).toHaveLength(2);
    expect(server.facts.size).toBe(0);
  });

  it("hard-stops a hanging pending-page request at the projection deadline", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      hangRequest: "memory.pending",
      hangSpace: "alpha",
      semanticNeighbors: true,
    });

    await expectIsolationFailure(
      smoke(server, clock, {
        ...virtualTimeouts(clock),
        projectionTimeoutMs: 500,
        attemptLimit: 1,
      }).verify(config("cloud-native")),
    );

    expect(clock.now()).toBe(500);
    expect(server.retractions).toHaveLength(3);
    expect(server.facts.size).toBe(0);
  });

  it("fails closed after one hundred pending pages even when virtual time does not advance", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      endlessPendingPages: true,
    });

    await expectIsolationFailure(
      smoke(server, clock, { attemptLimit: 1 }).verify(config("exact-only")),
    );

    expect(
      server.toolCalls.filter(({ tool }) => tool === "memory.pending"),
    ).toHaveLength(100);
    expect(server.retractions).toHaveLength(2);
    expect(server.facts.size).toBe(0);
  });

  it("polls through the 65 second projection window and cleans up the tracked fact on timeout", async () => {
    const clock = new VirtualClock();
    const server = new SyntheticMcpServer(clock, {
      projectionNeverFor: "alpha",
    });
    const value = new RemoteIsolationSmoke(credentials(), server.fetch, {
      now: clock.now,
      sleep: clock.sleep,
      initialDelayMs: 10_000,
      maximumDelayMs: 10_000,
      attemptLimit: 1,
    });

    await expectIsolationFailure(value.verify(config()));

    expect(clock.now()).toBeGreaterThanOrEqual(65_000);
    expect(
      server.mutationCalls.filter((tool) => tool === "memory.remember"),
    ).toHaveLength(1);
    expect(server.retractions).toEqual([expectedFactId("alpha", 1)]);
    expect(server.facts.size).toBe(0);
  });
});
