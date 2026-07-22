import { describe, expect, it } from "vitest";

import {
  SourceConnectorError,
  type ConnectorCancellationSignal,
  type ConnectorClock as Clock,
  type ConnectorCursor,
  type ConnectorHasher as Hasher,
  type ConnectorIncrementalHasher as IncrementalHasher,
  type ConnectorJsonValue as JsonValue,
  type ConnectorPollContext,
  type SourcePage,
} from "@memory-cortex/connector-sdk";
import { OAuthCredentialError } from "@memory-cortex/connector-sdk/oauth2";

import {
  GMAIL_CONNECTOR_MANIFEST,
  GMAIL_CONNECTOR_TYPE,
  GMAIL_ORIGIN,
  GmailMailConnector,
  type GmailConnectorConfig,
  type GmailDeleteBatchApproval,
  type GmailDeleteBatchProposal,
  type GmailFetch,
  type GmailFetchRequest,
  type GmailFetchResponse,
} from "../src/index.js";

const OBSERVED_AT = "2026-01-15T12:00:00.000Z";
const LABEL = "Label_synthetic";
const POLL_CONTEXT: ConnectorPollContext = Object.freeze({
  cancellation: Object.freeze({
    cancelled: false,
    wait: () => new Promise<void>(() => undefined),
  }),
});

class TestClock implements Clock {
  readonly sleeps: number[] = [];
  #instant = OBSERVED_AT;

  now(): Date {
    return new Date(this.#instant);
  }

  async sleep(milliseconds: number): Promise<void> {
    this.sleeps.push(milliseconds);
  }

  set(instant: string): void {
    this.#instant = instant;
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
  readonly #pending: Promise<void>;
  #resolve!: () => void;

  constructor() {
    this.#pending = new Promise<void>((resolve) => {
      this.#resolve = resolve;
    });
  }

  get cancelled(): boolean {
    return this.#cancelled;
  }

  wait(): Promise<void> {
    return this.#pending;
  }

