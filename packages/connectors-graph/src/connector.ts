import {
  validateConnectorManifest,
  type AuthState,
  type ConnectorAuthenticationContext,
  type ConnectorCancellationSignal,
  type ConnectorCursor,
  type ConnectorJsonValue as JsonValue,
  type ConnectorManifest,
  type ConnectorPollContext,
  type SourceConnector,
  type SourceEvent,
  type SourcePage,
} from "@memory-cortex/connector-sdk";
import { OAuthCredentialError } from "@memory-cortex/connector-sdk/oauth2";

import { normalizeConfig, type NormalizedGraphConfig } from "./config.js";
import { MicrosoftGraphConnectorError, graphError } from "./errors.js";
import { parseDeltaPage, validateGraphLink } from "./normalize.js";
import type {
  GraphFetchResponse,
  MicrosoftGraphConnectorDependencies,
} from "./types.js";

interface GraphCursorPosition {
  readonly formatVersion: 1;
  readonly kind: "microsoft-graph-mail-delta";
  readonly cloud: string;
  readonly mailboxKey: string;
  readonly folderId: string;
  readonly url: string;
}

export const MICROSOFT_GRAPH_CONNECTOR_TYPE = "memory-cortex.microsoft-graph";

export const MICROSOFT_GRAPH_CONNECTOR_MANIFEST: ConnectorManifest =
  validateConnectorManifest({
    manifestVersion: 1,
    connectorType: MICROSOFT_GRAPH_CONNECTOR_TYPE,
    sdkCompatibility: {
      minimum: "1.0.0",
      maximumExclusive: "2.0.0",
    },
    displayName: "Microsoft Graph mail",
    capabilities: [
      "initial-sync",
      "incremental-sync",
      "deletes",
      "auth-refresh",
    ],
    authType: "oauth2",
    sourceKinds: ["email"],
    configuration: {
      schemaVersion: 1,
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        required: ["cloud", "mailbox", "folderId", "source"],
        properties: {
          cloud: {
            type: "string",
            enum: ["global", "us-gov-l4", "us-gov-l5"],
          },
          mailbox: {
            oneOf: [
              {
                type: "object",
                additionalProperties: false,
                required: ["kind"],
                properties: { kind: { const: "me" } },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["kind", "userId"],
                properties: {
                  kind: { const: "user" },
                  userId: { type: "string", minLength: 1, maxLength: 320 },
                },
              },
            ],
          },
          folderId: { type: "string", minLength: 1, maxLength: 512 },
          source: { type: "string", minLength: 1, maxLength: 128 },
          pageSize: { type: "integer", minimum: 1, maximum: 500 },
          maxPagesPerPoll: { type: "integer", minimum: 1, maximum: 1_000 },
          maxItemsPerPage: {
            type: "integer",
            minimum: 1,
            maximum: 5_000,
          },
          maxBodyChars: {
            type: "integer",
            minimum: 1,
            maximum: 10_000_000,
          },
          maxResponseBytes: {
            type: "integer",
            minimum: 1_024,
            maximum: 25_000_000,
          },
          maxResponseChars: {
            type: "integer",
            minimum: 1_024,
            maximum: 25_000_000,
          },
          maxThrottleRetries: {
            type: "integer",
            minimum: 1,
            maximum: 10,
          },
          maxRetryAfterMs: {
            type: "integer",
            minimum: 1,
            maximum: 300_000,
          },
          deleteCircuitBreakerThreshold: {
            type: "integer",
            minimum: 1,
            maximum: 5_000,
          },
        },
      },
    },
  });

export class MicrosoftGraphMailConnector implements SourceConnector {
  readonly connectorType = MICROSOFT_GRAPH_CONNECTOR_TYPE;
  readonly instanceId: string;
  readonly manifest = MICROSOFT_GRAPH_CONNECTOR_MANIFEST;
  readonly #dependencies: MicrosoftGraphConnectorDependencies;
  readonly #config: NormalizedGraphConfig;

  constructor(dependencies: MicrosoftGraphConnectorDependencies) {
    validateDependencies(dependencies);
    this.#dependencies = dependencies;
    let config;
    try {
      config = dependencies.config;
    } catch {
      throw graphError("configuration-invalid", false);
    }
    this.#config = normalizeConfig(config);
    this.instanceId = this.#config.connectorInstanceId;
  }

