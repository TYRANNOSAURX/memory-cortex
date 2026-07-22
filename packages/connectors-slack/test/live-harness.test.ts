import { describe, expect, it } from "vitest";

import {
  createConnectorInstance,
  parseSourceConnectorFailure,
  type ConnectorClock,
  type ConnectorCursor,
  type ConnectorHasher,
  type ConnectorIncrementalHasher,
  type ConnectorJsonObject,
  type ConnectorJsonValue,
  type SourceConnector,
  type SourceEvent,
  type SourcePage,
} from "@memory-cortex/connector-sdk";

import {
  createSlackConnectorDefinition,
  createSlackFetch,
  messageExternalId,
  parseSlackSettings,
  type SlackAccessTokenProvider,
  type SlackConnectorSettings,
  type SlackFetch,
  type SlackFetchResponse,
  type SlackResponseHeaders,
} from "../src/index.js";

const environment =
  (
    globalThis as {
      readonly process?: {
        readonly env?: Readonly<Record<string, string | undefined>>;
      };
    }
  ).process?.env ?? {};
const LIVE_MODULE = environment["MEMORY_CORTEX_SLACK_LIVE_FIXTURE"];
const LIVE_CONFIRMATION = environment["MEMORY_CORTEX_SLACK_LIVE"];
const LIVE_DISPOSABLE_ACKNOWLEDGEMENT =
  environment["MEMORY_CORTEX_SLACK_LIVE_DISPOSABLE_ACK"];

export interface SlackDisposableWorkspaceDriver {
  /** Creates one isolated channel with one synthetic root message. */
  prepare(): Promise<SlackConnectorSettings>;
  waitForPropagation(): Promise<void>;
  postTopLevelMessage(): Promise<{ readonly messageTs: string }>;
  postThreadReply(): Promise<{
    readonly rootTs: string;
    readonly replyTs: string;
  }>;
  deleteTopLevelMessage(): Promise<"supported" | "unsupported">;
  removeConnectorAccess(): Promise<"supported" | "unsupported">;
  restoreConnectorAccess(): Promise<void>;
  cleanup(): Promise<void>;
}

export interface SlackLiveFixture {
  readonly accessTokens: SlackAccessTokenProvider;
  /** First normal token is invalid; force-refresh returns a valid token. */
  readonly expiredAccessTokens: SlackAccessTokenProvider;
  readonly workspace: SlackDisposableWorkspaceDriver;
}

export function slackLiveEnabled(
  values: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    values["MEMORY_CORTEX_SLACK_LIVE"] === "1" &&
    values["MEMORY_CORTEX_SLACK_LIVE_DISPOSABLE_ACK"] === "1" &&
    typeof values["MEMORY_CORTEX_SLACK_LIVE_FIXTURE"] === "string" &&
    values["MEMORY_CORTEX_SLACK_LIVE_FIXTURE"]!.length > 0
  );
}

