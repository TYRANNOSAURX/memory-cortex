import { describe, expect, it } from "vitest";

import type {
  ConnectorCancellationSignal,
  ConnectorClock as Clock,
  ConnectorCursor,
  ConnectorHasher as Hasher,
  ConnectorIncrementalHasher as IncrementalHasher,
  ConnectorJsonValue as JsonValue,
  ConnectorPollContext,
  SourcePage,
} from "@memory-cortex/connector-sdk";
import { OAuthCredentialError } from "@memory-cortex/connector-sdk/oauth2";

import {
  MICROSOFT_GRAPH_CONNECTOR_MANIFEST,
  MICROSOFT_GRAPH_CONNECTOR_TYPE,
  MICROSOFT_GRAPH_ORIGINS,
  MicrosoftGraphConnectorError,
  MicrosoftGraphMailConnector,
  type GraphFetch,
  type GraphFetchRequest,
  type GraphFetchResponse,
  type MicrosoftGraphConnectorConfig,
  type MicrosoftGraphDeleteBatchApproval,
  type MicrosoftGraphDeleteBatchProposal,
} from "../src/index.js";

const OBSERVED_AT = "2026-01-15T12:00:00.000Z";
const ROUTE =
  "/v1.0/users/mailbox-synthetic/mailFolders/folder-synthetic/messages/delta";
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

class Response implements GraphFetchResponse {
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
  readonly request: GraphFetchRequest;
}

class FetchQueue {
  readonly calls: FetchCall[] = [];
  readonly #responses: GraphFetchResponse[];

  constructor(responses: readonly GraphFetchResponse[]) {
    this.#responses = [...responses];
  }

  readonly fetch: GraphFetch = async (url, request) => {
    this.calls.push({ url, request });
    const response = this.#responses.shift();
    if (response === undefined) throw new Error("synthetic response missing");
    return response;
  };
}

function baseConfig(
  overrides: Partial<MicrosoftGraphConnectorConfig> = {},
): MicrosoftGraphConnectorConfig {
  return {
    connectorInstanceId: "graph-mail-synthetic",
    cloud: "global",
    mailbox: { kind: "user", userId: "mailbox-synthetic" },
    folderId: "folder-synthetic",
    source: "graph-mail-synthetic",
    pageSize: 25,
    maxThrottleRetries: 2,
    ...overrides,
  };
}

function graphLink(
  query: string,
  origin = MICROSOFT_GRAPH_ORIGINS.global,
): string {
  return `${origin}${ROUTE}?${query}`;
}

function deltaResponse(
  items: readonly unknown[],
  link: { readonly next?: string; readonly delta?: string },
): Response {
  return new Response(
    200,
    JSON.stringify({
      value: items,
      ...(link.next === undefined ? {} : { "@odata.nextLink": link.next }),
      ...(link.delta === undefined ? {} : { "@odata.deltaLink": link.delta }),
    }),
  );
}

function message(
  id: string,
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id,
    changeKey: `change-${id}`,
    receivedDateTime: OBSERVED_AT,
    from: { emailAddress: { address: "sender.synthetic.invalid" } },
    toRecipients: [
      { emailAddress: { address: "recipient.synthetic.invalid" } },
    ],
    ccRecipients: [],
    bccRecipients: [],
    subject: `Subject ${id}`,
    body: { contentType: "text", content: `Body ${id}` },
    parentFolderId: "folder-synthetic",
    internetMessageId: `<internet-${id}>`,
    conversationId: `conversation-${id}`,
    ...overrides,
  };
}

function connector(
  fetchQueue: { readonly fetch: GraphFetch },
  clock = new TestClock(),
  config = baseConfig(),
  tokens: string[] = ["access-token-synthetic"],
  forceRefreshes: boolean[] = [],
  hasher: Hasher = new StableHasher(),
  deleteBatchApproval?: MicrosoftGraphDeleteBatchApproval,
): MicrosoftGraphMailConnector {
  let tokenIndex = 0;
  return new MicrosoftGraphMailConnector({
    config,
    clock,
    hasher,
    fetch: fetchQueue.fetch,
    ...(deleteBatchApproval === undefined ? {} : { deleteBatchApproval }),
    accessTokens: {
      async getAccessToken(request) {
        forceRefreshes.push(request.forceRefresh);
        const token = tokens[Math.min(tokenIndex, tokens.length - 1)];
        tokenIndex += 1;
        if (token === undefined) throw new Error("synthetic token missing");
        return token;
      },
    },
  });
}

