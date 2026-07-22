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

import {
  GMAIL_ORIGIN,
  historyId,
  normalizeConfig,
  opaquePageToken,
  type NormalizedGmailConfig,
} from "./config.js";
import { GmailConnectorError, gmailError } from "./errors.js";
import { normalizeGmailMessage } from "./mime.js";
import type {
  GmailConnectorDependencies,
  GmailFetchResponse,
} from "./types.js";

type CursorPhase = "incremental" | "initial";
type RequestKind = "history-list" | "message-get" | "message-list" | "profile";
type NotFoundMode = "cursor-expired" | "missing" | "reject";

interface GmailCursorPosition {
  readonly formatVersion: 1;
  readonly kind: "gmail-label-mail";
  readonly userId: string;
  readonly labelId: string;
  readonly phase: CursorPhase;
  readonly baselineHistoryId?: string;
  readonly startHistoryId?: string;
  readonly pageToken?: string;
}

interface ParsedCursor {
  readonly sequence: number;
  readonly position: GmailCursorPosition | null;
}

interface RequestResult {
  readonly found: boolean;
  readonly body?: unknown;
}

interface ConnectorPageResult {
  readonly events: readonly SourceEvent[];
  readonly position: GmailCursorPosition;
  readonly hasMore: boolean;
}

export const GMAIL_CONNECTOR_TYPE = "memory-cortex.gmail";

