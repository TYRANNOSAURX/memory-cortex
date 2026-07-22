import {
  createConnectorInstance,
  type ConnectorAuthorContext,
  type ConnectorCancellationSignal,
  type ConnectorClock,
  type ConnectorHasher,
  type ConnectorIncrementalHasher,
  type ConnectorJsonObject,
  type ConnectorJsonValue,
  type SourceConnector,
} from "@memory-cortex/connector-sdk";

import {
  createSlackConnectorDefinition,
  type SlackAccessTokenProvider,
  type SlackConnectorSettings,
  type SlackFetch,
  type SlackFetchRequest,
  type SlackFetchResponse,
} from "../src/index.js";

export const WORKSPACE_ID = "T000SYNTHETIC";
export const CHANNEL_ID = "C000SYNTHETIC";
export const CREATED = 1_893_456_000;

export class TestClock implements ConnectorClock {
  readonly sleeps: number[] = [];

  now(): Date {
    return new Date("2030-01-01T00:00:00.000Z");
  }

  async sleep(milliseconds: number): Promise<void> {
    this.sleeps.push(milliseconds);
  }
}

export class TestHasher implements ConnectorHasher {
  create(): ConnectorIncrementalHasher {
    const chunks: number[] = [];
    return {
      update(value) {
        chunks.push(...value);
      },
      async digest() {
        return digestText(chunks.join(","));
      },
    };
  }

  async digestJson(value: ConnectorJsonValue): Promise<string> {
    return digestText(canonical(value));
  }
}

export class TestHeaders {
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

export class TestResponse implements SlackFetchResponse {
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

export interface SlackMessageFixture {
  readonly type: "message";
  readonly ts: string;
  readonly text: string;
  readonly user?: string;
  readonly thread_ts?: string;
  readonly reply_count?: number;
  readonly latest_reply?: string;
  readonly edited?: { readonly ts: string };
}

interface QueuedFailure {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, string>>;
}

export class SyntheticSlackApi {
  readonly calls: {
    readonly method: string;
    readonly request: SlackFetchRequest;
  }[] = [];
  readonly channel: Record<string, unknown> = {
    id: CHANNEL_ID,
    name: "synthetic-channel",
    created: CREATED,
    updated: CREATED * 1_000,
    creator: "U000SYNTHETIC",
    is_channel: true,
    is_private: false,
    is_archived: false,
    is_member: true,
    is_shared: false,
    topic: { value: "Synthetic topic" },
    purpose: { value: "Synthetic purpose" },
  };
  messages: SlackMessageFixture[];
  limited = false;
  readonly #failures = new Map<string, QueuedFailure[]>();

  constructor(messages: readonly SlackMessageFixture[] = [rootMessage()]) {
    this.messages = [...messages];
  }

  queueFailure(method: string, failure: QueuedFailure): void {
    const queue = this.#failures.get(method) ?? [];
    queue.push(failure);
    this.#failures.set(method, queue);
  }

  add(message: SlackMessageFixture): void {
    this.messages.push(message);
  }

  remove(ts: string): void {
    this.messages = this.messages.filter(
      (message) => message.ts !== ts && message.thread_ts !== ts,
    );
  }