  async authenticate(
    context: ConnectorAuthenticationContext,
  ): Promise<AuthState> {
    assertActive(context);
    const secretRefs: AuthState["secretRefs"] = [];
    const metadata: AuthState["metadata"] = { cloud: this.#config.cloud };
    Object.freeze(secretRefs);
    Object.freeze(metadata);
    return Object.freeze({
      status: "ready" as const,
      secretRefs,
      metadata,
    });
  }

  poll(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    return this.#pollBoundary(cursor, context);
  }

  async *#pollBoundary(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    assertActive(context);
    try {
      for await (const page of this.#pollUnchecked(cursor, context)) {
        assertActive(context);
        yield page;
      }
    } catch (error) {
      if (context.cancellation.cancelled) throw cancellationError();
      if (error instanceof MicrosoftGraphConnectorError) throw error;
      throw graphError("provider-unavailable");
    }
  }

  async *#pollUnchecked(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    assertActive(context);
    const initial = parseCursor(cursor, this.#config, this.instanceId);
    let url = initial.url;
    let sequence = initial.sequence;

    for (
      let pageNumber = 0;
      pageNumber < this.#config.maxPagesPerPoll;
      pageNumber += 1
    ) {
      assertActive(context);
      const body = await this.#request(url, context.cancellation);
      const parsed = await parseDeltaPage(
        body,
        this.#config,
        url,
        this.#dependencies.hasher,
      );
      const events = parsed.value;
      const nextUrl = parsed.nextLink ?? parsed.deltaLink;
      if (nextUrl === undefined) throw graphError("response-invalid", false);
      sequence += 1;
      const position = cursorPosition(this.#config, nextUrl);
      const pageDigest = await this.#dependencies.hasher.digestJson(
        {
          domain: "memory-cortex:microsoft-graph:page-id:v1",
          connectorInstanceId: this.instanceId,
          requestUrl: url,
          nextUrl,
          events: eventIdentity(events),
        },
        "sha-256",
      );
      const pageId = `graph-page:${pageDigest}`;
      await this.#assertDeleteBatchAuthorized(
        events,
        pageId,
        sequence - 1,
        sequence,
        context.cancellation,
      );
      assertActive(context);
      yield {
        events: [...events],
        checkpoint: {
          connectorId: this.instanceId,
          cursor: {
            connectorId: this.instanceId,
            position: position as unknown as JsonValue,
            sequence,
          },
          pageId,
          eventCount: events.length,
          observedAt: observedAtForEvents(events),
        },
      };
      if (parsed.nextLink === undefined) return;
      url = parsed.nextLink;
    }
  }

  async #assertDeleteBatchAuthorized(
    events: readonly SourceEvent[],
    pageId: string,
    previousSequence: number,
    nextSequence: number,
    cancellation: ConnectorCancellationSignal,
  ): Promise<void> {
    const deleteCount = events.reduce(
      (count, event) => count + (event.type === "delete" ? 1 : 0),
      0,
    );
    if (deleteCount <= this.#config.deleteCircuitBreakerThreshold) return;

    const proposal = Object.freeze({
      formatVersion: 1 as const,
      connectorInstanceId: this.instanceId,
      pageId,
      previousSequence,
      nextSequence,
      deleteCount,
      eventCount: events.length,
    });
    try {
      const approval = this.#dependencies.deleteBatchApproval;
      if (approval === undefined) throw new Error("approval unavailable");
      const approved = await awaitCancellationBoundary(
        Promise.resolve().then(() =>
          Reflect.apply(approval.approveDeleteBatch, approval, [proposal]),
        ),
        cancellation,
      );
      if (
        isRecord(approved) &&
        hasExactKeys(approved, ["approved", "pageId"]) &&
        approved["approved"] === true &&
        approved["pageId"] === pageId
      ) {
        return;
      }
    } catch (error) {
      if (cancellation.cancelled) throw cancellationError();
      if (
        error instanceof MicrosoftGraphConnectorError &&
        error.code === "cancelled"
      ) {
        throw error;
      }
    }
    throw graphError(
      "response-too-large",
      false,
      undefined,
      "delete-circuit-breaker",
    );
  }

  async #request(
    url: string,
    cancellation: ConnectorCancellationSignal,
  ): Promise<unknown> {
    assertCancellationActive(cancellation);
    validateGraphLink(url, this.#config);
    let refreshed = false;
    let throttles = 0;
    let lastRetryAfterMs = 1_000;

    for (;;) {
      assertCancellationActive(cancellation);
      const accessToken = await this.#accessToken(refreshed, cancellation);
      let response: GraphFetchResponse;
      const controller = new AbortController();
      try {
        const pending = this.#dependencies.fetch(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/json",
            "Content-Type": "application/json",
            Prefer: `outlook.body-content-type="text", IdType="ImmutableId", odata.maxpagesize=${this.#config.pageSize}`,
          },
          signal: controller.signal,
        });
        void pending.then(
          (lateResponse) => {
            if (cancellation.cancelled) cancelResponseBody(lateResponse);
          },
          () => undefined,
        );
        response = await awaitCancellationBoundary(pending, cancellation, () =>
          controller.abort(),
        );
      } catch (error) {
        if (error instanceof MicrosoftGraphConnectorError) throw error;
        if (cancellation.cancelled) throw cancellationError();
        throw graphError("provider-unavailable");
      }
      assertCancellationActive(cancellation, response);

      const status = responseStatus(response);
      if (status === 401 && !refreshed) {
        cancelResponseBody(response);
        refreshed = true;
        continue;
      }
      if (status === 401) {
        cancelResponseBody(response);
        throw graphError("authentication-failed", false);
      }
      if (status === 403) {
        cancelResponseBody(response);
        throw graphError("permission-denied", false);
      }
      if (status === 410) {
        cancelResponseBody(response);
        throw graphError("cursor-expired", false);
      }
      if (status === 429) {
        lastRetryAfterMs = retryAfterMilliseconds(
          responseHeader(response, "Retry-After"),
          throttles,
          this.#config.maxRetryAfterMs,
        );
        cancelResponseBody(response);
        if (throttles >= this.#config.maxThrottleRetries) {
          throw graphError("throttled", true, lastRetryAfterMs);
        }
        throttles += 1;
        try {
          await awaitCancellationBoundary(
            this.#dependencies.clock.sleep(lastRetryAfterMs),
            cancellation,
          );
        } catch (error) {
          if (error instanceof MicrosoftGraphConnectorError) throw error;
          throw graphError("provider-unavailable");
        }
        continue;
      }
      if (status !== 200) {
        cancelResponseBody(response);
        throw graphError(
          status >= 500 ? "provider-unavailable" : "response-invalid",
          status >= 500,
        );
      }
      const text = await readBoundedJsonText(
        response,
        this.#config,
        cancellation,
      );
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw graphError("response-invalid", false);
      }
    }
  }

  async #accessToken(
    forceRefresh: boolean,
    cancellation: ConnectorCancellationSignal,
  ): Promise<string> {
    assertCancellationActive(cancellation);
    try {
      const token = await awaitCancellationBoundary(
        this.#dependencies.accessTokens.getAccessToken({ forceRefresh }),
        cancellation,
      );
      if (
        typeof token !== "string" ||
        token.length < 8 ||
        token.length > 16_384 ||
        /\s/u.test(token)
      ) {
        throw graphError("provider-unavailable", false);
      }
      return token;
    } catch (error) {
      if (error instanceof MicrosoftGraphConnectorError) throw error;
      if (
        error instanceof OAuthCredentialError &&
        error.code === "authentication-required"
      ) {
        throw graphError("authentication-failed", false);
      }
      throw graphError(
        "provider-unavailable",
        error instanceof OAuthCredentialError ? error.retryable : true,
      );
    }
  }
}