export const GMAIL_CONNECTOR_MANIFEST: ConnectorManifest =
  validateConnectorManifest({
    manifestVersion: 1,
    connectorType: GMAIL_CONNECTOR_TYPE,
    sdkCompatibility: {
      minimum: "1.0.0",
      maximumExclusive: "2.0.0",
    },
    displayName: "Gmail label mail",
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
        required: ["userId", "labelId", "source"],
        properties: {
          userId: {
            type: "string",
            minLength: 1,
            maxLength: 320,
            pattern: "^(?!\\.{1,2}$)[A-Za-z0-9._@+~-]+$",
          },
          labelId: {
            type: "string",
            minLength: 1,
            maxLength: 512,
            pattern: "^[A-Za-z0-9._~:-]+$",
          },
          source: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            pattern: "^[A-Za-z0-9._~:-]+$",
          },
          pageSize: { type: "integer", minimum: 1, maximum: 500 },
          maxPagesPerPoll: { type: "integer", minimum: 1, maximum: 1_000 },
          maxMessagesPerPage: {
            type: "integer",
            minimum: 1,
            maximum: 1_000,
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
          maxBodyChars: {
            type: "integer",
            minimum: 1,
            maximum: 10_000_000,
          },
          maxDecodedMimeBytes: {
            type: "integer",
            minimum: 1,
            maximum: 20_000_000,
          },
          maxMimeDepth: { type: "integer", minimum: 1, maximum: 64 },
          maxMimeParts: { type: "integer", minimum: 1, maximum: 10_000 },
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

export class GmailMailConnector implements SourceConnector {
  readonly connectorType = GMAIL_CONNECTOR_TYPE;
  readonly instanceId: string;
  readonly manifest = GMAIL_CONNECTOR_MANIFEST;
  readonly #dependencies: GmailConnectorDependencies;
  readonly #config: NormalizedGmailConfig;

  constructor(dependencies: GmailConnectorDependencies) {
    validateDependencies(dependencies);
    this.#dependencies = dependencies;
    let config;
    try {
      config = dependencies.config;
    } catch {
      throw gmailError("configuration-invalid", false);
    }
    this.#config = normalizeConfig(config);
    this.instanceId = this.#config.connectorInstanceId;
  }

  async authenticate(
    context: ConnectorAuthenticationContext,
  ): Promise<AuthState> {
    assertActive(context);
    const secretRefs: AuthState["secretRefs"] = [];
    const metadata: AuthState["metadata"] = {};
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
      if (error instanceof GmailConnectorError) throw error;
      throw gmailError("provider-unavailable");
    }
  }

  async *#pollUnchecked(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    assertActive(context);
    const parsed = parseCursor(cursor, this.#config, this.instanceId);
    let sequence = parsed.sequence;
    let position = parsed.position;

    if (position === null) {
      const profile = await this.#json(
        this.#profileUrl(),
        "profile",
        "reject",
        context.cancellation,
      );
      if (!profile.found || !isRecord(profile.body)) {
        throw gmailError("response-invalid", false);
      }
      position = Object.freeze({
        formatVersion: 1,
        kind: "gmail-label-mail",
        userId: this.#config.userId,
        labelId: this.#config.labelId,
        phase: "initial",
        baselineHistoryId: historyId(profile.body["historyId"]),
      });
    }

    const initializedPosition: GmailCursorPosition = position;
    for (
      let pages = 0, current = initializedPosition;
      pages < this.#config.maxPagesPerPoll;
      pages += 1
    ) {
      assertActive(context);
      const result: ConnectorPageResult =
        current.phase === "initial"
          ? await this.#initialPage(current, context.cancellation)
          : await this.#historyPage(current, context.cancellation);
      sequence += 1;
      const pageId = await this.#pageId(
        current,
        result.position,
        result.events,
      );
      await this.#assertDeleteBatchAuthorized(
        result.events,
        pageId,
        sequence - 1,
        sequence,
        context.cancellation,
      );
      assertActive(context);
      yield {
        events: [...result.events],
        checkpoint: {
          connectorId: this.instanceId,
          cursor: {
            connectorId: this.instanceId,
            position: result.position as unknown as JsonValue,
            sequence,
          },
          pageId,
          eventCount: result.events.length,
          observedAt: observedAtForEvents(result.events),
        },
      };
      current = result.position;
      if (!result.hasMore) return;
    }
  }

  async #initialPage(
    position: GmailCursorPosition,
    cancellation: ConnectorCancellationSignal,
  ): Promise<ConnectorPageResult> {
    const baseline = requiredHistory(position.baselineHistoryId);
    const response = await this.#json(
      this.#messageListUrl(position.pageToken),
      "message-list",
      "reject",
      cancellation,
    );
    if (!response.found || !isRecord(response.body)) {
      throw gmailError("response-invalid", false);
    }
    const references = parseMessageReferences(
      response.body["messages"],
      this.#config.maxMessagesPerPage,
    );
    const events: SourceEvent[] = [];
    for (const id of references) {
      assertCancellationActive(cancellation);
      const current = await this.#loadMessage(id, cancellation);
      if (current !== null && current.labelIds.has(this.#config.labelId)) {
        events.push(current.event);
      }
    }
    const nextPageToken = opaquePageToken(response.body["nextPageToken"]);
    const nextPosition: GmailCursorPosition =
      nextPageToken === undefined
        ? Object.freeze({
            formatVersion: 1,
            kind: "gmail-label-mail",
            userId: this.#config.userId,
            labelId: this.#config.labelId,
            phase: "incremental",
            startHistoryId: baseline,
          })
        : Object.freeze({
            formatVersion: 1,
            kind: "gmail-label-mail",
            userId: this.#config.userId,
            labelId: this.#config.labelId,
            phase: "initial",
            baselineHistoryId: baseline,
            pageToken: nextPageToken,
          });
    return {
      events,
      position: nextPosition,
      hasMore: nextPageToken !== undefined,
    };
  }

  async #historyPage(
    position: GmailCursorPosition,
    cancellation: ConnectorCancellationSignal,
  ): Promise<ConnectorPageResult> {
    const start = requiredHistory(position.startHistoryId);
    const response = await this.#json(
      this.#historyUrl(start, position.pageToken),
      "history-list",
      "cursor-expired",
      cancellation,
    );
    if (!response.found || !isRecord(response.body)) {
      throw gmailError("response-invalid", false);
    }
    const responseHistoryId = historyId(response.body["historyId"]);
    const actions = historyActions(response.body["history"], this.#config);
    const events: SourceEvent[] = [];
    for (const [id, action] of actions) {
      assertCancellationActive(cancellation);
      if (action === "upsert") {
        const current = await this.#loadMessage(id, cancellation);
        if (current !== null && current.labelIds.has(this.#config.labelId)) {
          events.push(current.event);
          continue;
        }
      }
      events.push(await this.#deleteEvent(id, start, responseHistoryId));
    }
    const nextPageToken = opaquePageToken(response.body["nextPageToken"]);
    const nextPosition: GmailCursorPosition = Object.freeze({
      formatVersion: 1,
      kind: "gmail-label-mail",
      userId: this.#config.userId,
      labelId: this.#config.labelId,
      phase: "incremental",
      startHistoryId: nextPageToken === undefined ? responseHistoryId : start,
      ...(nextPageToken === undefined ? {} : { pageToken: nextPageToken }),
    });
    return {
      events,
      position: nextPosition,
      hasMore: nextPageToken !== undefined,
    };
  }

  async #loadMessage(
    id: string,
    cancellation: ConnectorCancellationSignal,
  ): Promise<ReturnType<typeof normalizeGmailMessage> | null> {
    const response = await this.#json(
      this.#messageGetUrl(id),
      "message-get",
      "missing",
      cancellation,
    );
    if (!response.found) return null;
    return normalizeGmailMessage(response.body, this.#config);
  }

  async #deleteEvent(
    id: string,
    startHistoryId: string,
    responseHistoryId: string,
  ): Promise<SourceEvent> {
    const digest = await this.#dependencies.hasher.digestJson(
      {
        domain: "memory-cortex:gmail:delete-revision:v1",
        connectorInstanceId: this.instanceId,
        startHistoryId,
        responseHistoryId,
        externalId: id,
      },
      "sha-256",
    );
    return { type: "delete", external_id: id, revision: `deleted:${digest}` };
  }

  async #pageId(
    before: GmailCursorPosition,
    after: GmailCursorPosition,
    events: readonly SourceEvent[],
  ): Promise<string> {
    const digest = await this.#dependencies.hasher.digestJson(
      {
        domain: "memory-cortex:gmail:page-id:v1",
        connectorInstanceId: this.instanceId,
        before: before as unknown as JsonValue,
        after: after as unknown as JsonValue,
        events: eventIdentity(events),
      },
      "sha-256",
    );
    return `gmail-page:${digest}`;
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
      if (error instanceof GmailConnectorError && error.code === "cancelled") {
        throw error;
      }
    }
    throw gmailError(
      "response-too-large",
      false,
      undefined,
      "delete-circuit-breaker",
    );
  }

  #profileUrl(): string {
    return this.#url("profile");
  }

  #messageListUrl(pageToken: string | undefined): string {
    return this.#url("message-list", undefined, {
      labelIds: this.#config.labelId,
      maxResults: String(this.#config.pageSize),
      ...(pageToken === undefined ? {} : { pageToken }),
    });
  }

  #messageGetUrl(id: string): string {
    const safeId = opaqueIdentifier(id);
    return this.#url("message-get", safeId, { format: "full" });
  }

  #historyUrl(start: string, pageToken: string | undefined): string {
    const url = new URL(
      `${GMAIL_ORIGIN}/gmail/v1/users/${this.#config.encodedUserId}/history`,
    );
    url.searchParams.set("startHistoryId", start);
    url.searchParams.set("labelId", this.#config.labelId);
    url.searchParams.set("maxResults", String(this.#config.pageSize));
    if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);
    for (const type of [
      "messageAdded",
      "messageDeleted",
      "labelAdded",
      "labelRemoved",
    ]) {
      url.searchParams.append("historyTypes", type);
    }
    const value = url.toString();
    validateRequestUrl(value, "history-list", this.#config);
    return value;
  }

  #url(
    kind: RequestKind,
    messageId?: string,
    query: Readonly<Record<string, string>> = {},
  ): string {
    const base = `/gmail/v1/users/${this.#config.encodedUserId}`;
    const path =
      kind === "profile"
        ? `${base}/profile`
        : kind === "history-list"
          ? `${base}/history`
          : kind === "message-list"
            ? `${base}/messages`
            : `${base}/messages/${encodeURIComponent(messageId ?? "")}`;
    const url = new URL(`${GMAIL_ORIGIN}${path}`);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
    const result = url.toString();
    validateRequestUrl(result, kind, this.#config);
    return result;
  }

  async #json(
    url: string,
    kind: RequestKind,
    notFound: NotFoundMode,
    cancellation: ConnectorCancellationSignal,
  ): Promise<RequestResult> {
    assertCancellationActive(cancellation);
    validateRequestUrl(url, kind, this.#config);
    let refreshed = false;
    let throttles = 0;
    let retryAfterMs = 1_000;
    let token = await this.#token(false, cancellation);
    for (;;) {
      assertCancellationActive(cancellation);
      let response: GmailFetchResponse;
      const controller = new AbortController();
      try {
        const pending = this.#dependencies.fetch(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          signal: controller.signal,
        });
        void pending.then(
          (lateResponse) => {
            if (cancellation.cancelled) cancelBody(lateResponse);
          },
          () => undefined,
        );
        response = await awaitCancellationBoundary(pending, cancellation, () =>
          controller.abort(),
        );
      } catch (error) {
        if (error instanceof GmailConnectorError) throw error;
        if (cancellation.cancelled) throw cancellationError();
        throw gmailError("provider-unavailable");
      }
      assertCancellationActive(cancellation, response);
      let status: number;
      try {
        status = responseStatus(response);
      } catch (error) {
        cancelBody(response);
        throw error;
      }
      if (status === 401 && !refreshed) {
        cancelBody(response);
        refreshed = true;
        token = await this.#token(true, cancellation);
        continue;
      }
      if (status === 401) {
        cancelBody(response);
        throw gmailError("authentication-failed", false);
      }
      if (status === 403) {
        cancelBody(response);
        throw gmailError("permission-denied", false);
      }
      if (status === 404) {
        cancelBody(response);
        if (notFound === "cursor-expired") {
          throw gmailError("cursor-expired", false);
        }
        if (notFound === "missing") return { found: false };
        throw gmailError("response-invalid", false);
      }
      if (status === 429) {
        cancelBody(response);
        retryAfterMs = retryDelay(
          responseHeader(response, "Retry-After"),
          throttles,
          this.#config.maxRetryAfterMs,
          this.#dependencies.clock.now().getTime(),
        );
        if (throttles >= this.#config.maxThrottleRetries) {
          throw gmailError("throttled", true, retryAfterMs);
        }
        throttles += 1;
        try {
          await awaitCancellationBoundary(
            this.#dependencies.clock.sleep(retryAfterMs),
            cancellation,
          );
        } catch (error) {
          if (error instanceof GmailConnectorError) throw error;
          throw gmailError("provider-unavailable");
        }
        continue;
      }
      if (status >= 500) {
        cancelBody(response);
        throw gmailError("provider-unavailable", true);
      }
      if (status !== 200) {
        cancelBody(response);
        throw gmailError("response-invalid", false);
      }
      const text = await readBounded(response, this.#config, cancellation);
      try {
        return { found: true, body: JSON.parse(text) as unknown };
      } catch {
        throw gmailError("response-invalid", false);
      }
    }
  }

  async #token(
    forceRefresh: boolean,
    cancellation: ConnectorCancellationSignal,
  ): Promise<string> {
    assertCancellationActive(cancellation);
    try {
      const value = await awaitCancellationBoundary(
        this.#dependencies.accessTokens.getAccessToken({ forceRefresh }),
        cancellation,
      );
      if (
        typeof value !== "string" ||
        value.length < 8 ||
        value.length > 16_384 ||
        /\s/u.test(value)
      ) {
        throw gmailError("provider-unavailable", false);
      }
      return value;
    } catch (error) {
      if (error instanceof GmailConnectorError) throw error;
      if (
        error instanceof OAuthCredentialError &&
        error.code === "authentication-required"
      ) {
        throw gmailError("authentication-failed", false);
      }
      throw gmailError(
        "provider-unavailable",
        error instanceof OAuthCredentialError ? error.retryable : true,
      );
    }
  }
}

