import { describe, expect, it } from "vitest";

import type {
  ConnectorClock as Clock,
  ConnectorCursor,
  ConnectorHasher as Hasher,
  ConnectorIncrementalHasher as IncrementalHasher,
  ConnectorJsonValue as JsonValue,
  ConnectorPollContext,
  SourceEvent,
  SourcePage,
} from "@memory-cortex/connector-sdk";

import {
  createMicrosoftGraphFetch,
  MicrosoftGraphMailConnector,
  type GraphAccessTokenProvider,
  type GraphFetch,
  type GraphFetchResponse,
  type MicrosoftGraphConnectorConfig,
} from "../src/index.js";

const POLL_CONTEXT: ConnectorPollContext = Object.freeze({
  cancellation: Object.freeze({
    cancelled: false,
    wait: () => new Promise<void>(() => undefined),
  }),
});

const LIVE_TIMEOUT_MS = 30_000;
const LIVE_POLL_ATTEMPTS = 12;
const LIVE_POLL_DELAY_MS = 1_000;
const LIVE_CONNECTOR_ID = "graph-live-acceptance";
const LIVE_SOURCE = "graph-live-acceptance";

const LIVE_ENV = Object.freeze({
  enabled: "MEMORY_CORTEX_GRAPH_LIVE",
  disposableAcknowledged: "MEMORY_CORTEX_GRAPH_LIVE_DISPOSABLE_ACK",
  fixtureModule: "MEMORY_CORTEX_GRAPH_LIVE_FIXTURE",
});
const PROCESS_ENVIRONMENT = readProcessEnvironment();

/** Provider-owned mutation driver for one isolated, disposable mail folder. */
export interface GraphLiveMailboxDriver {
  /** Reset the folder and seed one small synthetic message. */
  prepare(): Promise<void>;
  /** Deliver one small synthetic message into the tracked folder. */
  deliver(): Promise<void>;
  /** Move the most recently delivered small message out of the tracked folder. */
  moveOut(): Promise<void>;
  /** Deliver a synthetic message whose body is longer than 64 characters. */
  deliverOversized(): Promise<void>;
  /** Delete the most recently delivered small message in place, when supported. */
  deleteInPlace?(): Promise<void>;
  /** Idempotently remove every fixture-created message and folder artifact. */
  cleanup(): Promise<void>;
}

/** Secrets stay behind this provider and are never printed, returned, or serialized. */
export interface GraphLiveFixture {
  readonly config: Omit<
    MicrosoftGraphConnectorConfig,
    "connectorInstanceId" | "source"
  >;
  readonly accessTokens: GraphAccessTokenProvider;
  readonly mailbox: GraphLiveMailboxDriver;
}

export type GraphLiveGateErrorCode =
  | "cleanup-failed"
  | "deletion-invariant-failed"
  | "fixture-invalid"
  | "initial-sync-failed"
  | "initial-sync-invariant-failed"
  | "malformed-response-invariant-failed"
  | "move-invariant-failed"
  | "mutation-failed"
  | "new-message-invariant-failed"
  | "oversized-content-invariant-failed"
  | "refresh-invariant-failed"
  | "restart-invariant-failed"
  | "throttle-invariant-failed";

const LIVE_ERROR_MESSAGES: Readonly<Record<GraphLiveGateErrorCode, string>> =
  Object.freeze({
    "cleanup-failed": "Graph live gate cleanup failed",
    "deletion-invariant-failed": "Graph live gate deletion invariant failed",
    "fixture-invalid": "Graph live gate fixture is invalid",
    "initial-sync-failed": "Graph live gate initial synchronization failed",
    "initial-sync-invariant-failed":
      "Graph live gate initial synchronization invariant failed",
    "malformed-response-invariant-failed":
      "Graph live gate malformed response invariant failed",
    "move-invariant-failed": "Graph live gate move invariant failed",
    "mutation-failed": "Graph live gate mailbox mutation failed",
    "new-message-invariant-failed":
      "Graph live gate new message invariant failed",
    "oversized-content-invariant-failed":
      "Graph live gate oversized content invariant failed",
    "refresh-invariant-failed": "Graph live gate refresh invariant failed",
    "restart-invariant-failed": "Graph live gate restart invariant failed",
    "throttle-invariant-failed": "Graph live gate throttle invariant failed",
  });

