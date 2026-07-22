import { describe, expect, it } from "vitest";

import type {
  ConnectorClock as Clock,
  ConnectorCursor,
  ConnectorHasher as Hasher,
  ConnectorIncrementalHasher as IncrementalHasher,
  ConnectorJsonValue as JsonValue,
  ConnectorPollContext,
  SourcePage,
} from "@memory-cortex/connector-sdk";

import {
  createGmailFetch,
  GmailMailConnector,
  type GmailAccessTokenProvider,
  type GmailConnectorConfig,
  type GmailFetch,
  type GmailFetchResponse,
  type GmailResponseHeaders,
} from "../src/index.js";

const environment =
  (
    globalThis as {
      readonly process?: {
        readonly env?: Readonly<Record<string, string | undefined>>;
      };
    }
  ).process?.env ?? {};
const LIVE_MODULE = environment["MEMORY_CORTEX_GMAIL_LIVE_FIXTURE"];
const LIVE_CONFIRMATION = environment["MEMORY_CORTEX_GMAIL_LIVE"];
const LIVE_DISPOSABLE_ACKNOWLEDGEMENT =
  environment["MEMORY_CORTEX_GMAIL_LIVE_DISPOSABLE_ACK"];
const POLL_CONTEXT: ConnectorPollContext = Object.freeze({
  cancellation: Object.freeze({
    cancelled: false,
    wait: () => new Promise<void>(() => undefined),
  }),
});

export interface GmailDisposableMailboxDriver {
  prepare(): Promise<void>;
  waitForPropagation(): Promise<void>;
  deliverNewMessage(): Promise<void>;
  removeTrackedLabel(): Promise<void>;
  deliverDeletionCandidate(): Promise<void>;
  deleteDeletionCandidate(): Promise<"supported" | "unsupported">;
  cleanup(): Promise<void>;
}

export interface GmailLiveFixture {
  readonly config: GmailConnectorConfig;
  readonly accessTokens: GmailAccessTokenProvider;
  /** Returns an expired token for the first call and a valid token on refresh. */
  readonly expiredAccessTokens: GmailAccessTokenProvider;
  readonly mailbox: GmailDisposableMailboxDriver;
}

export function gmailLiveEnabled(
  values: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    values["MEMORY_CORTEX_GMAIL_LIVE"] === "1" &&
    values["MEMORY_CORTEX_GMAIL_LIVE_DISPOSABLE_ACK"] === "1" &&
    typeof values["MEMORY_CORTEX_GMAIL_LIVE_FIXTURE"] === "string" &&
    values["MEMORY_CORTEX_GMAIL_LIVE_FIXTURE"]!.length > 0
  );
}

export async function runGmailLiveGate(
  fixture: GmailLiveFixture,
): Promise<void> {
  validateLiveFixture(fixture);
  const fetch = createGmailFetch();
  const clock = new LiveClock();
  const hasher = new LiveHasher();
  const connector = (accessTokens: GmailAccessTokenProvider) =>
    new GmailMailConnector({
      config: fixture.config,
      accessTokens,
      fetch,
      clock,
      hasher,
    });

  await driverCall("prepare", () => fixture.mailbox.prepare());
  try {
    const initial = await collect(
      connector(fixture.accessTokens).poll(null, POLL_CONTEXT),
    );
    requireEvent(initial, "upsert", "initial");
    let cursor = committedCursor(initial);

    // A new connector instance must accept the committed cursor after restart.
    const restarted = await collect(
      connector(fixture.accessTokens).poll(cursor, POLL_CONTEXT),
    );
    cursor = committedCursor(restarted);

    await driverCall("deliver", () => fixture.mailbox.deliverNewMessage());
    await driverCall("wait", () => fixture.mailbox.waitForPropagation());
    const delivered = await collect(
      connector(fixture.accessTokens).poll(cursor, POLL_CONTEXT),
    );
    requireEvent(delivered, "upsert", "delivery");
    cursor = committedCursor(delivered);

    await driverCall("remove-label", () =>
      fixture.mailbox.removeTrackedLabel(),
    );
    await driverCall("wait", () => fixture.mailbox.waitForPropagation());
    const moved = await collect(
      connector(fixture.accessTokens).poll(cursor, POLL_CONTEXT),
    );
    requireEvent(moved, "delete", "label-removal");
    cursor = committedCursor(moved);

    await driverCall("deliver-delete-candidate", () =>
      fixture.mailbox.deliverDeletionCandidate(),
    );
    await driverCall("wait", () => fixture.mailbox.waitForPropagation());
    const deletionCandidate = await collect(
      connector(fixture.accessTokens).poll(cursor, POLL_CONTEXT),
    );
    requireEvent(deletionCandidate, "upsert", "deletion-candidate");
    cursor = committedCursor(deletionCandidate);
    const deletionSupport = await driverCall("delete-candidate", () =>
      fixture.mailbox.deleteDeletionCandidate(),
    );
    if (deletionSupport === "supported") {
      await driverCall("wait", () => fixture.mailbox.waitForPropagation());
      const deleted = await collect(
        connector(fixture.accessTokens).poll(cursor, POLL_CONTEXT),
      );
      requireEvent(deleted, "delete", "provider-deletion");
    }

    const refreshes: boolean[] = [];
    const refreshProvider: GmailAccessTokenProvider = {
      async getAccessToken(request) {
        refreshes.push(request.forceRefresh);
        return fixture.expiredAccessTokens.getAccessToken(request);
      },
    };
    await collect(connector(refreshProvider).poll(null, POLL_CONTEXT));
    if (!refreshes.includes(false) || !refreshes.includes(true)) {
      throw liveFailure("expired-auth-refresh");
    }

    await runFailureClassifications(fixture.config, hasher);
  } finally {
    await driverCall("cleanup", () => fixture.mailbox.cleanup());
  }
}

