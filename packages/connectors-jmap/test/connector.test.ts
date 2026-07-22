import { describe, expect, it } from "vitest";

import type {
  ConnectorCancellationSignal,
  ConnectorClock as Clock,
  ConnectorCursor,
  ConnectorHasher as Hasher,
  ConnectorIncrementalHasher as IncrementalHasher,
  ConnectorJsonValue as JsonValue,
  ConnectorPollContext,
  SourceConnector,
  SourcePage,
} from "@memory-cortex/connector-sdk";
import { runConnectorConformance } from "@memory-cortex/connector-sdk/testing";

import {
  JMAP_CONNECTOR_MANIFEST,
  JMAP_CONNECTOR_TYPE,
  JMAP_CORE_CAPABILITY,
  JMAP_MAIL_CAPABILITY,
  JmapConnectorError,
  JmapMailConnector,
  type JmapConnectorConfig,
  type JmapDeleteBatchApproval,
  type JmapFetch,
  type JmapFetchRequest,
  type JmapFetchResponse,
} from "../src/index.js";

const SESSION_URL = "https://mail.synthetic.invalid/.well-known/jmap";
const API_URL = "https://api.synthetic.invalid/jmap/api";
const ACCOUNT_ID = "account-synthetic";
const MAILBOX_ID = "mailbox-synthetic";
const OBSERVED_AT = "2026-01-15T12:00:00.000Z";
const SENDER_EMAIL = ["sender", "synthetic.invalid"].join("@");
const RECIPIENT_EMAIL = ["recipient", "synthetic.invalid"].join("@");
const POLL_CONTEXT: ConnectorPollContext = Object.freeze({
  cancellation: Object.freeze({
    cancelled: false,
    wait: () => new Promise<void>(() => undefined),
  }),
});

class TestClock implements Clock {
  readonly sleeps: number[] = [];
  #now = "2026-01-15T12:00:00.000Z";

  now(): Date {
    return new Date(this.#now);
  }

  async sleep(milliseconds: number): Promise<void> {
    this.sleeps.push(milliseconds);
  }

  set(value: string): void {
    this.#now = value;
  }
}

class BlockingClock extends TestClock {
  override async sleep(milliseconds: number): Promise<void> {
    this.sleeps.push(milliseconds);
    await new Promise<void>(() => undefined);
  }
}

class CancellationController implements ConnectorCancellationSignal {
  #cancelled = false;
  readonly #wait: Promise<void>;
  #resolve!: () => void;

  constructor() {
    this.#wait = new Promise<void>((resolve) => {
      this.#resolve = resolve;
    });
  }

  get cancelled(): boolean {
    return this.#cancelled;
  }

  wait(): Promise<void> {
    return this.#wait;
  }

  cancel(): void {
    this.#cancelled = true;
    this.#resolve();
  }
}

class TestHeaders {
  readonly #values: Readonly<Record<string, string>>;

  constructor(values: Readonly<Record<string, string>> = {}) {
    this.#values = Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key.toLowerCase(), value]),
    );
  }

  get(name: string): string | null {
    return this.#values[name.toLowerCase()] ?? null;
  }
}

class TestResponse implements JmapFetchResponse {
  readonly headers;
  readonly body: AsyncIterable<Uint8Array>;
  cancelled = 0;

  constructor(
    readonly status: number,
    body: string,
    headers: Readonly<Record<string, string>> = {},
    chunkSize = Number.MAX_SAFE_INTEGER,
  ) {
    this.headers = new TestHeaders(headers);
    const bytes = new TextEncoder().encode(body);
    this.body = Object.freeze({
      async *[Symbol.asyncIterator]() {
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          yield bytes.slice(offset, offset + chunkSize);
        }
      },
    });
  }

  cancelBody(): void {
    this.cancelled += 1;
  }
}

class StableHasher implements Hasher {
  create(): IncrementalHasher {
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

  async digestJson(value: JsonValue): Promise<string> {
    return hashText(canonical(value));
  }
}

interface FetchCall {
  readonly url: string;
  readonly request: JmapFetchRequest;
}

class FetchQueue {
  readonly calls: FetchCall[] = [];
  readonly #responses: JmapFetchResponse[];