function parseCursor(
  cursor: ConnectorCursor | null,
  config: NormalizedGmailConfig,
  connectorId: string,
): ParsedCursor {
  try {
    if (cursor === null) return { sequence: 0, position: null };
    if (
      cursor.connectorId !== connectorId ||
      !Number.isSafeInteger(cursor.sequence) ||
      cursor.sequence < 0 ||
      !isRecord(cursor.position)
    ) {
      throw gmailError("cursor-invalid", false);
    }
    const value = cursor.position;
    const common =
      value["formatVersion"] === 1 &&
      value["kind"] === "gmail-label-mail" &&
      value["userId"] === config.userId &&
      value["labelId"] === config.labelId;
    if (!common) throw gmailError("cursor-invalid", false);
    if (value["phase"] === "initial") {
      if (
        !hasExactKeys(value, [
          "formatVersion",
          "kind",
          "userId",
          "labelId",
          "phase",
          "baselineHistoryId",
          ...(value["pageToken"] === undefined ? [] : ["pageToken"]),
        ])
      ) {
        throw gmailError("cursor-invalid", false);
      }
      const baselineHistoryId = cursorHistory(value["baselineHistoryId"]);
      const pageToken = cursorPageToken(value["pageToken"]);
      return {
        sequence: cursor.sequence,
        position: {
          formatVersion: 1,
          kind: "gmail-label-mail",
          userId: config.userId,
          labelId: config.labelId,
          phase: "initial",
          baselineHistoryId,
          ...(pageToken === undefined ? {} : { pageToken }),
        },
      };
    }
    if (
      value["phase"] !== "incremental" ||
      !hasExactKeys(value, [
        "formatVersion",
        "kind",
        "userId",
        "labelId",
        "phase",
        "startHistoryId",
        ...(value["pageToken"] === undefined ? [] : ["pageToken"]),
      ])
    ) {
      throw gmailError("cursor-invalid", false);
    }
    const startHistoryId = cursorHistory(value["startHistoryId"]);
    const pageToken = cursorPageToken(value["pageToken"]);
    return {
      sequence: cursor.sequence,
      position: {
        formatVersion: 1,
        kind: "gmail-label-mail",
        userId: config.userId,
        labelId: config.labelId,
        phase: "incremental",
        startHistoryId,
        ...(pageToken === undefined ? {} : { pageToken }),
      },
    };
  } catch (error) {
    if (error instanceof GmailConnectorError) throw error;
    throw gmailError("cursor-invalid", false);
  }
}

