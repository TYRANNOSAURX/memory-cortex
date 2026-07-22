import { describe, expect, it } from "vitest";

import type {
  ConnectorClock,
  ConnectorCursor,
  ConnectorHasher,
  ConnectorIncrementalHasher,
  ConnectorJsonValue,
  SourceEvent,
  SourcePage,
} from "@memory-cortex/connector-sdk";

import {
  createJmapFetch,
  JmapMailConnector,
  type JmapAccessTokenProvider,
  type JmapConnectorConfig,
  type JmapFetch,
  type JmapFetchResponse,
} from "../src/index.js";

const LIVE_ENV = Object.freeze({
  enabled: "MEMORY_CORTEX_JMAP_LIVE",
  disposableAcknowledged: "MEMORY_CORTEX_JMAP_LIVE_DISPOSABLE_ACK",
  fixtureModule: "MEMORY_CORTEX_JMAP_LIVE_FIXTURE",
});
const LIVE_CONNECTOR_ID = "jmap-live-acceptance";
const LIVE_SOURCE = "jmap-live-acceptance";
const LIVE_POLL_ATTEMPTS = 12;
const LIVE_POLL_DELAY_MS = 1_000;

export interface JmapLiveSandboxDriver {
  /** Reset the disposable account/mailbox and seed one small synthetic email. */
  prepare(): Promise<void>;
  /** Deliver one new small synthetic email into the tracked mailbox. */
  deliver(): Promise<void>;
  /** Move the most recently delivered email out of the tracked mailbox. */
  moveOut(): Promise<void>;
  /** Delete one currently tracked synthetic email, when supported. */
  deleteInPlace?(): Promise<void>;
  /** Idempotently remove every fixture-created email/mailbox artifact. */
  cleanup(): Promise<void>;
}

export interface JmapLiveFixture {
  readonly config: Omit<JmapConnectorConfig, "connectorInstanceId" | "source">;
  readonly accessTokens: JmapAccessTokenProvider;
  readonly sandbox: JmapLiveSandboxDriver;
}

type LiveGateErrorCode =
  | "cleanup-failed"
  | "delete-invariant-failed"
  | "fixture-invalid"
  | "initial-sync-failed"
  | "move-invariant-failed"
  | "mutation-failed"
  | "refresh-invariant-failed"
  | "restart-invariant-failed";

const LIVE_MESSAGES: Readonly<Record<LiveGateErrorCode, string>> =
  Object.freeze({
    "cleanup-failed": "JMAP live gate cleanup failed",
    "delete-invariant-failed": "JMAP live gate delete invariant failed",
    "fixture-invalid": "JMAP live gate fixture is invalid",
    "initial-sync-failed": "JMAP live gate initial synchronization failed",
    "move-invariant-failed": "JMAP live gate mailbox move invariant failed",
    "mutation-failed": "JMAP live gate mutation failed",
    "refresh-invariant-failed": "JMAP live gate refresh invariant failed",
    "restart-invariant-failed": "JMAP live gate restart invariant failed",
  });

class JmapLiveGateError extends Error {
  constructor(readonly code: LiveGateErrorCode) {
    super(LIVE_MESSAGES[code]);
    this.name = "JmapLiveGateError";
    this.stack = `${this.name}: ${this.message}`;
    Object.freeze(this);
  }
}

export function jmapLiveGateEnabled(
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    environment[LIVE_ENV.enabled] === "1" &&
    environment[LIVE_ENV.disposableAcknowledged] === "1" &&
    boundedString(environment[LIVE_ENV.fixtureModule], 1, 2_048)
  );
}

export async function runJmapLiveGate(fixture: JmapLiveFixture): Promise<void> {
  let phase: LiveGateErrorCode = "fixture-invalid";
  let failure: JmapLiveGateError | undefined;
  try {
    if (!isFixture(fixture)) throw new JmapLiveGateError("fixture-invalid");
    phase = "mutation-failed";
    await fixture.sandbox.prepare();
    await runGate(fixture, (next) => {
      phase = next;
    });
  } catch (error) {
    failure =
      error instanceof JmapLiveGateError ? error : new JmapLiveGateError(phase);
  }
  try {
    await fixture.sandbox.cleanup();
  } catch {
    failure ??= new JmapLiveGateError("cleanup-failed");
  }
  if (failure !== undefined) throw failure;
}