export async function runSlackLiveGate(
  fixture: SlackLiveFixture,
): Promise<void> {
  validateFixture(fixture);
  let prepared = false;
  try {
    const rawSettings = await driverCall("prepare", () =>
      fixture.workspace.prepare(),
    );
    prepared = true;
    const settings = parseSlackSettings(rawSettings as ConnectorJsonObject);
    const transport = createSlackFetch();
    const connector = (tokens: SlackAccessTokenProvider): SourceConnector =>
      createLiveConnector(settings, tokens, transport);

    await connector(fixture.accessTokens).authenticate(LIVE_AUTH_CONTEXT);
    const initial = await collect(
      connector(fixture.accessTokens).poll(null, LIVE_POLL_CONTEXT),
    );
    requireUpsertKind(initial, "slack-channel", "initial-channel");
    requireUpsertKind(initial, "slack-message", "initial-message");
    let cursor = committedCursor(initial);

    // A newly constructed connector must resume the committed snapshot cursor.
    const restarted = await collect(
      connector(fixture.accessTokens).poll(cursor, LIVE_POLL_CONTEXT),
    );
    cursor = committedCursor(restarted);

    const delivered = await driverCall("post-message", () =>
      fixture.workspace.postTopLevelMessage(),
    );
    await driverCall("wait", () => fixture.workspace.waitForPropagation());
    const deliveryPages = await collect(
      connector(fixture.accessTokens).poll(cursor, LIVE_POLL_CONTEXT),
    );
    requireExternalEvent(
      deliveryPages,
      "upsert",
      messageExternalId(settings.channelIds[0]!, delivered.messageTs),
      "message-delivery",
    );
    cursor = committedCursor(deliveryPages);

    const reply = await driverCall("post-reply", () =>
      fixture.workspace.postThreadReply(),
    );
    if (reply.rootTs !== delivered.messageTs) {
      throw liveFailure("thread-root-mismatch");
    }
    await driverCall("wait", () => fixture.workspace.waitForPropagation());
    const replyPages = await collect(
      connector(fixture.accessTokens).poll(cursor, LIVE_POLL_CONTEXT),
    );
    requireExternalEvent(
      replyPages,
      "upsert",
      messageExternalId(settings.channelIds[0]!, reply.replyTs),
      "thread-reply",
    );
    cursor = committedCursor(replyPages);

    const permissionSupport = await driverCall("remove-access", () =>
      fixture.workspace.removeConnectorAccess(),
    );
    if (permissionSupport === "supported") {
      const failure = await capturePollFailure(
        connector(fixture.accessTokens),
        cursor,
      );
      if (parseSourceConnectorFailure(failure)?.code !== "permission-denied") {
        throw liveFailure("permission-loss");
      }
      await driverCall("restore-access", () =>
        fixture.workspace.restoreConnectorAccess(),
      );
      await driverCall("wait", () => fixture.workspace.waitForPropagation());
    }

    const deletionSupport = await driverCall("delete-message", () =>
      fixture.workspace.deleteTopLevelMessage(),
    );
    if (deletionSupport === "supported") {
      await driverCall("wait", () => fixture.workspace.waitForPropagation());
      const deletedPages = await collect(
        connector(fixture.accessTokens).poll(cursor, LIVE_POLL_CONTEXT),
      );
      requireExternalEvent(
        deletedPages,
        "delete",
        messageExternalId(settings.channelIds[0]!, delivered.messageTs),
        "message-delete",
      );
    }

    const refreshes: boolean[] = [];
    const refreshProvider: SlackAccessTokenProvider = {
      async getAccessToken(request) {
        refreshes.push(request.forceRefresh);
        return fixture.expiredAccessTokens.getAccessToken(request);
      },
    };
    await connector(refreshProvider).authenticate(LIVE_AUTH_CONTEXT);
    if (!refreshes.includes(false) || !refreshes.includes(true)) {
      throw liveFailure("expired-auth-refresh");
    }

    await runSyntheticClassifications(settings);
  } finally {
    if (prepared) {
      await driverCall("cleanup", () => fixture.workspace.cleanup());
    }
  }
}

describe("Slack opt-in live harness", () => {
  it("requires confirmation, disposable acknowledgement, and fixture module", () => {
    expect(slackLiveEnabled({})).toBe(false);
    expect(
      slackLiveEnabled({
        MEMORY_CORTEX_SLACK_LIVE: "1",
        MEMORY_CORTEX_SLACK_LIVE_FIXTURE: "fixture-module",
      }),
    ).toBe(false);
    expect(
      slackLiveEnabled({
        MEMORY_CORTEX_SLACK_LIVE: "1",
        MEMORY_CORTEX_SLACK_LIVE_DISPOSABLE_ACK: "1",
        MEMORY_CORTEX_SLACK_LIVE_FIXTURE: "fixture-module",
      }),
    ).toBe(true);
  });

  it("uses fixed diagnostics that cannot retain driver content", async () => {
    const canary = generatedCanary(37);
    let failure: unknown;
    try {
      await runSlackLiveGate(
        syntheticFixture({
          async prepare() {
            throw new Error(canary);
          },
        }),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      message: "Slack live workspace prepare failed",
    });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });
});