function parseMessageReferences(value: unknown, maximum: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw gmailError("response-invalid", false);
  if (value.length > maximum) {
    throw gmailError("response-too-large", false);
  }
  const ids = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) throw gmailError("response-invalid", false);
    ids.add(opaqueIdentifier(item["id"]));
  }
  return [...ids];
}

function historyActions(
  value: unknown,
  config: NormalizedGmailConfig,
): Map<string, "delete" | "upsert"> {
  if (value === undefined) return new Map();
  if (!Array.isArray(value)) throw gmailError("response-invalid", false);
  if (value.length > config.maxMessagesPerPage) {
    throw gmailError("response-too-large", false);
  }
  const actions = new Map<string, "delete" | "upsert">();
  for (const record of value) {
    if (!isRecord(record)) throw gmailError("response-invalid", false);
    historyId(record["id"]);
    applyMessageChanges(record["messagesAdded"], "upsert", actions);
    applyLabelChanges(record["labelsAdded"], config.labelId, "upsert", actions);
    applyLabelChanges(
      record["labelsRemoved"],
      config.labelId,
      "delete",
      actions,
    );
    applyMessageChanges(record["messagesDeleted"], "delete", actions);
    if (actions.size > config.maxMessagesPerPage) {
      throw gmailError("response-too-large", false);
    }
  }
  return actions;
}

