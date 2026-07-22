import { isBoundedJson } from "../bounds.js";
import type { JsonRpcFailure, JsonRpcId } from "../types.js";
import type { StdioOutput } from "./stdio.js";
import type { TransportDiagnostic, TransportDiagnosticSink } from "./types.js";

const ACCEPT = "application/json, text/event-stream";
const SESSION_HEADER = "Mcp-Session-Id";
const VERSION_HEADER = "Mcp-Protocol-Version";
const SUPPORTED_PROTOCOLS = new Set(["2025-11-25", "2025-06-18"]);
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4_194_304;
const DEFAULT_MAX_EVENT_BYTES = 1_048_576;
const DEFAULT_MAX_EVENTS = 256;
const DEFAULT_MAX_LINE_BYTES = 1_048_576;

export interface SecretCredentialHeaderProvider {
  /** Mutates only this request's headers. Implementations must never log values. */
  authorize(
    headers: Headers,
    options: { readonly forceRefresh: boolean },
  ): Promise<void>;
}

export type RemoteFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface RemoteStreamableHttpClientOptions {
  readonly endpoint: string;
  readonly fetch: RemoteFetch;
  readonly credentials: SecretCredentialHeaderProvider;
  readonly diagnostics: TransportDiagnosticSink;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxEventBytes?: number;
  readonly maxEvents?: number;
  readonly now?: () => number;
}

interface ParsedHttpMessages {
  readonly messages: readonly unknown[];
}

type ClientState =
  "new" | "initializing" | "awaiting-initialized" | "ready" | "lost";

