import { normalizeEndpointUrl } from "./config.js";
import { JmapConnectorError, jmapError } from "./errors.js";
import type {
  JmapFetch,
  JmapFetchRequest,
  JmapFetchResponse,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAXIMUM_REQUEST_BYTES = 2_000_000;

export interface JmapWebFetchOptions {
  readonly sessionUrl: string;
  readonly approvedOrigins?: readonly string[];
  readonly timeoutMs?: number;
  readonly fetch?: typeof globalThis.fetch;
}

/** Node 22 transport that forwards authorization only to configured origins. */
export function createJmapFetch(options: JmapWebFetchOptions): JmapFetch {
  let sessionUrl: string;
  let approvedOrigins: ReadonlySet<string>;
  try {
    sessionUrl = normalizeEndpointUrl(options.sessionUrl, 8_192);
    const approved = new Set<string>([new URL(sessionUrl).origin]);
    const additions = options.approvedOrigins ?? [];
    if (!Array.isArray(additions) || additions.length > 16) {
      throw jmapError("configuration-invalid", false);
    }
    for (const candidate of additions) {
      const normalized = normalizeEndpointUrl(candidate, 2_048);
      const url = new URL(normalized);
      if (url.pathname !== "/" || url.search !== "") {
        throw jmapError("configuration-invalid", false);
      }
      approved.add(url.origin);
    }
    approvedOrigins = approved;
  } catch (error) {
    if (error instanceof JmapConnectorError) throw error;
    throw jmapError("configuration-invalid", false);
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 300_000 ||
    typeof fetchImplementation !== "function"
  ) {
    throw jmapError("configuration-invalid", false);
  }

  return async (value, request) => {
    const url = validateTransportRequest(
      value,
      request,
      sessionUrl,
      approvedOrigins,
    );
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
        // The connector follows Session redirects itself so it can validate
        // the target origin before forwarding the next bearer token.
        redirect: "manual",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
    } catch {
      clearTimeout(timer);
      throw jmapError("provider-unavailable");
    }
    return new JmapWebResponse(response, controller, timer);
  };
}

class JmapWebResponse implements JmapFetchResponse {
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
      // Best-effort cleanup must never replace the connector's fixed error.
    } finally {
      this.#finish();
    }
  }

  async *#read(): AsyncIterable<Uint8Array> {
    if (this.#finished) return;
    if (this.#reader !== undefined) {
      throw jmapError("response-invalid", false);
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
          throw jmapError("response-invalid", false);
        }
        yield result.value;
      }
    } catch (error) {
      if (error instanceof JmapConnectorError) throw error;
      throw jmapError("provider-unavailable");
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Cleanup is intentionally content-free and best effort.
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
  request: JmapFetchRequest,
  sessionUrl: string,
  approvedOrigins: ReadonlySet<string>,
): string {
  let url: URL;
  try {
    const normalized = normalizeEndpointUrl(value, 8_192);
    url = new URL(normalized);
  } catch {
    throw jmapError("hostile-link", false);
  }
  const authorization = request.headers["Authorization"];
  const token = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
  if (
    !approvedOrigins.has(url.origin) ||
    (request.purpose !== "session" && request.purpose !== "api") ||
    (request.method !== "GET" && request.method !== "POST") ||
    typeof authorization !== "string" ||
    authorization.length < 8 ||
    authorization.length > 16_391 ||
    !boundedToken(token) ||
    /[\r\n]/u.test(authorization) ||
    request.headers["Accept"] !== "application/json"
  ) {
    throw jmapError("hostile-link", false);
  }
  if (request.method === "GET") {
    if (request.purpose !== "session" || request.body !== undefined) {
      throw jmapError("hostile-link", false);
    }
    // The first discovery request is exact. Redirect targets are still pinned
    // to an explicitly approved origin and validated again by the connector.
    if (url.toString() !== sessionUrl && !approvedOrigins.has(url.origin)) {
      throw jmapError("hostile-link", false);
    }
  } else {
    if (
      request.purpose !== "api" ||
      request.headers["Content-Type"] !== "application/json; charset=utf-8" ||
      typeof request.body !== "string" ||
      new TextEncoder().encode(request.body).byteLength > MAXIMUM_REQUEST_BYTES
    ) {
      throw jmapError("hostile-link", false);
    }
  }
  return url.toString();
}

function boundedToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 8 &&
    value.length <= 16_384 &&
    !/\s/u.test(value) &&
    !/[\r\n]/u.test(value)
  );
}
