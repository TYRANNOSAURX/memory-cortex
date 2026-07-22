import { CalDavConnectorError, calDavError } from "./errors.js";
import type {
  CalDavFetch,
  CalDavFetchRequest,
  CalDavFetchResponse,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;

export interface CalDavWebFetchOptions {
  readonly collectionUrl: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof globalThis.fetch;
}

/** Node 22 transport pinned to one approved CalDAV collection URL. */
export function createCalDavFetch(options: CalDavWebFetchOptions): CalDavFetch {
  const expectedUrl = normalizeCollectionUrl(options.collectionUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 300_000 ||
    typeof fetchImplementation !== "function"
  ) {
    throw calDavError("configuration-invalid", false);
  }

  return async (url, request) => {
    validateRequest(url, request, expectedUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    void request.cancellation.wait().then(() => controller.abort());
    let response: Response;
    try {
      response = await fetchImplementation(url, {
        method: "REPORT",
        headers: request.headers,
        body: request.body,
        signal: controller.signal,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
    } catch {
      clearTimeout(timer);
      if (request.cancellation.cancelled) {
        throw calDavError("cancelled", false);
      }
      throw calDavError("provider-unavailable");
    }
    return new CalDavWebResponse(response, controller, timer);
  };
}

class CalDavWebResponse implements CalDavFetchResponse {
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

  cancelBody(): void {
    if (this.#finished) return;
    this.#controller.abort();
    void this.#reader?.cancel().catch(() => undefined);
    this.#finish();
  }

  async *#read(): AsyncIterable<Uint8Array> {
    if (this.#finished) return;
    if (this.#reader !== undefined) {
      throw calDavError("response-invalid", false);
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
          throw calDavError("response-invalid", false);
        }
        yield result.value;
      }
    } catch (error) {
      if (error instanceof CalDavConnectorError) throw error;
      throw calDavError("provider-unavailable");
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

function validateRequest(
  value: string,
  request: CalDavFetchRequest,
  expectedUrl: string,
): void {
  let normalized: string;
  try {
    normalized = normalizeCollectionUrl(value);
  } catch {
    throw calDavError("hostile-link", false);
  }
  const authorization = request.headers["Authorization"];
  if (
    normalized !== expectedUrl ||
    request.method !== "REPORT" ||
    typeof authorization !== "string" ||
    authorization.length < 1 ||
    authorization.length > 16_384 ||
    /[\r\n]/u.test(authorization) ||
    typeof request.headers["Content-Type"] !== "string" ||
    request.headers["Depth"] !== "0" ||
    typeof request.body !== "string" ||
    request.body.length > 64_000
  ) {
    throw calDavError("hostile-link", false);
  }
}

function normalizeCollectionUrl(value: string): string {
  const url = new URL(value);
  if (
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    (url.protocol !== "https:" && !isLoopbackHttp(url))
  ) {
    throw calDavError("configuration-invalid", false);
  }
  url.search = "";
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.toString();
}

function isLoopbackHttp(url: URL): boolean {
  const hostname = url.hostname.toLowerCase();
  return (
    url.protocol === "http:" &&
    (hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "[::1]")
  );
}