it.runIf(
  slackLiveEnabled({
    MEMORY_CORTEX_SLACK_LIVE: LIVE_CONFIRMATION,
    MEMORY_CORTEX_SLACK_LIVE_DISPOSABLE_ACK: LIVE_DISPOSABLE_ACKNOWLEDGEMENT,
    MEMORY_CORTEX_SLACK_LIVE_FIXTURE: LIVE_MODULE,
  }),
)(
  "passes the disposable Slack workspace acceptance gate",
  async () => {
    if (LIVE_MODULE === undefined) return;
    let fixture: SlackLiveFixture;
    try {
      const loaded: unknown = await import(LIVE_MODULE);
      if (!isRecord(loaded)) throw new Error("invalid fixture");
      fixture = loaded["fixture"] as SlackLiveFixture;
    } catch {
      throw liveFailure("fixture-load");
    }
    await runSlackLiveGate(fixture);
  },
  1_800_000,
);

const LIVE_CANCELLATION = Object.freeze({
  cancelled: false,
  wait: () => new Promise<void>(() => undefined),
});
const LIVE_AUTH_CONTEXT = Object.freeze({ cancellation: LIVE_CANCELLATION });
const LIVE_POLL_CONTEXT = Object.freeze({ cancellation: LIVE_CANCELLATION });

function createLiveConnector(
  settings: SlackConnectorSettings,
  accessTokens: SlackAccessTokenProvider,
  fetch: SlackFetch,
): SourceConnector {
  const definition = createSlackConnectorDefinition({ accessTokens, fetch });
  return createConnectorInstance(definition, {
    instanceId: "slack-live-disposable",
    settings: settings as ConnectorJsonObject,
    context: {
      clock: new LiveClock(),
      hasher: new LiveHasher(),
      credentials: {
        async withSecret(_name, operation) {
          const bytes = new Uint8Array(8);
          try {
            return await operation(bytes);
          } finally {
            bytes.fill(0);
          }
        },
      },
    },
  });
}

async function runSyntheticClassifications(
  base: SlackConnectorSettings,
): Promise<void> {
  const throttled = createLiveConnector(
    { ...base, maxThrottleRetries: 0, maxRetryAfterMs: 2_000 },
    { getAccessToken: async () => generatedCanary(51) },
    async () =>
      syntheticResponse(
        429,
        { ok: false, error: "ratelimited" },
        {
          "Retry-After": "2",
        },
      ),
  );
  const throttleFailure = await capturePollFailure(throttled, null);
  const parsedThrottle = parseSourceConnectorFailure(throttleFailure);
  if (
    parsedThrottle?.code !== "throttled" ||
    parsedThrottle.retryAfterMs !== 2_000
  ) {
    throw liveFailure("throttle-classification");
  }

  const malformed = createLiveConnector(
    base,
    { getAccessToken: async () => generatedCanary(52) },
    async () => syntheticResponse(200, { malformed: true }),
  );
  const malformedFailure = await capturePollFailure(malformed, null);
  if (
    parseSourceConnectorFailure(malformedFailure)?.code !== "response-invalid"
  ) {
    throw liveFailure("malformed-classification");
  }
}

async function collect(
  iterable: AsyncIterable<SourcePage>,
): Promise<SourcePage[]> {
  const pages: SourcePage[] = [];
  for await (const page of iterable) pages.push(page);
  if (pages.length === 0) throw liveFailure("empty-poll");
  return pages;
}

function committedCursor(pages: readonly SourcePage[]): ConnectorCursor {
  const cursor = pages.at(-1)?.checkpoint.cursor;
  if (cursor === undefined) throw liveFailure("checkpoint");
  return cursor;
}

function requireUpsertKind(
  pages: readonly SourcePage[],
  kind: "slack-channel" | "slack-message",
  stage: string,
): void {
  const prefix = kind === "slack-channel" ? "slack:channel:" : "slack:message:";
  if (
    !pages.some((page) =>
      page.events.some(
        (event) =>
          event.type === "upsert" &&
          event.document.external_id.startsWith(prefix),
      ),
    )
  ) {
    throw liveFailure(stage);
  }
}

function requireExternalEvent(
  pages: readonly SourcePage[],
  type: SourceEvent["type"],
  externalId: string,
  stage: string,
): void {
  if (
    !pages.some((page) =>
      page.events.some((event) =>
        event.type === "upsert"
          ? type === "upsert" && event.document.external_id === externalId
          : type === "delete" && event.external_id === externalId,
      ),
    )
  ) {
    throw liveFailure(stage);
  }
}