  constructor(responses: readonly JmapFetchResponse[]) {
    this.#responses = [...responses];
  }

  readonly fetch: JmapFetch = async (url, request) => {
    this.calls.push({ url, request });
    const response = this.#responses.shift();
    if (response === undefined) throw new Error("synthetic response missing");
    return response;
  };
}

function config(
  overrides: Partial<JmapConnectorConfig> = {},
): JmapConnectorConfig {
  return {
    connectorInstanceId: "jmap-mail-synthetic",
    sessionUrl: SESSION_URL,
    approvedOrigins: ["https://api.synthetic.invalid"],
    accountId: ACCOUNT_ID,
    mailboxId: MAILBOX_ID,
    source: "jmap-mail-synthetic",
    queryPageSize: 25,
    maxThrottleRetries: 1,
    ...overrides,
  };
}

function connector(
  fetch: JmapFetch,
  options: {
    readonly config?: JmapConnectorConfig;
    readonly clock?: TestClock;
    readonly tokens?: readonly string[];
    readonly forceRefreshes?: boolean[];
    readonly approval?: JmapDeleteBatchApproval;
  } = {},
): JmapMailConnector {
  let tokenIndex = 0;
  const tokens = options.tokens ?? ["access-token-synthetic"];
  return new JmapMailConnector({
    config: options.config ?? config(),
    clock: options.clock ?? new TestClock(),
    hasher: new StableHasher(),
    fetch,
    ...(options.approval === undefined
      ? {}
      : { deleteBatchApproval: options.approval }),
    accessTokens: {
      async getAccessToken(request) {
        options.forceRefreshes?.push(request.forceRefresh);
        const token = tokens[Math.min(tokenIndex, tokens.length - 1)];
        tokenIndex += 1;
        if (token === undefined) throw new Error("missing synthetic token");
        return token;
      },
    },
  });
}

function jsonResponse(value: unknown, status = 200): TestResponse {
  return new TestResponse(status, JSON.stringify(value), {
    "Content-Type": "application/json",
  });
}

function session(
  overrides: Readonly<Record<string, unknown>> = {},
): TestResponse {
  return jsonResponse({
    capabilities: {
      [JMAP_CORE_CAPABILITY]: {
        maxSizeUpload: 50_000_000,
        maxConcurrentUpload: 4,
        maxSizeRequest: 1_000_000,
        maxConcurrentRequests: 4,
        maxCallsInRequest: 1,
        maxObjectsInGet: 100,
        maxObjectsInSet: 100,
        collationAlgorithms: ["i;unicode-casemap"],
      },
      [JMAP_MAIL_CAPABILITY]: {},
    },
    accounts: {
      [ACCOUNT_ID]: {
        name: "Synthetic account",
        isPersonal: true,
        isReadOnly: false,
        accountCapabilities: {
          [JMAP_MAIL_CAPABILITY]: {
            maxMailboxesPerEmail: null,
            maxMailboxDepth: null,
            maxSizeMailboxName: 255,
            maxSizeAttachmentsPerEmail: 50_000_000,
            emailQuerySortOptions: ["receivedAt"],
            mayCreateTopLevelMailbox: true,
          },
        },
      },
    },
    primaryAccounts: { [JMAP_MAIL_CAPABILITY]: ACCOUNT_ID },
    username: "synthetic.invalid",
    apiUrl: API_URL,
    state: "session-state-1",
    ...overrides,
  });
}

function method(
  name: string,
  callId: string,
  argumentsValue: Readonly<Record<string, unknown>>,
): TestResponse {
  return jsonResponse({
    methodResponses: [[name, argumentsValue, callId]],
    sessionState: "session-state-1",
  });
}

function methodError(callId: string, type: string): TestResponse {
  return method("error", callId, {
    type,
    description: "provider detail must not escape",
  });
}

function initialState(state = "email-state-0"): TestResponse {
  return method("Email/get", "initial-state", {
    accountId: ACCOUNT_ID,
    state,
    list: [],
    notFound: [],
  });
}

function queryPage(
  ids: readonly string[],
  position: number,
  total: number,
  queryState = "query-state-0",
): TestResponse {
  return method("Email/query", "email-query", {
    accountId: ACCOUNT_ID,
    queryState,
    canCalculateChanges: true,
    position,
    ids,
    total,
  });
}

function getPage(
  ids: readonly string[],
  messages: readonly Readonly<Record<string, unknown>>[],
  notFound: readonly string[] = [],
  state = "email-state-0",
  callId = "email-get-0",
): TestResponse {
  expect([...messages.map((item) => item["id"]), ...notFound].sort()).toEqual(
    [...ids].sort(),
  );
  return method("Email/get", callId, {
    accountId: ACCOUNT_ID,
    state,
    list: messages,
    notFound,
  });
}

function changesPage(
  oldState: string,
  newState: string,
  changes: {
    readonly created?: readonly string[];
    readonly updated?: readonly string[];
    readonly destroyed?: readonly string[];
    readonly hasMoreChanges?: boolean;
  } = {},
): TestResponse {
  return method("Email/changes", "email-changes", {
    accountId: ACCOUNT_ID,
    oldState,
    newState,
    hasMoreChanges: changes.hasMoreChanges ?? false,
    created: changes.created ?? [],
    updated: changes.updated ?? [],
    destroyed: changes.destroyed ?? [],
  });
}

function email(
  id: string,
  overrides: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    id,
    threadId: `thread-${id}`,
    mailboxIds: { [MAILBOX_ID]: true },
    keywords: { $seen: true },
    receivedAt: OBSERVED_AT,
    sentAt: "2026-01-15T11:59:00.000Z",
    from: [{ name: "Sender", email: SENDER_EMAIL }],
    to: [{ name: "Recipient", email: RECIPIENT_EMAIL }],
    cc: null,
    bcc: null,
    subject: `Subject ${id}`,
    preview: `Preview ${id}`,
    hasAttachment: false,
    textBody: [{ partId: "text-1", type: "text/plain" }],
    bodyValues: {
      "text-1": {
        value: `Body ${id}`,
        isEncodingProblem: false,
        isTruncated: false,
      },
    },
    ...overrides,
  };
}