interface NotificationReceipt {
  accepted: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requestId(value: unknown): JsonRpcId | undefined {
  if (!record(value) || !Object.prototype.hasOwnProperty.call(value, "id")) {
    return undefined;
  }
  const id = value["id"];
  if (id === null || typeof id === "string") return id;
  return typeof id === "number" && Number.isFinite(id) ? id : undefined;
}

function isRequest(value: unknown): boolean {
  return (
    record(value) &&
    typeof value["method"] === "string" &&
    requestId(value) !== undefined
  );
}

function isNotification(value: unknown): boolean {
  return (
    record(value) &&
    typeof value["method"] === "string" &&
    !Object.prototype.hasOwnProperty.call(value, "id")
  );
}

function isClientResponse(value: unknown): boolean {
  return (
    record(value) &&
    typeof value["method"] !== "string" &&
    requestId(value) !== undefined &&
    Object.prototype.hasOwnProperty.call(value, "result") !==
      Object.prototype.hasOwnProperty.call(value, "error")
  );
}

function isInitialize(value: unknown): boolean {
  return isRequest(value) && record(value) && value["method"] === "initialize";
}

function isInitializedNotification(value: unknown): boolean {
  return (
    isNotification(value) &&
    record(value) &&
    value["method"] === "notifications/initialized"
  );
}

function isJsonRpcMessage(value: unknown): boolean {
  if (!record(value) || value["jsonrpc"] !== "2.0") return false;
  if (typeof value["method"] === "string") {
    return (
      !Object.prototype.hasOwnProperty.call(value, "id") ||
      requestId(value) !== undefined
    );
  }
  return (
    requestId(value) !== undefined &&
    Object.prototype.hasOwnProperty.call(value, "result") !==
      Object.prototype.hasOwnProperty.call(value, "error")
  );
}

function idsEqual(
  left: JsonRpcId | undefined,
  right: JsonRpcId | undefined,
): boolean {
  return typeof left === typeof right && left === right;
}

function failure(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: Readonly<Record<string, number>>,
): JsonRpcFailure {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

async function report(
  sink: TransportDiagnosticSink,
  diagnostic: TransportDiagnostic,
): Promise<void> {
  try {
    await sink.report(diagnostic);
  } catch {
    // Diagnostics cannot affect the protocol stream.
  }
}

function mediaType(response: Response): string {
  return (
    response.headers
      .get("Content-Type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase() ?? ""
  );
}

function visibleSessionId(value: string): boolean {
  return (
    value.length >= 32 &&
    value.length <= 256 &&
    [...value].every((character) => {
      const code = character.charCodeAt(0);
      return code >= 0x21 && code <= 0x7e;
    })
  );
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  if (response.body === null) throw new TypeError("Response body is required");
  const declared = response.headers.get("Content-Length");
  if (declared !== null) {
    const length = Number(declared);
    if (!Number.isFinite(length) || length < 0 || length > maxBytes) {
      throw new TypeError("Response body is invalid");
    }
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    bytes += next.value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new TypeError("Response body is oversized");
    }
    chunks.push(next.value);
  }
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

async function responseBodyIsEmpty(response: Response): Promise<boolean> {
  if (response.body === null) return true;
  try {
    const reader = response.body.getReader();
    const first = await reader.read();
    if (!first.done) await reader.cancel();
    return first.done;
  } catch {
    return false;
  }
}

async function readJsonMessages(
  response: Response,
  maxBytes: number,
): Promise<ParsedHttpMessages> {
  const bytes = await readBoundedBytes(response, maxBytes);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const value = JSON.parse(text) as unknown;
  if (!isJsonRpcMessage(value) || !isBoundedJson(value)) {
    throw new TypeError("Remote JSON-RPC response is invalid");
  }
  return { messages: [value] };
}

async function readSseMessages(
  response: Response,
  limits: {
    readonly totalBytes: number;
    readonly eventBytes: number;
    readonly events: number;
  },
): Promise<ParsedHttpMessages> {
  if (response.body === null) throw new TypeError("SSE body is required");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  const messages: unknown[] = [];
  let buffer = "";
  let totalBytes = 0;
  let eventCount = 0;
  let dataLines: string[] = [];
  let dataBytes = 0;

  const dispatch = (): void => {
    eventCount += 1;
    if (eventCount > limits.events) throw new TypeError("Too many SSE events");
    const data = dataLines.join("\n");
    dataLines = [];
    dataBytes = 0;
    if (data.length === 0) return;
    const value = JSON.parse(data) as unknown;
    if (!isJsonRpcMessage(value) || !isBoundedJson(value)) {
      throw new TypeError("SSE message is invalid");
    }
    messages.push(value);
  };

  const line = (value: string): void => {
    const normalized = value.endsWith("\r") ? value.slice(0, -1) : value;
    if (normalized.length === 0) {
      dispatch();
      return;
    }
    if (normalized.startsWith(":")) return;
    const separator = normalized.indexOf(":");
    const field = separator < 0 ? normalized : normalized.slice(0, separator);
    let content = separator < 0 ? "" : normalized.slice(separator + 1);
    if (content.startsWith(" ")) content = content.slice(1);
    if (field !== "data") return;
    dataBytes +=
      encoder.encode(content).byteLength + (dataLines.length > 0 ? 1 : 0);
    if (dataBytes > limits.eventBytes)
      throw new TypeError("SSE event is oversized");
    dataLines.push(content);
  };

  while (true) {
    const next = await reader.read();
    if (next.done) break;
    totalBytes += next.value.byteLength;
    if (totalBytes > limits.totalBytes) {
      await reader.cancel();
      throw new TypeError("SSE response is oversized");
    }
    buffer += decoder.decode(next.value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      line(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer.length > 0 || dataLines.length > 0) {
    throw new TypeError("SSE stream ended mid-event");
  }
  return { messages };
}

function retryAfterMs(response: Response, now: number): number | undefined {
  const value = response.headers.get("Retry-After");
  if (value === null) return undefined;
  const seconds = Number(value);
  const computed = Number.isFinite(seconds)
    ? seconds * 1_000
    : Date.parse(value) - now;
  if (!Number.isFinite(computed) || computed < 0) return undefined;
  return Math.min(Math.round(computed), 86_400_000);
}

export class RemoteStreamableHttpClient {
  readonly #endpoint: URL;
  readonly #fetch: RemoteFetch;
  readonly #credentials: SecretCredentialHeaderProvider;
  readonly #diagnostics: TransportDiagnosticSink;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #maxEventBytes: number;
  readonly #maxEvents: number;
  readonly #now: () => number;
  #state: ClientState = "new";
  #sessionId: string | null = null;
  #protocolVersion: string | null = null;
  #initialization: Promise<readonly unknown[]> | null = null;
  #initializedNotification: Promise<readonly unknown[]> | null = null;

  constructor(options: RemoteStreamableHttpClientOptions) {
    this.#endpoint = new URL(options.endpoint);
    if (
      this.#endpoint.protocol !== "https:" ||
      this.#endpoint.username.length > 0 ||
      this.#endpoint.password.length > 0 ||
      this.#endpoint.hash.length > 0
    ) {
      throw new TypeError("Remote MCP endpoint must be an exact HTTPS URL");
    }
    this.#fetch = options.fetch;
    this.#credentials = options.credentials;
    this.#diagnostics = options.diagnostics;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxResponseBytes =
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.#maxEventBytes = options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES;
    this.#maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.#now = options.now ?? Date.now;
    if (
      !Number.isSafeInteger(this.#timeoutMs) ||
      this.#timeoutMs < 100 ||
      this.#timeoutMs > 300_000 ||
      !Number.isSafeInteger(this.#maxResponseBytes) ||
      this.#maxResponseBytes < 1_024 ||
      this.#maxResponseBytes > 16_777_216 ||
      !Number.isSafeInteger(this.#maxEventBytes) ||
      this.#maxEventBytes < 256 ||
      this.#maxEventBytes > this.#maxResponseBytes ||
      !Number.isSafeInteger(this.#maxEvents) ||
      this.#maxEvents < 1 ||
      this.#maxEvents > 1_024
    ) {
      throw new TypeError("Remote MCP client bounds are invalid");
    }
  }

  async forward(message: unknown): Promise<readonly unknown[]> {
    try {
      return await this.#forward(message);
    } catch {
      await report(this.#diagnostics, {
        severity: "error",
        code: "remote_response_invalid",
      });
      return this.#localFailure(message, -32603, "Remote proxy failed");
    }
  }

  async #forward(message: unknown): Promise<readonly unknown[]> {
    if (!isBoundedJson(message) || !isJsonRpcMessage(message)) {
      return [failure(requestId(message) ?? null, -32600, "Invalid Request")];
    }
    if (isInitialize(message)) {
      if (this.#state !== "new") {
        return [
          failure(
            requestId(message) ?? null,
            -32600,
            "Initialize may only be requested once",
          ),
        ];
      }
      this.#state = "initializing";
      const operation = this.#initialize(message);
      this.#initialization = operation;
      return operation;
    }
    if (
      isInitializedNotification(message) &&
      (this.#state === "initializing" || this.#state === "awaiting-initialized")
    ) {
      if (this.#initializedNotification !== null) return [];
      const operation = this.#forwardInitialized(message);
      this.#initializedNotification = operation;
      return operation;
    }
    if (this.#state === "initializing" && this.#initialization !== null) {
      await this.#initialization;
    }
    if (this.#initializedNotification !== null) {
      await this.#initializedNotification;
    }
    if (this.#state !== "ready") {
      return this.#localFailure(
        message,
        -32004,
        "Remote session is unavailable",
      );
    }
    return this.#post(message, false);
  }

  async #initialize(message: unknown): Promise<readonly unknown[]> {
    const messages = await this.#post(message, true);
    const id = requestId(message);
    const response = messages.find(
      (candidate) =>
        isClientResponse(candidate) && idsEqual(requestId(candidate), id),
    );
    if (!record(response) || !record(response["result"])) {
      this.#state = "lost";
      return messages;
    }
    const version = response["result"]["protocolVersion"];
    if (
      this.#sessionId === null ||
      typeof version !== "string" ||
      version !== this.#protocolVersion ||
      !SUPPORTED_PROTOCOLS.has(version)
    ) {
      this.#loseSession();
      return [failure(id ?? null, -32603, "Remote initialization failed")];
    }
    this.#state = "awaiting-initialized";
    return messages;
  }

  async #forwardInitialized(message: unknown): Promise<readonly unknown[]> {
    if (this.#state === "initializing" && this.#initialization !== null) {
      await this.#initialization;
    }
    if (this.#state !== "awaiting-initialized") return [];
    const receipt: NotificationReceipt = { accepted: false };
    const result = await this.#post(message, false, receipt);
    if (receipt.accepted) this.#state = "ready";
    else this.#loseSession();
    return result;
  }

  async #post(
    message: unknown,
    initializing: boolean,
    notificationReceipt?: NotificationReceipt,
  ): Promise<readonly unknown[]> {
    const notification = isNotification(message) || isClientResponse(message);
    let response = await this.#fetchOnce(message, false, initializing);
    if (response instanceof Response && response.status === 401) {
      response = await this.#fetchOnce(message, true, initializing);
    }
    if (!(response instanceof Response)) {
      return notification ? [] : [response];
    }
    const transportFailure = await this.#statusFailure(
      response,
      message,
      notification,
    );
    if (transportFailure !== null) return transportFailure;
    const responseSession = response.headers.get(SESSION_HEADER);
    if (initializing) {
      if (responseSession === null || !visibleSessionId(responseSession)) {
        return this.#localFailure(
          message,
          -32603,
          "Remote initialization failed",
        );
      }
      this.#sessionId = responseSession;
    } else if (
      responseSession !== null &&
      responseSession !== this.#sessionId
    ) {
      this.#loseSession();
      return this.#localFailure(message, -32004, "Remote session was lost");
    }
    if (notification) {
      if (response.status === 202 && (await responseBodyIsEmpty(response))) {
        if (notificationReceipt !== undefined) {
          notificationReceipt.accepted = true;
        }
        return [];
      }
      await report(this.#diagnostics, {
        severity: "warning",
        code: "remote_response_invalid",
      });
      return [];
    }
    if (response.status !== 200) {
      return this.#localFailure(
        message,
        -32003,
        "Remote service is unavailable",
      );
    }

    let parsed: ParsedHttpMessages;
    try {
      const type = mediaType(response);
      if (type === "application/json") {
        parsed = await readJsonMessages(response, this.#maxResponseBytes);
      } else if (type === "text/event-stream") {
        parsed = await readSseMessages(response, {
          totalBytes: this.#maxResponseBytes,
          eventBytes: this.#maxEventBytes,
          events: this.#maxEvents,
        });
      } else {
        throw new TypeError("Remote content type is invalid");
      }
    } catch {
      await report(this.#diagnostics, {
        severity: "warning",
        code: "remote_response_invalid",
      });
      return this.#localFailure(message, -32603, "Remote response is invalid");
    }
    const id = requestId(message);
    const correlated = parsed.messages.filter(
      (candidate) =>
        isClientResponse(candidate) && idsEqual(requestId(candidate), id),
    );
    const foreignResponse = parsed.messages.some(
      (candidate) =>
        isClientResponse(candidate) && !idsEqual(requestId(candidate), id),
    );
    if (correlated.length !== 1 || foreignResponse) {
      await report(this.#diagnostics, {
        severity: "warning",
        code: "remote_response_invalid",
      });
      return this.#localFailure(message, -32603, "Remote response is invalid");
    }
    if (initializing) {
      const result = correlated[0];
      const version =
        record(result) && record(result["result"])
          ? result["result"]["protocolVersion"]
          : undefined;
      if (typeof version !== "string" || !SUPPORTED_PROTOCOLS.has(version)) {
        return this.#localFailure(
          message,
          -32603,
          "Remote initialization failed",
        );
      }
      this.#protocolVersion = version;
    }
    return parsed.messages;
  }