/** Fixed diagnostic that never retains a cause, provider response, or identifier. */
export class GraphLiveGateError extends Error {
  readonly code: GraphLiveGateErrorCode;

  constructor(code: GraphLiveGateErrorCode) {
    super(LIVE_ERROR_MESSAGES[code]);
    this.name = "GraphLiveGateError";
    this.code = code;
    this.stack = `${this.name}: ${this.message}`;
    Object.freeze(this);
  }
}

export function graphLiveGateEnabled(
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    environment[LIVE_ENV.enabled] === "1" &&
    environment[LIVE_ENV.disposableAcknowledged] === "1" &&
    boundedString(environment[LIVE_ENV.fixtureModule], 1, 2_048)
  );
}

export async function runGraphLiveGate(
  fixture: GraphLiveFixture,
): Promise<void> {
  let phase: GraphLiveGateErrorCode = "initial-sync-failed";
  let failure: GraphLiveGateError | undefined;

  try {
    if (!isLiveFixture(fixture))
      throw new GraphLiveGateError("fixture-invalid");
    phase = "mutation-failed";
    await fixture.mailbox.prepare();
    await runGraphLiveGateUnchecked(fixture, (nextPhase) => {
      phase = nextPhase;
    });
  } catch (error) {
    failure =
      error instanceof GraphLiveGateError
        ? error
        : new GraphLiveGateError(phase);
  }

  try {
    await fixture.mailbox.cleanup();
  } catch {
    failure ??= new GraphLiveGateError("cleanup-failed");
  }

  if (failure !== undefined) throw failure;
}

async function runGraphLiveGateUnchecked(
  fixture: GraphLiveFixture,
  setPhase: (phase: GraphLiveGateErrorCode) => void,
): Promise<void> {
  const clock = new LiveClock();
  const hasher = new StableHasher();
  const config = liveConfig(fixture.config);
  const networkFetch = createMicrosoftGraphFetch({
    cloud: config.cloud,
    timeoutMs: LIVE_TIMEOUT_MS,
  });
  const connector = connectorFor(
    config,
    fixture.accessTokens,
    networkFetch,
    clock,
    hasher,
  );

  setPhase("initial-sync-failed");
  const initial = await pollRound(connector, null);
  if (upsertIds(initial.events).size === 0) {
    throw new GraphLiveGateError("initial-sync-invariant-failed");
  }

  setPhase("restart-invariant-failed");
  const restarted = await pollRound(
    connectorFor(config, fixture.accessTokens, networkFetch, clock, hasher),
    initial.cursor,
  );
  if (restarted.events.length !== 0) {
    throw new GraphLiveGateError("restart-invariant-failed");
  }
  let committedCursor = restarted.cursor;

  setPhase("refresh-invariant-failed");
  const refreshCalls: boolean[] = [];
  let injectExpiredResponse = true;
  const refreshFetch: GraphFetch = async (url, request) => {
    if (injectExpiredResponse) {
      injectExpiredResponse = false;
      return textResponse(401, "");
    }
    return networkFetch(url, request);
  };
  const refreshProvider: GraphAccessTokenProvider = {
    async getAccessToken(request): Promise<string> {
      refreshCalls.push(request.forceRefresh);
      return fixture.accessTokens.getAccessToken(request);
    },
  };
  const refreshed = await pollRound(
    connectorFor(config, refreshProvider, refreshFetch, clock, hasher),
    committedCursor,
  );
  if (
    refreshCalls.length < 2 ||
    refreshCalls[0] !== false ||
    !refreshCalls.includes(true)
  ) {
    throw new GraphLiveGateError("refresh-invariant-failed");
  }
  committedCursor = refreshed.cursor;

  setPhase("throttle-invariant-failed");
  await expectConnectorCode(
    connectorFor(
      { ...config, maxThrottleRetries: 1 },
      fixture.accessTokens,
      async () => textResponse(429, "", { "Retry-After": "1" }),
      new NoSleepClock(),
      hasher,
    ),
    committedCursor,
    "throttled",
    "throttle-invariant-failed",
  );

  setPhase("malformed-response-invariant-failed");
  await expectConnectorCode(
    connectorFor(
      config,
      fixture.accessTokens,
      async () => textResponse(200, '{"value":[]}'),
      clock,
      hasher,
    ),
    committedCursor,
    "response-invalid",
    "malformed-response-invariant-failed",
  );

  setPhase("mutation-failed");
  await fixture.mailbox.deliver();
  setPhase("new-message-invariant-failed");
  const delivered = await pollUntil(
    config,
    fixture.accessTokens,
    networkFetch,
    clock,
    hasher,
    committedCursor,
    (events) => upsertIds(events).size > 0,
    "new-message-invariant-failed",
  );
  const deliveredIds = upsertIds(delivered.events);
  committedCursor = delivered.cursor;

  setPhase("mutation-failed");
  await fixture.mailbox.moveOut();
  setPhase("move-invariant-failed");
  const moved = await pollUntil(
    config,
    fixture.accessTokens,
    networkFetch,
    clock,
    hasher,
    committedCursor,
    (events) => intersects(deleteIds(events), deliveredIds),
    "move-invariant-failed",
  );
  committedCursor = moved.cursor;

  if (fixture.mailbox.deleteInPlace !== undefined) {
    setPhase("mutation-failed");
    await fixture.mailbox.deliver();
    setPhase("new-message-invariant-failed");
    const beforeDelete = await pollUntil(
      config,
      fixture.accessTokens,
      networkFetch,
      clock,
      hasher,
      committedCursor,
      (events) => upsertIds(events).size > 0,
      "new-message-invariant-failed",
    );
    const deleteTargets = upsertIds(beforeDelete.events);
    committedCursor = beforeDelete.cursor;

    setPhase("mutation-failed");
    await fixture.mailbox.deleteInPlace();
    setPhase("deletion-invariant-failed");
    const deleted = await pollUntil(
      config,
      fixture.accessTokens,
      networkFetch,
      clock,
      hasher,
      committedCursor,
      (events) => intersects(deleteIds(events), deleteTargets),
      "deletion-invariant-failed",
    );
    committedCursor = deleted.cursor;
  }

  setPhase("mutation-failed");
  await fixture.mailbox.deliverOversized();
  setPhase("oversized-content-invariant-failed");
  await expectEventuallyConnectorCode(
    { ...config, maxBodyChars: 64 },
    fixture.accessTokens,
    networkFetch,
    clock,
    hasher,
    committedCursor,
    "response-too-large",
    "oversized-content-invariant-failed",
  );
}