async function pages(
  source: SourceConnector,
  cursor: ConnectorCursor | null = null,
  context: ConnectorPollContext = POLL_CONTEXT,
): Promise<SourcePage[]> {
  const result: SourcePage[] = [];
  for await (const page of source.poll(cursor, context)) result.push(page);
  return result;
}

function cursorFrom(page: SourcePage): ConnectorCursor {
  return page.checkpoint.cursor;
}

describe("JMAP mail connector", () => {
  it("publishes the public SDK contract and rejects unsafe endpoint configuration", async () => {
    const authentication = new FetchQueue([session()]);
    const source = connector(authentication.fetch);
    expect(source.connectorType).toBe(JMAP_CONNECTOR_TYPE);
    expect(source.instanceId).toBe("jmap-mail-synthetic");
    expect(source.manifest).toBe(JMAP_CONNECTOR_MANIFEST);
    expect(source.manifest).toMatchObject({
      authType: "oauth2",
      capabilities: expect.arrayContaining(["incremental-sync", "deletes"]),
    });
    expect(
      source.manifest.configuration.jsonSchema["properties"],
    ).not.toHaveProperty("connectorInstanceId");
    await expect(source.authenticate(POLL_CONTEXT)).resolves.toEqual({
      status: "ready",
      secretRefs: [],
      metadata: { protocol: "jmap", standards: "RFC 8620, RFC 8621" },
    });
    expect(authentication.calls).toHaveLength(1);

    expect(() =>
      connector(new FetchQueue([]).fetch, {
        config: config({ sessionUrl: "http://mail.synthetic.invalid/jmap" }),
      }),
    ).toThrow(JmapConnectorError);
    expect(() =>
      connector(new FetchQueue([]).fetch, {
        config: config({
          approvedOrigins: ["https://api.synthetic.invalid/path"],
        }),
      }),
    ).toThrow(JmapConnectorError);
    expect(() =>
      connector(new FetchQueue([]).fetch, {
        config: config({ sessionUrl: "http://127.0.0.1:8080/jmap" }),
      }),
    ).not.toThrow();
  });

  it("probes scoped auth for refresh, reauth, permission, and cancellation", async () => {
    const forceRefreshes: boolean[] = [];
    const expired = new TestResponse(401, "private provider body");
    const refreshed = new FetchQueue([expired, session()]);
    await expect(
      connector(refreshed.fetch, {
        tokens: ["access-token-expired", "access-token-refreshed"],
        forceRefreshes,
      }).authenticate(POLL_CONTEXT),
    ).resolves.toMatchObject({ status: "ready" });
    expect(forceRefreshes).toEqual([false, true]);
    expect(expired.cancelled).toBe(1);

    await expect(
      connector(
        new FetchQueue([new TestResponse(401, ""), new TestResponse(401, "")])
          .fetch,
      ).authenticate(POLL_CONTEXT),
    ).resolves.toEqual({
      status: "reauth-required",
      secretRefs: [],
      metadata: {},
    });
    await expect(
      connector(new FetchQueue([new TestResponse(403, "")]).fetch).authenticate(
        POLL_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "permission-denied", retryable: false });

    const cancellation = new CancellationController();
    cancellation.cancel();
    const cancelled = new FetchQueue([]);
    await expect(
      connector(cancelled.fetch).authenticate({ cancellation }),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
    expect(cancelled.calls).toHaveLength(0);
  });

  it("performs a gap-free, bounded multi-page initial mailbox query", async () => {
    const queue = new FetchQueue([
      session(),
      initialState(),
      queryPage(["email-one"], 0, 2),
      getPage(["email-one"], [email("email-one")]),
      queryPage(["email-two"], 1, 2),
      getPage(["email-two"], [email("email-two")]),
    ]);
    const result = await pages(connector(queue.fetch));

    expect(result).toHaveLength(2);
    expect(result.flatMap((page) => page.events)).toMatchObject([
      {
        type: "upsert",
        document: {
          external_id: "email-one",
          source: "jmap-mail-synthetic",
          body: "Body email-one",
          author: SENDER_EMAIL,
          recipients: [RECIPIENT_EMAIL],
          metadata: { hasAttachment: false, textBodyParts: 1 },
        },
      },
      { type: "upsert", document: { external_id: "email-two" } },
    ]);
    expect(result.map((page) => page.checkpoint.cursor.sequence)).toEqual([
      1, 2,
    ]);
    expect(result[1]?.checkpoint.cursor.position).toMatchObject({
      phase: "changes",
      emailState: "email-state-0",
    });
    expect(result[0]?.checkpoint.pageId).toMatch(/^jmap-page:/u);
    expect(queue.calls[0]).toMatchObject({
      url: SESSION_URL,
      request: { purpose: "session", method: "GET" },
    });
    expect(queue.calls.slice(1).every((call) => call.url === API_URL)).toBe(
      true,
    );
    const requests = queue.calls
      .filter((call) => call.request.body !== undefined)
      .map((call) => JSON.parse(call.request.body ?? "") as unknown);
    expect(JSON.stringify(requests)).toContain("fetchTextBodyValues");
    expect(JSON.stringify(requests)).toContain("fetchHTMLBodyValues");
    expect(JSON.stringify(requests)).not.toContain("attachments");
    expect(JSON.stringify(result)).not.toContain("access-token-synthetic");
  });

  it("follows only approved Session redirects before validating the API origin", async () => {
    const canonicalSession = "https://api.synthetic.invalid/session";
    const redirect = new TestResponse(302, "ignored", {
      Location: canonicalSession,
    });
    const queue = new FetchQueue([
      redirect,
      session(),
      initialState(),
      queryPage([], 0, 0),
    ]);
    const result = await pages(connector(queue.fetch));
    expect(result).toHaveLength(1);
    expect(queue.calls.map((call) => call.url).slice(0, 2)).toEqual([
      SESSION_URL,
      canonicalSession,
    ]);
    expect(redirect.cancelled).toBe(1);

    const hostile = new FetchQueue([
      new TestResponse(302, "ignored", {
        Location: "https://unapproved.synthetic.invalid/session",
      }),
    ]);
    await expect(pages(connector(hostile.fetch))).rejects.toMatchObject({
      code: "hostile-link",
      retryable: false,
    });

    const hostileApi = new FetchQueue([
      session({ apiUrl: "https://unapproved.synthetic.invalid/api" }),
    ]);
    await expect(pages(connector(hostileApi.fetch))).rejects.toMatchObject({
      code: "hostile-link",
    });
  });

  it("pages Email/changes and emits only explicit or authoritative deletes", async () => {
    const initialQueue = new FetchQueue([
      session(),
      initialState(),
      queryPage(["email-one", "email-two"], 0, 2),
      getPage(
        ["email-one", "email-two"],
        [email("email-one"), email("email-two")],
      ),
    ]);
    const initial = await pages(connector(initialQueue.fetch));
    const committed = cursorFrom(initial[0]!);

    const moved = email("email-moved", {
      mailboxIds: { "other-mailbox": true },
    });
    const queue = new FetchQueue([
      session(),
      changesPage("email-state-0", "email-state-1", {
        created: ["email-three"],
        updated: ["email-one", "email-moved", "email-not-found"],
        destroyed: ["email-two"],
        hasMoreChanges: true,
      }),
      getPage(
        ["email-three", "email-one", "email-moved", "email-not-found"],
        [
          email("email-three"),
          email("email-one", {
            bodyValues: {
              "text-1": {
                value: "Body updated",
                isEncodingProblem: false,
                isTruncated: false,
              },
            },
          }),
          moved,
        ],
        ["email-not-found"],
        "email-state-1",
      ),
      changesPage("email-state-1", "email-state-2"),
    ]);
    const result = await pages(connector(queue.fetch), committed);
    expect(result).toHaveLength(2);
    expect(result[0]?.events).toMatchObject([
      { type: "upsert", document: { external_id: "email-three" } },
      { type: "delete", external_id: "email-moved" },
      {
        type: "upsert",
        document: { external_id: "email-one", body: "Body updated" },
      },
      { type: "delete", external_id: "email-two" },
    ]);
    expect(JSON.stringify(result[0]?.events)).not.toContain("email-not-found");
    expect(result[0]?.checkpoint.cursor.position).toMatchObject({
      emailState: "email-state-1",
    });
    expect(result[1]?.checkpoint.cursor.position).toMatchObject({
      emailState: "email-state-2",
    });
  });

  it("never converts notFound or permission method errors into deletes", async () => {
    const cursor = changesCursor("email-state-0", 4);
    const notFoundQueue = new FetchQueue([
      session(),
      changesPage("email-state-0", "email-state-1", {
        updated: ["email-gone"],
      }),
      getPage(["email-gone"], [], ["email-gone"], "email-state-1"),
    ]);
    const notFound = await pages(connector(notFoundQueue.fetch), cursor);
    expect(notFound[0]?.events).toEqual([]);

    const forbiddenQueue = new FetchQueue([
      session(),
      changesPage("email-state-0", "email-state-1", {
        updated: ["email-gone"],
      }),
      methodError("email-get-0", "forbidden"),
    ]);
    const forbiddenPoll = connector(forbiddenQueue.fetch).poll(
      cursor,
      POLL_CONTEXT,
    );
    const iterator = forbiddenPoll[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toMatchObject({
      code: "permission-denied",
      retryable: false,
    });
  });

  it("handles RFC-permitted change overlap and ignores non-text MIME leaves", async () => {
    const queue = new FetchQueue([
      session(),
      changesPage("email-state-0", "email-state-1", {
        created: ["email-overlap", "email-destroyed"],
        updated: ["email-overlap"],
        destroyed: ["email-destroyed"],
      }),
      getPage(
        ["email-overlap"],
        [
          email("email-overlap", {
            textBody: [
              { partId: "inline-image", type: "image/jpeg" },
              { partId: "plain", type: "text/plain" },
            ],
            bodyValues: {
              plain: { value: "Only the plain body is emitted" },
            },
          }),
        ],
        [],
        "email-state-1",
      ),
    ]);
    const result = await pages(
      connector(queue.fetch),
      changesCursor("email-state-0", 1),
    );
    expect(result[0]?.events).toMatchObject([
      {
        type: "upsert",
        document: {
          external_id: "email-overlap",
          body: "Only the plain body is emitted",
        },
      },
      { type: "delete", external_id: "email-destroyed" },
    ]);
  });

  it("classifies method errors, refreshes once on 401, and honors Retry-After", async () => {
    const expired = new FetchQueue([
      session(),
      methodError("email-changes", "cannotCalculateChanges"),
    ]);
    await expect(
      pages(connector(expired.fetch), changesCursor("old-state", 2)),
    ).rejects.toMatchObject({ code: "cursor-expired", retryable: false });

    const forceRefreshes: boolean[] = [];
    const firstToken = "access-token-expired";
    const secondToken = "access-token-refreshed";
    const refresh = new FetchQueue([
      new TestResponse(401, "provider secret body"),
      session(),
      initialState(),
      queryPage([], 0, 0),
    ]);
    await pages(
      connector(refresh.fetch, {
        tokens: [firstToken, secondToken, secondToken, secondToken],
        forceRefreshes,
      }),
    );
    expect(forceRefreshes.slice(0, 2)).toEqual([false, true]);
    expect(
      refresh.calls
        .slice(0, 2)
        .map((call) => call.request.headers["Authorization"]),
    ).toEqual([`Bearer ${firstToken}`, `Bearer ${secondToken}`]);

    const clock = new TestClock();
    const throttle = new FetchQueue([
      new TestResponse(429, "ignored", { "Retry-After": "2" }),
      session(),
      initialState(),
      queryPage([], 0, 0),
    ]);
    await pages(connector(throttle.fetch, { clock }));
    expect(clock.sleeps).toEqual([2_000]);

    const repeated = new FetchQueue([
      new TestResponse(401, "ignored"),
      new TestResponse(401, "ignored again"),
    ]);
    await expect(pages(connector(repeated.fetch))).rejects.toMatchObject({
      code: "authentication-failed",
      retryable: false,
    });
  });

  it("validates core/mail capabilities and the configured account before API calls", async () => {
    const noMail = new FetchQueue([
      session({
        capabilities: {
          [JMAP_CORE_CAPABILITY]: {
            maxSizeUpload: 50_000_000,
            maxConcurrentUpload: 4,
            maxSizeRequest: 1_000_000,
            maxConcurrentRequests: 4,
            maxCallsInRequest: 1,
            maxObjectsInGet: 100,
            maxObjectsInSet: 100,
            collationAlgorithms: ["i;unicode-casemap"],
          },
        },
      }),
    ]);
    await expect(pages(connector(noMail.fetch))).rejects.toMatchObject({
      code: "response-invalid",
    });

    const noAccount = new FetchQueue([session({ accounts: {} })]);
    await expect(pages(connector(noAccount.fetch))).rejects.toMatchObject({
      code: "permission-denied",
    });
    expect(noAccount.calls).toHaveLength(1);
  });

  it("bounds response bytes and text-body material without exposing provider data", async () => {
    const oversizedResponse = new TestResponse(
      200,
      "x".repeat(1_025),
      { "Content-Type": "application/json" },
      256,
    );
    const queue = new FetchQueue([oversizedResponse]);
    let failure: unknown;
    try {
      await pages(
        connector(queue.fetch, {
          config: config({ maxResponseBytes: 1_024, maxResponseChars: 1_024 }),
        }),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "response-too-large" });
    expect(JSON.stringify(failure)).not.toContain("x".repeat(64));
    expect(oversizedResponse.cancelled).toBeGreaterThan(0);

    const bodyQueue = new FetchQueue([
      session(),
      initialState(),
      queryPage(["email-large"], 0, 1),
      getPage(
        ["email-large"],
        [
          email("email-large", {
            bodyValues: {
              "text-1": {
                value: "x".repeat(33),
                isEncodingProblem: false,
                isTruncated: false,
              },
            },
          }),
        ],
      ),
    ]);
    await expect(
      pages(
        connector(bodyQueue.fetch, {
          config: config({ maxBodyChars: 32 }),
        }),
      ),
    ).rejects.toMatchObject({ code: "response-too-large" });
  });

  it("cancels in-flight fetches and throttle waits without further I/O", async () => {
    const cancellation = new CancellationController();
    let signal: AbortSignal | undefined;
    let calls = 0;
    const blockingFetch: JmapFetch = async (_url, request) => {
      calls += 1;
      signal = request.signal;
      return new Promise<JmapFetchResponse>(() => undefined);
    };
    const pending = pages(connector(blockingFetch), null, { cancellation });
    await waitFor(() => calls === 1);
    cancellation.cancel();
    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(signal?.aborted).toBe(true);

    const throttleCancellation = new CancellationController();
    const clock = new BlockingClock();
    const queue = new FetchQueue([
      new TestResponse(429, "ignored", { "Retry-After": "2" }),
      session(),
    ]);
    const throttled = pages(connector(queue.fetch, { clock }), null, {
      cancellation: throttleCancellation,
    });
    await waitFor(() => clock.sleeps.length === 1);
    throttleCancellation.cancel();
    await expect(throttled).rejects.toMatchObject({ code: "cancelled" });
    expect(queue.calls).toHaveLength(1);
  });

  it("blocks oversized delete pages until the exact digest is approved", async () => {
    const cursor = changesCursor("email-state-0", 3);
    const responses = () => [
      session(),
      changesPage("email-state-0", "email-state-1", {
        destroyed: ["email-one", "email-two"],
      }),
    ];
    await expect(
      pages(
        connector(new FetchQueue(responses()).fetch, {
          config: config({ deleteCircuitBreakerThreshold: 1 }),
        }),
        cursor,
      ),
    ).rejects.toMatchObject({
      code: "permission-denied",
      detail: "delete-circuit-breaker",
    });

    let proposalDigest = "";
    const approval: JmapDeleteBatchApproval = {
      approveDeleteBatch(proposal) {
        proposalDigest = proposal.digest;
        return {
          proposalVersion: 1,
          connectorInstanceId: proposal.connectorInstanceId,
          digest: proposal.digest,
        };
      },
    };
    const approved = await pages(
      connector(new FetchQueue(responses()).fetch, {
        config: config({ deleteCircuitBreakerThreshold: 1 }),
        approval,
      }),
      cursor,
    );
    expect(approved[0]?.events).toHaveLength(2);
    expect(proposalDigest).not.toBe("");
    expect(proposalDigest).not.toContain("email-one");
  });

  it("replays an uncheckpointed provider page with the same cursor, events, and page ID", async () => {
    const responses = () => [
      session(),
      initialState(),
      queryPage(["email-replay"], 0, 1),
      getPage(["email-replay"], [email("email-replay")]),
    ];
    const clock = new TestClock();
    const first = await pages(
      connector(new FetchQueue(responses()).fetch, { clock }),
    );
    clock.set("2046-01-15T12:00:00.000Z");
    const second = await pages(
      connector(new FetchQueue(responses()).fetch, { clock }),
    );
    expect(second).toEqual(first);
    expect(second[0]?.checkpoint.observedAt).toBe(OBSERVED_AT);
  });

  it("passes the public SDK conformance suite", async () => {
    const report = await runConnectorConformance({
      createSubject() {
        const server = new StatefulJmapServer();
        return {
          connector: connector(server.fetch),
          crashAfterApplyAtSequence: 1,
          advanceIncremental: () => server.update(),
          advanceDelete: () => server.destroy(),
        };
      },
      source: {
        authenticationFailed: {
          create: () =>
            connector(
              new FetchQueue([
                new TestResponse(401, ""),
                new TestResponse(401, ""),
              ]).fetch,
            ),
          operation: "poll",
          retryable: false,
        },
        throttled: {
          create: () =>
            connector(
              new FetchQueue([
                new TestResponse(429, "", { "Retry-After": "2" }),
              ]).fetch,
              { config: config({ maxThrottleRetries: 0 }) },
            ),
          operation: "poll",
          retryable: true,
          retryAfterMs: 2_000,
        },
        reauthorization: () =>
          connector(
            new FetchQueue([
              new TestResponse(401, ""),
              new TestResponse(401, ""),
            ]).fetch,
          ),
        cursorRecovery: {
          create: () => connector(new StatefulJmapServer().fetch),
          cursor: {
            connectorId: "jmap-mail-synthetic",
            sequence: 1,
            position: { kind: "invalid" },
          },
          code: "cursor-invalid",
        },
      },
    });
    expect(report.status, JSON.stringify(report.checks)).toBe("passed");
  });
});

interface ChangeRecord {
  readonly version: number;
  readonly created: readonly string[];
  readonly updated: readonly string[];
  readonly destroyed: readonly string[];
}

class StatefulJmapServer {
  readonly #emails = new Map<string, Readonly<Record<string, unknown>>>([
    ["email-one", email("email-one")],
  ]);
  readonly #changes: ChangeRecord[] = [];
  #version = 0;

  readonly fetch: JmapFetch = async (_url, request) => {
    if (request.method === "GET") return session();
    const parsed = JSON.parse(request.body ?? "") as {
      readonly methodCalls: readonly [
        string,
        Readonly<Record<string, unknown>>,
        string,
      ][];
    };
    const call = parsed.methodCalls[0];
    if (call === undefined) throw new Error("invalid synthetic request");
    const [name, args, callId] = call;
    if (name === "Email/query") {
      const ids = [...this.#emails.keys()].sort();
      const position = Number(args["position"]);
      const limit = Number(args["limit"]);
      return queryPage(
        ids.slice(position, position + limit),
        position,
        ids.length,
        `query-state-${this.#version}`,
      );
    }
    if (name === "Email/get") {
      const ids = args["ids"];
      if (!Array.isArray(ids)) throw new Error("invalid synthetic ids");
      const strings = ids as string[];
      return method("Email/get", callId, {
        accountId: ACCOUNT_ID,
        state: `email-state-${this.#version}`,
        list: strings.flatMap((id) => {
          const item = this.#emails.get(id);
          return item === undefined ? [] : [item];
        }),
        notFound: strings.filter((id) => !this.#emails.has(id)),
      });
    }
    if (name === "Email/changes") {
      const match = /^email-state-([0-9]+)$/u.exec(String(args["sinceState"]));
      if (match?.[1] === undefined) {
        return methodError(callId, "cannotCalculateChanges");
      }
      const since = Number(match[1]);
      const visible = this.#changes.filter((item) => item.version > since);
      return method("Email/changes", callId, {
        accountId: ACCOUNT_ID,
        oldState: `email-state-${since}`,
        newState: `email-state-${this.#version}`,
        hasMoreChanges: false,
        created: visible.flatMap((item) => item.created),
        updated: visible.flatMap((item) => item.updated),
        destroyed: visible.flatMap((item) => item.destroyed),
      });
    }
    return methodError(callId, "unknownMethod");
  };

  update(): void {
    this.#version += 1;
    this.#emails.set(
      "email-one",
      email("email-one", {
        bodyValues: {
          "text-1": {
            value: `Body updated ${this.#version}`,
            isEncodingProblem: false,
            isTruncated: false,
          },
        },
      }),
    );
    this.#changes.push({
      version: this.#version,
      created: [],
      updated: ["email-one"],
      destroyed: [],
    });
  }

  destroy(): string {
    this.#version += 1;
    this.#emails.delete("email-one");
    this.#changes.push({
      version: this.#version,
      created: [],
      updated: [],
      destroyed: ["email-one"],
    });
    return "email-one";
  }
}

function changesCursor(state: string, sequence: number): ConnectorCursor {
  return {
    connectorId: "jmap-mail-synthetic",
    sequence,
    position: {
      formatVersion: 1,
      kind: "jmap-mail",
      sessionUrl: SESSION_URL,
      accountId: ACCOUNT_ID,
      mailboxId: MAILBOX_ID,
      phase: "changes",
      emailState: state,
    },
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("synthetic wait timed out");
}

function hashText(value: string): string {
  let hash = 2_166_136_261;
  for (const character of value) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16_777_619);
  }
  return `sha256:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(",")}}`;
}