function applyMessageChanges(
  value: unknown,
  action: "delete" | "upsert",
  output: Map<string, "delete" | "upsert">,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw gmailError("response-invalid", false);
  if (value.length > 1_000) {
    throw gmailError("response-too-large", false);
  }
  for (const item of value) {
    if (!isRecord(item) || !isRecord(item["message"])) {
      throw gmailError("response-invalid", false);
    }
    output.set(opaqueIdentifier(item["message"]["id"]), action);
  }
}

function applyLabelChanges(
  value: unknown,
  labelId: string,
  action: "delete" | "upsert",
  output: Map<string, "delete" | "upsert">,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw gmailError("response-invalid", false);
  if (value.length > 1_000) {
    throw gmailError("response-too-large", false);
  }
  for (const item of value) {
    if (
      !isRecord(item) ||
      !isRecord(item["message"]) ||
      !Array.isArray(item["labelIds"])
    ) {
      throw gmailError("response-invalid", false);
    }
    if (item["labelIds"].length > 500) {
      throw gmailError("response-too-large", false);
    }
    if (
      item["labelIds"].some(
        (value) =>
          typeof value !== "string" || value.length === 0 || value.length > 512,
      )
    ) {
      throw gmailError("response-invalid", false);
    }
    if (item["labelIds"].includes(labelId)) {
      output.set(opaqueIdentifier(item["message"]["id"]), action);
    }
  }
}

