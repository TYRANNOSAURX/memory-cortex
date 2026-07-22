import type {
  ConnectorCancellationSignal,
  ConnectorClock,
  ConnectorHasher,
  ConnectorIncrementalHasher,
  ConnectorJsonValue,
  ConnectorPollContext,
} from "@memory-cortex/connector-sdk";

import {
  NotionConnector,
  type NotionAccessTokenProvider,
  type NotionConnectorConfig,
  type NotionFetch,
  type NotionFetchResponse,
} from "../src/index.js";

export const INSTANCE_ID = "notion-synthetic";
export const ROOT_PAGE_ID = "11111111-1111-4111-8111-111111111111";
export const CHILD_PAGE_ID = "22222222-2222-4222-8222-222222222222";
export const DATABASE_ID = "33333333-3333-4333-8333-333333333333";
export const DATA_SOURCE_ID = "44444444-4444-4444-8444-444444444444";
export const ROW_ONE_ID = "55555555-5555-4555-8555-555555555555";
export const ROW_TWO_ID = "66666666-6666-4666-8666-666666666666";
export const TOGGLE_ID = "77777777-7777-4777-8777-777777777777";
export const NESTED_BLOCK_ID = "88888888-8888-4888-8888-888888888888";
export const TOKEN = "synthetic-notion-access-token";

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";
const T2 = "2026-01-03T00:00:00.000Z";

export const POLL_CONTEXT: ConnectorPollContext = Object.freeze({
  cancellation: Object.freeze({
    cancelled: false,
    wait: () => new Promise<void>(() => undefined),
  }),
});

export class SyntheticNotionProvider {
  rootRevision = 0;
  childTrashed = false;
  childLastEdited = T0;
  rowOneTrashed = false;
  readonly calls: Array<{
    readonly method: string;
    readonly path: string;
    readonly body?: unknown;
  }> = [];