interface PollRound {
  readonly cursor: ConnectorCursor;
  readonly events: readonly SourceEvent[];
}

async function pollRound(
  connector: MicrosoftGraphMailConnector,
  cursor: ConnectorCursor | null,
): Promise<PollRound> {
  const pages: SourcePage[] = [];
  for await (const page of connector.poll(cursor, POLL_CONTEXT)) {
    pages.push(page);
  }
  const last = pages.at(-1);
  if (last === undefined)
    throw new GraphLiveGateError("restart-invariant-failed");
  return {
    cursor: last.checkpoint.cursor,
    events: pages.flatMap((page) => page.events),
  };
}

async function pollUntil(
  config: MicrosoftGraphConnectorConfig,
  accessTokens: GraphAccessTokenProvider,
  fetch: GraphFetch,
  clock: Clock,
  hasher: Hasher,
  initialCursor: ConnectorCursor,
  predicate: (events: readonly SourceEvent[]) => boolean,
  failureCode: GraphLiveGateErrorCode,
): Promise<PollRound> {
  let cursor = initialCursor;
  for (let attempt = 0; attempt < LIVE_POLL_ATTEMPTS; attempt += 1) {
    const round = await pollRound(
      connectorFor(config, accessTokens, fetch, clock, hasher),
      cursor,
    );
    if (predicate(round.events)) return round;
    cursor = round.cursor;
    await clock.sleep(LIVE_POLL_DELAY_MS);
  }
  throw new GraphLiveGateError(failureCode);
}

async function expectEventuallyConnectorCode(
  config: MicrosoftGraphConnectorConfig,
  accessTokens: GraphAccessTokenProvider,
  fetch: GraphFetch,
  clock: Clock,
  hasher: Hasher,
  initialCursor: ConnectorCursor,
  expectedCode: string,
  failureCode: GraphLiveGateErrorCode,
): Promise<void> {
  let cursor = initialCursor;
  for (let attempt = 0; attempt < LIVE_POLL_ATTEMPTS; attempt += 1) {
    try {
      const round = await pollRound(
        connectorFor(config, accessTokens, fetch, clock, hasher),
        cursor,
      );
      cursor = round.cursor;
    } catch (error) {
      if (safeCode(error) === expectedCode) return;
      throw new GraphLiveGateError(failureCode);
    }
    await clock.sleep(LIVE_POLL_DELAY_MS);
  }
  throw new GraphLiveGateError(failureCode);
}

