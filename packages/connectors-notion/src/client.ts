import type { ConnectorCancellationSignal } from "@memory-cortex/connector-sdk";
import { OAuthCredentialError } from "@memory-cortex/connector-sdk/oauth2";

import {
  NOTION_API_ORIGIN,
  NOTION_API_VERSION,
  type NormalizedNotionConfig,
} from "./config.js";
import { assertNotionActive, awaitNotionCancellation } from "./cancellation.js";
import { NotionConnectorError, notionError } from "./errors.js";
import type {
  NotionAccessTokenProvider,
  NotionFetch,
  NotionFetchResponse,
} from "./types.js";

export interface NotionApiClientOptions {
  readonly config: NormalizedNotionConfig;
  readonly accessTokens: NotionAccessTokenProvider;
  readonly fetch: NotionFetch;
  readonly clock: {
    sleep(milliseconds: number): Promise<void>;
  };
  readonly cancellation: ConnectorCancellationSignal;
  readonly requestBudget: NotionRequestBudget;
}

export class NotionRequestBudget {
  #used = 0;

  constructor(readonly maximum: number) {}

  take(): void {
    this.#used += 1;
    if (this.#used > this.maximum) {
      throw notionError("response-too-large", false);
    }
  }

  get used(): number {
    return this.#used;
  }
}

export class NotionApiClient {
  readonly #config: NormalizedNotionConfig;
  readonly #accessTokens: NotionAccessTokenProvider;
  readonly #fetch: NotionFetch;
  readonly #clock: NotionApiClientOptions["clock"];
  readonly #cancellation: ConnectorCancellationSignal;
  readonly #requestBudget: NotionRequestBudget;

  constructor(options: NotionApiClientOptions) {
    this.#config = options.config;
    this.#accessTokens = options.accessTokens;
    this.#fetch = options.fetch;
    this.#clock = options.clock;
    this.#cancellation = options.cancellation;
    this.#requestBudget = options.requestBudget;
  }

  async retrieveSelf(): Promise<unknown> {
    return this.#request("/v1/users/me", "GET");
  }

  async retrievePage(id: string): Promise<unknown> {
    return this.#request(`/v1/pages/${encodeURIComponent(id)}`, "GET");
  }

  async retrieveDatabase(id: string): Promise<unknown> {
    return this.#request(`/v1/databases/${encodeURIComponent(id)}`, "GET");
  }

  async retrieveDataSource(id: string): Promise<unknown> {
    return this.#request(`/v1/data_sources/${encodeURIComponent(id)}`, "GET");
  }

