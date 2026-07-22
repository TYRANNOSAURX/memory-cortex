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
  normalizeJmapConfig,
  resolveApprovedSessionRedirect,
  validateApprovedEndpoint,
  type NormalizedJmapConfig,
} from "./config.js";
import { JmapConnectorError, jmapError } from "./errors.js";
import { normalizeJmapEmail } from "./normalize.js";
import {
  emailChangesRequest,
  emailGetRequest,
  emailQueryRequest,
  initialStateRequest,
  parseEmailChanges,
  parseEmailGet,
  parseEmailQuery,
  parseInitialState,
  parseJmapSession,
  type JmapSession,
} from "./protocol.js";
import type { JmapConnectorDependencies, JmapFetchResponse } from "./types.js";

interface InitialPosition {
  readonly formatVersion: 1;
  readonly kind: "jmap-mail";
  readonly sessionUrl: string;
  readonly accountId: string;
  readonly mailboxId: string;
  readonly phase: "initial-query";
  readonly startState: string;
  readonly queryState: string;
  readonly total: number;
  readonly position: number;
}

interface ChangesPosition {
  readonly formatVersion: 1;
  readonly kind: "jmap-mail";
  readonly sessionUrl: string;
  readonly accountId: string;
  readonly mailboxId: string;
  readonly phase: "changes";
  readonly emailState: string;
}

type RuntimeCursor =
  | { readonly phase: "new"; readonly sequence: 0 }
  | {
      readonly phase: "initial-query";
      readonly sequence: number;
      readonly startState: string;
      readonly queryState: string | null;
      readonly total: number | null;
      readonly position: number;
    }
  | {
      readonly phase: "changes";
      readonly sequence: number;
      readonly emailState: string;
    };

interface PageResult {
  readonly page: SourcePage;
  readonly next: Exclude<RuntimeCursor, { readonly phase: "new" }>;
  readonly complete: boolean;
}

interface JsonResponse {
  readonly kind: "json";
  readonly value: unknown;
}

interface RedirectResponse {
  readonly kind: "redirect";
  readonly url: string;
}

const CHECKPOINT_EPOCH = "1970-01-01T00:00:00.000Z";

export const JMAP_CONNECTOR_TYPE = "memory-cortex.jmap-mail";