async function expectConnectorCode(
  connector: MicrosoftGraphMailConnector,
  cursor: ConnectorCursor,
  expectedCode: string,
  failureCode: GraphLiveGateErrorCode,
): Promise<void> {
  try {
    await pollRound(connector, cursor);
  } catch (error) {
    if (safeCode(error) === expectedCode) return;
    throw new GraphLiveGateError(failureCode);
  }
  throw new GraphLiveGateError(failureCode);
}

function connectorFor(
  config: MicrosoftGraphConnectorConfig,
  accessTokens: GraphAccessTokenProvider,
  fetch: GraphFetch,
  clock: Clock,
  hasher: Hasher,
): MicrosoftGraphMailConnector {
  return new MicrosoftGraphMailConnector({
    config,
    accessTokens,
    fetch,
    clock,
    hasher,
  });
}

function liveConfig(
  fixtureConfig: GraphLiveFixture["config"],
): MicrosoftGraphConnectorConfig {
  return {
    ...fixtureConfig,
    connectorInstanceId: LIVE_CONNECTOR_ID,
    source: LIVE_SOURCE,
    pageSize: fixtureConfig.pageSize ?? 25,
    maxPagesPerPoll: fixtureConfig.maxPagesPerPoll ?? 100,
    maxItemsPerPage: fixtureConfig.maxItemsPerPage ?? 100,
    maxBodyChars: fixtureConfig.maxBodyChars ?? 65_536,
    maxResponseBytes: fixtureConfig.maxResponseBytes ?? 2_000_000,
    maxResponseChars: fixtureConfig.maxResponseChars ?? 2_000_000,
    maxThrottleRetries: fixtureConfig.maxThrottleRetries ?? 2,
    maxRetryAfterMs: fixtureConfig.maxRetryAfterMs ?? 5_000,
  };
}

function textResponse(
  status: number,
  text: string,
  headers: Readonly<Record<string, string>> = {},
): GraphFetchResponse {
  const bytes = new TextEncoder().encode(text);
  return {
    status,
    headers: {
      get(name): string | null {
        const match = Object.entries(headers).find(
          ([key]) => key.toLowerCase() === name.toLowerCase(),
        );
        return match?.[1] ?? null;
      },
    },
    body: {
      async *[Symbol.asyncIterator]() {
        if (bytes.byteLength > 0) yield bytes;
      },
    },
  };
}

class LiveClock implements Clock {
  now(): Date {
    return new Date();
  }

  async sleep(milliseconds: number): Promise<void> {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, milliseconds);
    });
  }
}

class NoSleepClock implements Clock {
  now(): Date {
    return new Date();
  }

  async sleep(_milliseconds: number): Promise<void> {}
}

class StableHasher implements Hasher {
  create(_algorithm: "sha-256"): IncrementalHasher {
    let value = "";
    return {
      update(chunk): void {
        value += Array.from(chunk).join(",");
      },
      async digest(): Promise<string> {
        return hashText(value);
      },
    };
  }

  async digestJson(value: JsonValue, _algorithm: "sha-256"): Promise<string> {
    return hashText(canonical(value));
  }
}

function upsertIds(events: readonly SourceEvent[]): Set<string> {
  return new Set(
    events.flatMap((event) =>
      event.type === "upsert" ? [event.document.external_id] : [],
    ),
  );
}

function deleteIds(events: readonly SourceEvent[]): Set<string> {
  return new Set(
    events.flatMap((event) =>
      event.type === "delete" ? [event.external_id] : [],
    ),
  );
}

function intersects(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  for (const value of left) if (right.has(value)) return true;
  return false;
}

function safeCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error["code"] === "string"
    ? error["code"]
    : undefined;
}

function isLiveFixture(value: unknown): value is GraphLiveFixture {
  return (
    isRecord(value) &&
    isRecord(value["config"]) &&
    isRecord(value["accessTokens"]) &&
    typeof value["accessTokens"]["getAccessToken"] === "function" &&
    isRecord(value["mailbox"]) &&
    typeof value["mailbox"]["prepare"] === "function" &&
    typeof value["mailbox"]["deliver"] === "function" &&
    typeof value["mailbox"]["moveOut"] === "function" &&
    typeof value["mailbox"]["deliverOversized"] === "function" &&
    (value["mailbox"]["deleteInPlace"] === undefined ||
      typeof value["mailbox"]["deleteInPlace"] === "function") &&
    typeof value["mailbox"]["cleanup"] === "function"
  );
}

