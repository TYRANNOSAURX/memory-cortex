import {
  invalidConfiguration,
  invalidInput,
  invalidOutput,
  providerFailed,
  timeoutError,
} from "./errors.js";

const TIMEOUT = Symbol("openai-compatible-timeout");
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const DEFAULT_MAX_REQUEST_BYTES = 8 * 1_024 * 1_024;

/**
 * Supplies callback-scoped key bytes from an OS credential store. The owner
 * must destroy its disposable bytes after the callback settles.
 */
export interface OpenAiCompatibleCredential {
  withApiKey<T>(callback: (apiKey: Uint8Array) => Promise<T>): Promise<T>;
}

export interface OpenAiCompatibleTransportOptions {
  readonly baseUrl: string;
  readonly credential?: OpenAiCompatibleCredential | undefined;
  readonly timeoutMs?: number;
  readonly maxRequestBytes?: number;
  readonly fetch?: typeof fetch;
}

export interface OpenAiCompatibleTransport {
  postJson(
    path: "chat/completions" | "embeddings",
    body: Readonly<Record<string, unknown>>,
    maxResponseBytes: number,
    operation: "embedding" | "extraction",
  ): Promise<unknown>;
}

export function createOpenAiCompatibleTransport(
  options: OpenAiCompatibleTransportOptions,
): OpenAiCompatibleTransport {
  const { baseUrl, remote } = parseBaseUrl(options.baseUrl);
  if (remote && options.credential === undefined) throw invalidConfiguration();
  const timeoutMs = boundedInteger(options.timeoutMs ?? 30_000, 1, 300_000);
  const maxRequestBytes = boundedInteger(
    options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
    128,
    64 * 1_024 * 1_024,
  );
  const callFetch = options.fetch ?? globalThis.fetch;
  if (typeof callFetch !== "function") {
    throw new TypeError("OpenAI-compatible transport requires fetch support");
  }

  return Object.freeze({
    async postJson(
      path: "chat/completions" | "embeddings",
      body: Readonly<Record<string, unknown>>,
      maxResponseBytes: number,
      operation: "embedding" | "extraction",
    ): Promise<unknown> {
      const run = (apiKey?: Uint8Array): Promise<unknown> =>
        postJson({
          baseUrl,
          path,
          body,
          maxResponseBytes,
          maxRequestBytes,
          operation,
          timeoutMs,
          callFetch,
          ...(apiKey === undefined ? {} : { apiKey }),
        });
      return options.credential === undefined
        ? run()
        : options.credential.withApiKey(run);
    },
  });
}

async function postJson(options: {
  readonly baseUrl: URL;
  readonly path: "chat/completions" | "embeddings";
  readonly body: Readonly<Record<string, unknown>>;
  readonly maxResponseBytes: number;
  readonly maxRequestBytes: number;
  readonly operation: "embedding" | "extraction";
  readonly timeoutMs: number;
  readonly callFetch: typeof fetch;
  readonly apiKey?: Uint8Array | undefined;
}): Promise<unknown> {
  const serializedBody = serializeBoundedBody(
    options.body,
    options.maxRequestBytes,
    options.operation,
  );
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(TIMEOUT);
    }, options.timeoutMs);
  });
  const request = async (): Promise<unknown> => {
    let response: Response;
    try {
      response = await options.callFetch(
        new URL(options.path, options.baseUrl),
        {
          method: "POST",
          redirect: "error",
          signal: controller.signal,
          headers: requestHeaders(options.apiKey),
          body: serializedBody,
        },
      );
    } catch {
      if (controller.signal.aborted) throw TIMEOUT;
      throw providerFailed(options.operation);
    }
    if (!response.ok) {
      await cancelResponseBody(response);
      throw providerFailed(options.operation);
    }
    return readBoundedJson(
      response,
      options.maxResponseBytes,
      options.operation,
    );
  };
  try {
    return await Promise.race([request(), timedOut]);
  } catch (error) {
    if (error === TIMEOUT || controller.signal.aborted) {
      throw timeoutError(options.operation);
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The provider failure remains fixed and must never retain body errors.
  }
}

function requestHeaders(apiKey?: Uint8Array): Readonly<Record<string, string>> {
  if (apiKey === undefined) {
    return Object.freeze({ "content-type": "application/json" });
  }
  assertOpenAiCompatibleApiKey(apiKey);
  const token = new TextDecoder("ascii", { fatal: true }).decode(apiKey);
  return Object.freeze({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  });
}

/** Validate provider-key bytes without converting or retaining the secret. */
export function assertOpenAiCompatibleApiKey(apiKey: Uint8Array): void {
  if (
    !(apiKey instanceof Uint8Array) ||
    apiKey.byteLength < 8 ||
    apiKey.byteLength > 8_191 ||
    apiKey.some((byte) => byte < 33 || byte > 126)
  ) {
    throw invalidConfiguration();
  }
}

function serializeBoundedBody(
  body: Readonly<Record<string, unknown>>,
  maxBytes: number,
  operation: "embedding" | "extraction",
): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(body);
  } catch {
    throw invalidInput(operation);
  }
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw invalidInput(operation);
  }
  return serialized;
}

async function readBoundedJson(
  response: Response,
  maxBytes: number,
  operation: "embedding" | "extraction",
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw invalidOutput(operation);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw invalidOutput(operation);
      }
      chunks.push(next.value);
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw TIMEOUT;
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as unknown;
  } catch {
    throw invalidOutput(operation);
  } finally {
    bytes.fill(0);
  }
}

function parseBaseUrl(
  raw: string,
): Readonly<{ baseUrl: URL; remote: boolean }> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalidConfiguration();
  }
  const remote = !LOOPBACK_HOSTS.has(parsed.hostname);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    (remote && parsed.protocol !== "https:")
  ) {
    throw invalidConfiguration();
  }
  if (!parsed.pathname.endsWith("/")) parsed.pathname += "/";
  return Object.freeze({ baseUrl: parsed, remote });
}

export function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw invalidConfiguration();
  }
  return value;
}

export function parseModel(raw: string): string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > 200 ||
    raw.trim() !== raw ||
    [...raw].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  ) {
    throw invalidConfiguration();
  }
  return raw;
}