async function runGate(
  fixture: JmapLiveFixture,
  setPhase: (phase: LiveGateErrorCode) => void,
): Promise<void> {
  const config: JmapConnectorConfig = {
    ...fixture.config,
    connectorInstanceId: LIVE_CONNECTOR_ID,
    source: LIVE_SOURCE,
    maxPagesPerPoll: 100,
  };
  const network = createJmapFetch({
    sessionUrl: config.sessionUrl,
    ...(config.approvedOrigins === undefined
      ? {}
      : { approvedOrigins: config.approvedOrigins }),
    timeoutMs: 30_000,
  });
  const clock = new LiveClock();
  const hasher = new StableHasher();

  setPhase("initial-sync-failed");
  const initial = await pollRound(
    createConnector(config, fixture.accessTokens, network, clock, hasher),
    null,
  );
  if (!initial.events.some((event) => event.type === "upsert")) {
    throw new JmapLiveGateError("initial-sync-failed");
  }

  setPhase("restart-invariant-failed");
  const restart = await pollRound(
    createConnector(config, fixture.accessTokens, network, clock, hasher),
    initial.cursor,
  );
  if (restart.events.length !== 0) {
    throw new JmapLiveGateError("restart-invariant-failed");
  }
  let cursor = restart.cursor;

  setPhase("refresh-invariant-failed");
  const refreshes: boolean[] = [];
  let inject401 = true;
  const refreshFetch: JmapFetch = async (url, request) => {
    if (inject401) {
      inject401 = false;
      return emptyResponse(401);
    }
    return network(url, request);
  };
  const recordingTokens: JmapAccessTokenProvider = {
    async getAccessToken(request) {
      refreshes.push(request.forceRefresh);
      return fixture.accessTokens.getAccessToken(request);
    },
  };
  const refreshed = await pollRound(
    createConnector(config, recordingTokens, refreshFetch, clock, hasher),
    cursor,
  );
  if (
    inject401 ||
    refreshes[0] !== false ||
    refreshes[1] !== true ||
    refreshed.events.length !== 0
  ) {
    throw new JmapLiveGateError("refresh-invariant-failed");
  }
  cursor = refreshed.cursor;

  setPhase("mutation-failed");
  await fixture.sandbox.deliver();
  const delivered = await pollUntil(
    config,
    fixture.accessTokens,
    network,
    clock,
    hasher,
    cursor,
    (events) => events.some((event) => event.type === "upsert"),
    "mutation-failed",
  );
  cursor = delivered.cursor;

  setPhase("move-invariant-failed");
  await fixture.sandbox.moveOut();
  const moved = await pollUntil(
    config,
    fixture.accessTokens,
    network,
    clock,
    hasher,
    cursor,
    (events) => events.some((event) => event.type === "delete"),
    "move-invariant-failed",
  );
  cursor = moved.cursor;

  if (fixture.sandbox.deleteInPlace !== undefined) {
    setPhase("delete-invariant-failed");
    await fixture.sandbox.deleteInPlace();
    await pollUntil(
      config,
      fixture.accessTokens,
      network,
      clock,
      hasher,
      cursor,
      (events) => events.some((event) => event.type === "delete"),
      "delete-invariant-failed",
    );
  }
}