async function capturePollFailure(
  connector: SourceConnector,
  cursor: ConnectorCursor | null,
): Promise<unknown> {
  try {
    const poll = connector.poll(cursor, LIVE_POLL_CONTEXT);
    const iterator = poll[Symbol.asyncIterator]();
    try {
      for (;;) {
        const result = await iterator.next();
        if (result.done) break;
      }
    } finally {
      await iterator.return?.();
    }
  } catch (error) {
    return error;
  }
  throw liveFailure("expected-failure");
}

async function driverCall<T>(
  stage: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new Error(`Slack live workspace ${stage} failed`);
  }
}

function validateFixture(value: unknown): asserts value is SlackLiveFixture {
  if (
    !isRecord(value) ||
    !isRecord(value["accessTokens"]) ||
    typeof value["accessTokens"]["getAccessToken"] !== "function" ||
    !isRecord(value["expiredAccessTokens"]) ||
    typeof value["expiredAccessTokens"]["getAccessToken"] !== "function" ||
    !isRecord(value["workspace"])
  ) {
    throw liveFailure("fixture-shape");
  }
  for (const method of [
    "prepare",
    "waitForPropagation",
    "postTopLevelMessage",
    "postThreadReply",
    "deleteTopLevelMessage",
    "removeConnectorAccess",
    "restoreConnectorAccess",
    "cleanup",
  ]) {
    if (typeof value["workspace"][method] !== "function") {
      throw liveFailure("fixture-shape");
    }
  }
}

class LiveClock implements ConnectorClock {
  now(): Date {
    return new Date();
  }

  sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }
}

class LiveHasher implements ConnectorHasher {
  create(): ConnectorIncrementalHasher {
    let value = "";
    return {
      update(chunk) {
        value += Array.from(chunk).join(",");
      },
      async digest() {
        return hashText(value);
      },
    };
  }

  async digestJson(value: ConnectorJsonValue): Promise<string> {
    return hashText(canonical(value));
  }
}

class SyntheticHeaders implements SlackResponseHeaders {
  readonly #values: Readonly<Record<string, string>>;

  constructor(values: Readonly<Record<string, string>>) {
    this.#values = Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key.toLowerCase(), value]),
    );
  }

  get(name: string): string | null {
    return this.#values[name.toLowerCase()] ?? null;
  }
}

function syntheticResponse(
  status: number,
  body: Readonly<Record<string, unknown>>,
  headers: Readonly<Record<string, string>> = {},
): SlackFetchResponse {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return {
    status,
    headers: new SyntheticHeaders(headers),
    body: {
      async *[Symbol.asyncIterator]() {
        yield bytes;
      },
    },
  };
}

function syntheticFixture(
  overrides: Partial<SlackDisposableWorkspaceDriver>,
): SlackLiveFixture {
  const workspace: SlackDisposableWorkspaceDriver = {
    prepare: async () => ({
      workspaceId: "T000SYNTHETIC",
      channelIds: ["C000SYNTHETIC"],
      source: "slack-live-synthetic",
    }),
    waitForPropagation: async () => undefined,
    postTopLevelMessage: async () => ({ messageTs: "1893456000.000001" }),
    postThreadReply: async () => ({
      rootTs: "1893456000.000001",
      replyTs: "1893456001.000001",
    }),
    deleteTopLevelMessage: async () => "unsupported",
    removeConnectorAccess: async () => "unsupported",
    restoreConnectorAccess: async () => undefined,
    cleanup: async () => undefined,
    ...overrides,
  };
  return {
    accessTokens: { getAccessToken: async () => generatedCanary(61) },
    expiredAccessTokens: { getAccessToken: async () => generatedCanary(62) },
    workspace,
  };
}

function liveFailure(stage: string): Error {
  return new Error(`Slack live acceptance ${stage} failed`);
}

function generatedCanary(seed: number): string {
  let output = "";
  for (let index = 0; index < 48; index += 1) {
    output += String.fromCharCode(65 + ((seed * 19 + index * 5) % 26));
  }
  return output;
}

function canonical(value: ConnectorJsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Readonly<Record<string, ConnectorJsonValue>>;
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
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
