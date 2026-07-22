import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type {
  ConnectorCancellationSignal,
  ConnectorClock,
  ConnectorCursor,
  ConnectorHasher,
  ConnectorIncrementalHasher,
  ConnectorJsonValue,
  SourceConnector,
  SourcePage,
} from "@memory-cortex/connector-sdk";
import { runConnectorConformance } from "@memory-cortex/connector-sdk/testing";

import {
  CALDAV_CONNECTOR_MANIFEST,
  CALDAV_CONNECTOR_TYPE,
  CalDavCalendarConnector,
  CalDavConnectorError,
  type CalDavConnectorConfig,
  type CalDavDeleteBatchApproval,
  type CalDavFetch,
  type CalDavFetchRequest,
  type CalDavFetchResponse,
} from "../src/index.js";

const COLLECTION = "https://calendar.synthetic.invalid/calendars/user/main/";
const OWNER_EMAIL = ["owner", "synthetic.invalid"].join("@");
const GUEST_EMAIL = ["guest", "synthetic.invalid"].join("@");
const NEVER_CANCELLED: ConnectorCancellationSignal = Object.freeze({
  cancelled: false,
  wait: () => new Promise<void>(() => undefined),
});

class TestClock implements ConnectorClock {
  readonly sleeps: number[] = [];

  now(): Date {
    return new Date("2026-01-15T12:00:00.000Z");
  }

  async sleep(milliseconds: number): Promise<void> {
    this.sleeps.push(milliseconds);
  }
}

class StableHasher implements ConnectorHasher {
  create(): ConnectorIncrementalHasher {
    const hash = createHash("sha256");
    return {
      update(chunk) {
        hash.update(chunk);
      },
      async digest() {
        return hash.digest("hex");
      },
    };
  }

  async digestJson(value: ConnectorJsonValue): Promise<string> {
    return createHash("sha256").update(canonical(value)).digest("hex");
  }
}

class Headers {
  readonly #headers: Readonly<Record<string, string>>;

  constructor(headers: Readonly<Record<string, string>> = {}) {
    this.#headers = Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
    );
  }

  get(name: string): string | null {
    return this.#headers[name.toLowerCase()] ?? null;
  }
}

class Response implements CalDavFetchResponse {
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
  readonly request: CalDavFetchRequest;
}

class FetchQueue {
  readonly calls: FetchCall[] = [];
  readonly #responses: CalDavFetchResponse[];

  constructor(responses: readonly CalDavFetchResponse[]) {
    this.#responses = [...responses];
  }

  readonly fetch: CalDavFetch = async (url, request) => {
    this.calls.push({ url, request });
    const response = this.#responses.shift();
    if (response === undefined) throw new Error("missing synthetic response");
    return response;
  };
}

function config(
  overrides: Partial<CalDavConnectorConfig> = {},
): CalDavConnectorConfig {
  return {
    connectorInstanceId: "caldav-synthetic",
    collectionUrl: COLLECTION,
    source: "calendar-synthetic",
    maxThrottleRetries: 0,
    ...overrides,
  };
}

function connector(
  fetch: CalDavFetch,
  options: {
    readonly config?: CalDavConnectorConfig;
    readonly clock?: TestClock;
    readonly authorizations?: string[];
    readonly forceRefreshes?: boolean[];
    readonly approval?: CalDavDeleteBatchApproval;
  } = {},
): CalDavCalendarConnector {
  const authorizations = options.authorizations ?? ["Bearer synthetic-token"];
  const forceRefreshes = options.forceRefreshes ?? [];
  let index = 0;
  return new CalDavCalendarConnector({
    config: options.config ?? config(),
    clock: options.clock ?? new TestClock(),
    hasher: new StableHasher(),
    fetch,
    ...(options.approval === undefined
      ? {}
      : { deleteBatchApproval: options.approval }),
    authorization: {
      async getAuthorization({ forceRefresh }) {
        forceRefreshes.push(forceRefresh);
        const value =
          authorizations[Math.min(index, authorizations.length - 1)];
        index += 1;
        if (value === undefined) throw new Error("missing authorization");
        return value;
      },
    },
  });
}