function responseStatus(response: GraphFetchResponse): number {
  try {
    if (
      !Number.isSafeInteger(response.status) ||
      response.status < 100 ||
      response.status > 599
    ) {
      throw graphError("response-invalid", false);
    }
    return response.status;
  } catch (error) {
    if (error instanceof MicrosoftGraphConnectorError) throw error;
    throw graphError("provider-unavailable");
  }
}

function responseHeader(
  response: GraphFetchResponse,
  name: string,
): string | null {
  try {
    return response.headers.get(name);
  } catch {
    throw graphError("provider-unavailable");
  }
}

async function readBoundedJsonText(
  response: GraphFetchResponse,
  config: NormalizedGraphConfig,
  cancellation: ConnectorCancellationSignal,
): Promise<string> {
  assertCancellationActive(cancellation, response);
  let body: AsyncIterable<Uint8Array>;
  try {
    body = response.body;
  } catch {
    throw graphError("provider-unavailable");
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
    cancelResponseBody(response);
    throw graphError("provider-unavailable");
  }
  try {
    for (;;) {
      const current = await awaitCancellationBoundary(
        iterator.next(),
        cancellation,
        () => cancelResponseBody(response),
      );
      if (current.done === true) {
        exhausted = true;
        break;
      }
      const chunk = current.value;
      assertCancellationActive(cancellation, response);
      if (!(chunk instanceof Uint8Array)) {
        cancelResponseBody(response);
        throw graphError("response-invalid", false);
      }
      bytes += chunk.byteLength;
      if (bytes > config.maxResponseBytes) {
        cancelResponseBody(response);
        throw graphError("response-too-large", false);
      }
      let decoded: string;
      try {
        decoded = decoder.decode(chunk, { stream: true });
      } catch {
        cancelResponseBody(response);
        throw graphError("response-invalid", false);
      }
      characters += decoded.length;
      if (characters > config.maxResponseChars) {
        cancelResponseBody(response);
        throw graphError("response-too-large", false);
      }
      parts.push(decoded);
    }
    let tail: string;
    try {
      tail = decoder.decode();
    } catch {
      cancelResponseBody(response);
      throw graphError("response-invalid", false);
    }
    characters += tail.length;
    if (characters > config.maxResponseChars) {
      cancelResponseBody(response);
      throw graphError("response-too-large", false);
    }
    parts.push(tail);
    return parts.join("");
  } catch (error) {
    if (error instanceof MicrosoftGraphConnectorError) throw error;
    cancelResponseBody(response);
    throw graphError("provider-unavailable");
  } finally {
    if (!exhausted) closeBodyIterator(iterator);
  }
}

