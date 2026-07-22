import { describe, expect, it } from "vitest";

import {
  runConnectorConformance,
  type ConnectorConformanceFixture,
} from "@memory-cortex/connector-sdk/testing";
import type {
  ConnectorCursor,
  SourceEvent,
  SourcePage,
} from "@memory-cortex/connector-sdk";

import {
  NOTION_API_VERSION,
  NOTION_CONNECTOR_MANIFEST,
  NotionConnector,
  type NotionFetch,
} from "../src/index.js";
import {
  CHILD_PAGE_ID,
  DATA_SOURCE_ID,
  DATABASE_ID,
  INSTANCE_ID,
  POLL_CONTEXT,
  ROOT_PAGE_ID,
  ROW_ONE_ID,
  StableHasher,
  SyntheticClock,
  SyntheticNotionProvider,
  SyntheticTokens,
  baseConfig,
  connector,
  jsonResponse,
  mutableCancellation,
  textResponse,
} from "./fixtures.js";

describe("Notion connector", () => {
  it("passes deterministic public SDK conformance", async () => {
    const fixture: ConnectorConformanceFixture = {
      createSubject() {
        const provider = new SyntheticNotionProvider();
        return {
          connector: connector(provider),
          crashAfterApplyAtSequence: 1,
          advanceIncremental() {
            provider.advanceRoot();
          },
          advanceDelete() {
            provider.trashChild();
            return `notion:page:${CHILD_PAGE_ID}`;
          },
        };
      },
      source: {
        authenticationFailed: {
          create: () =>
            connector(new SyntheticNotionProvider(), {
              fetch: async () => jsonResponse(401, {}),
            }),
          operation: "poll",
          retryable: false,
        },
        throttled: {
          create: () =>
            connector(new SyntheticNotionProvider(), {
              config: baseConfig({ maxThrottleRetries: 0 }),
              fetch: async () => jsonResponse(429, {}, { "Retry-After": "0" }),
            }),
          operation: "poll",
          retryable: true,
          retryAfterMs: 1,
        },
        reauthorization: () =>
          connector(new SyntheticNotionProvider(), {
            fetch: async () => jsonResponse(401, {}),
          }),
        cursorRecovery: {
          code: "cursor-invalid",
          cursor: {
            connectorId: INSTANCE_ID,
            position: null,
            sequence: 99,
          },
          create: () => connector(new SyntheticNotionProvider()),
        },
      },
    };

    const report = await runConnectorConformance(fixture);
    expect(report.status, JSON.stringify(report)).toBe("passed");
    expect(report.checks.every(({ status }) => status === "passed")).toBe(true);
  });

  it("normalizes pages, databases, data sources, rows, nested blocks, and paginated lists", async () => {
    const provider = new SyntheticNotionProvider();
    const pages = await collect(connector(provider).poll(null, POLL_CONTEXT));
    const events = pages.flatMap(({ events: value }) => value);
    const upserts = events.filter(
      (event): event is Extract<SourceEvent, { type: "upsert" }> =>
        event.type === "upsert",
    );
    const ids = new Set(upserts.map(({ document }) => document.external_id));

    expect(ids).toEqual(
      new Set([
        `notion:page:${ROOT_PAGE_ID}`,
        `notion:page:${CHILD_PAGE_ID}`,
        `notion:page:${ROW_ONE_ID}`,
        "notion:page:66666666-6666-4666-8666-666666666666",
        `notion:database:${DATABASE_ID}`,
        `notion:data-source:${DATA_SOURCE_ID}`,
      ]),
    );
    const root = upserts.find(
      ({ document }) => document.external_id === `notion:page:${ROOT_PAGE_ID}`,
    );
    expect(root?.document.body).toContain("Initial root text");
    expect(root?.document.body).toContain("Nested content");
    expect(root?.document.body).toContain("[child database] Tasks");
    const row = upserts.find(
      ({ document }) => document.external_id === `notion:page:${ROW_ONE_ID}`,
    );
    expect(row?.document.body).toContain('"Files"');
    expect(JSON.stringify(row)).not.toContain("signed.invalid");

    expect(
      provider.calls.filter(({ path }) =>
        path.startsWith(`/v1/blocks/${ROOT_PAGE_ID}/children`),
      ).length,
    ).toBe(4);
    expect(
      provider.calls.filter(
        ({ path, method }) =>
          method === "POST" &&
          path === `/v1/data_sources/${DATA_SOURCE_ID}/query`,
      ).length,
    ).toBe(2);
  });

  it("replays identically, then emits only changed resources and a no-op checkpoint", async () => {
    const firstProvider = new SyntheticNotionProvider();
    const replayProvider = new SyntheticNotionProvider();
    const first = await collect(
      connector(firstProvider).poll(null, POLL_CONTEXT),
    );
    const replay = await collect(
      connector(replayProvider).poll(null, POLL_CONTEXT),
    );
    expect(replay).toEqual(first);

    const cursor = committedCursor(first);
    firstProvider.advanceRoot();
    const incremental = await collect(
      connector(firstProvider).poll(cursor, POLL_CONTEXT),
    );
    const changed = incremental.flatMap(({ events }) => events);
    expect(changed).toHaveLength(1);
    expect(changed[0]?.type).toBe("upsert");
    expect(
      changed[0]?.type === "upsert" && changed[0].document.external_id,
    ).toBe(`notion:page:${ROOT_PAGE_ID}`);

    const noOp = await collect(
      connector(firstProvider).poll(committedCursor(incremental), POLL_CONTEXT),
    );
    expect(noOp).toHaveLength(1);
    expect(noOp[0]?.events).toEqual([]);
    expect(noOp[0]!.checkpoint.cursor.sequence).toBeGreaterThan(
      incremental.at(-1)!.checkpoint.cursor.sequence,
    );
  });

  it("uses only in_trash as a tombstone and emits a restoration upsert", async () => {
    const provider = new SyntheticNotionProvider();
    const initial = await collect(connector(provider).poll(null, POLL_CONTEXT));
    provider.trashChild();
    const deleted = await collect(
      connector(provider).poll(committedCursor(initial), POLL_CONTEXT),
    );
    expect(
      deleted
        .flatMap(({ events }) => events)
        .some(
          (event) =>
            event.type === "delete" &&
            event.external_id === `notion:page:${CHILD_PAGE_ID}`,
        ),
    ).toBe(true);

    provider.restoreChild();
    const restored = await collect(
      connector(provider).poll(committedCursor(deleted), POLL_CONTEXT),
    );
    expect(
      restored
        .flatMap(({ events }) => events)
        .some(
          (event) =>
            event.type === "upsert" &&
            event.document.external_id === `notion:page:${CHILD_PAGE_ID}`,
        ),
    ).toBe(true);
  });

  it.each([403, 404])(
    "classifies HTTP %s as permission loss without yielding a delete or checkpoint",
    async (status) => {
      const provider = new SyntheticNotionProvider();
      const initial = await collect(
        connector(provider).poll(null, POLL_CONTEXT),
      );
      const yielded: SourcePage[] = [];
      const failingFetch: NotionFetch = async (url, request) => {
        if (new URL(url).pathname === `/v1/pages/${ROOT_PAGE_ID}`) {
          return jsonResponse(status, {});
        }
        return provider.fetch(url, request);
      };
      let failure: unknown;
      try {
        for await (const page of connector(provider, {
          fetch: failingFetch,
        }).poll(committedCursor(initial), POLL_CONTEXT)) {
          yielded.push(page);
        }
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({
        code: "permission-denied",
        retryable: false,
      });
      expect(yielded).toEqual([]);
    },
  );

  it("refreshes once on 401 and returns reauth-required after a terminal 401", async () => {
    const provider = new SyntheticNotionProvider();
    const tokens = new SyntheticTokens();
    let first = true;
    const refreshFetch: NotionFetch = async (url, request) => {
      if (first) {
        first = false;
        return jsonResponse(401, {});
      }
      return provider.fetch(url, request);
    };
    await collect(
      connector(provider, { fetch: refreshFetch, tokens }).poll(
        null,
        POLL_CONTEXT,
      ),
    );
    expect(tokens.calls.slice(0, 2)).toEqual([false, true]);

    const reauth = connector(provider, {
      fetch: async () => jsonResponse(401, {}),
    });
    await expect(reauth.authenticate(POLL_CONTEXT)).resolves.toMatchObject({
      status: "reauth-required",
      metadata: { notionApiVersion: NOTION_API_VERSION },
    });
    await expect(
      collect(reauth.poll(null, POLL_CONTEXT)),
    ).rejects.toMatchObject({
      code: "authentication-failed",
      retryable: false,
    });
  });

  it("honors Retry-After, retries throttling and transient failures, and reports terminal classes", async () => {
    const provider = new SyntheticNotionProvider();
    const throttleClock = new SyntheticClock();
    let throttled = true;
    const throttleFetch: NotionFetch = async (url, request) => {
      if (throttled) {
        throttled = false;
        return jsonResponse(429, {}, { "Retry-After": "2" });
      }
      return provider.fetch(url, request);
    };
    await collect(
      connector(provider, { fetch: throttleFetch, clock: throttleClock }).poll(
        null,
        POLL_CONTEXT,
      ),
    );
    expect(throttleClock.sleeps[0]).toBe(2_000);

    const transientClock = new SyntheticClock();
    let unavailable = true;
    const transientFetch: NotionFetch = async (url, request) => {
      if (unavailable) {
        unavailable = false;
        return jsonResponse(503, {});
      }
      return provider.fetch(url, request);
    };
    await collect(
      connector(provider, {
        fetch: transientFetch,
        clock: transientClock,
      }).poll(null, POLL_CONTEXT),
    );
    expect(transientClock.sleeps[0]).toBe(1_000);

    await expect(
      collect(
        connector(provider, {
          config: baseConfig({ maxThrottleRetries: 0 }),
          fetch: async () => jsonResponse(429, {}, { "Retry-After": "3" }),
        }).poll(null, POLL_CONTEXT),
      ),
    ).rejects.toMatchObject({
      code: "throttled",
      retryable: true,
      retryAfterMs: 3_000,
    });
    await expect(
      collect(
        connector(provider, {
          config: baseConfig({ maxTransientRetries: 0 }),
          fetch: async () => jsonResponse(504, {}),
        }).poll(null, POLL_CONTEXT),
      ),
    ).rejects.toMatchObject({
      code: "provider-unavailable",
      retryable: true,
    });
  });

  it("cancels an in-flight request and a throttling wait", async () => {
    const provider = new SyntheticNotionProvider();
    const cancellation = mutableCancellation();
    let aborted = false;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const pendingFetch: NotionFetch = (_url, request) =>
      new Promise((_resolve, reject) => {
        markStarted();
        request.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("synthetic abort"));
          },
          { once: true },
        );
      });
    const iterable = connector(provider, { fetch: pendingFetch }).poll(null, {
      cancellation: cancellation.signal,
    });
    const iterator = iterable[Symbol.asyncIterator]();
    const pending = iterator.next();
    await started;
    cancellation.cancel();
    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(aborted).toBe(true);

    const waitCancellation = mutableCancellation();
    const waitClock = {
      now: () => new Date(),
      sleep: () => new Promise<void>(() => undefined),
    };
    const waiting = collect(
      connector(provider, {
        fetch: async () => jsonResponse(429, {}, { "Retry-After": "10" }),
        clock: waitClock,
      }).poll(null, { cancellation: waitCancellation.signal }),
    );
    await Promise.resolve();
    waitCancellation.cancel();
    await expect(waiting).rejects.toMatchObject({ code: "cancelled" });
  });

  it("fails closed on a mass-delete plan unless exact approval is returned", async () => {
    const provider = new SyntheticNotionProvider();
    const config = baseConfig({ deleteCircuitBreakerThreshold: 1 });
    const initial = await collect(
      connector(provider, { config }).poll(null, POLL_CONTEXT),
    );
    provider.trashTwoPages();
    await expect(
      collect(
        connector(provider, { config }).poll(
          committedCursor(initial),
          POLL_CONTEXT,
        ),
      ),
    ).rejects.toMatchObject({
      code: "response-too-large",
      detail: "delete-circuit-breaker",
    });

    const proposals: string[] = [];
    const approved = connector(provider, {
      config,
      deletePlanApproval: {
        approveDeletePlan(proposal) {
          proposals.push(proposal.planId);
          return { approved: true, planId: proposal.planId };
        },
      },
    });
    const pages = await collect(
      approved.poll(committedCursor(initial), POLL_CONTEXT),
    );
    expect(proposals).toHaveLength(1);
    expect(
      pages
        .flatMap(({ events }) => events)
        .filter(({ type }) => type === "delete"),
    ).toHaveLength(2);
  });

  it("rejects foreign cursors, malformed bodies, oversized bodies, and closed configuration", async () => {
    const provider = new SyntheticNotionProvider();
    await expect(
      collect(
        connector(provider).poll(
          { connectorId: "foreign", position: null, sequence: 1 },
          POLL_CONTEXT,
        ),
      ),
    ).rejects.toMatchObject({ code: "cursor-invalid" });
    await expect(
      collect(
        connector(provider, {
          fetch: async () => textResponse(200, "not-json"),
        }).poll(null, POLL_CONTEXT),
      ),
    ).rejects.toMatchObject({ code: "response-invalid" });
    await expect(
      collect(
        connector(provider, {
          config: baseConfig({ maxResponseBytes: 1_024 }),
          fetch: async () => textResponse(200, "x".repeat(1_025)),
        }).poll(null, POLL_CONTEXT),
      ),
    ).rejects.toMatchObject({ code: "response-too-large" });
    await expect(
      collect(
        connector(provider, {
          config: baseConfig({ maxScanCharacters: 1_024 }),
        }).poll(null, POLL_CONTEXT),
      ),
    ).rejects.toMatchObject({ code: "response-too-large" });
    expect(
      () =>
        new NotionConnector({
          config: {
            ...baseConfig(),
            unexpected: true,
          } as never,
          accessTokens: new SyntheticTokens(),
          fetch: provider.fetch,
          clock: new SyntheticClock(),
          hasher: new StableHasher(),
        }),
    ).toThrowError(expect.objectContaining({ code: "configuration-invalid" }));
  });

  it("declares a closed, OAuth, public-SDK manifest", () => {
    expect(NOTION_CONNECTOR_MANIFEST).toMatchObject({
      connectorType: "memory-cortex.notion",
      authType: "oauth2",
      capabilities: expect.arrayContaining([
        "initial-sync",
        "incremental-sync",
        "deletes",
        "auth-refresh",
      ]),
    });
    expect(
      NOTION_CONNECTOR_MANIFEST.configuration.jsonSchema[
        "additionalProperties"
      ],
    ).toBe(false);
  });
});

async function collect(
  iterable: AsyncIterable<SourcePage>,
): Promise<SourcePage[]> {
  const pages: SourcePage[] = [];
  for await (const page of iterable) pages.push(page);
  return pages;
}

function committedCursor(pages: readonly SourcePage[]): ConnectorCursor {
  const cursor = pages.at(-1)?.checkpoint.cursor;
  if (cursor === undefined) throw new Error("synthetic checkpoint missing");
  return cursor;
}