export const JMAP_CONNECTOR_MANIFEST: ConnectorManifest =
  validateConnectorManifest({
    manifestVersion: 1,
    connectorType: JMAP_CONNECTOR_TYPE,
    sdkCompatibility: {
      minimum: "1.0.0",
      maximumExclusive: "2.0.0",
    },
    displayName: "JMAP mail",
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
        required: ["sessionUrl", "accountId", "mailboxId", "source"],
        properties: {
          sessionUrl: {
            type: "string",
            format: "uri",
            minLength: 8,
            maxLength: 8_192,
          },
          approvedOrigins: {
            type: "array",
            maxItems: 16,
            uniqueItems: true,
            items: { type: "string", format: "uri", maxLength: 2_048 },
          },
          accountId: {
            type: "string",
            minLength: 1,
            maxLength: 255,
            pattern: "^[A-Za-z0-9_-]+$",
          },
          mailboxId: {
            type: "string",
            minLength: 1,
            maxLength: 255,
            pattern: "^[A-Za-z0-9_-]+$",
          },
          source: { type: "string", minLength: 1, maxLength: 128 },
          queryPageSize: { type: "integer", minimum: 1, maximum: 500 },
          maxPagesPerPoll: {
            type: "integer",
            minimum: 1,
            maximum: 1_000,
          },
          maxInitialItems: {
            type: "integer",
            minimum: 1,
            maximum: 1_000_000,
          },
          maxBodyChars: {
            type: "integer",
            minimum: 1,
            maximum: 10_000_000,
          },
          maxBodyParts: { type: "integer", minimum: 1, maximum: 1_000 },
          maxMailboxIds: {
            type: "integer",
            minimum: 1,
            maximum: 10_000,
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
            minimum: 0,
            maximum: 10,
          },
          maxRetryAfterMs: {
            type: "integer",
            minimum: 1,
            maximum: 300_000,
          },
          maxSessionRedirects: {
            type: "integer",
            minimum: 0,
            maximum: 10,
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

export class JmapMailConnector implements SourceConnector {
  readonly connectorType = JMAP_CONNECTOR_TYPE;
  readonly instanceId: string;
  readonly manifest = JMAP_CONNECTOR_MANIFEST;
  readonly #dependencies: JmapConnectorDependencies;
  readonly #config: NormalizedJmapConfig;

  constructor(dependencies: JmapConnectorDependencies) {
    let checkedConfig: NormalizedJmapConfig;
    try {
      validateDependencies(dependencies);
      checkedConfig = normalizeJmapConfig(dependencies.config);
    } catch (error) {
      if (error instanceof JmapConnectorError) throw error;
      throw jmapError("configuration-invalid", false);
    }
    this.#dependencies = dependencies;
    this.#config = checkedConfig;
    this.instanceId = this.#config.connectorInstanceId;
  }

  async authenticate(
    context: ConnectorAuthenticationContext,
  ): Promise<AuthState> {
    assertActive(context.cancellation);
    try {
      // Session discovery is the scoped authorization probe: it follows only
      // approved redirects, bounds the response, validates capabilities, and
      // confirms the configured account before reporting readiness.
      await this.#discoverSession(context.cancellation);
      assertActive(context.cancellation);
      const secretRefs: AuthState["secretRefs"] = [];
      const metadata: AuthState["metadata"] = {
        protocol: "jmap",
        standards: "RFC 8620, RFC 8621",
      };
      Object.freeze(secretRefs);
      Object.freeze(metadata);
      return Object.freeze({ status: "ready" as const, secretRefs, metadata });
    } catch (error) {
      if (context.cancellation.cancelled) throw cancellationError();
      if (
        error instanceof JmapConnectorError &&
        error.code === "authentication-failed"
      ) {
        const secretRefs: AuthState["secretRefs"] = [];
        const metadata: AuthState["metadata"] = {};
        Object.freeze(secretRefs);
        Object.freeze(metadata);
        return Object.freeze({
          status: "reauth-required" as const,
          secretRefs,
          metadata,
        });
      }
      if (error instanceof JmapConnectorError) throw error;
      throw jmapError("provider-unavailable");
    }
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
    assertActive(context.cancellation);
    try {
      for await (const page of this.#pollUnchecked(
        cursor,
        context.cancellation,
      )) {
        assertActive(context.cancellation);
        yield page;
      }
    } catch (error) {
      if (context.cancellation.cancelled) throw cancellationError();
      if (error instanceof JmapConnectorError) throw error;
      throw jmapError("provider-unavailable");
    }
  }

  async *#pollUnchecked(
    cursor: ConnectorCursor | null,
    cancellation: ConnectorCancellationSignal,
  ): AsyncIterable<SourcePage> {
    const parsed = parseCursor(cursor, this.#config, this.instanceId);
    const session = await this.#discoverSession(cancellation);
    let runtime: Exclude<RuntimeCursor, { readonly phase: "new" }>;
    if (parsed.phase === "new") {
      const body = initialStateRequest(this.#config, session.maxSizeRequest);
      const response = await this.#apiJson(session, body, cancellation);
      runtime = Object.freeze({
        phase: "initial-query" as const,
        sequence: 0,
        startState: parseInitialState(response, this.#config),
        queryState: null,
        total: null,
        position: 0,
      });
    } else {
      runtime = parsed;
    }

    for (
      let pageNumber = 0;
      pageNumber < this.#config.maxPagesPerPoll;
      pageNumber += 1
    ) {
      assertActive(cancellation);
      const result: PageResult =
        runtime.phase === "initial-query"
          ? await this.#initialPage(runtime, session, cancellation)
          : await this.#changesPage(runtime, session, cancellation);
      runtime = result.next;
      yield result.page;
      if (result.complete) return;
    }
  }

  async #initialPage(
    cursor: Extract<RuntimeCursor, { readonly phase: "initial-query" }>,
    session: JmapSession,
    cancellation: ConnectorCancellationSignal,
  ): Promise<PageResult> {
    const request = emailQueryRequest(
      this.#config,
      cursor.position,
      session.maxSizeRequest,
    );
    const query = parseEmailQuery(
      await this.#apiJson(session, request, cancellation),
      this.#config,
      cursor.position,
      cursor.queryState,
      cursor.total,
    );
    const messages = await this.#getEmails(query.ids, session, cancellation);
    const events: SourceEvent[] = [];
    for (const message of messages) {
      assertActive(cancellation);
      const normalized = normalizeJmapEmail(message, this.#config);
      // A query hit can move out before Email/get. It was never established as
      // tracked in this scan, so this race is skipped rather than tombstoned.
      if (normalized.kind === "outside-mailbox") continue;
      events.push(
        Object.freeze({
          type: "upsert" as const,
          document: normalized.document,
          revision: await this.#upsertRevision(
            normalized.document as unknown as JsonValue,
            cancellation,
          ),
        }),
      );
    }

    const nextPosition = query.position + query.ids.length;
    const finished = nextPosition >= query.total;
    const next: PageResult["next"] = finished
      ? Object.freeze({
          phase: "changes" as const,
          sequence: cursor.sequence + 1,
          emailState: cursor.startState,
        })
      : Object.freeze({
          phase: "initial-query" as const,
          sequence: cursor.sequence + 1,
          startState: cursor.startState,
          queryState: query.queryState,
          total: query.total,
          position: nextPosition,
        });
    const page = await this.#page(
      cursor.sequence,
      next,
      events,
      "initial-query",
      {
        requestPosition: cursor.position,
        queryState: query.queryState,
        total: query.total,
        nextPosition,
        finished,
      },
      cancellation,
    );
    return Object.freeze({ page, next, complete: finished });
  }

  async #changesPage(
    cursor: Extract<RuntimeCursor, { readonly phase: "changes" }>,
    session: JmapSession,
    cancellation: ConnectorCancellationSignal,
  ): Promise<PageResult> {
    const request = emailChangesRequest(
      this.#config,
      cursor.emailState,
      session.maxSizeRequest,
    );
    const changes = parseEmailChanges(
      await this.#apiJson(session, request, cancellation),
      this.#config,
      cursor.emailState,
    );
    const destroyed = new Set(changes.destroyed);
    const requested = [
      ...new Set([...changes.created, ...changes.updated]),
    ].filter((id) => !destroyed.has(id));
    const messages = await this.#getEmails(requested, session, cancellation);
    const updated = new Set(changes.updated);
    const events: SourceEvent[] = [];

    for (const message of messages) {
      assertActive(cancellation);
      const normalized = normalizeJmapEmail(message, this.#config);
      if (normalized.kind === "outside-mailbox") {
        if (updated.has(normalized.externalId)) {
          events.push(
            await this.#deleteEvent(
              normalized.externalId,
              cursor.emailState,
              changes.newState,
              "mailbox-removed",
              cancellation,
            ),
          );
        }
        continue;
      }
      events.push(
        Object.freeze({
          type: "upsert" as const,
          document: normalized.document,
          revision: await this.#upsertRevision(
            normalized.document as unknown as JsonValue,
            cancellation,
          ),
        }),
      );
    }
    for (const id of changes.destroyed) {
      events.push(
        await this.#deleteEvent(
          id,
          cursor.emailState,
          changes.newState,
          "destroyed",
          cancellation,
        ),
      );
    }

    const next = Object.freeze({
      phase: "changes" as const,
      sequence: cursor.sequence + 1,
      emailState: changes.newState,
    });
    const page = await this.#page(
      cursor.sequence,
      next,
      events,
      "changes",
      {
        oldState: changes.oldState,
        newState: changes.newState,
        hasMoreChanges: changes.hasMoreChanges,
        created: changes.created,
        updated: changes.updated,
        destroyed: changes.destroyed,
      },
      cancellation,
    );
    return Object.freeze({
      page,
      next,
      complete: !changes.hasMoreChanges,
    });
  }

  async #getEmails(
    ids: readonly string[],
    session: JmapSession,
    cancellation: ConnectorCancellationSignal,
  ): Promise<readonly Readonly<Record<string, unknown>>[]> {
    if (ids.length === 0) return Object.freeze([]);
    const byId = new Map<string, Readonly<Record<string, unknown>>>();
    const batchSize = Math.min(
      session.maxObjectsInGet,
      this.#config.queryPageSize,
    );
    for (let offset = 0; offset < ids.length; offset += batchSize) {
      assertActive(cancellation);
      const batch = ids.slice(offset, offset + batchSize);
      const callId = `email-get-${Math.floor(offset / batchSize)}`;
      const request = emailGetRequest(
        this.#config,
        batch,
        callId,
        session.maxSizeRequest,
      );
      const result = parseEmailGet(
        await this.#apiJson(session, request, cancellation),
        this.#config,
        batch,
        callId,
      );
      // `notFound` is deliberately only accounted for. It never authorizes a
      // delete, including for an ID returned by Email/changes as updated.
      for (const message of result.list) {
        const id = message["id"];
        if (typeof id !== "string" || byId.has(id)) {
          throw jmapError("response-invalid", false);
        }
        byId.set(id, message);
      }
    }
    return Object.freeze(
      ids.flatMap((id) => {
        const message = byId.get(id);
        return message === undefined ? [] : [message];
      }),
    );
  }

  async #page(
    previousSequence: number,
    next: Exclude<RuntimeCursor, { readonly phase: "new" }>,
    events: SourceEvent[],
    phase: "changes" | "initial-query",
    material: JsonValue,
    cancellation: ConnectorCancellationSignal,
  ): Promise<SourcePage> {
    const nextPosition = cursorPosition(next, this.#config);
    const pageIdDigest = await this.#digest(
      {
        domain: "memory-cortex:jmap:page-id:v1",
        connectorInstanceId: this.instanceId,
        phase,
        previousSequence,
        nextPosition: nextPosition as unknown as JsonValue,
        material,
        events: eventIdentity(events),
      },
      cancellation,
    );
    const pageId = `jmap-page:${pageIdDigest}`;
    await this.#assertDeleteBatchAuthorized(
      events,
      pageId,
      previousSequence,
      next.sequence,
      cancellation,
    );
    assertActive(cancellation);
    Object.freeze(events);
    return Object.freeze({
      events,
      checkpoint: Object.freeze({
        connectorId: this.instanceId,
        cursor: Object.freeze({
          connectorId: this.instanceId,
          position: nextPosition as unknown as JsonValue,
          sequence: next.sequence,
        }),
        pageId,
        eventCount: events.length,
        observedAt: observedAtForEvents(events),
      }),
    });
  }

  async #upsertRevision(
    document: JsonValue,
    cancellation: ConnectorCancellationSignal,
  ): Promise<string> {
    const digest = await this.#digest(
      {
        domain: "memory-cortex:jmap:upsert-revision:v1",
        connectorInstanceId: this.instanceId,
        document,
      },
      cancellation,
    );
    return `jmap-email:${digest}`;
  }

  async #deleteEvent(
    externalId: string,
    oldState: string,
    newState: string,
    reason: "destroyed" | "mailbox-removed",
    cancellation: ConnectorCancellationSignal,
  ): Promise<SourceEvent> {
    const revision = await this.#digest(
      {
        domain: "memory-cortex:jmap:delete-revision:v1",
        connectorInstanceId: this.instanceId,
        externalId,
        oldState,
        newState,
        reason,
      },
      cancellation,
    );
    return Object.freeze({
      type: "delete" as const,
      external_id: externalId,
      revision: `jmap-delete:${revision}`,
    });
  }

  async #digest(
    value: JsonValue,
    cancellation: ConnectorCancellationSignal,
  ): Promise<string> {
    assertActive(cancellation);
    const digest = await awaitCancellationBoundary(
      this.#dependencies.hasher.digestJson(value, "sha-256"),
      cancellation,
    );
    if (!boundedString(digest, 1, 512)) {
      throw jmapError("provider-unavailable");
    }
    return digest;
  }

  async #assertDeleteBatchAuthorized(
    events: readonly SourceEvent[],
    pageId: string,
    previousSequence: number,
    nextSequence: number,
    cancellation: ConnectorCancellationSignal,
  ): Promise<void> {
    const deletes = events.filter((event) => event.type === "delete");
    if (deletes.length <= this.#config.deleteCircuitBreakerThreshold) return;
    const digest = await this.#digest(
      {
        domain: "memory-cortex:jmap:delete-approval:v1",
        connectorInstanceId: this.instanceId,
        pageId,
        previousSequence,
        nextSequence,
        deletes: deletes.map(
          (event) => `${event.external_id}:${event.revision}`,
        ),
      },
      cancellation,
    );
    const proposal = Object.freeze({
      proposalVersion: 1 as const,
      connectorInstanceId: this.instanceId,
      pageId,
      previousSequence,
      nextSequence,
      deleteCount: deletes.length,
      eventCount: events.length,
      digest,
    });
    let approval;
    try {
      const capability = this.#dependencies.deleteBatchApproval;
      if (capability === undefined) {
        throw jmapError(
          "permission-denied",
          false,
          undefined,
          "delete-circuit-breaker",
        );
      }
      approval = await awaitCancellationBoundary(
        Promise.resolve().then(() =>
          Reflect.apply(capability.approveDeleteBatch, capability, [proposal]),
        ),
        cancellation,
      );
    } catch (error) {
      if (cancellation.cancelled) throw cancellationError();
      if (
        error instanceof JmapConnectorError &&
        error.detail === "delete-circuit-breaker"
      ) {
        throw error;
      }
      throw jmapError(
        "permission-denied",
        false,
        undefined,
        "delete-circuit-breaker",
      );
    }
    if (
      !isRecord(approval) ||
      !hasExactKeys(approval, [
        "proposalVersion",
        "connectorInstanceId",
        "digest",
      ]) ||
      approval["proposalVersion"] !== 1 ||
      approval["connectorInstanceId"] !== this.instanceId ||
      approval["digest"] !== digest
    ) {
      throw jmapError(
        "permission-denied",
        false,
        undefined,
        "delete-circuit-breaker",
      );
    }
  }

  async #discoverSession(
    cancellation: ConnectorCancellationSignal,
  ): Promise<JmapSession> {
    let url = this.#config.sessionUrl;
    const visited = new Set<string>();
    for (
      let redirectCount = 0;
      redirectCount <= this.#config.maxSessionRedirects;
      redirectCount += 1
    ) {
      if (visited.has(url)) throw jmapError("hostile-link", false);
      visited.add(url);
      const response = await this.#requestJson(
        url,
        "session",
        undefined,
        cancellation,
        true,
      );
      if (response.kind === "json") {
        return parseJmapSession(response.value, this.#config);
      }
      url = response.url;
    }
    throw jmapError("hostile-link", false);
  }

  async #apiJson(
    session: JmapSession,
    body: string,
    cancellation: ConnectorCancellationSignal,
  ): Promise<unknown> {
    const response = await this.#requestJson(
      session.apiUrl,
      "api",
      body,
      cancellation,
      false,
    );
    if (response.kind !== "json") throw jmapError("response-invalid", false);
    return response.value;
  }

  async #requestJson(
    value: string,
    purpose: "api" | "session",
    body: string | undefined,
    cancellation: ConnectorCancellationSignal,
    allowRedirect: boolean,
  ): Promise<JsonResponse | RedirectResponse> {
    const url = validateApprovedEndpoint(value, this.#config);
    let forceRefresh = false;
    let throttleAttempts = 0;
    let retryAfterMs = 1_000;

    for (;;) {
      assertActive(cancellation);
      const token = await this.#accessToken(forceRefresh, cancellation);
      const controller = new AbortController();
      let response: JmapFetchResponse;
      try {
        const pending = this.#dependencies.fetch(url, {
          purpose,
          method: body === undefined ? "GET" : "POST",
          headers: Object.freeze({
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            ...(body === undefined
              ? {}
              : { "Content-Type": "application/json; charset=utf-8" }),
          }),
          ...(body === undefined ? {} : { body }),
          signal: controller.signal,
        });
        void pending.then(
          (lateResponse) => {
            if (cancellation.cancelled) cancelResponse(lateResponse);
          },
          () => undefined,
        );
        response = await awaitCancellationBoundary(pending, cancellation, () =>
          controller.abort(),
        );
      } catch (error) {
        if (error instanceof JmapConnectorError) throw error;
        if (cancellation.cancelled) throw cancellationError();
        throw jmapError("provider-unavailable");
      }
      assertActive(cancellation, response);
      const status = responseStatus(response);
      if (status === 200) {
        assertJsonContentType(response, false);
        return Object.freeze({
          kind: "json" as const,
          value: await readBoundedJson(response, this.#config, cancellation),
        });
      }
      if (
        allowRedirect &&
        purpose === "session" &&
        (status === 301 ||
          status === 302 ||
          status === 303 ||
          status === 307 ||
          status === 308)
      ) {
        const location = responseHeader(response, "Location");
        cancelResponse(response);
        if (location === null) throw jmapError("response-invalid", false);
        return Object.freeze({
          kind: "redirect" as const,
          url: resolveApprovedSessionRedirect(location, url, this.#config),
        });
      }
      if (status === 401) {
        cancelResponse(response);
        if (forceRefresh) throw jmapError("authentication-failed", false);
        forceRefresh = true;
        continue;
      }
      if (status === 403) {
        cancelResponse(response);
        throw jmapError("permission-denied", false);
      }
      if (status === 413) {
        cancelResponse(response);
        throw jmapError("response-too-large", false);
      }
      if (status === 429 || status === 503) {
        const retryAfter = responseHeader(response, "Retry-After");
        cancelResponse(response);
        let now: number;
        try {
          now = this.#dependencies.clock.now().valueOf();
        } catch {
          throw jmapError("provider-unavailable");
        }
        retryAfterMs = retryDelay(
          retryAfter,
          throttleAttempts,
          this.#config.maxRetryAfterMs,
          now,
        );
        if (throttleAttempts >= this.#config.maxThrottleRetries) {
          throw jmapError("throttled", true, retryAfterMs);
        }
        throttleAttempts += 1;
        await sleepWithCancellation(
          this.#dependencies.clock,
          retryAfterMs,
          cancellation,
        );
        continue;
      }
      if (status === 400) {
        assertJsonContentType(response, true);
        const requestError = await readBoundedJson(
          response,
          this.#config,
          cancellation,
        );
        throwRequestError(requestError);
      }
      cancelResponse(response);
      if (status >= 500) throw jmapError("provider-unavailable");
      throw jmapError("response-invalid", false);
    }
  }

  async #accessToken(
    forceRefresh: boolean,
    cancellation: ConnectorCancellationSignal,
  ): Promise<string> {
    assertActive(cancellation);
    try {
      const token = await awaitCancellationBoundary(
        this.#dependencies.accessTokens.getAccessToken({ forceRefresh }),
        cancellation,
      );
      if (
        !boundedString(token, 8, 16_384) ||
        /\s/u.test(token) ||
        /[\r\n]/u.test(token)
      ) {
        throw jmapError("authentication-failed", false);
      }
      return token;
    } catch (error) {
      if (error instanceof JmapConnectorError) throw error;
      if (
        error instanceof OAuthCredentialError &&
        error.code === "authentication-required"
      ) {
        throw jmapError("authentication-failed", false);
      }
      throw jmapError(
        "provider-unavailable",
        error instanceof OAuthCredentialError ? error.retryable : true,
      );
    }
  }
}