function validateRequestUrl(
  value: string,
  kind: RequestKind,
  config: NormalizedGmailConfig,
): void {
  if (value.length > 16_384) throw gmailError("hostile-link", false);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw gmailError("hostile-link", false);
  }
  const base = `/gmail/v1/users/${config.encodedUserId}`;
  const expected =
    kind === "profile"
      ? `${base}/profile`
      : kind === "history-list"
        ? `${base}/history`
        : kind === "message-list"
          ? `${base}/messages`
          : `${base}/messages/`;
  const pathAllowed =
    kind === "message-get"
      ? url.pathname.startsWith(expected) &&
        opaqueIdentifier(decodePathTail(url.pathname.slice(expected.length)))
          .length > 0
      : url.pathname === expected;
  const allowedQueries: ReadonlySet<string> =
    kind === "profile"
      ? new Set()
      : kind === "message-list"
        ? new Set(["labelIds", "maxResults", "pageToken"])
        : kind === "history-list"
          ? new Set([
              "startHistoryId",
              "labelId",
              "maxResults",
              "pageToken",
              "historyTypes",
            ])
          : new Set(["format"]);
  let queryAllowed = true;
  url.searchParams.forEach((_queryValue, key) => {
    if (!allowedQueries.has(key)) queryAllowed = false;
  });
  if (
    url.origin !== GMAIL_ORIGIN ||
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.port.length > 0 ||
    url.hash.length > 0 ||
    !pathAllowed ||
    !queryAllowed ||
    !queryMatchesRequest(url.searchParams, kind, config)
  ) {
    throw gmailError("hostile-link", false);
  }
}

function queryMatchesRequest(
  query: URLSearchParams,
  kind: RequestKind,
  config: NormalizedGmailConfig,
): boolean {
  if (kind === "profile") return query.toString().length === 0;
  if (kind === "message-get") return exactly(query, "format", "full");
  if (
    !exactly(query, "maxResults", String(config.pageSize)) ||
    !optionalPageToken(query)
  ) {
    return false;
  }
  if (kind === "message-list") {
    return exactly(query, "labelIds", config.labelId);
  }
  const historyTypes = query.getAll("historyTypes");
  return (
    exactly(query, "labelId", config.labelId) &&
    query.getAll("startHistoryId").length === 1 &&
    /^[0-9]{1,32}$/u.test(query.get("startHistoryId") ?? "") &&
    historyTypes.length === 4 &&
    historyTypes[0] === "messageAdded" &&
    historyTypes[1] === "messageDeleted" &&
    historyTypes[2] === "labelAdded" &&
    historyTypes[3] === "labelRemoved"
  );
}

function exactly(query: URLSearchParams, key: string, value: string): boolean {
  const values = query.getAll(key);
  return values.length === 1 && values[0] === value;
}

function optionalPageToken(query: URLSearchParams): boolean {
  const values = query.getAll("pageToken");
  if (values.length === 0) return true;
  if (values.length !== 1) return false;
  try {
    return opaquePageToken(values[0]) !== undefined;
  } catch {
    return false;
  }
}

