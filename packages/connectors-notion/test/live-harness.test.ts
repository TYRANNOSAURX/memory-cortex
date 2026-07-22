import { describe, expect, it } from "vitest";

import type {
  ConnectorClock,
  ConnectorCursor,
  ConnectorHasher,
  ConnectorIncrementalHasher,
  ConnectorJsonValue,
  ConnectorPollContext,
  SourceEvent,
  SourcePage,
} from "@memory-cortex/connector-sdk";

import {
  createNotionFetch,
  NotionConnector,
  type NotionAccessTokenProvider,
  type NotionConnectorConfig,
  type NotionFetch,
  type NotionFetchResponse,
} from "../src/index.js";
import { SyntheticNotionProvider, baseConfig } from "./fixtures.js";

const environment =
  (
    globalThis as {
      readonly process?: {
        readonly env?: Readonly<Record<string, string | undefined>>;
      };
    }
  ).process?.env ?? {};
const LIVE_MODULE = environment["MEMORY_CORTEX_NOTION_LIVE_FIXTURE"];
const LIVE_CONFIRMATION = environment["MEMORY_CORTEX_NOTION_LIVE"];
const LIVE_DISPOSABLE_ACKNOWLEDGEMENT =
  environment["MEMORY_CORTEX_NOTION_LIVE_DISPOSABLE_ACK"];
const LIVE_INSTANCE_ID = "notion-live-disposable";
const LIVE_SOURCE = "notion-live-disposable";
const LIVE_ATTEMPTS = 12;
const LIVE_DELAY_MS = 1_000;
const POLL_CONTEXT: ConnectorPollContext = Object.freeze({
  cancellation: Object.freeze({
    cancelled: false,
    wait: () => new Promise<void>(() => undefined),
  }),
});

export interface NotionDisposableWorkspaceDriver {
  /** Creates only isolated synthetic pages, blocks, a database, and two rows. */
  prepare(): Promise<void>;
  waitForPropagation(): Promise<void>;
  editTrackedPage(): Promise<void>;
  addDataSourceRow(): Promise<void>;
  /** Returns the connector external ID of the page moved to trash. */
  trashTrackedPage(): Promise<string>;
  restoreTrackedPage(): Promise<void>;
  /** Revokes the connector from one configured root; no API endpoint does this. */
  revokeConfiguredRootAccess(): Promise<void>;
  restoreConfiguredRootAccess(): Promise<void>;
  /** Must also restore access before removing all fixture-created content. */
  cleanup(): Promise<void>;
}

export interface NotionLiveFixture {
  readonly config: Omit<
    NotionConnectorConfig,
    "connectorInstanceId" | "source"
  >;
  readonly accessTokens: NotionAccessTokenProvider;
  readonly workspace: NotionDisposableWorkspaceDriver;
}

type NotionLiveGateCode =
  | "cleanup-failed"
  | "deletion-failed"
  | "fixture-invalid"
  | "incremental-failed"
  | "initial-failed"
  | "pagination-failed"
  | "permission-failed"
  | "refresh-failed"
  | "restore-failed"
  | "restart-failed"
  | "row-failed"
  | "synthetic-boundary-failed"
  | "workspace-mutation-failed";

const LIVE_MESSAGES: Readonly<Record<NotionLiveGateCode, string>> =
  Object.freeze({
    "cleanup-failed": "Notion live gate cleanup failed",
    "deletion-failed": "Notion live gate deletion invariant failed",
    "fixture-invalid": "Notion live gate fixture is invalid",
    "incremental-failed": "Notion live gate incremental invariant failed",
    "initial-failed": "Notion live gate initial invariant failed",
    "pagination-failed": "Notion live gate pagination invariant failed",
    "permission-failed": "Notion live gate permission invariant failed",
    "refresh-failed": "Notion live gate refresh invariant failed",
    "restore-failed": "Notion live gate restore invariant failed",
    "restart-failed": "Notion live gate restart invariant failed",
    "row-failed": "Notion live gate data-source row invariant failed",
    "synthetic-boundary-failed": "Notion live gate boundary invariant failed",
    "workspace-mutation-failed": "Notion live gate workspace mutation failed",
  });

export class NotionLiveGateError extends Error {
  constructor(readonly code: NotionLiveGateCode) {
    super(LIVE_MESSAGES[code]);
    this.name = "NotionLiveGateError";
    this.stack = `${this.name}: ${this.message}`;
    Object.freeze(this);
  }
}