function cursorPosition(
  cursor: Exclude<RuntimeCursor, { readonly phase: "new" }>,
  config: NormalizedJmapConfig,
): InitialPosition | ChangesPosition {
  if (cursor.phase === "initial-query") {
    if (cursor.queryState === null || cursor.total === null) {
      throw jmapError("response-invalid", false);
    }
    return Object.freeze({
      formatVersion: 1 as const,
      kind: "jmap-mail" as const,
      sessionUrl: config.sessionUrl,
      accountId: config.accountId,
      mailboxId: config.mailboxId,
      phase: "initial-query" as const,
      startState: cursor.startState,
      queryState: cursor.queryState,
      total: cursor.total,
      position: cursor.position,
    });
  }
  return Object.freeze({
    formatVersion: 1 as const,
    kind: "jmap-mail" as const,
    sessionUrl: config.sessionUrl,
    accountId: config.accountId,
    mailboxId: config.mailboxId,
    phase: "changes" as const,
    emailState: cursor.emailState,
  });
}

function parseCursor(
  cursor: ConnectorCursor | null,
  config: NormalizedJmapConfig,
  connectorId: string,
): RuntimeCursor {
  if (cursor === null) return Object.freeze({ phase: "new", sequence: 0 });
  if (
    cursor.connectorId !== connectorId ||
    !Number.isSafeInteger(cursor.sequence) ||
    cursor.sequence < 0 ||
    cursor.sequence >= Number.MAX_SAFE_INTEGER ||
    !isRecord(cursor.position) ||
    cursor.position["formatVersion"] !== 1 ||
    cursor.position["kind"] !== "jmap-mail" ||
    cursor.position["sessionUrl"] !== config.sessionUrl ||
    cursor.position["accountId"] !== config.accountId ||
    cursor.position["mailboxId"] !== config.mailboxId
  ) {
    throw jmapError("cursor-invalid", false);
  }
  if (
    cursor.position["phase"] === "changes" &&
    hasExactKeys(cursor.position, [
      "formatVersion",
      "kind",
      "sessionUrl",
      "accountId",
      "mailboxId",
      "phase",
      "emailState",
    ]) &&
    boundedString(cursor.position["emailState"], 1, 4_096)
  ) {
    return Object.freeze({
      phase: "changes" as const,
      sequence: cursor.sequence,
      emailState: cursor.position["emailState"],
    });
  }
  if (
    cursor.position["phase"] === "initial-query" &&
    hasExactKeys(cursor.position, [
      "formatVersion",
      "kind",
      "sessionUrl",
      "accountId",
      "mailboxId",
      "phase",
      "startState",
      "queryState",
      "total",
      "position",
    ]) &&
    boundedString(cursor.position["startState"], 1, 4_096) &&
    boundedString(cursor.position["queryState"], 1, 4_096) &&
    Number.isSafeInteger(cursor.position["total"]) &&
    Number(cursor.position["total"]) > 0 &&
    Number(cursor.position["total"]) <= config.maxInitialItems &&
    Number.isSafeInteger(cursor.position["position"]) &&
    Number(cursor.position["position"]) > 0 &&
    Number(cursor.position["position"]) < Number(cursor.position["total"])
  ) {
    return Object.freeze({
      phase: "initial-query" as const,
      sequence: cursor.sequence,
      startState: cursor.position["startState"],
      queryState: cursor.position["queryState"],
      total: Number(cursor.position["total"]),
      position: Number(cursor.position["position"]),
    });
  }
  throw jmapError("cursor-invalid", false);
}