  async #fetchOnce(
    message: unknown,
    forceRefresh: boolean,
    initializing: boolean,
  ): Promise<Response | JsonRpcFailure> {
    const id = requestId(message) ?? null;
    const headers = new Headers();
    try {
      await this.#credentials.authorize(headers, { forceRefresh });
    } catch {
      await report(this.#diagnostics, {
        severity: "error",
        code: "remote_credential_failed",
      });
      return failure(id, -32001, "Remote authentication failed");
    }
    headers.set("Accept", ACCEPT);
    headers.set("Content-Type", "application/json");
    headers.delete(SESSION_HEADER);
    headers.delete(VERSION_HEADER);
    if (!initializing) {
      if (this.#sessionId === null || this.#protocolVersion === null) {
        return failure(id, -32004, "Remote session is unavailable");
      }
      headers.set(SESSION_HEADER, this.#sessionId);
      headers.set(VERSION_HEADER, this.#protocolVersion);
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
    let response: Response;
    try {
      response = await this.#fetch(this.#endpoint.href, {
        method: "POST",
        headers,
        body: JSON.stringify(message),
        redirect: "manual",
        signal: controller.signal,
      });
    } catch {
      const timedOut = controller.signal.aborted;
      await report(this.#diagnostics, {
        severity: "error",
        code: timedOut ? "remote_timeout" : "remote_fetch_failed",
      });
      return failure(
        id,
        timedOut ? -32008 : -32003,
        timedOut ? "Remote request timed out" : "Remote service is unavailable",
      );
    } finally {
      clearTimeout(timeout);
    }
    let exactResponse = false;
    try {
      exactResponse =
        !response.redirected &&
        !(response.status >= 300 && response.status < 400) &&
        response.url.length > 0 &&
        new URL(response.url).href === this.#endpoint.href;
    } catch {
      exactResponse = false;
    }
    if (!exactResponse) {
      await report(this.#diagnostics, {
        severity: "error",
        code: "remote_redirect_denied",
      });
      return failure(id, -32009, "Remote redirect was denied");
    }
    return response;
  }

  async #statusFailure(
    response: Response,
    message: unknown,
    notification: boolean,
  ): Promise<readonly unknown[] | null> {
    const id = requestId(message) ?? null;
    if (response.status === 401) {
      await report(this.#diagnostics, {
        severity: "error",
        code: "remote_credential_failed",
      });
      return notification
        ? []
        : [failure(id, -32001, "Remote authentication failed")];
    }
    if (response.status === 404) {
      this.#loseSession();
      await report(this.#diagnostics, {
        severity: "error",
        code: "remote_session_lost",
      });
      return notification
        ? []
        : [failure(id, -32004, "Remote session was lost")];
    }
    if (response.status === 429) {
      const retry = retryAfterMs(response, this.#now());
      await report(this.#diagnostics, {
        severity: "warning",
        code: "remote_rate_limited",
      });
      return notification
        ? []
        : [
            failure(
              id,
              -32029,
              "Remote service is rate limited",
              retry === undefined ? undefined : { retryAfterMs: retry },
            ),
          ];
    }
    if (response.status >= 400) {
      return notification
        ? []
        : [failure(id, -32003, "Remote service is unavailable")];
    }
    return null;
  }

  #localFailure(
    message: unknown,
    code: number,
    text: string,
  ): readonly unknown[] {
    return isRequest(message)
      ? [failure(requestId(message) ?? null, code, text)]
      : [];
  }

  #loseSession(): void {
    this.#state = "lost";
    this.#sessionId = null;
    this.#protocolVersion = null;
  }
}