export function notionLiveEnabled(
  values: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    values["MEMORY_CORTEX_NOTION_LIVE"] === "1" &&
    values["MEMORY_CORTEX_NOTION_LIVE_DISPOSABLE_ACK"] === "1" &&
    boundedString(values["MEMORY_CORTEX_NOTION_LIVE_FIXTURE"], 1, 2_048)
  );
}

export async function runNotionLiveGate(
  fixture: NotionLiveFixture,
): Promise<void> {
  let phase: NotionLiveGateCode = "fixture-invalid";
  let failure: NotionLiveGateError | undefined;
  try {
    validateFixture(fixture);
    phase = "workspace-mutation-failed";
    await fixture.workspace.prepare();
    await fixture.workspace.waitForPropagation();
    await runLiveUnchecked(fixture, (value) => {
      phase = value;
    });
  } catch (error) {
    failure =
      error instanceof NotionLiveGateError
        ? error
        : new NotionLiveGateError(phase);
  }
  try {
    await fixture.workspace.cleanup();
  } catch {
    failure ??= new NotionLiveGateError("cleanup-failed");
  }
  if (failure !== undefined) throw failure;
}

async function runLiveUnchecked(
  fixture: NotionLiveFixture,
  setPhase: (value: NotionLiveGateCode) => void,
): Promise<void> {
  const clock = new LiveClock();
  const hasher = new LiveHasher();
  const config = liveConfig(fixture.config);
  const network = createNotionFetch({ timeoutMs: 30_000 });
  const counts = new Map<string, number>();
  const counted: NotionFetch = async (url, request) => {
    const key = `${request.method}:${new URL(url).pathname}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return network(url, request);
  };

  setPhase("initial-failed");
  const initial = await pollRound(
    liveConnector(config, fixture.accessTokens, counted, clock, hasher),
    null,
  );
  const initialIds = upsertIds(initial.events);
  if (
    !hasExternalKind(initialIds, "notion:page:") ||
    !hasExternalKind(initialIds, "notion:database:") ||
    !hasExternalKind(initialIds, "notion:data-source:")
  ) {
    throw new NotionLiveGateError("initial-failed");
  }

  setPhase("pagination-failed");
  if (
    ![...counts.entries()].some(
      ([key, count]) => key.startsWith("GET:/v1/blocks/") && count > 1,
    ) ||
    ![...counts.entries()].some(
      ([key, count]) =>
        key.endsWith("/query") &&
        key.startsWith("POST:/v1/data_sources/") &&
        count > 1,
    )
  ) {
    throw new NotionLiveGateError("pagination-failed");
  }

  setPhase("restart-failed");
  const restarted = await pollRound(
    liveConnector(config, fixture.accessTokens, network, clock, hasher),
    initial.cursor,
  );
  if (restarted.events.length !== 0) {
    throw new NotionLiveGateError("restart-failed");
  }
  let cursor = restarted.cursor;

  setPhase("refresh-failed");
  const refreshCalls: boolean[] = [];
  let inject401 = true;
  const refreshFetch: NotionFetch = async (url, request) => {
    if (inject401) {
      inject401 = false;
      return emptyResponse(401);
    }
    return network(url, request);
  };
  const refreshTokens: NotionAccessTokenProvider = {
    async getAccessToken(request): Promise<string> {
      refreshCalls.push(request.forceRefresh);
      return fixture.accessTokens.getAccessToken(request);
    },
  };
  const refreshed = await pollRound(
    liveConnector(config, refreshTokens, refreshFetch, clock, hasher),
    cursor,
  );
  if (
    refreshCalls.length < 2 ||
    refreshCalls[0] !== false ||
    !refreshCalls.includes(true)
  ) {
    throw new NotionLiveGateError("refresh-failed");
  }
  cursor = refreshed.cursor;

  setPhase("workspace-mutation-failed");
  await fixture.workspace.editTrackedPage();
  await fixture.workspace.waitForPropagation();
  setPhase("incremental-failed");
  const edited = await pollUntil(
    config,
    fixture.accessTokens,
    network,
    clock,
    hasher,
    cursor,
    (events) => events.some(({ type }) => type === "upsert"),
    "incremental-failed",
  );
  cursor = edited.cursor;

  setPhase("workspace-mutation-failed");
  await fixture.workspace.addDataSourceRow();
  await fixture.workspace.waitForPropagation();
  setPhase("row-failed");
  const added = await pollUntil(
    config,
    fixture.accessTokens,
    network,
    clock,
    hasher,
    cursor,
    (events) => [...upsertIds(events)].some((id) => !initialIds.has(id)),
    "row-failed",
  );
  cursor = added.cursor;

  setPhase("workspace-mutation-failed");
  const trashedId = await fixture.workspace.trashTrackedPage();
  await fixture.workspace.waitForPropagation();
  setPhase("deletion-failed");
  const deleted = await pollUntil(
    config,
    fixture.accessTokens,
    network,
    clock,
    hasher,
    cursor,
    (events) =>
      events.some(
        (event) => event.type === "delete" && event.external_id === trashedId,
      ),
    "deletion-failed",
  );
  cursor = deleted.cursor;

  setPhase("workspace-mutation-failed");
  await fixture.workspace.restoreTrackedPage();
  await fixture.workspace.waitForPropagation();
  setPhase("restore-failed");
  const restored = await pollUntil(
    config,
    fixture.accessTokens,
    network,
    clock,
    hasher,
    cursor,
    (events) =>
      events.some(
        (event) =>
          event.type === "upsert" && event.document.external_id === trashedId,
      ),
    "restore-failed",
  );
  cursor = restored.cursor;

  setPhase("workspace-mutation-failed");
  await fixture.workspace.revokeConfiguredRootAccess();
  await fixture.workspace.waitForPropagation();
  setPhase("permission-failed");
  await expectLiveCode(
    liveConnector(config, fixture.accessTokens, network, clock, hasher),
    cursor,
    "permission-denied",
    "permission-failed",
  );
  setPhase("workspace-mutation-failed");
  await fixture.workspace.restoreConfiguredRootAccess();
  await fixture.workspace.waitForPropagation();
  const permissionRecovered = await pollRound(
    liveConnector(config, fixture.accessTokens, network, clock, hasher),
    cursor,
  );
  cursor = permissionRecovered.cursor;

  setPhase("synthetic-boundary-failed");
  await expectLiveCode(
    liveConnector(
      { ...config, maxThrottleRetries: 0 },
      fixture.accessTokens,
      async () => emptyResponse(429, { "Retry-After": "1" }),
      new NoSleepClock(),
      hasher,
    ),
    cursor,
    "throttled",
    "synthetic-boundary-failed",
  );
  const reauthConnector = liveConnector(
    config,
    fixture.accessTokens,
    async () => emptyResponse(401),
    clock,
    hasher,
  );
  const reauth = await reauthConnector.authenticate(POLL_CONTEXT);
  if (reauth.status !== "reauth-required") {
    throw new NotionLiveGateError("synthetic-boundary-failed");
  }
  await expectLiveCode(
    reauthConnector,
    cursor,
    "authentication-failed",
    "synthetic-boundary-failed",
  );
  await expectLiveCode(
    liveConnector(
      config,
      fixture.accessTokens,
      async () => emptyResponse(200, {}, "not-json"),
      clock,
      hasher,
    ),
    cursor,
    "response-invalid",
    "synthetic-boundary-failed",
  );

  const cancellation = mutableCancellation();
  let aborted = false;
  let startRequest!: () => void;
  const requestStarted = new Promise<void>((resolve) => {
    startRequest = resolve;
  });
  const pendingFetch: NotionFetch = (_url, request) =>
    new Promise((_resolve, reject) => {
      startRequest();
      request.signal?.addEventListener(
        "abort",
        () => {
          aborted = true;
          reject(new Error("synthetic abort"));
        },
        { once: true },
      );
    });
  const iterable = liveConnector(
    config,
    fixture.accessTokens,
    pendingFetch,
    clock,
    hasher,
  ).poll(cursor, { cancellation: cancellation.signal });
  const pending = iterable[Symbol.asyncIterator]().next();
  await requestStarted;
  cancellation.cancel();
  try {
    await pending;
  } catch (error) {
    if (safeCode(error) === "cancelled" && aborted) return;
  }
  throw new NotionLiveGateError("synthetic-boundary-failed");
}

describe("Notion opt-in live harness", () => {
  it("requires explicit live, disposable, and fixture-module opt-ins", () => {
    expect(notionLiveEnabled({})).toBe(false);
    expect(
      notionLiveEnabled({
        MEMORY_CORTEX_NOTION_LIVE: "1",
        MEMORY_CORTEX_NOTION_LIVE_DISPOSABLE_ACK: "1",
      }),
    ).toBe(false);
    expect(
      notionLiveEnabled({
        MEMORY_CORTEX_NOTION_LIVE: "1",
        MEMORY_CORTEX_NOTION_LIVE_DISPOSABLE_ACK: "1",
        MEMORY_CORTEX_NOTION_LIVE_FIXTURE: "fixture-module",
      }),
    ).toBe(true);
  });

  it("uses fixed live diagnostics that cannot retain driver text", async () => {
    const canary = "SYNTHETIC_NOTION_DRIVER_CANARY_98b182dd";
    const provider = new SyntheticNotionProvider();
    const fixture: NotionLiveFixture = {
      config: omitLiveIdentity(baseConfig()),
      accessTokens: { getAccessToken: async () => "synthetic-live-token" },
      workspace: {
        async prepare() {
          throw new Error(canary);
        },
        async waitForPropagation() {},
        async editTrackedPage() {},
        async addDataSourceRow() {},
        async trashTrackedPage() {
          return "notion:page:synthetic";
        },
        async restoreTrackedPage() {},
        async revokeConfiguredRootAccess() {},
        async restoreConfiguredRootAccess() {},
        async cleanup() {
          void provider;
        },
      },
    };
    let failure: unknown;
    try {
      await runNotionLiveGate(fixture);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      message: "Notion live gate workspace mutation failed",
    });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });
});

it.runIf(
  notionLiveEnabled({
    MEMORY_CORTEX_NOTION_LIVE: LIVE_CONFIRMATION,
    MEMORY_CORTEX_NOTION_LIVE_DISPOSABLE_ACK: LIVE_DISPOSABLE_ACKNOWLEDGEMENT,
    MEMORY_CORTEX_NOTION_LIVE_FIXTURE: LIVE_MODULE,
  }),
)(
  "passes the disposable Notion workspace acceptance gate",
  async () => {
    if (LIVE_MODULE === undefined) return;
    let fixture: NotionLiveFixture;
    try {
      const loaded: unknown = await import(LIVE_MODULE);
      if (!isRecord(loaded)) throw new Error("invalid fixture");
      fixture = loaded["fixture"] as NotionLiveFixture;
    } catch {
      throw new NotionLiveGateError("fixture-invalid");
    }
    await runNotionLiveGate(fixture);
  },
  300_000,
);

interface PollRound {
  readonly cursor: ConnectorCursor;
  readonly events: readonly SourceEvent[];
}

async function pollRound(
  connector: NotionConnector,
  cursor: ConnectorCursor | null,
): Promise<PollRound> {
  const pages: SourcePage[] = [];
  for await (const page of connector.poll(cursor, POLL_CONTEXT))
    pages.push(page);
  const last = pages.at(-1);
  if (last === undefined) throw new NotionLiveGateError("restart-failed");
  return {
    cursor: last.checkpoint.cursor,
    events: pages.flatMap(({ events }) => events),
  };
}

async function pollUntil(
  config: NotionConnectorConfig,
  accessTokens: NotionAccessTokenProvider,
  fetch: NotionFetch,
  clock: ConnectorClock,
  hasher: ConnectorHasher,
  initialCursor: ConnectorCursor,
  predicate: (events: readonly SourceEvent[]) => boolean,
  failureCode: NotionLiveGateCode,
): Promise<PollRound> {
  let cursor = initialCursor;
  for (let attempt = 0; attempt < LIVE_ATTEMPTS; attempt += 1) {
    const round = await pollRound(
      liveConnector(config, accessTokens, fetch, clock, hasher),
      cursor,
    );
    if (predicate(round.events)) return round;
    cursor = round.cursor;
    await clock.sleep(LIVE_DELAY_MS);
  }
  throw new NotionLiveGateError(failureCode);
}

async function expectLiveCode(
  connector: NotionConnector,
  cursor: ConnectorCursor,
  expected: string,
  failureCode: NotionLiveGateCode,
): Promise<void> {
  try {
    await pollRound(connector, cursor);
  } catch (error) {
    if (safeCode(error) === expected) return;
  }
  throw new NotionLiveGateError(failureCode);
}

function liveConnector(
  config: NotionConnectorConfig,
  accessTokens: NotionAccessTokenProvider,
  fetch: NotionFetch,
  clock: ConnectorClock,
  hasher: ConnectorHasher,
): NotionConnector {
  return new NotionConnector({ config, accessTokens, fetch, clock, hasher });
}

function liveConfig(input: NotionLiveFixture["config"]): NotionConnectorConfig {
  return {
    ...input,
    connectorInstanceId: LIVE_INSTANCE_ID,
    source: LIVE_SOURCE,
    pageSize: 1,
    maxPagesPerList: input.maxPagesPerList ?? 100,
    maxRequestsPerPoll: input.maxRequestsPerPoll ?? 2_000,
    maxResourcesPerPoll: input.maxResourcesPerPoll ?? 2_000,
    maxBlocksPerPage: input.maxBlocksPerPage ?? 10_000,
    maxBlockDepth: input.maxBlockDepth ?? 32,
    maxBodyChars: input.maxBodyChars ?? 2_000_000,
    maxResponseBytes: input.maxResponseBytes ?? 4_000_000,
    maxResponseChars: input.maxResponseChars ?? 4_000_000,
    maxScanCharacters: input.maxScanCharacters ?? 16_000_000,
    maxEventsPerPage: input.maxEventsPerPage ?? 50,
    maxThrottleRetries: input.maxThrottleRetries ?? 2,
    maxTransientRetries: input.maxTransientRetries ?? 2,
    maxRetryAfterMs: input.maxRetryAfterMs ?? 5_000,
    deleteCircuitBreakerThreshold: input.deleteCircuitBreakerThreshold ?? 20,
  };
}

function validateFixture(fixture: NotionLiveFixture): void {
  if (
    !isRecord(fixture) ||
    !isRecord(fixture.config) ||
    !Array.isArray(fixture.config.roots) ||
    fixture.config.roots.length === 0 ||
    typeof fixture.accessTokens?.getAccessToken !== "function" ||
    typeof fixture.workspace?.prepare !== "function" ||
    typeof fixture.workspace?.waitForPropagation !== "function" ||
    typeof fixture.workspace?.editTrackedPage !== "function" ||
    typeof fixture.workspace?.addDataSourceRow !== "function" ||
    typeof fixture.workspace?.trashTrackedPage !== "function" ||
    typeof fixture.workspace?.restoreTrackedPage !== "function" ||
    typeof fixture.workspace?.revokeConfiguredRootAccess !== "function" ||
    typeof fixture.workspace?.restoreConfiguredRootAccess !== "function" ||
    typeof fixture.workspace?.cleanup !== "function"
  ) {
    throw new NotionLiveGateError("fixture-invalid");
  }
}

function upsertIds(events: readonly SourceEvent[]): Set<string> {
  return new Set(
    events.flatMap((event) =>
      event.type === "upsert" ? [event.document.external_id] : [],
    ),
  );
}

function hasExternalKind(ids: ReadonlySet<string>, prefix: string): boolean {
  return [...ids].some((id) => id.startsWith(prefix));
}

function safeCode(value: unknown): string | undefined {
  return isRecord(value) && typeof value["code"] === "string"
    ? value["code"]
    : undefined;
}

function mutableCancellation(): {
  readonly signal: {
    readonly cancelled: boolean;
    wait(): Promise<void>;
  };
  cancel(): void;
} {
  let cancelled = false;
  let resolve!: () => void;
  const waiting = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    signal: {
      get cancelled() {
        return cancelled;
      },
      wait: () => waiting,
    },
    cancel() {
      cancelled = true;
      resolve();
    },
  };
}

function emptyResponse(
  status: number,
  headers: Readonly<Record<string, string>> = {},
  body = "",
): NotionFetchResponse {
  const bytes = new TextEncoder().encode(body);
  return {
    status,
    headers: {
      get(name): string | null {
        const entry = Object.entries(headers).find(
          ([key]) => key.toLowerCase() === name.toLowerCase(),
        );
        return entry?.[1] ?? null;
      },
    },
    body: {
      async *[Symbol.asyncIterator]() {
        if (bytes.length > 0) yield bytes;
      },
    },
  };
}

class LiveClock implements ConnectorClock {
  now(): Date {
    return new Date();
  }

  async sleep(milliseconds: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
  }
}

class NoSleepClock implements ConnectorClock {
  now(): Date {
    return new Date();
  }

  async sleep(_milliseconds: number): Promise<void> {}
}

class LiveHasher implements ConnectorHasher {
  create(_algorithm: "sha-256"): ConnectorIncrementalHasher {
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

  async digestJson(
    value: ConnectorJsonValue,
    _algorithm: "sha-256",
  ): Promise<string> {
    return hashText(canonical(value));
  }
}

function canonical(value: ConnectorJsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Readonly<Record<string, ConnectorJsonValue>>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key]!)}`)
    .join(",")}}`;
}

function hashText(value: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function omitLiveIdentity(
  value: NotionConnectorConfig,
): NotionLiveFixture["config"] {
  const { connectorInstanceId: _instance, source: _source, ...config } = value;
  return config;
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