function closeBodyIterator(iterator: AsyncIterator<Uint8Array>): void {
  if (iterator.return === undefined) return;
  try {
    const pending = iterator.return();
    void Promise.resolve(pending).catch(() => undefined);
  } catch {
    // Iterator cleanup is best-effort and never replaces the fixed connector error.
  }
}

function cancelResponseBody(response: GraphFetchResponse): void {
  if (response.cancelBody === undefined) return;
  try {
    const pending = response.cancelBody();
    void Promise.resolve(pending).catch(() => undefined);
  } catch {
    // Cancellation is best-effort and never replaces the fixed connector error.
  }
}

type CancellationBoundaryResult<T> =
  | { readonly type: "cancelled" }
  | { readonly type: "error"; readonly error: unknown }
  | { readonly type: "value"; readonly value: T };

async function awaitCancellationBoundary<T>(
  operation: Promise<T>,
  cancellation: ConnectorCancellationSignal,
  onCancel?: () => void,
): Promise<T> {
  if (cancellation.cancelled) {
    invokeCancellationCleanup(onCancel);
    throw cancellationError();
  }
  const result = await Promise.race<CancellationBoundaryResult<T>>([
    operation.then<
      CancellationBoundaryResult<T>,
      CancellationBoundaryResult<T>
    >(
      (value) => ({ type: "value", value }),
      (error: unknown) => ({ type: "error", error }),
    ),
    cancellation
      .wait()
      .then<CancellationBoundaryResult<T>, CancellationBoundaryResult<T>>(
        () => ({ type: "cancelled" }),
        () => ({ type: "cancelled" }),
      ),
  ]);
  if (result.type === "cancelled" || cancellation.cancelled) {
    invokeCancellationCleanup(onCancel);
    throw cancellationError();
  }
  if (result.type === "error") throw result.error;
  return result.value;
}

function invokeCancellationCleanup(onCancel: (() => void) | undefined): void {
  try {
    onCancel?.();
  } catch {
    // Best effort only; outward cancellation remains fixed and sanitized.
  }
}

const CHECKPOINT_EPOCH = "1970-01-01T00:00:00.000Z";