async function collectPages(
  iterable: AsyncIterable<SourcePage>,
): Promise<SourcePage[]> {
  const output: SourcePage[] = [];
  for await (const page of iterable) output.push(page);
  return output;
}

describe("Microsoft Graph mail connector", () => {
  it("publishes stable package identity separately from instance identity", async () => {
    const graph = connector(new FetchQueue([]));

    expect(graph.connectorType).toBe(MICROSOFT_GRAPH_CONNECTOR_TYPE);
    expect(graph.instanceId).toBe("graph-mail-synthetic");
    expect(graph.manifest).toBe(MICROSOFT_GRAPH_CONNECTOR_MANIFEST);
    expect(graph.manifest).toMatchObject({
      manifestVersion: 1,
      connectorType: "memory-cortex.microsoft-graph",
      sdkCompatibility: { minimum: "1.0.0", maximumExclusive: "2.0.0" },
      authType: "oauth2",
      configuration: { schemaVersion: 1 },
    });
    expect(Object.isFrozen(graph.manifest)).toBe(true);
    expect(Object.isFrozen(graph.manifest.capabilities)).toBe(true);
    expect(Object.isFrozen(graph.manifest.sourceKinds)).toBe(true);
    expect(
      graph.manifest.configuration.jsonSchema["properties"],
    ).not.toHaveProperty("connectorInstanceId");
    expect(() => graph.manifest.capabilities.push("deletes")).toThrow();
    await expect(graph.authenticate(POLL_CONTEXT)).resolves.toEqual({
      status: "ready",
      secretRefs: [],
      metadata: { cloud: "global" },
    });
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
      collectPages(connector(queue).poll(null, cancelled)),
    ).rejects.toThrow("cancelled");
    expect(queue.calls).toEqual([]);
  });

  it("aborts an in-flight provider request when the public context is cancelled", async () => {
    const cancellation = new CancellationController();
    let calls = 0;
    let providerSignal: AbortSignal | undefined;
    const fetch: GraphFetch = async (_url, request) => {
      calls += 1;
      providerSignal = request.signal;
      return new Promise<GraphFetchResponse>(() => undefined);
    };
    const pending = collectPages(
      connector({ fetch }).poll(null, { cancellation }),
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
    const fetch: GraphFetch = async (_url, request) => {
      providerSignal = request.signal;
      cancellation.cancel();
      return new Promise<GraphFetchResponse>(() => undefined);
    };

    await expect(
      collectPages(connector({ fetch }).poll(null, { cancellation })),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
    expect(providerSignal?.aborted).toBe(true);
  });

  it("cancels a throttle delay without issuing another provider request", async () => {
    const cancellation = new CancellationController();
    const clock = new BlockingClock();
    const delta = graphLink("$deltatoken=should-not-be-fetched");
    const queue = new FetchQueue([
      new Response(429, "ignored", { "Retry-After": "2" }),
      deltaResponse([], { delta }),
    ]);
    const pending = collectPages(
      connector(queue, clock).poll(null, { cancellation }),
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

  it("performs initial multi-page delta sync with generalized mailbox, folder, and source", async () => {
    const next = graphLink("$skiptoken=page-two");
    const delta = graphLink("$deltatoken=round-one");
    const queue = new FetchQueue([
      deltaResponse([message("message-one")], { next }),
      deltaResponse([message("message-two")], { delta }),
    ]);
    const pages = await collectPages(connector(queue).poll(null, POLL_CONTEXT));

    expect(pages).toHaveLength(2);
    expect(pages.map((page) => page.checkpoint.cursor.sequence)).toEqual([
      1, 2,
    ]);
    expect(pages[0]?.events[0]).toMatchObject({
      type: "upsert",
      revision: "change-message-one",
      document: {
        external_id: "message-one",
        source: "graph-mail-synthetic",
        body: "Body message-one",
      },
    });
    expect(queue.calls[0]?.url).toContain(ROUTE);
    expect(queue.calls[0]?.url).toContain("%24select=");
    expect(queue.calls[1]?.url).toBe(next);
    expect(queue.calls[0]?.request.headers["Prefer"]).toContain(
      'outlook.body-content-type="text"',
    );
    expect(queue.calls[0]?.request.headers["Prefer"]).toContain(
      'IdType="ImmutableId"',
    );
    expect(cursorUrl(pages[0]!)).toBe(next);
    expect(cursorUrl(pages[1]!)).toBe(delta);
    expect(pages[0]?.checkpoint.pageId).toMatch(/^graph-page:sha256:/u);
    expect(pages[0]?.checkpoint.pageId).not.toContain("page-two");
    expect(pages[1]?.checkpoint.pageId).not.toContain("round-one");
    expect(
      JSON.stringify(pages.map((page) => page.checkpoint.cursor)),
    ).not.toContain("access-token-synthetic");
  });

  it("starts incremental sync from the connector-bound delta cursor", async () => {
    const priorDelta = graphLink("$deltatoken=prior-round");
    const nextDelta = graphLink("$deltatoken=next-round");
    const queue = new FetchQueue([
      deltaResponse([message("message-updated")], { delta: nextDelta }),
    ]);
    const prior = cursor(9, priorDelta);
    const pages = await collectPages(
      connector(queue).poll(prior, POLL_CONTEXT),
    );

    expect(queue.calls[0]?.url).toBe(priorDelta);
    expect(pages[0]?.checkpoint.cursor.sequence).toBe(10);
    expect(cursorUrl(pages[0]!)).toBe(nextDelta);
  });

  it("accepts Graph's OData-style folder continuation route for the same scope", async () => {
    const odataNext = `${MICROSOFT_GRAPH_ORIGINS.global}/v1.0/users/mailbox-synthetic/mailfolders('folder-synthetic')/messages/delta?$skiptoken=odata-page`;
    const finalDelta = graphLink("$deltatoken=odata-final");
    const queue = new FetchQueue([
      deltaResponse([], { next: odataNext }),
      deltaResponse([], { delta: finalDelta }),
    ]);
    const pages = await collectPages(connector(queue).poll(null, POLL_CONTEXT));

    expect(pages).toHaveLength(2);
    expect(queue.calls[1]?.url).toBe(odataNext);
  });

  it("maps Graph removed entries for deletes and folder move-outs", async () => {
    const delta = graphLink("$deltatoken=removed-round");
    const queue = new FetchQueue([
      deltaResponse(
        [
          { id: "message-deleted", "@removed": { reason: "deleted" } },
          { id: "message-moved", "@removed": { reason: "deleted" } },
        ],
        { delta },
      ),
    ]);
    const pages = await collectPages(connector(queue).poll(null, POLL_CONTEXT));

    expect(pages[0]?.events).toEqual([
      expect.objectContaining({
        type: "delete",
        external_id: "message-deleted",
      }),
      expect.objectContaining({ type: "delete", external_id: "message-moved" }),
    ]);
    expect(JSON.stringify(pages[0]?.events)).not.toContain("removed-round");
  });

  it("blocks an oversized tombstone batch before yield unless its exact page is approved", async () => {
    const delta = graphLink("$deltatoken=mass-delete-round");
    const tombstones = [
      { id: "delete-canary-alpha", "@removed": { reason: "deleted" } },
      { id: "delete-canary-beta", "@removed": { reason: "deleted" } },
    ];
    const blockedPages = connector(
      new FetchQueue([deltaResponse(tombstones, { delta })]),
      new TestClock(),
      baseConfig({ deleteCircuitBreakerThreshold: 1 }),
      ["access-token-synthetic"],
      [],
      new StableHasher(),
      {
        approveDeleteBatch: () => ({
          approved: true,
          pageId: "graph-page:stale-approval",
        }),
      },
    ).poll(null, POLL_CONTEXT);
    const blocked = blockedPages[Symbol.asyncIterator]();

    await expect(blocked.next()).rejects.toMatchObject({
      code: "response-too-large",
      detail: "delete-circuit-breaker",
      retryable: false,
    });

    let proposal: MicrosoftGraphDeleteBatchProposal | undefined;
    const approval: MicrosoftGraphDeleteBatchApproval = {
      approveDeleteBatch(candidate) {
        proposal = candidate;
        return { approved: true, pageId: candidate.pageId };
      },
    };
    const approved = await collectPages(
      connector(
        new FetchQueue([deltaResponse(tombstones, { delta })]),
        new TestClock(),
        baseConfig({ deleteCircuitBreakerThreshold: 1 }),
        ["access-token-synthetic"],
        [],
        new StableHasher(),
        approval,
      ).poll(null, POLL_CONTEXT),
    );

    expect(approved[0]?.events).toHaveLength(2);
    expect(approved[0]?.events.every((event) => event.type === "delete")).toBe(
      true,
    );
    expect(proposal).toMatchObject({
      formatVersion: 1,
      connectorInstanceId: "graph-mail-synthetic",
      previousSequence: 0,
      nextSequence: 1,
      deleteCount: 2,
      eventCount: 2,
    });
    expect(proposal?.pageId).toBe(approved[0]?.checkpoint.pageId);
    expect(JSON.stringify(proposal)).not.toContain("delete-canary");
  });

  it("replays an uncheckpointed page with the same page ID and events", async () => {
    const delta = graphLink("$deltatoken=replay-round");
    const response = deltaResponse([message("message-replay")], { delta });
    const clock = new TestClock();
    const first = await collectPages(
      connector(new FetchQueue([response]), clock).poll(null, POLL_CONTEXT),
    );
    clock.set("2046-01-15T12:00:00.000Z");
    const second = await collectPages(
      connector(
        new FetchQueue([deltaResponse([message("message-replay")], { delta })]),
        clock,
      ).poll(null, POLL_CONTEXT),
    );

    expect(second).toEqual(first);
    expect(second[0]?.checkpoint.observedAt).toBe(OBSERVED_AT);
  });

  it("respects Retry-After for a bounded 429 retry", async () => {
    const delta = graphLink("$deltatoken=throttle-round");
    const clock = new TestClock();
    const queue = new FetchQueue([
      new Response(429, "provider body must be ignored", {
        "Retry-After": "2",
      }),
      deltaResponse([], { delta }),
    ]);
    const pages = await collectPages(
      connector(queue, clock).poll(null, POLL_CONTEXT),
    );

    expect(pages).toHaveLength(1);
    expect(clock.sleeps).toEqual([2_000]);
    expect(queue.calls).toHaveLength(2);
  });

  it("refreshes once after 401 and never serializes either access token", async () => {
    const firstToken = generatedCanary(51);
    const secondToken = generatedCanary(52);
    const delta = graphLink("$deltatoken=refresh-round");
    const forceRefreshes: boolean[] = [];
    const queue = new FetchQueue([
      new Response(401, "first unauthorized"),
      deltaResponse([message("message-refresh")], { delta }),
    ]);
    const pages = await collectPages(
      connector(
        queue,
        new TestClock(),
        baseConfig(),
        [firstToken, secondToken],
        forceRefreshes,
      ).poll(null, POLL_CONTEXT),
    );

    expect(forceRefreshes).toEqual([false, true]);
    expect(
      queue.calls.map((call) => call.request.headers["Authorization"]),
    ).toEqual([`Bearer ${firstToken}`, `Bearer ${secondToken}`]);
    const serializedCursor = JSON.stringify(pages[0]?.checkpoint.cursor);
    expect(serializedCursor).not.toContain(firstToken);
    expect(serializedCursor).not.toContain(secondToken);
  });

  it("keeps repeated 401 provider bodies and access tokens out of errors", async () => {
    const canary = generatedCanary(61);
    const queue = new FetchQueue([
      new Response(401, `provider ${canary}`),
      new Response(401, `provider again ${canary}`),
    ]);
    let failure: unknown;
    try {
      await collectPages(
        connector(queue, new TestClock(), baseConfig(), [canary, canary]).poll(
          null,
          POLL_CONTEXT,
        ),
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(MicrosoftGraphConnectorError);
    expect(failure).toMatchObject({
      code: "authentication-failed",
      retryable: false,
    });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });

  it.each([
    [403, "permission-denied"],
    [410, "cursor-expired"],
  ] as const)(
    "classifies HTTP %s without reading or exposing its provider body",
    async (status, code) => {
      const canary = generatedCanary(status);
      const response = new Response(status, canary);
      const queue = new FetchQueue([response]);
      let failure: unknown;
      try {
        await collectPages(connector(queue).poll(null, POLL_CONTEXT));
      } catch (error) {
        failure = error;
      }

      expect(failure).toMatchObject({ code, retryable: false });
      expect(JSON.stringify(failure)).not.toContain(canary);
      expect(response.cancelled).toBe(1);
      expect(queue.calls).toHaveLength(1);
    },
  );

  it("conservatively normalizes unexpected HTML without retaining active content", async () => {
    const delta = graphLink("$deltatoken=html-round");
    const queue = new FetchQueue([
      deltaResponse(
        [
          message("message-html", {
            body: {
              contentType: "HTML",
              content:
                "<p>Hello &amp; welcome</p><script>credential-canary</script><div>Next<br>line</div>",
            },
          }),
        ],
        { delta },
      ),
    ]);
    const pages = await collectPages(connector(queue).poll(null, POLL_CONTEXT));
    const event = pages[0]?.events[0];

    expect(event?.type).toBe("upsert");
    if (event?.type !== "upsert") throw new Error("test fixture is invalid");
    expect(event.document.body).toContain("Hello & welcome");
    expect(event.document.body).toContain("Next\nline");
    expect(event.document.body).not.toContain("credential-canary");
    expect(event.document.body).not.toContain("<");
  });

  it("rejects malformed and oversized provider responses with stable errors", async () => {
    const malformed = connector(
      new FetchQueue([new Response(200, JSON.stringify({ value: [] }))]),
    );
    await expect(
      collectPages(malformed.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({
      code: "response-invalid",
    });

    const oversizedResponse = new Response(200, "x".repeat(1_025), {}, 400);
    const oversizedText = connector(
      new FetchQueue([oversizedResponse]),
      new TestClock(),
      baseConfig({ maxResponseBytes: 1_024, maxResponseChars: 1_024 }),
    );
    await expect(
      collectPages(oversizedText.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({ code: "response-too-large" });
    expect(oversizedResponse.cancelled).toBe(1);

    const closable = responseWithoutCancelBody("x".repeat(1_025), 400);
    const closableOversized = connector(
      new FetchQueue([closable.response]),
      new TestClock(),
      baseConfig({ maxResponseBytes: 1_024, maxResponseChars: 1_024 }),
    );
    await expect(
      collectPages(closableOversized.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({ code: "response-too-large" });
    expect(closable.closed()).toBe(1);

    const delta = graphLink("$deltatoken=oversized-body");
    const oversizedBody = connector(
      new FetchQueue([
        deltaResponse(
          [
            message("message-large", {
              body: { contentType: "text", content: "x".repeat(33) },
            }),
          ],
          { delta },
        ),
      ]),
      new TestClock(),
      baseConfig({ maxBodyChars: 32 }),
    );
    await expect(
      collectPages(oversizedBody.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({ code: "response-too-large" });

    const tooManyItems = connector(
      new FetchQueue([
        deltaResponse([message("message-a"), message("message-b")], {
          delta,
        }),
      ]),
      new TestClock(),
      baseConfig({ maxItemsPerPage: 1 }),
    );
    await expect(
      collectPages(tooManyItems.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({ code: "response-too-large" });
  });

  it("sanitizes fetch and token-provider exceptions", async () => {
    const canary = generatedCanary(66);
    const throwingFetch: GraphFetch = async () => {
      throw new Error(`fetch ${canary}`);
    };
    const graph = new MicrosoftGraphMailConnector({
      config: baseConfig(),
      clock: new TestClock(),
      hasher: new StableHasher(),
      fetch: throwingFetch,
      accessTokens: {
        async getAccessToken() {
          return canary;
        },
      },
    });
    let fetchFailure: unknown;
    try {
      await collectPages(graph.poll(null, POLL_CONTEXT));
    } catch (error) {
      fetchFailure = error;
    }
    expect(fetchFailure).toMatchObject({ code: "provider-unavailable" });
    expect(JSON.stringify(fetchFailure)).not.toContain(canary);

    const tokenFailure = new MicrosoftGraphMailConnector({
      config: baseConfig(),
      clock: new TestClock(),
      hasher: new StableHasher(),
      fetch: new FetchQueue([]).fetch,
      accessTokens: {
        async getAccessToken() {
          throw new Error(`token ${canary}`);
        },
      },
    });
    let authenticationFailure: unknown;
    try {
      await collectPages(tokenFailure.poll(null, POLL_CONTEXT));
    } catch (error) {
      authenticationFailure = error;
    }
    expect(authenticationFailure).toMatchObject({
      code: "provider-unavailable",
      retryable: true,
    });
    expect(JSON.stringify(authenticationFailure)).not.toContain(canary);

    const revoked = new MicrosoftGraphMailConnector({
      config: baseConfig(),
      clock: new TestClock(),
      hasher: new StableHasher(),
      fetch: new FetchQueue([]).fetch,
      accessTokens: {
        async getAccessToken() {
          throw new OAuthCredentialError("authentication-required", false);
        },
      },
    });
    await expect(
      collectPages(revoked.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({
      code: "authentication-failed",
      retryable: false,
    });
  });

  it("sanitizes hasher exceptions that receive opaque delta state", async () => {
    const canary = generatedCanary(69);
    const delta = graphLink(`$deltatoken=${canary}`);
    const throwingHasher: Hasher = {
      create() {
        throw new Error(`hasher create ${canary}`);
      },
      async digestJson(value) {
        throw new Error(`hasher ${canary} ${JSON.stringify(value)}`);
      },
    };
    const graph = connector(
      new FetchQueue([deltaResponse([message("message-hasher")], { delta })]),
      new TestClock(),
      baseConfig(),
      ["access-token-synthetic"],
      [],
      throwingHasher,
    );
    let failure: unknown;
    try {
      await collectPages(graph.poll(null, POLL_CONTEXT));
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      code: "provider-unavailable",
      retryable: true,
    });
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(JSON.stringify(failure)).not.toContain("$deltatoken");
  });

  it("rejects hostile continuation origins and routes before a second fetch", async () => {
    for (const hostile of [
      "https://hostile.invalid/v1.0/users/mailbox/messages/delta?$skiptoken=x",
      `${MICROSOFT_GRAPH_ORIGINS.global}/v1.0/users/other/mailFolders/folder-synthetic/messages/delta?$skiptoken=x`,
      `${MICROSOFT_GRAPH_ORIGINS.global}${ROUTE}#fragment`,
      `${MICROSOFT_GRAPH_ORIGINS.global}${ROUTE}?access_token=credential-canary`,
      graphLink("$skiptoken=x&$filter=isRead%20eq%20false"),
      graphLink("$skiptoken=x&$top=1"),
    ]) {
      const queue = new FetchQueue([deltaResponse([], { next: hostile })]);
      await expect(
        collectPages(connector(queue).poll(null, POLL_CONTEXT)),
      ).rejects.toMatchObject({
        code: "hostile-link",
      });
      expect(queue.calls).toHaveLength(1);
    }
  });

  it("binds cursors to connector, cloud, mailbox, folder, and allowed route", async () => {
    const tokenCanary = generatedCanary(71);
    const invalid: ConnectorCursor = {
      connectorId: "graph-mail-synthetic",
      sequence: 7,
      position: {
        formatVersion: 1,
        kind: "microsoft-graph-mail-delta",
        cloud: "global",
        mailboxKey: "user:other-mailbox",
        folderId: "folder-synthetic",
        url: `${MICROSOFT_GRAPH_ORIGINS.global}${ROUTE}?access_token=${tokenCanary}`,
      },
    };
    const queue = new FetchQueue([]);
    let failure: unknown;
    try {
      await collectPages(connector(queue).poll(invalid, POLL_CONTEXT));
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ code: "cursor-invalid" });
    expect(JSON.stringify(failure)).not.toContain(tokenCanary);
    expect(queue.calls).toEqual([]);
  });

  it("bounds pages per poll while checkpointing the continuation", async () => {
    const next = graphLink("$skiptoken=bounded-next");
    const queue = new FetchQueue([
      deltaResponse([message("message-bounded")], { next }),
    ]);
    const pages = await collectPages(
      connector(
        queue,
        new TestClock(),
        baseConfig({ maxPagesPerPoll: 1 }),
      ).poll(null, POLL_CONTEXT),
    );

    expect(pages).toHaveLength(1);
    expect(cursorUrl(pages[0]!)).toBe(next);
    expect(queue.calls).toHaveLength(1);
  });

  it("rejects secret-bearing or unsupported runtime configuration", () => {
    const canary = generatedCanary(81);
    const queue = new FetchQueue([]);
    const withSecret = {
      ...baseConfig(),
      accessToken: canary,
    } as unknown as MicrosoftGraphConnectorConfig;
    let failure: unknown;
    try {
      connector(queue, new TestClock(), withSecret);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "configuration-invalid" });
    expect(JSON.stringify(failure)).not.toContain(canary);

    expect(() =>
      connector(
        queue,
        new TestClock(),
        baseConfig({ cloud: "custom" as "global" }),
      ),
    ).toThrowError(expect.objectContaining({ code: "configuration-invalid" }));

    expect(() =>
      connector(queue, new TestClock(), baseConfig({ cloud: "china" })),
    ).toThrowError(expect.objectContaining({ code: "configuration-invalid" }));

    const throwingConfig = new Proxy(baseConfig(), {
      get(target, property, receiver) {
        if (property === "folderId") throw new Error(`config ${canary}`);
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    let getterFailure: unknown;
    try {
      connector(queue, new TestClock(), throwingConfig);
    } catch (error) {
      getterFailure = error;
    }
    expect(getterFailure).toMatchObject({ code: "configuration-invalid" });
    expect(JSON.stringify(getterFailure)).not.toContain(canary);
  });

  it("stops after bounded throttle retries with only sanitized retry metadata", async () => {
    const canary = generatedCanary(91);
    const clock = new TestClock();
    const queue = new FetchQueue([
      new Response(429, canary, { "Retry-After": "1" }),
      new Response(429, canary, { "Retry-After": "2" }),
      new Response(429, canary, { "Retry-After": "3" }),
    ]);
    let failure: unknown;
    try {
      await collectPages(
        connector(queue, clock, baseConfig({ maxThrottleRetries: 2 })).poll(
          null,
          POLL_CONTEXT,
        ),
      );
    } catch (error) {
      failure = error;
    }

    expect(clock.sleeps).toEqual([1_000, 2_000]);
    expect(failure).toMatchObject({
      code: "throttled",
      retryable: true,
      retryAfterMs: 3_000,
    });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });
});

function responseWithoutCancelBody(
  body: string,
  chunkSize: number,
): { readonly response: GraphFetchResponse; readonly closed: () => number } {
  const bytes = new TextEncoder().encode(body);
  let closeCalls = 0;
  const response: GraphFetchResponse = {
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

function cursor(sequence: number, url: string): ConnectorCursor {
  return {
    connectorId: "graph-mail-synthetic",
    sequence,
    position: {
      formatVersion: 1,
      kind: "microsoft-graph-mail-delta",
      cloud: "global",
      mailboxKey: "user:mailbox-synthetic",
      folderId: "folder-synthetic",
      url,
    },
  };
}

function cursorUrl(page: SourcePage): string {
  const position = page.checkpoint.cursor.position;
  if (
    position === null ||
    typeof position !== "object" ||
    Array.isArray(position)
  ) {
    throw new Error("cursor fixture is invalid");
  }
  const record = position as Readonly<Record<string, unknown>>;
  if (typeof record["url"] !== "string") {
    throw new Error("cursor fixture is invalid");
  }
  return record["url"];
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
