import { GMAIL_ORIGIN } from "./config.js";
import { GmailConnectorError, gmailError } from "./errors.js";
import type {
  GmailFetch,
  GmailFetchRequest,
  GmailFetchResponse,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;

export interface GmailWebFetchOptions {
  readonly timeoutMs?: number;
  readonly fetch?: typeof globalThis.fetch;
}

/** Node 22 production transport for the connector's bounded response port. */
export function createGmailFetch(
  options: GmailWebFetchOptions = {},
): GmailFetch {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 300_000 ||
    typeof fetchImplementation !== "function"
  ) {
    throw gmailError("configuration-invalid", false);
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
        method: "GET",
        headers: request.headers,
        signal,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
    } catch {
      clearTimeout(timer);
      throw gmailError("provider-unavailable");
    }
    return new GmailWebResponse(response, controller, timer);
  };
}

class GmailWebResponse implements GmailFetchResponse {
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
      // Cancellation is best effort; the connector emits only fixed errors.
    } finally {
      this.#finish();
    }
  }

  async *#read(): AsyncIterable<Uint8Array> {
    if (this.#finished) return;
    if (this.#reader !== undefined) {
      throw gmailError("response-invalid", false);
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
          throw gmailError("response-invalid", false);
        }
        yield result.value;
      }
    } catch (error) {
      if (error instanceof GmailConnectorError) {
        throw error;
      }
      throw gmailError("provider-unavailable");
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
  request: GmailFetchRequest,
): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw gmailError("hostile-link", false);
  }
  if (
    url.origin !== GMAIL_ORIGIN ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    request.method !== "GET" ||
    !isRecord(request.headers) ||
    typeof request.headers["Authorization"] !== "string" ||
    !request.headers["Authorization"].startsWith("Bearer ")
  ) {
    throw gmailError("hostile-link", false);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