  readonly fetch: NotionFetch = async (url, request) => {
    const parsed = new URL(url);
    const body =
      request.body === undefined ? undefined : JSON.parse(request.body);
    this.calls.push({
      method: request.method,
      path: `${parsed.pathname}${parsed.search}`,
      ...(body === undefined ? {} : { body }),
    });

    if (parsed.pathname === "/v1/users/me") {
      return jsonResponse(200, {
        object: "user",
        id: "99999999-9999-4999-8999-999999999999",
        type: "bot",
      });
    }

    const pageId = matchId(parsed.pathname, "/v1/pages/");
    if (pageId !== null) {
      const page = this.#page(pageId);
      return page === null ? jsonResponse(404, {}) : jsonResponse(200, page);
    }

    const databaseId = matchId(parsed.pathname, "/v1/databases/");
    if (databaseId !== null) {
      return databaseId === DATABASE_ID
        ? jsonResponse(200, databaseObject())
        : jsonResponse(404, {});
    }

    const dataSourceId = matchId(parsed.pathname, "/v1/data_sources/");
    if (dataSourceId !== null && !parsed.pathname.endsWith("/query")) {
      return dataSourceId === DATA_SOURCE_ID
        ? jsonResponse(200, dataSourceObject())
        : jsonResponse(404, {});
    }

    const queryId = matchId(parsed.pathname, "/v1/data_sources/", "/query");
    if (queryId !== null) {
      if (queryId !== DATA_SOURCE_ID || !isRecord(body)) {
        return jsonResponse(404, {});
      }
      const pageSize = body["page_size"];
      const cursor = body["start_cursor"];
      if (!Number.isSafeInteger(pageSize)) return jsonResponse(400, {});
      return jsonResponse(
        200,
        paginated(
          [
            ...(this.rowOneTrashed ? [] : [this.#page(ROW_ONE_ID)]),
            this.#page(ROW_TWO_ID),
          ],
          Number(pageSize),
          typeof cursor === "string" ? cursor : undefined,
          "query",
        ),
      );
    }

    const blockId = matchId(parsed.pathname, "/v1/blocks/", "/children");
    if (blockId !== null) {
      const blocks = this.#blocks(blockId);
      if (blocks === null) return jsonResponse(404, {});
      const pageSize = Number(parsed.searchParams.get("page_size"));
      return jsonResponse(
        200,
        paginated(
          blocks,
          pageSize,
          parsed.searchParams.get("start_cursor") ?? undefined,
          `block-${blockId}`,
        ),
      );
    }

    return jsonResponse(404, {});
  };

  advanceRoot(): void {
    this.rootRevision += 1;
  }

  trashChild(): void {
    this.childTrashed = true;
    this.childLastEdited = T2;
  }

  restoreChild(): void {
    this.childTrashed = false;
    this.childLastEdited = T2;
  }

  trashTwoPages(): void {
    this.trashChild();
    this.rowOneTrashed = true;
  }

  #page(id: string): Record<string, unknown> | null {
    if (id === ROOT_PAGE_ID) {
      return pageObject(
        id,
        "Root workspace",
        this.rootRevision === 0 ? T0 : T1,
        false,
        { type: "workspace", workspace: true },
        {
          URL: {
            id: "url",
            type: "url",
            url: "https://example.invalid/root",
          },
        },
      );
    }
    if (id === CHILD_PAGE_ID) {
      return pageObject(
        id,
        "Child page",
        this.childLastEdited,
        this.childTrashed,
        { type: "page_id", page_id: ROOT_PAGE_ID },
      );
    }
    if (id === ROW_ONE_ID || id === ROW_TWO_ID) {
      return pageObject(
        id,
        id === ROW_ONE_ID ? "First row" : "Second row",
        T0,
        id === ROW_ONE_ID && this.rowOneTrashed,
        { type: "data_source_id", data_source_id: DATA_SOURCE_ID },
        {
          Done: { id: "done", type: "checkbox", checkbox: id === ROW_TWO_ID },
          Files: {
            id: "files",
            type: "files",
            files: [
              {
                type: "file",
                name: "fixture.txt",
                file: {
                  url: "https://signed.invalid/capability",
                  expiry_time: T2,
                },
              },
            ],
          },
        },
      );
    }
    return null;
  }

  #blocks(id: string): readonly unknown[] | null {
    if (id === ROOT_PAGE_ID) {
      return [
        paragraphBlock(
          "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          this.rootRevision === 0 ? "Initial root text" : "Edited root text",
          this.rootRevision === 0 ? T0 : T1,
        ),
        {
          object: "block",
          id: TOGGLE_ID,
          type: "toggle",
          last_edited_time: T0,
          in_trash: false,
          has_children: true,
          toggle: { rich_text: rich("Nested section") },
        },
        {
          object: "block",
          id: CHILD_PAGE_ID,
          type: "child_page",
          last_edited_time: this.childLastEdited,
          in_trash: this.childTrashed,
          has_children: true,
          child_page: { title: "Child page" },
        },
        {
          object: "block",
          id: DATABASE_ID,
          type: "child_database",
          last_edited_time: T0,
          in_trash: false,
          has_children: true,
          child_database: { title: "Tasks" },
        },
      ];
    }
    if (id === TOGGLE_ID) {
      return [paragraphBlock(NESTED_BLOCK_ID, "Nested content", T0)];
    }
    if (id === CHILD_PAGE_ID || id === ROW_ONE_ID || id === ROW_TWO_ID) {
      return [];
    }
    return null;
  }
}

export class SyntheticTokens implements NotionAccessTokenProvider {
  readonly calls: boolean[] = [];

  async getAccessToken(request: {
    readonly forceRefresh: boolean;
  }): Promise<string> {
    this.calls.push(request.forceRefresh);
    return TOKEN;
  }
}

export class SyntheticClock implements ConnectorClock {
  readonly sleeps: number[] = [];

  now(): Date {
    return new Date(T0);
  }

  async sleep(milliseconds: number): Promise<void> {
    this.sleeps.push(milliseconds);
  }
}

export class StableHasher implements ConnectorHasher {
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

export function baseConfig(
  overrides: Partial<NotionConnectorConfig> = {},
): NotionConnectorConfig {
  return {
    connectorInstanceId: INSTANCE_ID,
    roots: [{ kind: "page", id: ROOT_PAGE_ID }],
    source: "notion-synthetic",
    pageSize: 1,
    maxPagesPerList: 100,
    maxRequestsPerPoll: 500,
    maxResourcesPerPoll: 100,
    maxBlocksPerPage: 100,
    maxBlockDepth: 10,
    maxBodyChars: 100_000,
    maxResponseBytes: 1_000_000,
    maxResponseChars: 1_000_000,
    maxScanCharacters: 5_000_000,
    maxEventsPerPage: 3,
    maxThrottleRetries: 1,
    maxTransientRetries: 1,
    maxRetryAfterMs: 10_000,
    deleteCircuitBreakerThreshold: 20,
    ...overrides,
  };
}

export function connector(
  provider: SyntheticNotionProvider,
  options: {
    readonly config?: NotionConnectorConfig;
    readonly fetch?: NotionFetch;
    readonly tokens?: NotionAccessTokenProvider;
    readonly clock?: ConnectorClock;
    readonly deletePlanApproval?: ConstructorParameters<
      typeof NotionConnector
    >[0]["deletePlanApproval"];
  } = {},
): NotionConnector {
  return new NotionConnector({
    config: options.config ?? baseConfig(),
    fetch: options.fetch ?? provider.fetch,
    accessTokens: options.tokens ?? new SyntheticTokens(),
    clock: options.clock ?? new SyntheticClock(),
    hasher: new StableHasher(),
    ...(options.deletePlanApproval === undefined
      ? {}
      : { deletePlanApproval: options.deletePlanApproval }),
  });
}

export function jsonResponse(
  status: number,
  value: unknown,
  headers: Readonly<Record<string, string>> = {},
): NotionFetchResponse {
  return textResponse(status, JSON.stringify(value), headers);
}

export function textResponse(
  status: number,
  text: string,
  headers: Readonly<Record<string, string>> = {},
): NotionFetchResponse {
  const bytes = new TextEncoder().encode(text);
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
        if (bytes.length > 1) {
          const split = Math.floor(bytes.length / 2);
          yield bytes.slice(0, split);
          yield bytes.slice(split);
        } else if (bytes.length === 1) {
          yield bytes;
        }
      },
    },
  };
}