  cancel(): void {
    this.#cancelled = true;
    this.#resolve();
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

class Headers {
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

class Response implements GmailFetchResponse {
  readonly headers;
  readonly body: AsyncIterable<Uint8Array>;
  cancelled = 0;

  constructor(
    readonly status: number,
    body: string,
    headers: Readonly<Record<string, string>> = {},
    chunkSize = Number.MAX_SAFE_INTEGER,
  ) {
    this.headers = new Headers(headers);
    const bytes = new TextEncoder().encode(body);
    this.body = {
      async *[Symbol.asyncIterator]() {
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          yield bytes.slice(offset, offset + chunkSize);
        }
      },
    };
  }

  cancelBody(): void {
    this.cancelled += 1;
  }
}

interface FetchCall {
  readonly url: string;
  readonly request: GmailFetchRequest;
}

class FetchQueue {
  readonly calls: FetchCall[] = [];
  readonly #responses: GmailFetchResponse[];

  constructor(responses: readonly GmailFetchResponse[]) {
    this.#responses = [...responses];
  }

  readonly fetch: GmailFetch = async (url, request) => {
    this.calls.push({ url, request });
    const response = this.#responses.shift();
    if (response === undefined) throw new Error("synthetic response missing");
    return response;
  };
}

function config(
  overrides: Partial<GmailConnectorConfig> = {},
): GmailConnectorConfig {
  return {
    connectorInstanceId: "gmail-mail-synthetic",
    userId: "mailbox-synthetic",
    labelId: LABEL,
    source: "gmail-source-synthetic",
    pageSize: 25,
    maxThrottleRetries: 2,
    ...overrides,
  };
}

function connector(
  queue: { readonly fetch: GmailFetch },
  connectorConfig = config(),
  clock = new TestClock(),
  tokens: string[] = ["access-token-synthetic"],
  refreshes: boolean[] = [],
  hasher: Hasher = new StableHasher(),
  deleteBatchApproval?: GmailDeleteBatchApproval,
): GmailMailConnector {
  let tokenIndex = 0;
  return new GmailMailConnector({
    config: connectorConfig,
    fetch: queue.fetch,
    clock,
    hasher,
    ...(deleteBatchApproval === undefined ? {} : { deleteBatchApproval }),
    accessTokens: {
      async getAccessToken(request) {
        refreshes.push(request.forceRefresh);
        const value = tokens[Math.min(tokenIndex, tokens.length - 1)];
        tokenIndex += 1;
        if (value === undefined) throw new Error("synthetic token missing");
        return value;
      },
    },
  });
}

function json(value: unknown): Response {
  return new Response(200, JSON.stringify(value));
}

function message(
  id: string,
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id,
    threadId: `thread-${id}`,
    labelIds: [LABEL],
    historyId: "101",
    internalDate: "1768478400000",
    payload: {
      mimeType: "multipart/alternative",
      headers: [
        { name: "From", value: "Sender Synthetic" },
        { name: "To", value: "Recipient Synthetic" },
        { name: "Subject", value: `Subject ${id}` },
        { name: "Date", value: OBSERVED_AT },
      ],
      body: {},
      parts: [
        {
          mimeType: "text/plain",
          headers: [],
          body: { data: base64Url(`Plain ${id}`) },
        },
        {
          mimeType: "text/html",
          headers: [],
          body: { data: base64Url(`<p>HTML ${id}</p>`) },
        },
      ],
    },
    ...overrides,
  };
}

async function collect(
  iterable: AsyncIterable<SourcePage>,
): Promise<SourcePage[]> {
  const output: SourcePage[] = [];
  for await (const page of iterable) output.push(page);
  return output;
}

describe("Gmail label connector", () => {
  it("captures the baseline before initial pagination and transitions to it for incremental sync", async () => {
    const queue = new FetchQueue([
      json({ historyId: "100" }),
      json({ messages: [{ id: "m1" }], nextPageToken: "page+two/==" }),
      json(message("m1")),
      json({ messages: [{ id: "m2" }] }),
      json(message("m2")),
    ]);
    const graph = connector(queue);
    const pages = await collect(graph.poll(null, POLL_CONTEXT));

    expect(pages).toHaveLength(2);
    expect(queue.calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/gmail/v1/users/mailbox-synthetic/profile",
      "/gmail/v1/users/mailbox-synthetic/messages",
      "/gmail/v1/users/mailbox-synthetic/messages/m1",
      "/gmail/v1/users/mailbox-synthetic/messages",
      "/gmail/v1/users/mailbox-synthetic/messages/m2",
    ]);
    expect(position(pages[0]!)).toMatchObject({
      phase: "initial",
      baselineHistoryId: "100",
      pageToken: "page+two/==",
    });
    expect(position(pages[1]!)).toEqual({
      formatVersion: 1,
      kind: "gmail-label-mail",
      userId: "mailbox-synthetic",
      labelId: LABEL,
      phase: "incremental",
      startHistoryId: "100",
    });
    expect(pages.map((page) => page.events[0])).toEqual([
      expect.objectContaining({ type: "upsert", revision: "history:101" }),
      expect.objectContaining({ type: "upsert", revision: "history:101" }),
    ]);
    expect(pages[0]?.checkpoint.pageId).toMatch(/^gmail-page:sha256:/u);
    expect(pages[0]?.checkpoint.pageId).not.toContain("page+two/==");
    expect(
      JSON.stringify(pages.map((page) => page.checkpoint.cursor)),
    ).not.toContain("access-token-synthetic");

    const incrementalQueue = new FetchQueue([
      json({
        history: [{ id: "101", messagesAdded: [{ message: { id: "m3" } }] }],
        historyId: "102",
      }),
      json(message("m3", { historyId: "102" })),
    ]);
    const incremental = await collect(
      connector(incrementalQueue).poll(
        pages[1]!.checkpoint.cursor,
        POLL_CONTEXT,
      ),
    );
    const historyUrl = new URL(incrementalQueue.calls[0]!.url);
    expect(historyUrl.pathname).toBe(
      "/gmail/v1/users/mailbox-synthetic/history",
    );
    expect(historyUrl.searchParams.get("startHistoryId")).toBe("100");
    expect(incremental[0]?.events[0]).toMatchObject({
      type: "upsert",
      revision: "history:102",
    });
    expect(position(incremental[0]!)).toMatchObject({
      phase: "incremental",
      startHistoryId: "102",
    });
  });

  it("handles add, delete, label enter, and label leave while deduplicating history entries", async () => {
    const history = {
      history: [
        {
          id: "201",
          messagesAdded: [
            { message: { id: "added" } },
            { message: { id: "added" } },
          ],
          labelsAdded: [{ message: { id: "entered" }, labelIds: [LABEL] }],
          labelsRemoved: [{ message: { id: "left" }, labelIds: [LABEL] }],
          messagesDeleted: [{ message: { id: "deleted" } }],
        },
        {
          id: "202",
          messagesAdded: [{ message: { id: "added" } }],
        },
      ],
      historyId: "203",
    };
    const queue = new FetchQueue([
      json(history),
      json(message("added", { historyId: "203" })),
      json(message("entered", { historyId: "203" })),
    ]);
    const pages = await collect(
      connector(queue).poll(incrementalCursor("200"), POLL_CONTEXT),
    );
    const events = pages[0]!.events;

    expect(
      queue.calls.filter((call) => call.url.includes("/messages/added")),
    ).toHaveLength(1);
    expect(events.filter((event) => event.type === "upsert")).toHaveLength(2);
    expect(events.filter((event) => event.type === "delete")).toHaveLength(2);
    expect(eventIds(events).sort()).toEqual([
      "added",
      "deleted",
      "entered",
      "left",
    ]);
    expect(JSON.stringify(events)).not.toContain("startHistoryId");
  });

  it("blocks an oversized tombstone batch before yield unless its exact page is approved", async () => {
    const history = {
      history: [
        {
          id: "205",
          messagesDeleted: [
            { message: { id: "delete-canary-alpha" } },
            { message: { id: "delete-canary-beta" } },
          ],
        },
      ],
      historyId: "206",
    };
    const blockedPages = connector(
      new FetchQueue([json(history)]),
      config({ deleteCircuitBreakerThreshold: 1 }),
      new TestClock(),
      ["access-token-synthetic"],
      [],
      new StableHasher(),
      {
        approveDeleteBatch: () => ({
          approved: true,
          pageId: "gmail-page:stale-approval",
        }),
      },
    ).poll(incrementalCursor("204"), POLL_CONTEXT);
    const blocked = blockedPages[Symbol.asyncIterator]();

    await expect(blocked.next()).rejects.toMatchObject({
      code: "response-too-large",
      detail: "delete-circuit-breaker",
      retryable: false,
    });

    let proposal: GmailDeleteBatchProposal | undefined;
    const approval: GmailDeleteBatchApproval = {
      approveDeleteBatch(candidate) {
        proposal = candidate;
        return { approved: true, pageId: candidate.pageId };
      },
    };
    const approved = await collect(
      connector(
        new FetchQueue([json(history)]),
        config({ deleteCircuitBreakerThreshold: 1 }),
        new TestClock(),
        ["access-token-synthetic"],
        [],
        new StableHasher(),
        approval,
      ).poll(incrementalCursor("204"), POLL_CONTEXT),
    );

    expect(approved[0]?.events).toHaveLength(2);
    expect(approved[0]?.events.every((event) => event.type === "delete")).toBe(
      true,
    );
    expect(proposal).toMatchObject({
      formatVersion: 1,
      connectorInstanceId: "gmail-mail-synthetic",
      previousSequence: 7,
      nextSequence: 8,
      deleteCount: 2,
      eventCount: 2,
    });
    expect(proposal?.pageId).toBe(approved[0]?.checkpoint.pageId);
    expect(JSON.stringify(proposal)).not.toContain("delete-canary");
  });

  it("replays the same history page with stable events and page ID", async () => {
    const response = {
      history: [{ id: "301", messagesDeleted: [{ message: { id: "gone" } }] }],
      historyId: "302",
    };
    const clock = new TestClock();
    const first = await collect(
      connector(new FetchQueue([json(response)]), config(), clock).poll(
        incrementalCursor("300"),
        POLL_CONTEXT,
      ),
    );
    clock.set("2046-01-15T12:00:00.000Z");
    const second = await collect(
      connector(new FetchQueue([json(response)]), config(), clock).poll(
        incrementalCursor("300"),
        POLL_CONTEXT,
      ),
    );

    expect(second).toEqual(first);
    expect(second[0]?.checkpoint.observedAt).toBe("1970-01-01T00:00:00.000Z");
    expect(second[0]?.checkpoint.pageId).not.toContain("300");
  });

  it("prefers plain MIME, falls back to conservative HTML, and never fetches attachments", async () => {
    const htmlOnly = message("html", {
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          { name: "From", value: "Sender" },
          { name: "Subject", value: "HTML" },
        ],
        body: {},
        parts: [
          {
            mimeType: "text/html",
            headers: [],
            body: {
              data: base64Url(
                "<p>Hello &amp; welcome</p><script>credential-canary</script>",
              ),
            },
          },
          {
            mimeType: "application/octet-stream",
            filename: "attachment.bin",
            headers: [],
            body: { attachmentId: "attachment-id", size: 999_999_999 },
          },
        ],
      },
    });
    const queue = new FetchQueue([
      json({ historyId: "400" }),
      json({ messages: [{ id: "html" }] }),
      json(htmlOnly),
    ]);
    const pages = await collect(connector(queue).poll(null, POLL_CONTEXT));
    const event = pages[0]?.events[0];
    if (event?.type !== "upsert") throw new Error("fixture invalid");

    expect(event.document.body).toContain("Hello & welcome");
    expect(event.document.body).not.toContain("credential-canary");
    expect(queue.calls.some((call) => call.url.includes("/attachments/"))).toBe(
      false,
    );
  });

  it("excludes nested text inside attached messages", async () => {
    const attachedMessageCanary = generatedCanary(49);
    const dispositionCanary = generatedCanary(50);
    const attached = message("attached", {
      payload: {
        mimeType: "multipart/mixed",
        headers: [],
        body: {},
        parts: [
          {
            mimeType: "text/plain",
            headers: [],
            body: { data: base64Url("visible-message-body") },
          },
          {
            mimeType: "message/rfc822",
            headers: [],
            body: {},
            parts: [
              {
                mimeType: "text/plain",
                headers: [],
                body: { data: base64Url(attachedMessageCanary) },
              },
            ],
          },
          {
            mimeType: "multipart/alternative",
            headers: [{ name: "Content-Disposition", value: "ATTACHMENT" }],
            body: {},
            parts: [
              {
                mimeType: "text/plain",
                headers: [],
                body: { data: base64Url(dispositionCanary) },
              },
            ],
          },
        ],
      },
    });
    const queue = new FetchQueue([
      json({ historyId: "401" }),
      json({ messages: [{ id: "attached" }] }),
      json(attached),
    ]);

    const pages = await collect(connector(queue).poll(null, POLL_CONTEXT));
    const event = pages[0]?.events[0];
    if (event?.type !== "upsert") throw new Error("fixture invalid");
    expect(event.document.body).toContain("visible-message-body");
    expect(event.document.body).not.toContain(attachedMessageCanary);
    expect(event.document.body).not.toContain(dispositionCanary);
    expect(queue.calls.some((call) => call.url.includes("/attachments/"))).toBe(
      false,
    );
  });

  it("refreshes exactly once after 401 and keeps both tokens out of cursor state", async () => {
    const first = generatedCanary(51);
    const second = generatedCanary(52);
    const refreshes: boolean[] = [];
    const firstResponse = new Response(401, "ignored");
    const queue = new FetchQueue([
      firstResponse,
      json({ historyId: "500" }),
      json({ messages: [] }),
    ]);
    const pages = await collect(
      connector(
        queue,
        config(),
        new TestClock(),
        [first, second, second],
        refreshes,
      ).poll(null, POLL_CONTEXT),
    );

    expect(refreshes.slice(0, 2)).toEqual([false, true]);
    expect(firstResponse.cancelled).toBe(1);
    expect(JSON.stringify(pages[0]?.checkpoint.cursor)).not.toContain(first);
    expect(JSON.stringify(pages[0]?.checkpoint.cursor)).not.toContain(second);
  });

  it.each([
    [403, "permission-denied"],
    [500, "provider-unavailable"],
    [503, "provider-unavailable"],
  ] as const)(
    "classifies HTTP %s with a canary-clean fixed error",
    async (status, code) => {
      const canary = generatedCanary(status);
      const response = new Response(status, canary);
      let failure: unknown;
      try {
        await collect(
          connector(new FetchQueue([response])).poll(null, POLL_CONTEXT),
        );
      } catch (error) {
        failure = error;
      }

      expect(failure).toMatchObject({ code });
      expect(JSON.stringify(failure)).not.toContain(canary);
      expect(response.cancelled).toBe(1);
    },
  );

  it("reports expired history on 404 and never performs a silent full reset", async () => {
    const canary = generatedCanary(404);
    const response = new Response(404, canary);
    const queue = new FetchQueue([response]);
    let failure: unknown;
    try {
      await collect(
        connector(queue).poll(incrementalCursor("600"), POLL_CONTEXT),
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ code: "cursor-expired", retryable: false });
    expect(failure).toBeInstanceOf(SourceConnectorError);
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(queue.calls).toHaveLength(1);
    expect(queue.calls[0]?.url).toContain("/history?");
  });

  it("respects bounded 429 Retry-After backoff", async () => {
    const clock = new TestClock();
    const queue = new FetchQueue([
      new Response(429, "ignored", { "Retry-After": "2" }),
      new Response(429, "ignored", {
        "Retry-After": "Thu, 15 Jan 2026 12:00:03 GMT",
      }),
      json({ historyId: "700" }),
      json({ messages: [] }),
    ]);
    const pages = await collect(
      connector(queue, config(), clock).poll(null, POLL_CONTEXT),
    );

    expect(pages).toHaveLength(1);
    expect(clock.sleeps).toEqual([2_000, 3_000]);
  });

  it("rejects malformed, streamed oversize, and recursive MIME bombs", async () => {
    const malformed = connector(
      new FetchQueue([json({ historyId: "800" }), json({ messages: "bad" })]),
    );
    await expect(
      collect(malformed.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({
      code: "response-invalid",
    });

    const oversizedResponse = new Response(200, "x".repeat(1_025), {}, 400);
    const oversized = connector(
      new FetchQueue([oversizedResponse]),
      config({ maxResponseBytes: 1_024, maxResponseChars: 1_024 }),
    );
    await expect(
      collect(oversized.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({
      code: "response-too-large",
    });
    expect(oversizedResponse.cancelled).toBe(1);

    const closable = responseWithoutCancelBody("x".repeat(1_025), 400);
    const closableOversized = connector(
      new FetchQueue([closable.response]),
      config({ maxResponseBytes: 1_024, maxResponseChars: 1_024 }),
    );
    await expect(
      collect(closableOversized.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({ code: "response-too-large" });
    expect(closable.closed()).toBe(1);

    const bomb = message("bomb", { payload: nestedMime(8) });
    const bombConnector = connector(
      new FetchQueue([
        json({ historyId: "801" }),
        json({ messages: [{ id: "bomb" }] }),
        json(bomb),
      ]),
      config({ maxMimeDepth: 4 }),
    );
    await expect(
      collect(bombConnector.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({
      code: "response-too-large",
    });

    const bytesBomb = message("bytes", {
      payload: {
        mimeType: "text/plain",
        headers: [],
        body: { data: base64Url("x".repeat(65)) },
      },
    });
    const bytesConnector = connector(
      new FetchQueue([
        json({ historyId: "802" }),
        json({ messages: [{ id: "bytes" }] }),
        json(bytesBomb),
      ]),
      config({ maxDecodedMimeBytes: 64 }),
    );
    await expect(
      collect(bytesConnector.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({
      code: "response-too-large",
    });

    const malformedBase64 = message("base64", {
      payload: {
        mimeType: "text/plain",
        headers: [],
        body: { data: "A=" },
      },
    });
    const base64Connector = connector(
      new FetchQueue([
        json({ historyId: "803" }),
        json({ messages: [{ id: "base64" }] }),
        json(malformedBase64),
      ]),
    );
    await expect(
      collect(base64Connector.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({
      code: "response-invalid",
    });
  });

  it("rejects hostile tokens, cross-bound cursors, secret config, and throwing getters", async () => {
    const canary = generatedCanary(91);
    const hostile = incrementalCursor("900", "https://hostile.invalid/token");
    const queue = new FetchQueue([]);
    let cursorFailure: unknown;
    try {
      await collect(connector(queue).poll(hostile, POLL_CONTEXT));
    } catch (error) {
      cursorFailure = error;
    }
    expect(cursorFailure).toMatchObject({ code: "cursor-invalid" });
    expect(JSON.stringify(cursorFailure)).not.toContain("hostile.invalid");
    expect(queue.calls).toEqual([]);

    const crossBound = incrementalCursor("900");
    crossBound.position = {
      ...(crossBound.position as Readonly<Record<string, JsonValue>>),
      labelId: "other-label",
    };
    await expect(
      collect(connector(queue).poll(crossBound, POLL_CONTEXT)),
    ).rejects.toMatchObject({
      code: "cursor-invalid",
    });

    const secretConfig = {
      ...config(),
      accessToken: canary,
    } as unknown as GmailConnectorConfig;
    let configFailure: unknown;
    try {
      connector(queue, secretConfig);
    } catch (error) {
      configFailure = error;
    }
    expect(configFailure).toMatchObject({ code: "configuration-invalid" });
    expect(JSON.stringify(configFailure)).not.toContain(canary);

    const throwingConfig = new Proxy(config(), {
      get(target, property, receiver) {
        if (property === "labelId") throw new Error(`getter ${canary}`);
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    let getterFailure: unknown;
    try {
      connector(queue, throwingConfig);
    } catch (error) {
      getterFailure = error;
    }
    expect(getterFailure).toMatchObject({ code: "configuration-invalid" });
    expect(JSON.stringify(getterFailure)).not.toContain(canary);
  });

  it("sanitizes fetch and hasher exceptions containing OAuth and page state", async () => {
    const canary = generatedCanary(101);
    const throwingFetch: GmailFetch = async () => {
      throw new Error(`fetch ${canary}`);
    };
    const fetchConnector = new GmailMailConnector({
      config: config(),
      fetch: throwingFetch,
      clock: new TestClock(),
      hasher: new StableHasher(),
      accessTokens: { getAccessToken: async () => canary },
    });
    let fetchFailure: unknown;
    try {
      await collect(fetchConnector.poll(null, POLL_CONTEXT));
    } catch (error) {
      fetchFailure = error;
    }
    expect(fetchFailure).toMatchObject({ code: "provider-unavailable" });
    expect(JSON.stringify(fetchFailure)).not.toContain(canary);

    const tokenFailure = new GmailMailConnector({
      config: config(),
      fetch: new FetchQueue([]).fetch,
      clock: new TestClock(),
      hasher: new StableHasher(),
      accessTokens: {
        async getAccessToken() {
          throw new Error(`token ${canary}`);
        },
      },
    });
    await expect(
      collect(tokenFailure.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({ code: "provider-unavailable", retryable: true });

    const revoked = new GmailMailConnector({
      config: config(),
      fetch: new FetchQueue([]).fetch,
      clock: new TestClock(),
      hasher: new StableHasher(),
      accessTokens: {
        async getAccessToken() {
          throw new OAuthCredentialError("authentication-required", false);
        },
      },
    });
    await expect(
      collect(revoked.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({
      code: "authentication-failed",
      retryable: false,
    });

    const throwingHasher: Hasher = {
      create() {
        throw new Error(`create ${canary}`);
      },
      async digestJson(value) {
        throw new Error(`hash ${canary} ${JSON.stringify(value)}`);
      },
    };
    const hasherQueue = new FetchQueue([
      json({ historyId: "1000" }),
      json({ messages: [], nextPageToken: "opaque_page" }),
    ]);
    let hashFailure: unknown;
    try {
      await collect(
        connector(
          hasherQueue,
          config(),
          new TestClock(),
          ["access-token-synthetic"],
          [],
          throwingHasher,
        ).poll(null, POLL_CONTEXT),
      );
    } catch (error) {
      hashFailure = error;
    }
    expect(hashFailure).toMatchObject({ code: "provider-unavailable" });
    expect(JSON.stringify(hashFailure)).not.toContain(canary);
    expect(JSON.stringify(hashFailure)).not.toContain("opaque_page");
  });

  it("publishes stable package identity separately from instance identity", async () => {
    const queue = new FetchQueue([]);
    const gmail = connector(queue);
    expect(gmail.connectorType).toBe(GMAIL_CONNECTOR_TYPE);
    expect(gmail.instanceId).toBe("gmail-mail-synthetic");
    expect(gmail.manifest).toBe(GMAIL_CONNECTOR_MANIFEST);
    expect(gmail.manifest).toMatchObject({
      manifestVersion: 1,
      connectorType: "memory-cortex.gmail",
      sdkCompatibility: { minimum: "1.0.0", maximumExclusive: "2.0.0" },
      authType: "oauth2",
      configuration: { schemaVersion: 1 },
    });
    expect(Object.isFrozen(gmail.manifest)).toBe(true);
    expect(Object.isFrozen(gmail.manifest.capabilities)).toBe(true);
    expect(Object.isFrozen(gmail.manifest.sourceKinds)).toBe(true);
    expect(
      gmail.manifest.configuration.jsonSchema["properties"],
    ).not.toHaveProperty("connectorInstanceId");
    expect(GMAIL_ORIGIN).toBe("https://gmail.googleapis.com");
    expect(() => gmail.manifest.capabilities.push("deletes")).toThrow();
    await expect(gmail.authenticate(POLL_CONTEXT)).resolves.toEqual({
      status: "ready",
      secretRefs: [],
      metadata: {},
    });
    expect(() =>
      connector(queue, config({ userId: "https://hostile.invalid" })),
    ).toThrowError(expect.objectContaining({ code: "configuration-invalid" }));
    const properties = gmail.manifest.configuration.jsonSchema["properties"];
    if (
      typeof properties !== "object" ||
      properties === null ||
      Array.isArray(properties)
    ) {
      throw new Error("manifest fixture is invalid");
    }
    const userIdSchema = (properties as Readonly<Record<string, JsonValue>>)[
      "userId"
    ];
    if (
      typeof userIdSchema !== "object" ||
      userIdSchema === null ||
      Array.isArray(userIdSchema)
    ) {
      throw new Error("manifest fixture is invalid");
    }
    const userIdPatternValue = (
      userIdSchema as Readonly<Record<string, JsonValue>>
    )["pattern"];
    if (typeof userIdPatternValue !== "string") {
      throw new Error("manifest fixture is invalid");
    }
    const userIdPattern = new RegExp(userIdPatternValue, "u");
    for (const userId of [".", ".."]) {
      expect(userIdPattern.test(userId)).toBe(false);
      expect(() => connector(queue, config({ userId }))).toThrowError(
        expect.objectContaining({ code: "configuration-invalid" }),
      );
    }
  });

  it("honors a pre-cancelled public poll context before provider I/O", async () => {
    const queue = new FetchQueue([]);
    const cancelled: ConnectorPollContext = {
      cancellation: {
        cancelled: true,
        wait: async () => undefined,
      },
    };

    await expect(
      collect(connector(queue).poll(null, cancelled)),
    ).rejects.toThrow("cancelled");
    expect(queue.calls).toEqual([]);
  });

  it("aborts an in-flight provider request when the public context is cancelled", async () => {
    const cancellation = new CancellationController();
    let calls = 0;
    let providerSignal: AbortSignal | undefined;
    const fetch: GmailFetch = async (_url, request) => {
      calls += 1;
      providerSignal = request.signal;
      return new Promise<GmailFetchResponse>(() => undefined);
    };
    const pending = collect(
      connector({ fetch }).poll(incrementalCursor("900"), { cancellation }),
    );
    await waitFor(() => calls === 1);

    cancellation.cancel();

    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(calls).toBe(1);
    expect(providerSignal?.aborted).toBe(true);
  });

  it("aborts a provider request when cancellation wins before boundary entry", async () => {
    const cancellation = new CancellationController();
    let providerSignal: AbortSignal | undefined;
    const fetch: GmailFetch = async (_url, request) => {
      providerSignal = request.signal;
      cancellation.cancel();
      return new Promise<GmailFetchResponse>(() => undefined);
    };

    await expect(
      collect(
        connector({ fetch }).poll(incrementalCursor("900"), { cancellation }),
      ),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
    expect(providerSignal?.aborted).toBe(true);
  });

  it("cancels a throttle delay without issuing another provider request", async () => {
    const cancellation = new CancellationController();
    const clock = new BlockingClock();
    const queue = new FetchQueue([
      new Response(429, "ignored", { "Retry-After": "2" }),
      json({ historyId: "should-not-be-fetched" }),
    ]);
    const pending = collect(
      connector(queue, config(), clock).poll(incrementalCursor("901"), {
        cancellation,
      }),
    );
    await waitFor(() => clock.sleeps.length === 1);

    cancellation.cancel();

    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(queue.calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([2_000]);
  });
});

function responseWithoutCancelBody(
  body: string,
  chunkSize: number,
): { readonly response: GmailFetchResponse; readonly closed: () => number } {
  const bytes = new TextEncoder().encode(body);
  let closeCalls = 0;
  const response: GmailFetchResponse = {
    status: 200,
    headers: new Headers(),
    body: {
      [Symbol.asyncIterator]() {
        let offset = 0;
        return {
          async next(): Promise<IteratorResult<Uint8Array>> {
            if (offset >= bytes.length) return { done: true, value: undefined };
            const value = bytes.slice(offset, offset + chunkSize);
            offset += chunkSize;
            return { done: false, value };
          },
          async return(): Promise<IteratorResult<Uint8Array>> {
            closeCalls += 1;
            return { done: true, value: undefined };
          },
        };
      },
    },
  };
  return { response, closed: () => closeCalls };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition was not reached");
}

function incrementalCursor(
  startHistoryId: string,
  pageToken?: string,
): ConnectorCursor {
  return {
    connectorId: "gmail-mail-synthetic",
    sequence: 7,
    position: {
      formatVersion: 1,
      kind: "gmail-label-mail",
      userId: "mailbox-synthetic",
      labelId: LABEL,
      phase: "incremental",
      startHistoryId,
      ...(pageToken === undefined ? {} : { pageToken }),
    },
  };
}

function position(page: SourcePage): Readonly<Record<string, JsonValue>> {
  const value = page.checkpoint.cursor.position;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid cursor fixture");
  }
  return value as Readonly<Record<string, JsonValue>>;
}

function eventIds(events: readonly SourcePage["events"][number][]): string[] {
  return events.map((event) =>
    event.type === "upsert" ? event.document.external_id : event.external_id,
  );
}

function nestedMime(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = {
    mimeType: "text/plain",
    headers: [],
    body: { data: base64Url("bottom") },
  };
  for (let index = 0; index < depth; index += 1) {
    value = {
      mimeType: "multipart/mixed",
      headers: [],
      body: {},
      parts: [value],
    };
  }
  return value;
}

function base64Url(value: string): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const bytes = new TextEncoder().encode(value);
  let output = "";
  let accumulator = 0;
  let bits = 0;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      output += alphabet[(accumulator >>> bits) & 0x3f];
      accumulator &= (1 << bits) - 1;
    }
  }
  if (bits > 0) output += alphabet[(accumulator << (6 - bits)) & 0x3f];
  return output;
}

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