  async *iterateBlockChildren(id: string): AsyncIterable<unknown> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (
      let pageNumber = 0;
      pageNumber < this.#config.maxPagesPerList;
      pageNumber += 1
    ) {
      const url = new URL(
        `/v1/blocks/${encodeURIComponent(id)}/children`,
        NOTION_API_ORIGIN,
      );
      url.searchParams.set("page_size", String(this.#config.pageSize));
      if (cursor !== undefined) url.searchParams.set("start_cursor", cursor);
      const page = parseListResponse(await this.#requestUrl(url, "GET"));
      for (const result of page.results) yield result;
      if (!page.hasMore) return;
      cursor = nextCursor(page, seen);
    }
    throw notionError("response-too-large", false);
  }

  async queryDataSource(id: string): Promise<readonly string[]> {
    const results: string[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (
      let pageNumber = 0;
      pageNumber < this.#config.maxPagesPerList;
      pageNumber += 1
    ) {
      const body = JSON.stringify({
        page_size: this.#config.pageSize,
        sorts: [{ timestamp: "last_edited_time", direction: "ascending" }],
        ...(cursor === undefined ? {} : { start_cursor: cursor }),
      });
      const page = parseListResponse(
        await this.#request(
          `/v1/data_sources/${encodeURIComponent(id)}/query`,
          "POST",
          body,
        ),
      );
      for (const result of page.results) {
        results.push(queryPageId(result));
      }
      if (results.length > this.#config.maxResourcesPerPoll) {
        throw notionError("response-too-large", false);
      }
      // Notion caps one query at 10,000 results. Exactly reaching that cap is
      // ambiguous (complete vs silently truncated), so fail closed and require
      // the operator to split the configured source.
      if (results.length >= 10_000) {
        throw notionError("response-too-large", false);
      }
      if (!page.hasMore) return results;
      cursor = nextCursor(page, seen);
    }
    throw notionError("response-too-large", false);
  }

  async #request(
    path: string,
    method: "GET" | "POST",
    body?: string,
  ): Promise<unknown> {
    return this.#requestUrl(new URL(path, NOTION_API_ORIGIN), method, body);
  }

  async #requestUrl(
    url: URL,
    method: "GET" | "POST",
    body?: string,
  ): Promise<unknown> {
    validateNotionApiUrl(url);
    let forceRefresh = false;
    let throttles = 0;
    let transients = 0;
    let lastRetryAfterMs = 1_000;

    for (;;) {
      assertNotionActive(this.#cancellation);
      const accessToken = await this.#accessToken(
        forceRefresh,
        this.#cancellation,
      );
      const controller = new AbortController();
      let response: NotionFetchResponse;
      this.#requestBudget.take();
      try {
        const pending = this.#fetch(url.toString(), {
          method,
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/json",
            "Content-Type": "application/json",
            "Notion-Version": NOTION_API_VERSION,
          },
          ...(body === undefined ? {} : { body }),
          signal: controller.signal,
        });
        void pending.then(
          (lateResponse) => {
            if (this.#cancellation.cancelled) cancelResponse(lateResponse);
          },
          () => undefined,
        );
        response = await awaitNotionCancellation(
          pending,
          this.#cancellation,
          () => controller.abort(),
        );
      } catch (error) {
        if (error instanceof NotionConnectorError) throw error;
        if (this.#cancellation.cancelled) {
          throw notionError("cancelled", false);
        }
        throw notionError("provider-unavailable");
      }
      assertNotionActive(this.#cancellation, () => cancelResponse(response));
      const status = responseStatus(response);

      if (status === 401 && !forceRefresh) {
        cancelResponse(response);
        forceRefresh = true;
        continue;
      }
      if (status === 401) {
        cancelResponse(response);
        throw notionError("authentication-failed", false);
      }
      if (status === 403 || status === 404) {
        // Notion documents 404 as either absent or not shared. It is never a
        // safe deletion signal.
        cancelResponse(response);
        throw notionError("permission-denied", false);
      }
      if (status === 429) {
        lastRetryAfterMs = retryAfterMilliseconds(
          responseHeader(response, "Retry-After"),
          throttles,
          this.#config.maxRetryAfterMs,
        );
        cancelResponse(response);
        if (throttles >= this.#config.maxThrottleRetries) {
          throw notionError("throttled", true, lastRetryAfterMs);
        }
        throttles += 1;
        await this.#sleep(lastRetryAfterMs);
        continue;
      }
      if (status === 409 || status >= 500) {
        lastRetryAfterMs = retryAfterMilliseconds(
          responseHeader(response, "Retry-After"),
          transients,
          this.#config.maxRetryAfterMs,
        );
        cancelResponse(response);
        if (transients >= this.#config.maxTransientRetries) {
          throw notionError("provider-unavailable", true, lastRetryAfterMs);
        }
        transients += 1;
        await this.#sleep(lastRetryAfterMs);
        continue;
      }
      if (status !== 200) {
        cancelResponse(response);
        throw notionError("response-invalid", false);
      }
      return parseJson(
        await readBoundedResponse(response, this.#config, this.#cancellation),
      );
    }
  }

  async #accessToken(
    forceRefresh: boolean,
    cancellation: ConnectorCancellationSignal,
  ): Promise<string> {
    assertNotionActive(cancellation);
    try {
      const token = await awaitNotionCancellation(
        this.#accessTokens.getAccessToken({ forceRefresh }),
        cancellation,
      );
      if (
        typeof token !== "string" ||
        token.length < 8 ||
        token.length > 16_384 ||
        /\s/u.test(token)
      ) {
        throw notionError("provider-unavailable", false);
      }
      return token;
    } catch (error) {
      if (error instanceof NotionConnectorError) throw error;
      if (
        error instanceof OAuthCredentialError &&
        error.code === "authentication-required"
      ) {
        throw notionError("authentication-failed", false);
      }
      throw notionError(
        "provider-unavailable",
        error instanceof OAuthCredentialError ? error.retryable : true,
      );
    }
  }

  async #sleep(milliseconds: number): Promise<void> {
    try {
      await awaitNotionCancellation(
        this.#clock.sleep(milliseconds),
        this.#cancellation,
      );
    } catch (error) {
      if (error instanceof NotionConnectorError) throw error;
      throw notionError("provider-unavailable");
    }
  }
}

interface ParsedListResponse {
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly results: readonly unknown[];
}

function parseListResponse(value: unknown): ParsedListResponse {
  if (
    !isRecord(value) ||
    value["object"] !== "list" ||
    typeof value["has_more"] !== "boolean" ||
    !Array.isArray(value["results"]) ||
    value["results"].length > 100 ||
    !(
      value["next_cursor"] === null ||
      (typeof value["next_cursor"] === "string" &&
        value["next_cursor"].length >= 1 &&
        value["next_cursor"].length <= 2_048)
    ) ||
    (value["has_more"] && value["next_cursor"] === null) ||
    (!value["has_more"] && value["next_cursor"] !== null)
  ) {
    throw notionError("response-invalid", false);
  }
  return {
    hasMore: value["has_more"],
    nextCursor: value["next_cursor"],
    results: value["results"],
  };
}

