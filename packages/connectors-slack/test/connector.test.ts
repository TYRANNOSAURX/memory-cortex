import { describe, expect, it } from "vitest";

import { MockConnectorHost } from "@memory-cortex/connector-sdk/testing";
import {
  parseSourceConnectorFailure,
  type ConnectorCursor,
  type ConnectorPollContext,
  type SourcePage,
} from "@memory-cortex/connector-sdk";

import {
  messageExternalId,
  normalizeSlackMessage,
  normalizeSlackSettings,
  type SlackDeleteBatchProposal,
  type SlackFetch,
} from "../src/index.js";
import {
  CHANNEL_ID,
  CancellationController,
  SyntheticSlackApi,
  TestClock,
  TestHasher,
  TestResponse,
  connector,
  replyMessage,
  rootMessage,
  settings,
  threadedRoot,
  tokenProvider,
} from "./helpers.js";

const POLL_CONTEXT: ConnectorPollContext = Object.freeze({
  cancellation: Object.freeze({
    cancelled: false,
    wait: () => new Promise<void>(() => undefined),
  }),
});

describe("Slack workspace connector", () => {
  it("normalizes an allowlisted channel, roots, and paginated thread replies", async () => {
    const root = threadedRoot();
    const reply = replyMessage(root.ts);
    const api = new SyntheticSlackApi([root, reply]);
    const host = new MockConnectorHost(
      connector(api, { settings: settings({ pageSize: 1 }) }),
    );

    const auth = await host.authenticate();
    const initial = await host.run();

    expect(auth).toMatchObject({
      status: "ready",
      metadata: { workspaceId: "T000SYNTHETIC" },
    });
    expect(initial.pagesApplied).toBeGreaterThanOrEqual(4);
    expect(host.documents()).toHaveLength(3);
    expect(
      host
        .documents()
        .find(({ external_id }) => external_id.includes(reply.ts)),
    ).toMatchObject({
      author: "U000SYNTHETIC",
      body: "Synthetic reply",
      metadata: {
        channelId: CHANNEL_ID,
        threadTs: root.ts,
        isThreadReply: true,
      },
    });
    expect(api.calls.map(({ method }) => method)).toContain(
      "conversations.replies",
    );
    expect(initial.checkpoint?.cursor.position).toMatchObject({
      formatVersion: 1,
      phase: "channel",
      generation: 1,
      previous: expect.any(Array),
      current: [],
    });
  });

  it("resumes provider pagination and replays apply-before-checkpoint deterministically", async () => {
    const api = new SyntheticSlackApi([
      rootMessage("1893456000.000001"),
      rootMessage("1893456001.000001"),
    ]);
    const first = connector(api, { settings: settings({ pageSize: 1 }) });
    const crashed = new MockConnectorHost(first);

    await expect(
      crashed.run({ crashAfterApplyAtSequence: 1 }),
    ).rejects.toMatchObject({ code: "injected-crash" });
    expect(crashed.documents()).toHaveLength(1);

    const restarted = crashed.restart(
      connector(api, { settings: settings({ pageSize: 1 }) }),
    );
    await restarted.run();
    expect(restarted.documents()).toHaveLength(3);
    expect(
      api.calls.filter(({ method }) => method === "conversations.history"),
    ).toHaveLength(2);
  });

  it("detects new messages and emits deletes only after a complete later snapshot", async () => {
    const firstTs = "1893456000.000001";
    const secondTs = "1893456001.000001";
    const api = new SyntheticSlackApi([rootMessage(firstTs)]);
    const host = new MockConnectorHost(connector(api));
    await host.run();

    api.add(rootMessage(secondTs, "Incremental message"));
    const incremental = await host.run();
    expect(incremental.eventsObserved).toBeGreaterThan(0);
    expect(host.documents()).toHaveLength(3);

    api.remove(firstTs);
    const deletion = await host.run();
    expect(deletion.eventsObserved).toBeGreaterThan(0);
    expect(
      host
        .documents()
        .some(
          ({ external_id }) =>
            external_id === messageExternalId(CHANNEL_ID, firstTs),
        ),
    ).toBe(false);
  });

  it("fails closed on permission loss without synthesizing absence deletes", async () => {
    const api = new SyntheticSlackApi();
    api.queueFailure("conversations.history", {
      status: 200,
      body: { ok: false, error: "missing_scope" },
    });
    const pages = connector(api).poll(null, POLL_CONTEXT);
    const iterator = pages[Symbol.asyncIterator]();

    const channelPage = await iterator.next();
    expect(channelPage.done).toBe(false);
    const firstPage = channelPage.value as SourcePage;
    expect(firstPage.events.every((event) => event.type === "upsert")).toBe(
      true,
    );
    await expect(iterator.next()).rejects.toMatchObject({
      code: "permission-denied",
      retryable: false,
    });
    expect(firstPage.events.some((event) => event.type === "delete")).toBe(
      false,
    );
  });

  it("honors Retry-After seconds before retrying the same provider page", async () => {
    const api = new SyntheticSlackApi();
    api.queueFailure("conversations.info", {
      status: 429,
      body: { ok: false, error: "ratelimited" },
      headers: { "Retry-After": "2" },
    });
    const clock = new TestClock();
    await collect(
      connector(api, {
        clock,
        settings: settings({ maxThrottleRetries: 1 }),
      }).poll(null, POLL_CONTEXT),
    );

    expect(clock.sleeps).toEqual([2_000]);
    expect(
      api.calls.filter(({ method }) => method === "conversations.info"),
    ).toHaveLength(2);
  });

  it("surfaces terminal throttling with a bounded fixed retry delay", async () => {
    const api = new SyntheticSlackApi();
    api.queueFailure("conversations.info", {
      status: 429,
      body: { ok: false, error: "ratelimited" },
      headers: { "Retry-After": "900" },
    });
    const poll = connector(api, {
      settings: settings({ maxThrottleRetries: 0, maxRetryAfterMs: 3_000 }),
    }).poll(null, POLL_CONTEXT);
    const iterator = poll[Symbol.asyncIterator]();

    await expect(iterator.next()).rejects.toMatchObject({
      code: "throttled",
      retryable: true,
      retryAfterMs: 3_000,
    });
  });

  it("refreshes once for invalid auth and then classifies reauthorization", async () => {
    const recoveredApi = new SyntheticSlackApi();
    recoveredApi.queueFailure("auth.test", {
      status: 200,
      body: { ok: false, error: "invalid_auth" },
    });
    const refreshes: boolean[] = [];
    await expect(
      connector(recoveredApi, {
        accessTokens: tokenProvider(refreshes),
      }).authenticate({ cancellation: POLL_CONTEXT.cancellation }),
    ).resolves.toMatchObject({ status: "ready" });
    expect(refreshes).toEqual([false, true]);

    const failedApi = new SyntheticSlackApi();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      failedApi.queueFailure("auth.test", {
        status: 200,
        body: { ok: false, error: "token_revoked" },
      });
    }
    await expect(
      connector(failedApi).authenticate({
        cancellation: POLL_CONTEXT.cancellation,
      }),
    ).rejects.toMatchObject({
      code: "authentication-failed",
      retryable: false,
    });
  });

  it("returns reauth-required before making a Slack request when OAuth state requires it", async () => {
    const api = new SyntheticSlackApi();
    const instance = connector(api, {
      accessTokens: {
        getAccessToken: async () => "synthetic-slack-access-value",
        authState: async () => ({
          status: "reauth-required",
          secretRefs: [],
          metadata: {},
        }),
      },
    });

    await expect(
      instance.authenticate({ cancellation: POLL_CONTEXT.cancellation }),
    ).resolves.toEqual({
      status: "reauth-required",
      secretRefs: [],
      metadata: {},
    });
    expect(api.calls).toHaveLength(0);
  });

  it("aborts an in-flight provider request on cancellation", async () => {
    const api = new SyntheticSlackApi();
    let aborted = false;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const pendingFetch: SlackFetch = async (_url, request) => {
      markStarted();
      return new Promise((_resolve, reject) => {
        request.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("synthetic abort"));
          },
          { once: true },
        );
      });
    };
    const cancellation = new CancellationController();
    const poll = connector(api, { fetch: pendingFetch }).poll(null, {
      cancellation: cancellation.signal,
    });
    const iterator = poll[Symbol.asyncIterator]();
    const pending = iterator.next();
    await started;
    cancellation.cancel();

    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(aborted).toBe(true);
  });

  it("requires exact runtime approval for a destructive snapshot batch", async () => {
    const api = new SyntheticSlackApi([
      rootMessage("1893456000.000001"),
      rootMessage("1893456001.000001"),
    ]);
    const deniedHost = new MockConnectorHost(
      connector(api, {
        settings: settings({ deleteCircuitBreakerThreshold: 1 }),
      }),
    );
    await deniedHost.run();
    api.messages = [];
    await expect(deniedHost.run()).rejects.toMatchObject({
      code: "response-too-large",
      detail: "delete-circuit-breaker",
    });

    const approvedApi = new SyntheticSlackApi([
      rootMessage("1893456000.000001"),
      rootMessage("1893456001.000001"),
    ]);
    const proposals: SlackDeleteBatchProposal[] = [];
    const approvedHost = new MockConnectorHost(
      connector(approvedApi, {
        settings: settings({ deleteCircuitBreakerThreshold: 1 }),
        deleteBatchApproval: {
          approveDeleteBatch(proposal) {
            proposals.push(proposal);
            return { approved: true, pageId: proposal.pageId };
          },
        },
      }),
    );
    await approvedHost.run();
    approvedApi.messages = [];
    await approvedHost.run();
    expect(proposals).toHaveLength(1);
    expect(approvedHost.documents()).toHaveLength(1);
  });

  it("rejects limited history and invalid configuration/cursors without advancing", async () => {
    const api = new SyntheticSlackApi();
    api.limited = true;
    const poll = connector(api).poll(null, POLL_CONTEXT);
    const iterator = poll[Symbol.asyncIterator]();
    await iterator.next();
    await expect(iterator.next()).rejects.toMatchObject({
      code: "permission-denied",
    });

    expect(() =>
      normalizeSlackSettings(
        settings({ channelIds: [CHANNEL_ID, CHANNEL_ID] }),
      ),
    ).toThrowError(expect.objectContaining({ code: "configuration-invalid" }));

    const malformedCursor: ConnectorCursor = {
      connectorId: "slack-synthetic-installation",
      sequence: 7,
      position: { formatVersion: 99 },
    };
    const invalid = connector(new SyntheticSlackApi()).poll(
      malformedCursor,
      POLL_CONTEXT,
    );
    await expect(invalid[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      code: "cursor-invalid",
    });
  });

  it("normalizes an explicit Events API deletion tombstone without retaining prior content", async () => {
    const deletedTs = "1893456000.000001";
    const item = await normalizeSlackMessage(
      {
        type: "message",
        subtype: "message_deleted",
        hidden: true,
        deleted_ts: deletedTs,
        event_ts: "1893456002.000001",
        previous_message: { text: "must-not-survive" },
      },
      CHANNEL_ID,
      normalizeSlackSettings(settings()),
      new TestHasher(),
    );

    expect(item.event).toMatchObject({
      type: "delete",
      external_id: messageExternalId(CHANNEL_ID, deletedTs),
    });
    expect(JSON.stringify(item)).not.toContain("must-not-survive");
  });

  it("keeps fixed provider failures free of response text and token material", async () => {
    const canary = "synthetic-sensitive-canary-value";
    const api = new SyntheticSlackApi();
    const leakingFetch: SlackFetch = async () =>
      new TestResponse(200, JSON.stringify({ malformed: canary }));
    let failure: unknown;
    try {
      await connector(api, { fetch: leakingFetch }).authenticate({
        cancellation: POLL_CONTEXT.cancellation,
      });
    } catch (error) {
      failure = error;
    }
    expect(parseSourceConnectorFailure(failure)).toMatchObject({
      code: "response-invalid",
    });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });

  it("stops streamed provider bodies at the configured byte ceiling", async () => {
    const api = new SyntheticSlackApi();
    const oversizedFetch: SlackFetch = async () =>
      new TestResponse(
        200,
        JSON.stringify({ ok: true, padding: "x".repeat(2_000) }),
        {},
        127,
      );
    const poll = connector(api, {
      fetch: oversizedFetch,
      settings: settings({ maxResponseBytes: 1_024 }),
    }).poll(null, POLL_CONTEXT);

    await expect(poll[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      code: "response-too-large",
      retryable: false,
    });
  });
});

async function collect(
  iterable: AsyncIterable<SourcePage>,
): Promise<SourcePage[]> {
  const pages: SourcePage[] = [];
  for await (const page of iterable) pages.push(page);
  return pages;
}
