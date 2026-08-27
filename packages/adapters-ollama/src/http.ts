import {
  invalidInput,
  invalidOutput,
  providerFailed,
  timeoutError,
} from "./errors.js";

const TIMEOUT = Symbol("ollama-timeout");
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const DEFAULT_MAX_REQUEST_BYTES = 8 * 1_024 * 1_024;

export interface OllamaTransportOptions {
  readonly baseUrl?: string;
  readonly allowRemote?: boolean;
  readonly timeoutMs?: number;
  readonly maxRequestBytes?: number;
  readonly fetch?: typeof fetch;
}

export interface OllamaTransport {
  readonly isLoopback: boolean;
  postJson(
    path: "/api/embed" | "/api/generate",
    body: Readonly<Record<string, unknown>>,
    maxResponseBytes: number,
    operation: "embedding" | "extraction",
  ): Promise<unknown>;
}

export function createOllamaTransport(
  options: OllamaTransportOptions = {},
): OllamaTransport {
  const target = parseBaseUrl(
    options.baseUrl ?? "http://127.0.0.1:11434",
    options.allowRemote ?? false,
  );
  const timeoutMs = boundedInteger(options.timeoutMs ?? 30_000, 1, 300_000);
  const maxRequestBytes = boundedInteger(
    options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
    128,
    64 * 1_024 * 1_024,
  );
  const callFetch = options.fetch ?? globalThis.fetch;
  if (typeof callFetch !== "function") {
    throw new TypeError("Ollama transport requires fetch support");
  }

  return Object.freeze({
    isLoopback: target.isLoopback,
    async postJson(
      path: "/api/embed" | "/api/generate",
      body: Readonly<Record<string, unknown>>,
      maxResponseBytes: number,
      operation: "embedding" | "extraction",
    ): Promise<unknown> {
      const serializedBody = serializeBoundedBody(
        body,
        maxRequestBytes,
        operation,
      );
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(TIMEOUT);
        }, timeoutMs);
      });
      const request = async (): Promise<unknown> => {
        let response: Response;
        try {
          response = await callFetch(new URL(path, target.baseUrl), {
            method: "POST",
            redirect: "error",
            signal: controller.signal,
            headers: Object.freeze({ "content-type": "application/json" }),
            body: serializedBody,
          });
        } catch {
          if (controller.signal.aborted) throw TIMEOUT;
          throw providerFailed(operation);
        }
        if (!response.ok) {
          await cancelResponseBody(response);
          throw providerFailed(operation);
        }
        return readBoundedJson(response, maxResponseBytes, operation);
      };
      try {
        return await Promise.race([request(), timedOut]);
      } catch (error) {
        if (error === TIMEOUT || controller.signal.aborted) {
          throw timeoutError(operation);
        }
        throw error;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  });
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The provider failure remains fixed and must never retain body errors.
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
  }
}

function parseBaseUrl(
  raw: string,
  allowRemote: boolean,
): Readonly<{ baseUrl: URL; isLoopback: boolean }> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalidConfiguration();
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    (!allowRemote && !isLoopback)
  ) {
    throw invalidConfiguration();
  }
  parsed.pathname = "/";
  return Object.freeze({ baseUrl: parsed, isLoopback });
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

export function invalidConfiguration(): TypeError {
  return new TypeError("Ollama adapter configuration is invalid");
}