function queryPageId(value: unknown): string {
  if (
    !isRecord(value) ||
    value["object"] !== "page" ||
    typeof value["id"] !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/u.test(value["id"])
  ) {
    throw notionError("response-invalid", false);
  }
  return value["id"];
}

function nextCursor(page: ParsedListResponse, seen: Set<string>): string {
  const cursor = page.nextCursor;
  if (cursor === null || seen.has(cursor)) {
    throw notionError("response-invalid", false);
  }
  seen.add(cursor);
  return cursor;
}

function validateNotionApiUrl(url: URL): void {
  if (
    url.origin !== NOTION_API_ORIGIN ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.hash !== "" ||
    !url.pathname.startsWith("/v1/") ||
    url.toString().length > 8_192
  ) {
    throw notionError("hostile-link", false);
  }
}

function responseStatus(response: NotionFetchResponse): number {
  try {
    if (
      !Number.isSafeInteger(response.status) ||
      response.status < 100 ||
      response.status > 599
    ) {
      cancelResponse(response);
      throw notionError("response-invalid", false);
    }
    return response.status;
  } catch (error) {
    if (error instanceof NotionConnectorError) throw error;
    cancelResponse(response);
    throw notionError("provider-unavailable");
  }
}

function responseHeader(
  response: NotionFetchResponse,
  name: string,
): string | null {
  try {
    return response.headers.get(name);
  } catch {
    cancelResponse(response);
    throw notionError("provider-unavailable");
  }
}

async function readBoundedResponse(
  response: NotionFetchResponse,
  config: NormalizedNotionConfig,
  cancellation: ConnectorCancellationSignal,
): Promise<string> {
  assertNotionActive(cancellation, () => cancelResponse(response));
  let body: AsyncIterable<Uint8Array>;
  try {
    body = response.body;
  } catch {
    throw notionError("provider-unavailable");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: string[] = [];
  let bytes = 0;
  let characters = 0;
  let iterator: AsyncIterator<Uint8Array>;
  let exhausted = false;
  try {
    iterator = body[Symbol.asyncIterator]();
  } catch {
    cancelResponse(response);
    throw notionError("provider-unavailable");
  }
  try {
    for (;;) {
      const current = await awaitNotionCancellation(
        iterator.next(),
        cancellation,
        () => cancelResponse(response),
      );
      if (current.done === true) {
        exhausted = true;
        break;
      }
      if (!(current.value instanceof Uint8Array)) {
        throw notionError("response-invalid", false);
      }
      bytes += current.value.byteLength;
      if (bytes > config.maxResponseBytes) {
        throw notionError("response-too-large", false);
      }
      let decoded: string;
      try {
        decoded = decoder.decode(current.value, { stream: true });
      } catch {
        throw notionError("response-invalid", false);
      }
      characters += decoded.length;
      if (characters > config.maxResponseChars) {
        throw notionError("response-too-large", false);
      }
      parts.push(decoded);
    }
    let tail: string;
    try {
      tail = decoder.decode();
    } catch {
      throw notionError("response-invalid", false);
    }
    characters += tail.length;
    if (characters > config.maxResponseChars) {
      throw notionError("response-too-large", false);
    }
    parts.push(tail);
    return parts.join("");
  } catch (error) {
    cancelResponse(response);
    if (error instanceof NotionConnectorError) throw error;
    throw notionError("provider-unavailable");
  } finally {
    if (!exhausted) closeIterator(iterator);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw notionError("response-invalid", false);
  }
}

function retryAfterMilliseconds(
  value: string | null,
  attempt: number,
  maximum: number,
): number {
  if (value !== null && /^(0|[1-9][0-9]{0,5})$/u.test(value.trim())) {
    return Math.max(1, Math.min(maximum, Number(value.trim()) * 1_000));
  }
  return Math.min(maximum, 1_000 * 2 ** Math.min(attempt, 8));
}

function cancelResponse(response: NotionFetchResponse): void {
  if (response.cancelBody === undefined) return;
  try {
    const pending = response.cancelBody();
    void Promise.resolve(pending).catch(() => undefined);
  } catch {
    // Upstream cancellation is best effort only.
  }
}

function closeIterator(iterator: AsyncIterator<Uint8Array>): void {
  if (iterator.return === undefined) return;
  try {
    const pending = iterator.return();
    void Promise.resolve(pending).catch(() => undefined);
  } catch {
    // Iterator cleanup is best effort only.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