function calendarData(
  uid: string,
  summary: string,
  description = "Synthetic description",
): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    "DTSTAMP:20260115T120000Z",
    "DTSTART:20260116T180000Z",
    "DTEND:20260116T190000Z",
    `SUMMARY:${summary}`,
    `DESCRIPTION:${description}`,
    "LOCATION:Synthetic room",
    `ORGANIZER:mailto:${OWNER_EMAIL}`,
    `ATTENDEE:mailto:${GUEST_EMAIL}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

function multistatus(
  token: string,
  changes: readonly (
    | {
        readonly kind: "changed";
        readonly href: string;
        readonly etag: string;
        readonly data: string;
      }
    | { readonly kind: "removed"; readonly href: string }
    | { readonly kind: "forbidden"; readonly href: string }
  )[],
): string {
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${changes
    .map((change) => {
      const href = `<D:href>${escapeXml(change.href)}</D:href>`;
      if (change.kind === "removed") {
        return `<D:response>${href}<D:status>HTTP/1.1 404 Not Found</D:status></D:response>`;
      }
      if (change.kind === "forbidden") {
        return `<D:response>${href}<D:status>HTTP/1.1 403 Forbidden</D:status></D:response>`;
      }
      return `<D:response>${href}<D:propstat><D:prop><D:getetag>${escapeXml(change.etag)}</D:getetag><C:calendar-data>${escapeXml(change.data)}</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
    })
    .join("")}<D:sync-token>${escapeXml(token)}</D:sync-token></D:multistatus>`;
}

async function pages(
  source: SourceConnector,
  cursor: ConnectorCursor | null = null,
): Promise<SourcePage[]> {
  const output: SourcePage[] = [];
  for await (const page of source.poll(cursor, {
    cancellation: NEVER_CANCELLED,
  })) {
    output.push(page);
  }
  return output;
}

function statefulFixture(): {
  readonly connector: CalDavCalendarConnector;
  advanceIncremental(): void;
  advanceDelete(): Promise<string>;
} {
  let state = 1;
  const hasher = new StableHasher();
  const fetch: CalDavFetch = async (_url, request) => {
    const requested =
      /<D:sync-token>(.*?)<\/D:sync-token>/u.exec(request.body)?.[1] ?? "";
    if (requested === "") {
      return new Response(
        207,
        multistatus("token-1", [
          {
            kind: "changed",
            href: "/calendars/user/main/a.ics",
            etag: '"a-1"',
            data: calendarData("uid-a", "Initial event"),
          },
        ]),
      );
    }
    if (state >= 2 && requested === "token-1") {
      return new Response(
        207,
        multistatus("token-2", [
          {
            kind: "changed",
            href: "/calendars/user/main/b.ics",
            etag: '"b-1"',
            data: calendarData("uid-b", "Incremental event"),
          },
        ]),
      );
    }
    if (state >= 3 && requested === "token-2") {
      return new Response(
        207,
        multistatus("token-3", [
          { kind: "removed", href: "/calendars/user/main/a.ics" },
        ]),
      );
    }
    return new Response(207, multistatus(`token-${state}`, []));
  };
  return {
    connector: connector(fetch),
    advanceIncremental() {
      state = 2;
    },
    async advanceDelete() {
      state = 3;
      const digest = await hasher.digestJson({
        domain: "memory-cortex:caldav:external-id:v1",
        connectorInstanceId: "caldav-synthetic",
        href: "/calendars/user/main/a.ics",
      });
      return `caldav:${digest}`;
    },
  };
}

describe("CalDavCalendarConnector", () => {
  it("probes scoped auth for ready, refresh, reauth, permission, and cancellation", async () => {
    const readyResponse = new Response(207, multistatus("ready-token", []));
    const readyQueue = new FetchQueue([readyResponse]);
    await expect(
      connector(readyQueue.fetch).authenticate({
        cancellation: NEVER_CANCELLED,
      }),
    ).resolves.toEqual({
      status: "ready",
      secretRefs: [],
      metadata: { protocol: "caldav", sync: "DAV:sync-collection" },
    });
    expect(readyQueue.calls).toHaveLength(1);
    expect(readyResponse.cancelled).toBe(1);

    const forceRefreshes: boolean[] = [];
    const expired = new Response(401, "private provider body");
    const refreshed = new Response(207, multistatus("refreshed-token", []));
    await expect(
      connector(new FetchQueue([expired, refreshed]).fetch, {
        forceRefreshes,
      }).authenticate({ cancellation: NEVER_CANCELLED }),
    ).resolves.toMatchObject({ status: "ready" });
    expect(forceRefreshes).toEqual([false, true]);
    expect(expired.cancelled).toBe(1);
    expect(refreshed.cancelled).toBe(1);

    await expect(
      connector(
        new FetchQueue([new Response(401, ""), new Response(401, "")]).fetch,
      ).authenticate({ cancellation: NEVER_CANCELLED }),
    ).resolves.toEqual({
      status: "reauth-required",
      secretRefs: [],
      metadata: {},
    });
    await expect(
      connector(new FetchQueue([new Response(403, "")]).fetch).authenticate({
        cancellation: NEVER_CANCELLED,
      }),
    ).rejects.toMatchObject({ code: "permission-denied", retryable: false });

    const cancelled: ConnectorCancellationSignal = Object.freeze({
      cancelled: true,
      wait: async () => undefined,
    });
    const cancelledQueue = new FetchQueue([]);
    await expect(
      connector(cancelledQueue.fetch).authenticate({ cancellation: cancelled }),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
    expect(cancelledQueue.calls).toHaveLength(0);
  });

  it("declares the public connector contract", () => {
    expect(CALDAV_CONNECTOR_TYPE).toBe("memory-cortex.caldav");
    expect(CALDAV_CONNECTOR_MANIFEST.authType).toBe("password");
    expect(CALDAV_CONNECTOR_MANIFEST.capabilities).toContain("deletes");
  });

  it("normalizes calendar resources and advances a sync token", async () => {
    const queue = new FetchQueue([
      new Response(
        207,
        multistatus("token-next", [
          {
            kind: "changed",
            href: "/calendars/user/main/event.ics",
            etag: '"event-1"',
            data: calendarData(
              "uid-event",
              "Planning meeting",
              "Line one\\nLine two",
            ),
          },
        ]),
        {},
        7,
      ),
    ]);
    const [page] = await pages(connector(queue.fetch));
    expect(page?.events).toHaveLength(1);
    const event = page?.events[0];
    expect(event?.type).toBe("upsert");
    if (event?.type !== "upsert") throw new Error("expected upsert");
    expect(event.document.subject).toBe("Planning meeting");
    expect(event.document.body).toContain("Line one\nLine two");
    expect(event.document.author).toBe(OWNER_EMAIL);
    expect(event.document.recipients).toEqual([GUEST_EMAIL]);
    expect(event.document.timestamp).toBe("2026-01-15T12:00:00.000Z");
    expect(page?.checkpoint.cursor.position).toMatchObject({
      kind: "caldav-sync-collection",
      syncToken: "token-next",
    });
    expect(queue.calls[0]?.request.body).toContain(
      "<D:sync-token></D:sync-token>",
    );
  });

  it("emits only authoritative 404 removals as deletes", async () => {
    const queue = new FetchQueue([
      new Response(
        207,
        multistatus("token-delete", [
          { kind: "removed", href: "/calendars/user/main/old.ics" },
        ]),
      ),
    ]);
    const [page] = await pages(connector(queue.fetch));
    expect(page?.events[0]?.type).toBe("delete");
  });

  it("fails closed on permission loss instead of deleting", async () => {
    const queue = new FetchQueue([
      new Response(
        207,
        multistatus("token-forbidden", [
          { kind: "forbidden", href: "/calendars/user/main/private.ics" },
        ]),
      ),
    ]);
    await expect(pages(connector(queue.fetch))).rejects.toMatchObject({
      code: "permission-denied",
    });
  });

  it("refreshes once on 401 then classifies reauthorization", async () => {
    const forceRefreshes: boolean[] = [];
    const first = new Response(401, "");
    const second = new Response(401, "");
    const queue = new FetchQueue([first, second]);
    await expect(
      pages(connector(queue.fetch, { forceRefreshes })),
    ).rejects.toMatchObject({
      code: "authentication-failed",
      retryable: false,
    });
    expect(forceRefreshes).toEqual([false, true]);
    expect(first.cancelled).toBe(1);
    expect(second.cancelled).toBe(1);
  });

  it("honors bounded Retry-After before a successful retry", async () => {
    const clock = new TestClock();
    const queue = new FetchQueue([
      new Response(429, "", { "Retry-After": "2" }),
      new Response(207, multistatus("token-ok", [])),
    ]);
    await pages(
      connector(queue.fetch, {
        clock,
        config: config({ maxThrottleRetries: 1, maxRetryAfterMs: 5_000 }),
      }),
    );
    expect(clock.sleeps).toEqual([2_000]);
  });

  it("rejects hostile member URLs and XML entity declarations", async () => {
    const hostile = new FetchQueue([
      new Response(
        207,
        multistatus("token-hostile", [
          {
            kind: "changed",
            href: "https://attacker.invalid/event.ics",
            etag: '"x"',
            data: calendarData("uid-x", "Hostile"),
          },
        ]),
      ),
    ]);
    await expect(pages(connector(hostile.fetch))).rejects.toMatchObject({
      code: "hostile-link",
    });

    const entity = new FetchQueue([
      new Response(
        207,
        '<!DOCTYPE x [<!ENTITY leak SYSTEM "file:///etc/passwd">]><D:multistatus xmlns:D="DAV:"><D:sync-token>t</D:sync-token></D:multistatus>',
      ),
    ]);
    await expect(pages(connector(entity.fetch))).rejects.toMatchObject({
      code: "response-invalid",
    });
  });

  it("bounds response bodies and cancels the transport", async () => {
    const response = new Response(207, "x".repeat(2_000), {}, 128);
    const queue = new FetchQueue([response]);
    await expect(
      pages(
        connector(queue.fetch, {
          config: config({ maxResponseBytes: 1_024 }),
        }),
      ),
    ).rejects.toMatchObject({ code: "response-too-large" });
    expect(response.cancelled).toBeGreaterThan(0);
  });

  it("requires an exact runtime approval for large delete batches", async () => {
    const response = () =>
      new Response(
        207,
        multistatus("token-mass", [
          { kind: "removed", href: "/calendars/user/main/a.ics" },
          { kind: "removed", href: "/calendars/user/main/b.ics" },
        ]),
      );
    await expect(
      pages(
        connector(new FetchQueue([response()]).fetch, {
          config: config({ deleteCircuitBreakerThreshold: 2 }),
        }),
      ),
    ).rejects.toMatchObject({
      code: "permission-denied",
      detail: "delete-circuit-breaker",
    });

    const approval: CalDavDeleteBatchApproval = {
      approveDeleteBatch(proposal) {
        return {
          proposalVersion: 1,
          connectorInstanceId: proposal.connectorInstanceId,
          digest: proposal.digest,
        };
      },
    };
    const [approved] = await pages(
      connector(new FetchQueue([response()]).fetch, {
        config: config({ deleteCircuitBreakerThreshold: 2 }),
        approval,
      }),
    );
    expect(approved?.events).toHaveLength(2);
  });

  it("rejects malformed cursors and insecure endpoint configuration", async () => {
    const queue = new FetchQueue([]);
    const source = connector(queue.fetch);
    const badCursor: ConnectorCursor = {
      connectorId: source.instanceId,
      sequence: 1,
      position: { kind: "wrong" },
    };
    await expect(pages(source, badCursor)).rejects.toMatchObject({
      code: "cursor-invalid",
    });
    expect(() =>
      connector(queue.fetch, {
        config: config({ collectionUrl: "http://calendar.example.test/main" }),
      }),
    ).toThrow(CalDavConnectorError);
  });

  it("passes the public SDK conformance suite", async () => {
    const report = await runConnectorConformance({
      createSubject() {
        const subject = statefulFixture();
        return {
          connector: subject.connector,
          crashAfterApplyAtSequence: 1,
          advanceIncremental: () => subject.advanceIncremental(),
          advanceDelete: () => subject.advanceDelete(),
        };
      },
      source: {
        authenticationFailed: {
          create: () =>
            connector(
              new FetchQueue([new Response(401, ""), new Response(401, "")])
                .fetch,
            ),
          operation: "poll",
          retryable: false,
        },
        throttled: {
          create: () =>
            connector(
              new FetchQueue([new Response(429, "", { "Retry-After": "2" })])
                .fetch,
            ),
          operation: "poll",
          retryable: true,
          retryAfterMs: 2_000,
        },
        reauthorization: () =>
          connector(
            new FetchQueue([new Response(401, ""), new Response(401, "")])
              .fetch,
          ),
        cursorRecovery: {
          create: () => statefulFixture().connector,
          cursor: {
            connectorId: "caldav-synthetic",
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

function canonical(value: ConnectorJsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(",")}}`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}