async function readBoundedJson(
  response: JmapFetchResponse,
  config: NormalizedJmapConfig,
  cancellation: ConnectorCancellationSignal,
): Promise<unknown> {
  const contentLength = responseHeader(response, "Content-Length");
  if (
    contentLength !== null &&
    /^(0|[1-9][0-9]*)$/u.test(contentLength.trim()) &&
    Number(contentLength) > config.maxResponseBytes
  ) {
    cancelResponse(response);
    throw jmapError("response-too-large", false);
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const output: string[] = [];
  let bytes = 0;
  let characters = 0;
  let iterator: AsyncIterator<Uint8Array>;
  try {
    iterator = response.body[Symbol.asyncIterator]();
  } catch {
    cancelResponse(response);
    throw jmapError("provider-unavailable");
  }
  let exhausted = false;
  try {
    for (;;) {
      const current = await awaitCancellationBoundary(
        iterator.next(),
        cancellation,
        () => cancelResponse(response),
      );
      if (current.done === true) {
        exhausted = true;
        break;
      }
      if (!(current.value instanceof Uint8Array)) {
        throw jmapError("response-invalid", false);
      }
      bytes += current.value.byteLength;
      if (bytes > config.maxResponseBytes) {
        throw jmapError("response-too-large", false);
      }
      const decoded = decoder.decode(current.value, { stream: true });
      characters += decoded.length;
      if (characters > config.maxResponseChars) {
        throw jmapError("response-too-large", false);
      }
      output.push(decoded);
    }
    const tail = decoder.decode();
    characters += tail.length;
    if (characters > config.maxResponseChars) {
      throw jmapError("response-too-large", false);
    }
    output.push(tail);
  } catch (error) {
    cancelResponse(response);
    if (error instanceof JmapConnectorError) throw error;
    throw jmapError("response-invalid", false);
  } finally {
    if (!exhausted) {
      try {
        await iterator.return?.();
      } catch {
        // Iterator cleanup never replaces a stable outward failure.
      }
    }
  }
  try {
    return JSON.parse(output.join("")) as unknown;
  } catch {
    throw jmapError("response-invalid", false);
  }
}

function throwRequestError(value: unknown): never {
  if (!isRecord(value) || !boundedString(value["type"], 1, 256)) {
    throw jmapError("response-invalid", false);
  }
  const type = value["type"];
  if (type.endsWith(":limit") || type.endsWith(":requestTooLarge")) {
    throw jmapError("response-too-large", false);
  }
  if (type.endsWith(":forbidden")) {
    throw jmapError("permission-denied", false);
  }
  throw jmapError("response-invalid", false);
}

function responseStatus(response: JmapFetchResponse): number {
  try {
    if (
      !Number.isSafeInteger(response.status) ||
      response.status < 100 ||
      response.status > 599
    ) {
      cancelResponse(response);
      throw jmapError("response-invalid", false);
    }
    return response.status;
  } catch (error) {
    cancelResponse(response);
    if (error instanceof JmapConnectorError) throw error;
    throw jmapError("provider-unavailable");
  }
}

function responseHeader(
  response: JmapFetchResponse,
  name: string,
): string | null {
  try {
    return response.headers.get(name);
  } catch {
    cancelResponse(response);
    throw jmapError("provider-unavailable");
  }
}

function assertJsonContentType(
  response: JmapFetchResponse,
  allowProblemJson: boolean,
): void {
  const value = responseHeader(response, "Content-Type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (
    value !== "application/json" &&
    !(allowProblemJson && value === "application/problem+json")
  ) {
    cancelResponse(response);
    throw jmapError("response-invalid", false);
  }
}

function retryDelay(
  value: string | null,
  attempt: number,
  maximum: number,
  now: number,
): number {
  if (!Number.isFinite(now)) throw jmapError("provider-unavailable");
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

async function sleepWithCancellation(
  clock: JmapConnectorDependencies["clock"],
  milliseconds: number,
  cancellation: ConnectorCancellationSignal,
): Promise<void> {
  try {
    await awaitCancellationBoundary(clock.sleep(milliseconds), cancellation);
  } catch (error) {
    if (error instanceof JmapConnectorError) throw error;
    throw jmapError("provider-unavailable");
  }
}

async function awaitCancellationBoundary<T>(
  pending: Promise<T>,
  cancellation: ConnectorCancellationSignal,
  onCancel?: () => void,
): Promise<T> {
  assertActive(cancellation);
  const outcome = await Promise.race([
    pending.then(
      (value) => ({ kind: "value" as const, value }),
      (error: unknown) => ({ kind: "error" as const, error }),
    ),
    cancellation.wait().then(() => ({ kind: "cancelled" as const })),
  ]);
  if (outcome.kind === "cancelled") {
    try {
      onCancel?.();
    } catch {
      // Cancellation remains the stable outward result.
    }
    void pending.catch(() => undefined);
    throw cancellationError();
  }
  if (outcome.kind === "error") throw outcome.error;
  assertActive(cancellation);
  return outcome.value;
}

function observedAtForEvents(events: readonly SourceEvent[]): string {
  let observedAt = CHECKPOINT_EPOCH;
  for (const event of events) {
    if (event.type === "upsert" && event.document.timestamp > observedAt) {
      observedAt = event.document.timestamp;
    }
  }
  return observedAt;
}

function eventIdentity(events: readonly SourceEvent[]): string[] {
  return events.map((event) =>
    event.type === "upsert"
      ? `u:${event.document.external_id}:${event.revision}`
      : `d:${event.external_id}:${event.revision}`,
  );
}

function cancelResponse(response: JmapFetchResponse): void {
  try {
    const cancellation = response.cancelBody();
    void Promise.resolve(cancellation).catch(() => undefined);
  } catch {
    // Fixed connector failures never retain cleanup exceptions.
  }
}

function assertActive(
  cancellation: ConnectorCancellationSignal,
  response?: JmapFetchResponse,
): void {
  if (!cancellation.cancelled) return;
  if (response !== undefined) cancelResponse(response);
  throw cancellationError();
}

function cancellationError(): JmapConnectorError {
  return jmapError("cancelled", false);
}

function hasExactKeys(
  value: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

function boundedString(
  value: unknown,
  minimum: number,
  maximum: number,
): value is string {
  return (
    typeof value === "string" &&
    value.length >= minimum &&
    value.length <= maximum
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateDependencies(dependencies: JmapConnectorDependencies): void {
  if (
    !isRecord(dependencies) ||
    !isRecord(dependencies.config) ||
    typeof dependencies.accessTokens?.getAccessToken !== "function" ||
    typeof dependencies.fetch !== "function" ||
    typeof dependencies.clock?.now !== "function" ||
    typeof dependencies.clock?.sleep !== "function" ||
    typeof dependencies.hasher?.digestJson !== "function" ||
    (dependencies.deleteBatchApproval !== undefined &&
      typeof dependencies.deleteBatchApproval.approveDeleteBatch !== "function")
  ) {
    throw jmapError("configuration-invalid", false);
  }
}