class SerializedOutput {
  readonly #output: StdioOutput;
  readonly #diagnostics: TransportDiagnosticSink;
  #tail: Promise<void> = Promise.resolve();

  constructor(output: StdioOutput, diagnostics: TransportDiagnosticSink) {
    this.#output = output;
    this.#diagnostics = diagnostics;
  }

  enqueue(messages: readonly unknown[]): Promise<void> {
    const operation = this.#tail.then(async () => {
      for (const message of messages) {
        const encoded = JSON.stringify(message);
        if (encoded === undefined)
          throw new TypeError("Invalid proxy response");
        const ready = this.#output.write(`${encoded}\n`);
        if (!ready) await this.#output.waitForDrain();
      }
    });
    this.#tail = operation.catch(async () => {
      await report(this.#diagnostics, {
        severity: "error",
        code: "remote_output_failed",
      });
    });
    return operation.catch(() => undefined);
  }

  flush(): Promise<void> {
    return this.#tail;
  }
}

export interface RemoteStdioProxyOptions {
  readonly input: AsyncIterable<Uint8Array>;
  readonly output: StdioOutput;
  readonly diagnostics: TransportDiagnosticSink;
  readonly maxLineBytes?: number;
  readonly maxInFlight?: number;
}

export async function runRemoteStdioProxy(
  client: RemoteStreamableHttpClient,
  options: RemoteStdioProxyOptions,
): Promise<void> {
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const maxInFlight = options.maxInFlight ?? 8;
  if (
    !Number.isSafeInteger(maxLineBytes) ||
    maxLineBytes < 1_024 ||
    maxLineBytes > 4_194_304 ||
    !Number.isSafeInteger(maxInFlight) ||
    maxInFlight < 1 ||
    maxInFlight > 64
  ) {
    throw new TypeError("Remote stdio proxy bounds are invalid");
  }
  const writer = new SerializedOutput(options.output, options.diagnostics);
  const tasks = new Set<Promise<void>>();
  let initializationOutput: Promise<void> | null = null;
  let finishInitializationOutput: (() => void) | null = null;
  let chunks: Uint8Array[] = [];
  let bytes = 0;
  let discarding = false;

  const schedule = async (message: unknown): Promise<void> => {
    while (tasks.size >= maxInFlight) await Promise.race(tasks);
    const initialize = isInitialize(message);
    const establishBarrier = initialize && initializationOutput === null;
    if (establishBarrier) {
      initializationOutput = new Promise<void>((resolve) => {
        finishInitializationOutput = resolve;
      });
    }
    const task = (async () => {
      const messages = await client.forward(message);
      if (!initialize && initializationOutput !== null) {
        await initializationOutput;
      }
      await writer.enqueue(messages);
      if (establishBarrier) finishInitializationOutput?.();
    })().catch(async () => {
      const id = requestId(message) ?? null;
      await writer.enqueue([failure(id, -32603, "Remote proxy failed")]);
      if (establishBarrier) finishInitializationOutput?.();
    });
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  };

  const line = async (): Promise<void> => {
    const joined = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let message: unknown;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(joined);
      message = JSON.parse(
        text.endsWith("\r") ? text.slice(0, -1) : text,
      ) as unknown;
    } catch {
      if (initializationOutput !== null) await initializationOutput;
      await writer.enqueue([failure(null, -32700, "Parse error")]);
      return;
    }
    await schedule(message);
  };

  try {
    for await (const incoming of options.input) {
      let start = 0;
      for (let index = 0; index < incoming.byteLength; index += 1) {
        if (incoming[index] !== 0x0a) continue;
        if (!discarding) {
          const segment = incoming.slice(start, index);
          bytes += segment.byteLength;
          if (bytes <= maxLineBytes) chunks.push(segment);
          else {
            discarding = true;
            await report(options.diagnostics, {
              severity: "warning",
              code: "remote_line_oversized",
            });
          }
        }
        if (!discarding) await line();
        chunks = [];
        bytes = 0;
        discarding = false;
        start = index + 1;
      }
      if (start < incoming.byteLength && !discarding) {
        const remainder = incoming.slice(start);
        bytes += remainder.byteLength;
        if (bytes <= maxLineBytes) chunks.push(remainder);
        else {
          chunks = [];
          discarding = true;
          await report(options.diagnostics, {
            severity: "warning",
            code: "remote_line_oversized",
          });
        }
      }
    }
  } catch {
    await report(options.diagnostics, {
      severity: "error",
      code: "remote_input_failed",
    });
  }
  if (discarding || bytes > 0) {
    await report(options.diagnostics, {
      severity: "warning",
      code: "remote_input_failed",
    });
  }
  await Promise.allSettled([...tasks]);
  await writer.flush();
}