async function pollUntil(
  config: JmapConnectorConfig,
  accessTokens: JmapAccessTokenProvider,
  fetch: JmapFetch,
  clock: LiveClock,
  hasher: StableHasher,
  initialCursor: ConnectorCursor,
  predicate: (events: readonly SourceEvent[]) => boolean,
  failureCode: LiveGateErrorCode,
): Promise<{
  readonly cursor: ConnectorCursor;
  readonly events: SourceEvent[];
}> {
  let cursor = initialCursor;
  for (let attempt = 0; attempt < LIVE_POLL_ATTEMPTS; attempt += 1) {
    const result = await pollRound(
      createConnector(config, accessTokens, fetch, clock, hasher),
      cursor,
    );
    cursor = result.cursor;
    if (predicate(result.events)) return result;
    await clock.sleep(LIVE_POLL_DELAY_MS);
  }
  throw new JmapLiveGateError(failureCode);
}

function createConnector(
  config: JmapConnectorConfig,
  accessTokens: JmapAccessTokenProvider,
  fetch: JmapFetch,
  clock: ConnectorClock,
  hasher: ConnectorHasher,
): JmapMailConnector {
  return new JmapMailConnector({ config, accessTokens, fetch, clock, hasher });
}

async function pollRound(
  connector: JmapMailConnector,
  cursor: ConnectorCursor | null,
): Promise<{
  readonly cursor: ConnectorCursor;
  readonly events: SourceEvent[];
}> {
  const events: SourceEvent[] = [];
  let checkpoint: SourcePage["checkpoint"] | undefined;
  for await (const page of connector.poll(cursor, {
    cancellation: {
      cancelled: false,
      wait: () => new Promise<void>(() => undefined),
    },
  })) {
    events.push(...page.events);
    checkpoint = page.checkpoint;
  }
  if (checkpoint === undefined)
    throw new JmapLiveGateError("initial-sync-failed");
  return { cursor: checkpoint.cursor, events };
}

class LiveClock implements ConnectorClock {
  now(): Date {
    return new Date();
  }

  async sleep(milliseconds: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
  }
}

class StableHasher implements ConnectorHasher {
  create(): ConnectorIncrementalHasher {
    const chunks: Uint8Array[] = [];
    return {
      update(chunk) {
        chunks.push(chunk.slice());
      },
      async digest() {
        const bytes = concatenate(chunks);
        return bytesToHex(
          await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes)),
        );
      },
    };
  }

  async digestJson(value: ConnectorJsonValue): Promise<string> {
    const bytes = new TextEncoder().encode(canonical(value));
    return bytesToHex(await crypto.subtle.digest("SHA-256", bytes));
  }
}

function emptyResponse(status: number): JmapFetchResponse {
  return {
    status,
    headers: { get: () => null },
    body: Object.freeze({
      async *[Symbol.asyncIterator]() {
        // Empty fixed synthetic HTTP response.
      },
    }),
    cancelBody() {
      // Nothing is held by this fixed response.
    },
  };
}

function isFixture(value: unknown): value is JmapLiveFixture {
  if (!isRecord(value) || !isRecord(value["config"])) return false;
  const accessTokens = value["accessTokens"];
  const sandbox = value["sandbox"];
  return (
    isRecord(accessTokens) &&
    typeof accessTokens["getAccessToken"] === "function" &&
    isRecord(sandbox) &&
    typeof sandbox["prepare"] === "function" &&
    typeof sandbox["deliver"] === "function" &&
    typeof sandbox["moveOut"] === "function" &&
    typeof sandbox["cleanup"] === "function"
  );
}

function concatenate(chunks: readonly Uint8Array[]): Uint8Array {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy.buffer;
}

function bytesToHex(value: ArrayBuffer): string {
  return [...new Uint8Array(value)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function canonical(value: ConnectorJsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(",")}}`;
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

const environment = process.env;
const enabled = jmapLiveGateEnabled(environment);

describe("JMAP disposable live sandbox", () => {
  (enabled ? it : it.skip)(
    "passes the opt-in live acceptance gate",
    async () => {
      const moduleUrl = environment[LIVE_ENV.fixtureModule];
      expect(moduleUrl).toMatch(/^file:\/\//u);
      const imported = (await import(moduleUrl ?? "")) as {
        readonly fixture?: unknown;
      };
      await runJmapLiveGate(imported.fixture as JmapLiveFixture);
    },
  );
});