async function readBounded(
  response: GmailFetchResponse,
  config: NormalizedGmailConfig,
  cancellation: ConnectorCancellationSignal,
): Promise<string> {
  assertCancellationActive(cancellation, response);
  let body: AsyncIterable<Uint8Array>;
  try {
    body = response.body;
  } catch {
    throw gmailError("provider-unavailable");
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
    cancelBody(response);
    throw gmailError("provider-unavailable");
  }
  try {
    for (;;) {
      const current = await awaitCancellationBoundary(
        iterator.next(),
        cancellation,
        () => cancelBody(response),
      );
      if (current.done === true) {
        exhausted = true;
        break;
      }
      const chunk = current.value;
      assertCancellationActive(cancellation, response);
      if (!(chunk instanceof Uint8Array)) {
        cancelBody(response);
        throw gmailError("response-invalid", false);
      }
      bytes += chunk.byteLength;
      if (bytes > config.maxResponseBytes) {
        cancelBody(response);
        throw gmailError("response-too-large", false);
      }
      let decoded: string;
      try {
        decoded = decoder.decode(chunk, { stream: true });
      } catch {
        cancelBody(response);
        throw gmailError("response-invalid", false);
      }
      characters += decoded.length;
      if (characters > config.maxResponseChars) {
        cancelBody(response);
        throw gmailError("response-too-large", false);
      }
      parts.push(decoded);
    }
    let tail: string;
    try {
      tail = decoder.decode();
    } catch {
      cancelBody(response);
      throw gmailError("response-invalid", false);
    }
    characters += tail.length;
    if (characters > config.maxResponseChars) {
      cancelBody(response);
      throw gmailError("response-too-large", false);
    }
    parts.push(tail);
    return parts.join("");
  } catch (error) {
    if (error instanceof GmailConnectorError) throw error;
    cancelBody(response);
    throw gmailError("provider-unavailable");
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

function responseStatus(response: GmailFetchResponse): number {
  try {
    if (
      !Number.isSafeInteger(response.status) ||
      response.status < 100 ||
      response.status > 599
    ) {
      throw gmailError("response-invalid", false);
    }
    return response.status;
  } catch (error) {
    if (error instanceof GmailConnectorError) throw error;
    throw gmailError("provider-unavailable");
  }
}

function responseHeader(
  response: GmailFetchResponse,
  name: string,
): string | null {
  try {
    return response.headers.get(name);
  } catch {
    throw gmailError("provider-unavailable");
  }
}

function cancelBody(response: GmailFetchResponse): void {
  if (response.cancelBody === undefined) return;
  try {
    const pending = response.cancelBody();
    void Promise.resolve(pending).catch(() => undefined);
  } catch {
    // Best-effort cancellation never replaces the fixed outward error.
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

function retryDelay(
  value: string | null,
  attempt: number,
  maximum: number,
  now: number,
): number {
  if (!Number.isFinite(now)) throw gmailError("provider-unavailable");
  const normalized = value?.trim();
  if (normalized !== undefined && /^(0|[1-9][0-9]{0,5})$/u.test(normalized)) {
    return Math.max(1, Math.min(maximum, Number(normalized) * 1_000));
  }
  if (normalized !== undefined) {
    const retryAt = Date.parse(normalized);
    if (Number.isFinite(retryAt)) {
      return Math.max(1, Math.min(maximum, retryAt - now));
    }
  }
  return Math.min(maximum, 1_000 * 2 ** Math.min(attempt, 8));
}

function eventIdentity(events: readonly SourceEvent[]): string[] {
  return events.map((event) =>
    event.type === "upsert"
      ? `u:${event.document.external_id}:${event.revision}`
      : `d:${event.external_id}:${event.revision}`,
  );
}

function opaqueIdentifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    !/^[A-Za-z0-9_-]+$/u.test(value)
  ) {
    throw gmailError("response-invalid", false);
  }
  return value;
}

function cursorHistory(value: unknown): string {
  try {
    return historyId(value);
  } catch {
    throw gmailError("cursor-invalid", false);
  }
}

function cursorPageToken(value: unknown): string | undefined {
  try {
    return opaquePageToken(value);
  } catch {
    throw gmailError("cursor-invalid", false);
  }
}

function requiredHistory(value: string | undefined): string {
  if (value === undefined) throw gmailError("cursor-invalid", false);
  return value;
}

function decodePathTail(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw gmailError("hostile-link", false);
  }
}

function hasExactKeys(
  value: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    expected.every((key, i) => actual[i] === key)
  );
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
  response?: GmailFetchResponse,
): void {
  if (cancellation.cancelled) {
    if (response !== undefined) cancelBody(response);
    throw cancellationError();
  }
}

function cancellationError(): GmailConnectorError {
  return gmailError("cancelled", false);
}

function validateDependencies(dependencies: GmailConnectorDependencies): void {
  try {
    if (
      typeof dependencies.fetch !== "function" ||
      typeof dependencies.accessTokens?.getAccessToken !== "function" ||
      typeof dependencies.hasher?.digestJson !== "function" ||
      typeof dependencies.clock?.now !== "function" ||
      typeof dependencies.clock?.sleep !== "function" ||
      (dependencies.deleteBatchApproval !== undefined &&
        typeof dependencies.deleteBatchApproval?.approveDeleteBatch !==
          "function")
    ) {
      throw gmailError("configuration-invalid", false);
    }
  } catch (error) {
    if (error instanceof GmailConnectorError) throw error;
    throw gmailError("configuration-invalid", false);
  }
}