function observedAtForEvents(events: readonly SourceEvent[]): string {
  let observedAt = CHECKPOINT_EPOCH;
  for (const event of events) {
    if (event.type === "upsert" && event.document.timestamp > observedAt) {
      observedAt = event.document.timestamp;
    }
  }
  return observedAt;
}

function parseCursor(
  cursor: ConnectorCursor | null,
  config: NormalizedGraphConfig,
  connectorId: string,
): { readonly sequence: number; readonly url: string } {
  try {
    return parseCursorUnchecked(cursor, config, connectorId);
  } catch (error) {
    if (error instanceof MicrosoftGraphConnectorError) throw error;
    throw graphError("cursor-invalid", false);
  }
}

function parseCursorUnchecked(
  cursor: ConnectorCursor | null,
  config: NormalizedGraphConfig,
  connectorId: string,
): { readonly sequence: number; readonly url: string } {
  if (cursor === null) return { sequence: 0, url: config.initialUrl };
  if (
    cursor.connectorId !== connectorId ||
    !Number.isSafeInteger(cursor.sequence) ||
    cursor.sequence < 0 ||
    !isRecord(cursor.position) ||
    !hasExactKeys(cursor.position, [
      "formatVersion",
      "kind",
      "cloud",
      "mailboxKey",
      "folderId",
      "url",
    ]) ||
    cursor.position["formatVersion"] !== 1 ||
    cursor.position["kind"] !== "microsoft-graph-mail-delta" ||
    cursor.position["cloud"] !== config.cloud ||
    cursor.position["mailboxKey"] !== config.mailboxKey ||
    cursor.position["folderId"] !== config.folderId ||
    typeof cursor.position["url"] !== "string"
  ) {
    throw graphError("cursor-invalid", false);
  }
  return {
    sequence: cursor.sequence,
    url: validateGraphLink(cursor.position["url"], config, "continuation"),
  };
}

function validateDependencies(
  dependencies: MicrosoftGraphConnectorDependencies,
): void {
  try {
    if (
      typeof dependencies.fetch !== "function" ||
      typeof dependencies.accessTokens?.getAccessToken !== "function" ||
      typeof dependencies.clock?.now !== "function" ||
      typeof dependencies.clock?.sleep !== "function" ||
      typeof dependencies.hasher?.digestJson !== "function" ||
      (dependencies.deleteBatchApproval !== undefined &&
        typeof dependencies.deleteBatchApproval?.approveDeleteBatch !==
          "function")
    ) {
      throw graphError("configuration-invalid", false);
    }
  } catch (error) {
    if (error instanceof MicrosoftGraphConnectorError) throw error;
    throw graphError("configuration-invalid", false);
  }
}

function cursorPosition(
  config: NormalizedGraphConfig,
  url: string,
): GraphCursorPosition {
  return Object.freeze({
    formatVersion: 1,
    kind: "microsoft-graph-mail-delta",
    cloud: config.cloud,
    mailboxKey: config.mailboxKey,
    folderId: config.folderId,
    url,
  });
}

function eventIdentity(events: readonly SourceEvent[]): string {
  return events
    .map((event) =>
      event.type === "upsert"
        ? `u:${event.document.external_id}:${event.revision}`
        : `d:${event.external_id}:${event.revision}`,
    )
    .join("\u0000");
}

function retryAfterMilliseconds(
  value: string | null,
  attempt: number,
  maximum: number,
): number {
  if (value !== null && /^(0|[1-9][0-9]{0,5})$/u.test(value.trim())) {
    const milliseconds = Number(value.trim()) * 1_000;
    return Math.max(1, Math.min(maximum, milliseconds));
  }
  return Math.min(maximum, 1_000 * 2 ** Math.min(attempt, 8));
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertActive(
  context: ConnectorAuthenticationContext | ConnectorPollContext,
): void {
  if (context.cancellation.cancelled) throw cancellationError();
}

function assertCancellationActive(
  cancellation: ConnectorCancellationSignal,
  response?: GraphFetchResponse,
): void {
  if (cancellation.cancelled) {
    if (response !== undefined) cancelResponseBody(response);
    throw cancellationError();
  }
}

function cancellationError(): MicrosoftGraphConnectorError {
  return graphError("cancelled", false);
}

function hasExactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  return (
    actual.length === expected.length &&
    [...expected].sort().every((key, index) => actual[index] === key)
  );
}