describe("Gmail opt-in live harness", () => {
  it("requires both the explicit confirmation and fixture-module variables", () => {
    expect(gmailLiveEnabled({})).toBe(false);
    expect(gmailLiveEnabled({ MEMORY_CORTEX_GMAIL_LIVE: "1" })).toBe(false);
    expect(
      gmailLiveEnabled({
        MEMORY_CORTEX_GMAIL_LIVE_DISPOSABLE_ACK: "1",
        MEMORY_CORTEX_GMAIL_LIVE_FIXTURE: "fixture-module",
      }),
    ).toBe(false);
    expect(
      gmailLiveEnabled({
        MEMORY_CORTEX_GMAIL_LIVE: "1",
        MEMORY_CORTEX_GMAIL_LIVE_DISPOSABLE_ACK: "1",
        MEMORY_CORTEX_GMAIL_LIVE_FIXTURE: "fixture-module",
      }),
    ).toBe(true);
  });

  it("uses fixed diagnostics that cannot retain driver or token text", async () => {
    const canary = generatedCanary(31);
    const fixture = syntheticFixture({
      async prepare() {
        throw new Error(canary);
      },
    });
    let failure: unknown;
    try {
      await runGmailLiveGate(fixture);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      message: "Gmail live mailbox prepare failed",
    });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });
});

it.runIf(
  gmailLiveEnabled({
    MEMORY_CORTEX_GMAIL_LIVE: LIVE_CONFIRMATION,
    MEMORY_CORTEX_GMAIL_LIVE_DISPOSABLE_ACK: LIVE_DISPOSABLE_ACKNOWLEDGEMENT,
    MEMORY_CORTEX_GMAIL_LIVE_FIXTURE: LIVE_MODULE,
  }),
)(
  "passes the disposable Gmail mailbox acceptance gate",
  async () => {
    if (LIVE_MODULE === undefined) return;
    let fixture: GmailLiveFixture;
    try {
      const loaded: unknown = await import(LIVE_MODULE);
      if (!isRecord(loaded)) throw new Error("invalid fixture");
      fixture = loaded["fixture"] as GmailLiveFixture;
    } catch {
      throw liveFailure("fixture-load");
    }
    await runGmailLiveGate(fixture);
  },
  300_000,
);

async function runFailureClassifications(
  baseConfig: GmailConnectorConfig,
  hasher: Hasher,
): Promise<void> {
  const clock = new LiveClock();
  const accessTokens: GmailAccessTokenProvider = {
    getAccessToken: async () => generatedCanary(41),
  };
  const connector = (fetch: GmailFetch, config: GmailConnectorConfig) =>
    new GmailMailConnector({ config, fetch, accessTokens, hasher, clock });
  const config = {
    ...baseConfig,
    maxThrottleRetries: 1,
    maxResponseBytes: 4_096,
    maxResponseChars: 4_096,
    maxDecodedMimeBytes: 64,
  };

  const throttled = connector(
    async () => syntheticResponse(429, "ignored", { "Retry-After": "0" }),
    config,
  );
  await expectCode(throttled, "throttled");

  const malformed = connector(
    queuedFetch([
      syntheticResponse(200, JSON.stringify({ historyId: "100" })),
      syntheticResponse(
        200,
        JSON.stringify({ messages: [{ id: "malformed" }] }),
      ),
      syntheticResponse(
        200,
        JSON.stringify(gmailMessage(base64Url("valid"), "A=")),
      ),
    ]),
    config,
  );
  await expectCode(malformed, "response-invalid");

  const oversized = connector(
    queuedFetch([
      syntheticResponse(200, JSON.stringify({ historyId: "101" })),
      syntheticResponse(
        200,
        JSON.stringify({ messages: [{ id: "malformed" }] }),
      ),
      syntheticResponse(
        200,
        JSON.stringify(gmailMessage(base64Url("x".repeat(65)))),
      ),
    ]),
    config,
  );
  await expectCode(oversized, "response-too-large");
}