function boundedString(
  value: unknown,
  minimum: number,
  maximum: number,
): value is string {
  return (
    typeof value === "string" &&
    value.length >= minimum &&
    value.length <= maximum
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Readonly<Record<string, JsonValue>>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key] ?? null)}`)
    .join(",")}}`;
}

function hashText(value: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `sha256:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

async function loadLiveFixture(
  moduleSpecifier: string,
): Promise<GraphLiveFixture> {
  let loaded: unknown;
  try {
    loaded = await import(moduleSpecifier);
  } catch {
    throw new GraphLiveGateError("fixture-invalid");
  }
  if (!isRecord(loaded) || !isLiveFixture(loaded["fixture"])) {
    throw new GraphLiveGateError("fixture-invalid");
  }
  return loaded["fixture"];
}

describe("Microsoft Graph opt-in live gate", () => {
  it("requires every destructive live opt-in", () => {
    const complete = {
      [LIVE_ENV.enabled]: "1",
      [LIVE_ENV.disposableAcknowledged]: "1",
      [LIVE_ENV.fixtureModule]: "fixture-module",
    };
    expect(graphLiveGateEnabled({})).toBe(false);
    expect(
      graphLiveGateEnabled({
        ...complete,
        [LIVE_ENV.disposableAcknowledged]: undefined,
      }),
    ).toBe(false);
    expect(
      graphLiveGateEnabled({
        ...complete,
        [LIVE_ENV.fixtureModule]: undefined,
      }),
    ).toBe(false);
    expect(graphLiveGateEnabled(complete)).toBe(true);
  });

  it("sanitizes injected provider failures and still cleans up", async () => {
    const canary = generatedCanary(137);
    let cleanupCalls = 0;
    const fixture: GraphLiveFixture = {
      config: {
        cloud: "global",
        mailbox: { kind: "user", userId: "opaque-principal" },
        folderId: "opaque-folder",
      },
      accessTokens: {
        async getAccessToken(): Promise<string> {
          throw new Error(canary);
        },
      },
      mailbox: {
        async prepare(): Promise<void> {},
        async deliver(): Promise<void> {},
        async moveOut(): Promise<void> {},
        async deliverOversized(): Promise<void> {},
        async cleanup(): Promise<void> {
          cleanupCalls += 1;
        },
      },
    };

    let failure: unknown;
    try {
      await runGraphLiveGate(fixture);
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(GraphLiveGateError);
    expect(failure).toMatchObject({ code: "initial-sync-failed" });
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(JSON.stringify(failure)).not.toContain("opaque-principal");
    expect(JSON.stringify(failure)).not.toContain("opaque-folder");
    expect(String((failure as Error).stack)).toBe(
      "GraphLiveGateError: Graph live gate initial synchronization failed",
    );
    expect(cleanupCalls).toBe(1);
  });

  it.runIf(graphLiveGateEnabled(PROCESS_ENVIRONMENT))(
    "passes the disposable mailbox acceptance sequence",
    async () => {
      const moduleSpecifier = PROCESS_ENVIRONMENT[LIVE_ENV.fixtureModule];
      if (!boundedString(moduleSpecifier, 1, 2_048)) {
        throw new GraphLiveGateError("fixture-invalid");
      }
      const fixture = await loadLiveFixture(moduleSpecifier);
      await runGraphLiveGate(fixture);
    },
    300_000,
  );
});

function generatedCanary(seed: number, length = 48): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  let state = seed >>> 0;
  let output = "";
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    output += alphabet[state % alphabet.length];
  }
  return output;
}

function readProcessEnvironment(): Readonly<
  Record<string, string | undefined>
> {
  const candidate = (globalThis as Readonly<Record<string, unknown>>)[
    "process"
  ];
  if (!isRecord(candidate) || !isRecord(candidate["env"])) return {};
  const output: Record<string, string | undefined> = {};
  for (const key of Object.values(LIVE_ENV)) {
    const value = candidate["env"][key];
    if (typeof value === "string") output[key] = value;
  }
  return Object.freeze(output);
}