  readonly fetch: SlackFetch = async (url, request) => {
    const parsed = new URL(url);
    const method = parsed.pathname.replace("/api/", "");
    this.calls.push({ method, request });
    const failure = this.#failures.get(method)?.shift();
    if (failure !== undefined) {
      return jsonResponse(failure.status, failure.body, failure.headers ?? {});
    }
    if (method === "auth.test") {
      return jsonResponse(200, { ok: true, team_id: WORKSPACE_ID });
    }
    if (method === "conversations.info") {
      if (parsed.searchParams.get("channel") !== CHANNEL_ID) {
        return jsonResponse(200, { ok: false, error: "channel_not_found" });
      }
      return jsonResponse(200, { ok: true, channel: this.channel });
    }
    if (method === "conversations.history") {
      const roots = this.messages
        .filter(
          (message) =>
            message.thread_ts === undefined || message.thread_ts === message.ts,
        )
        .sort((left, right) => right.ts.localeCompare(left.ts));
      return pagedResponse(parsed, roots, this.limited);
    }
    if (method === "conversations.replies") {
      const rootTs = parsed.searchParams.get("ts");
      const thread = this.messages
        .filter(
          (message) => message.ts === rootTs || message.thread_ts === rootTs,
        )
        .sort((left, right) => left.ts.localeCompare(right.ts));
      if (thread.length === 0) {
        return jsonResponse(200, { ok: false, error: "thread_not_found" });
      }
      return pagedResponse(parsed, thread, false);
    }
    return jsonResponse(200, { ok: false, error: "unknown_method" });
  };
}

export function rootMessage(
  ts = "1893456000.000001",
  text = "Synthetic root",
): SlackMessageFixture {
  return {
    type: "message",
    ts,
    text,
    user: "U000SYNTHETIC",
  };
}

export function replyMessage(
  rootTs: string,
  ts = "1893456001.000001",
): SlackMessageFixture {
  return {
    type: "message",
    ts,
    thread_ts: rootTs,
    text: "Synthetic reply",
    user: "U000SYNTHETIC",
  };
}

export function threadedRoot(
  rootTs = "1893456000.000001",
  latestReply = "1893456001.000001",
): SlackMessageFixture {
  return {
    ...rootMessage(rootTs),
    reply_count: 1,
    latest_reply: latestReply,
  };
}

export function settings(
  overrides: Partial<SlackConnectorSettings> = {},
): SlackConnectorSettings {
  return {
    workspaceId: WORKSPACE_ID,
    channelIds: [CHANNEL_ID],
    source: "slack-synthetic",
    pageSize: 15,
    maxPagesPerPoll: 100,
    maxThrottleRetries: 0,
    ...overrides,
  } as SlackConnectorSettings;
}

export function connector(
  api: SyntheticSlackApi,
  options: {
    readonly settings?: SlackConnectorSettings;
    readonly accessTokens?: SlackAccessTokenProvider;
    readonly clock?: TestClock;
    readonly instanceId?: string;
    readonly fetch?: SlackFetch;
    readonly deleteBatchApproval?: Parameters<
      typeof createSlackConnectorDefinition
    >[0]["deleteBatchApproval"];
  } = {},
): SourceConnector {
  const definition = createSlackConnectorDefinition({
    accessTokens: options.accessTokens ?? tokenProvider(),
    fetch: options.fetch ?? api.fetch,
    ...(options.deleteBatchApproval === undefined
      ? {}
      : { deleteBatchApproval: options.deleteBatchApproval }),
  });
  return createConnectorInstance(definition, {
    instanceId: options.instanceId ?? "slack-synthetic-installation",
    settings: (options.settings ?? settings()) as ConnectorJsonObject,
    context: context(options.clock),
  });
}

export function tokenProvider(
  refreshes: boolean[] = [],
): SlackAccessTokenProvider {
  return {
    async getAccessToken({ forceRefresh }) {
      refreshes.push(forceRefresh);
      return "synthetic-slack-access-value";
    },
  };
}

export function context(clock = new TestClock()): ConnectorAuthorContext {
  return {
    clock,
    hasher: new TestHasher(),
    credentials: {
      async withSecret(_name, operation) {
        const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        try {
          return await operation(bytes);
        } finally {
          bytes.fill(0);
        }
      },
    },
  };
}

export class CancellationController {
  readonly signal: ConnectorCancellationSignal;
  #cancel!: () => void;

  constructor() {
    let cancelled = false;
    let resolveWait!: () => void;
    const wait = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    this.signal = {
      get cancelled() {
        return cancelled;
      },
      wait: () => wait,
    };
    this.#cancel = () => {
      cancelled = true;
      resolveWait();
    };
  }

  cancel(): void {
    this.#cancel();
  }
}

export function jsonResponse(
  status: number,
  body: Readonly<Record<string, unknown>>,
  headers: Readonly<Record<string, string>> = {},
): TestResponse {
  return new TestResponse(status, JSON.stringify(body), headers);
}

function pagedResponse(
  url: URL,
  values: readonly SlackMessageFixture[],
  limited: boolean,
): TestResponse {
  const limit = Number(url.searchParams.get("limit") ?? "15");
  const cursor = url.searchParams.get("cursor");
  const offset = cursor === null ? 0 : Number(cursor.replace("cursor-", ""));
  const page = values.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < values.length;
  return jsonResponse(200, {
    ok: true,
    messages: page,
    has_more: hasMore,
    is_limited: limited,
    response_metadata: { next_cursor: hasMore ? `cursor-${nextOffset}` : "" },
  });
}

function digestText(value: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Readonly<Record<string, unknown>>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(",")}}`;
}