async function expectCode(
  connector: GmailMailConnector,
  expected: string,
): Promise<void> {
  let code: string | undefined;
  try {
    await collect(connector.poll(null, POLL_CONTEXT));
  } catch (error) {
    if (isRecord(error) && typeof error["code"] === "string") {
      code = error["code"];
    }
  }
  if (code !== expected) throw liveFailure(`classification-${expected}`);
}

function requireEvent(
  pages: readonly SourcePage[],
  type: "delete" | "upsert",
  stage: string,
): void {
  if (!pages.some((page) => page.events.some((event) => event.type === type))) {
    throw liveFailure(stage);
  }
}

function committedCursor(pages: readonly SourcePage[]): ConnectorCursor {
  const cursor = pages.at(-1)?.checkpoint.cursor;
  if (cursor === undefined) throw liveFailure("checkpoint");
  return cursor;
}

async function collect(
  iterable: AsyncIterable<SourcePage>,
): Promise<SourcePage[]> {
  const pages: SourcePage[] = [];
  for await (const page of iterable) pages.push(page);
  return pages;
}

async function driverCall<T>(
  stage: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new Error(`Gmail live mailbox ${stage} failed`);
  }
}

class LiveClock implements Clock {
  now(): Date {
    return new Date();
  }

  sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }
}

class LiveHasher implements Hasher {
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

class SyntheticHeaders implements GmailResponseHeaders {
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
  body: string,
  headers: Readonly<Record<string, string>> = {},
): GmailFetchResponse {
  const bytes = new TextEncoder().encode(body);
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

function queuedFetch(responses: readonly GmailFetchResponse[]): GmailFetch {
  const queue = [...responses];
  return async () => {
    const response = queue.shift();
    if (response === undefined) throw liveFailure("synthetic-fetch");
    return response;
  };
}

function gmailMessage(data: string, override = data): Record<string, unknown> {
  return {
    id: "malformed",
    threadId: "thread-malformed",
    labelIds: ["Label_live_synthetic"],
    historyId: "102",
    internalDate: "1768478400000",
    payload: {
      mimeType: "text/plain",
      headers: [],
      body: { data: override },
    },
  };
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

function validateLiveFixture(
  value: unknown,
): asserts value is GmailLiveFixture {
  if (
    !isRecord(value) ||
    !isRecord(value["config"]) ||
    !isRecord(value["accessTokens"]) ||
    typeof value["accessTokens"]["getAccessToken"] !== "function" ||
    !isRecord(value["expiredAccessTokens"]) ||
    typeof value["expiredAccessTokens"]["getAccessToken"] !== "function" ||
    !isRecord(value["mailbox"]) ||
    typeof value["mailbox"]["prepare"] !== "function" ||
    typeof value["mailbox"]["waitForPropagation"] !== "function" ||
    typeof value["mailbox"]["deliverNewMessage"] !== "function" ||
    typeof value["mailbox"]["removeTrackedLabel"] !== "function" ||
    typeof value["mailbox"]["deliverDeletionCandidate"] !== "function" ||
    typeof value["mailbox"]["deleteDeletionCandidate"] !== "function" ||
    typeof value["mailbox"]["cleanup"] !== "function"
  ) {
    throw liveFailure("fixture-shape");
  }
}

function liveFailure(stage: string): Error {
  return new Error(`Gmail live acceptance ${stage} failed`);
}

function syntheticFixture(
  mailboxOverrides: Partial<GmailDisposableMailboxDriver>,
): GmailLiveFixture {
  const mailbox: GmailDisposableMailboxDriver = {
    prepare: async () => undefined,
    waitForPropagation: async () => undefined,
    deliverNewMessage: async () => undefined,
    removeTrackedLabel: async () => undefined,
    deliverDeletionCandidate: async () => undefined,
    deleteDeletionCandidate: async () => "unsupported",
    cleanup: async () => undefined,
    ...mailboxOverrides,
  };
  return {
    config: {
      connectorInstanceId: "gmail-live-synthetic",
      userId: "me",
      labelId: "Label_live_synthetic",
      source: "gmail-live-synthetic",
    },
    accessTokens: { getAccessToken: async () => generatedCanary(51) },
    expiredAccessTokens: {
      getAccessToken: async () => generatedCanary(52),
    },
    mailbox,
  };
}

function generatedCanary(seed: number): string {
  let output = "";
  for (let index = 0; index < 48; index += 1) {
    output += String.fromCharCode(65 + ((seed * 19 + index * 5) % 26));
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