export function mutableCancellation(): {
  readonly signal: ConnectorCancellationSignal;
  cancel(): void;
} {
  let cancelled = false;
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    signal: {
      get cancelled() {
        return cancelled;
      },
      wait: () => promise,
    },
    cancel() {
      cancelled = true;
      resolve();
    },
  };
}

function pageObject(
  id: string,
  title: string,
  lastEditedTime: string,
  inTrash: boolean,
  parent: Record<string, unknown>,
  extraProperties: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    object: "page",
    id,
    created_time: T0,
    last_edited_time: lastEditedTime,
    in_trash: inTrash,
    parent,
    properties: {
      Name: { id: "title", type: "title", title: rich(title) },
      ...extraProperties,
    },
  };
}

function databaseObject(): Record<string, unknown> {
  return {
    object: "database",
    id: DATABASE_ID,
    created_time: T0,
    last_edited_time: T0,
    in_trash: false,
    is_inline: true,
    parent: { type: "page_id", page_id: ROOT_PAGE_ID },
    title: rich("Tasks database"),
    description: rich("Database description"),
    data_sources: [{ id: DATA_SOURCE_ID, name: "Tasks" }],
  };
}

function dataSourceObject(): Record<string, unknown> {
  return {
    object: "data_source",
    id: DATA_SOURCE_ID,
    created_time: T0,
    last_edited_time: T0,
    in_trash: false,
    parent: { type: "database_id", database_id: DATABASE_ID },
    database_parent: { type: "page_id", page_id: ROOT_PAGE_ID },
    title: rich("Tasks"),
    description: rich("Task rows"),
    properties: {
      Name: { id: "title", name: "Name", type: "title", title: {} },
      Done: { id: "done", name: "Done", type: "checkbox", checkbox: {} },
    },
  };
}

function paragraphBlock(
  id: string,
  text: string,
  lastEditedTime: string,
): Record<string, unknown> {
  return {
    object: "block",
    id,
    type: "paragraph",
    last_edited_time: lastEditedTime,
    in_trash: false,
    has_children: false,
    paragraph: { rich_text: rich(text) },
  };
}

function rich(value: string): readonly Record<string, unknown>[] {
  return [
    {
      type: "text",
      plain_text: value,
      text: { content: value, link: null },
    },
  ];
}

function paginated(
  values: readonly unknown[],
  pageSize: number,
  cursor: string | undefined,
  prefix: string,
): Record<string, unknown> {
  const start = cursor === undefined ? 0 : parseCursor(cursor, prefix);
  const results = values
    .filter((value): value is unknown => value !== null)
    .slice(start, start + pageSize);
  const next = start + results.length;
  const hasMore = next < values.length;
  return {
    object: "list",
    type: "page_or_block",
    results,
    has_more: hasMore,
    next_cursor: hasMore ? `${prefix}:${next}` : null,
  };
}

function parseCursor(value: string, prefix: string): number {
  const match = new RegExp(`^${escapeRegExp(prefix)}:(\\d+)$`, "u").exec(value);
  return match === null ? 0 : Number(match[1]);
}

function matchId(path: string, prefix: string, suffix = ""): string | null {
  if (!path.startsWith(prefix) || !path.endsWith(suffix)) return null;
  const end = suffix.length === 0 ? path.length : -suffix.length;
  const value = path.slice(prefix.length, end);
  return value.length === 0 || value.includes("/")
    ? null
    : decodeURIComponent(value);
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
