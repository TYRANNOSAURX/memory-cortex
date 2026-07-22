import { NOTION_API_ORIGIN } from "./config.js";
import { NotionConnectorError, notionError } from "./errors.js";
import type {
  NotionFetch,
  NotionFetchRequest,
  NotionFetchResponse,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;

export interface NotionWebFetchOptions {
  readonly timeoutMs?: number;
  readonly fetch?: typeof globalThis.fetch;
}

/** Node 22 transport pinned to the official Notion API origin. */
export function createNotionFetch(
  options: NotionWebFetchOptions = {},
): NotionFetch {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 300_000 ||
    typeof fetchImplementation !== "function"
  ) {
    throw notionError("configuration-invalid", false);
  }

  return async (url, request) => {
    validateTransportRequest(url, request);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal =
      request.signal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, request.signal]);
    let response: Response;
    try {
      response = await fetchImplementation(url, {
        method: request.method,
        headers: request.headers,
        ...(request.body === undefined ? {} : { body: request.body }),
        signal,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
    } catch {
      clearTimeout(timer);
      throw notionError("provider-unavailable");
    }
    return new NotionWebResponse(response, controller, timer);
  };
}

class NotionWebResponse implements NotionFetchResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: AsyncIterable<Uint8Array>;
  readonly #response: Response;
  readonly #controller: AbortController;
  readonly #timer: ReturnType<typeof setTimeout>;
  #reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  #finished = false;

  constructor(
    response: Response,
    controller: AbortController,
    timer: ReturnType<typeof setTimeout>,
  ) {
    this.#response = response;
    this.#controller = controller;
    this.#timer = timer;
    this.status = response.status;
    this.headers = response.headers;
    this.body = Object.freeze({
      [Symbol.asyncIterator]: () => this.#read()[Symbol.asyncIterator](),
    });
  }

  async cancelBody(): Promise<void> {
    if (this.#finished) return;
    this.#controller.abort();
    try {
      await this.#reader?.cancel();
    } catch {
      // Cleanup is best effort; outward failures remain fixed and content-free.
    } finally {
      this.#finish();
    }
  }

  async *#read(): AsyncIterable<Uint8Array> {
    if (this.#finished) return;
    if (this.#reader !== undefined) {
      throw notionError("response-invalid", false);
    }
    const stream = this.#response.body;
    if (stream === null) {
      this.#finish();
      return;
    }
    const reader = stream.getReader();
    this.#reader = reader;
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) return;
        if (!(result.value instanceof Uint8Array)) {
          throw notionError("response-invalid", false);
        }
        yield result.value;
      }
    } catch (error) {
      if (error instanceof NotionConnectorError) throw error;
      throw notionError("provider-unavailable");
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Cleanup never replaces the fixed outward result.
      }
      this.#finish();
    }
  }

  #finish(): void {
    if (this.#finished) return;
    this.#finished = true;
    clearTimeout(this.#timer);
    this.#reader = undefined;
  }
}

function validateTransportRequest(
  value: string,
  request: NotionFetchRequest,
): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw notionError("hostile-link", false);
  }
  if (
    url.origin !== NOTION_API_ORIGIN ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.hash !== "" ||
    !url.pathname.startsWith("/v1/") ||
    (request.method !== "GET" && request.method !== "POST") ||
    !isRecord(request.headers) ||
    typeof request.headers["Authorization"] !== "string" ||
    !request.headers["Authorization"].startsWith("Bearer ") ||
    request.headers["Notion-Version"] === undefined ||
    (request.method === "GET" && request.body !== undefined) ||
    (request.method === "POST" && typeof request.body !== "string")
  ) {
    throw notionError("hostile-link", false);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
