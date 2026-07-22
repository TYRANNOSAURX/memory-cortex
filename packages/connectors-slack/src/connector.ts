import {
  AuthStateSchema,
  defineConnector,
  validateConnectorManifest,
  type AuthState,
  type ConnectorAuthenticationContext,
  type ConnectorCancellationSignal,
  type ConnectorCursor,
  type ConnectorDefinition,
  type ConnectorJsonObject,
  type ConnectorJsonValue,
  type ConnectorManifest,
  type ConnectorPollContext,
  type SourceConnector,
  type SourceEvent,
  type SourcePage,
} from "@memory-cortex/connector-sdk";
import { OAuthCredentialError } from "@memory-cortex/connector-sdk/oauth2";

import {
  normalizeSlackSettings,
  parseSlackSettings,
  SLACK_ORIGIN,
  type NormalizedSlackSettings,
} from "./config.js";
import { SlackConnectorError, slackError } from "./errors.js";
import { createSlackFetch } from "./fetch.js";
import {
  isSlackTimestamp,
  normalizeSlackChannel,
  normalizeSlackMessage,
  type NormalizedSlackItem,
  type SlackSnapshotEntry,
} from "./normalize.js";
import type {
  SlackConnectorDefinitionOptions,
  SlackConnectorDependencies,
  SlackFetchResponse,
} from "./types.js";

type SlackMethod =
  | "auth.test"
  | "conversations.history"
  | "conversations.info"
  | "conversations.replies";
type PollPhase = "channel" | "deletes" | "history" | "replies";

interface PollState {
  readonly generation: number;
  readonly phase: PollPhase;
  readonly channelIndex: number;
  readonly previous: ReadonlyMap<string, string>;
  readonly current: ReadonlyMap<string, string>;
  readonly observedAt: string;
  readonly historyCursor?: string;
  readonly historyCursorAfterReplies?: string | null;
  readonly threadRoots?: readonly string[];
  readonly threadIndex?: number;
  readonly replyCursor?: string;
  readonly deleteOffset?: number;
}

interface StatePage {
  readonly events: readonly SourceEvent[];
  readonly next: PollState;
  readonly observedAt: string;
  readonly completesCycle?: boolean;
}

interface ParsedCursor {
  readonly sequence: number;
  readonly state: PollState;
}

export const SLACK_CONNECTOR_TYPE = "memory-cortex.slack";
export const SLACK_CONNECTOR_MANIFEST: ConnectorManifest =
  validateConnectorManifest({
    manifestVersion: 1,
    connectorType: SLACK_CONNECTOR_TYPE,
    sdkCompatibility: {
      minimum: "1.0.0",
      maximumExclusive: "2.0.0",
    },
    displayName: "Slack conversations",
    capabilities: [
      "initial-sync",
      "incremental-sync",
      "deletes",
      "auth-refresh",
    ],
    authType: "oauth2",
    sourceKinds: ["slack-channel", "slack-message"],
    configuration: {
      schemaVersion: 1,
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        required: ["workspaceId", "channelIds", "source"],
        properties: {
          workspaceId: {
            type: "string",
            pattern: "^[A-Z][A-Z0-9]{1,31}$",
          },
          channelIds: {
            type: "array",
            minItems: 1,
            maxItems: 1_000,
            uniqueItems: true,
            items: {
              type: "string",
              pattern: "^[A-Z][A-Z0-9]{1,31}$",
            },
          },
          source: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            pattern: "^[A-Za-z0-9._~:-]+$",
          },
          pageSize: { type: "integer", minimum: 1, maximum: 15 },
          maxPagesPerPoll: {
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
          maxBodyChars: {
            type: "integer",
            minimum: 1,
            maximum: 10_000_000,
          },
          maxTrackedDocuments: {
            type: "integer",
            minimum: 1,
            maximum: 10_000,
          },
          maxThrottleRetries: {
            type: "integer",
            minimum: 0,
            maximum: 10,
          },
          maxRetryAfterMs: {
            type: "integer",
            minimum: 1,
            maximum: 3_600_000,
          },
          deletePageSize: {
            type: "integer",
            minimum: 1,
            maximum: 500,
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

export class SlackWorkspaceConnector implements SourceConnector {
  readonly connectorType = SLACK_CONNECTOR_TYPE;
  readonly manifest = SLACK_CONNECTOR_MANIFEST;
  readonly instanceId: string;
  readonly #dependencies: SlackConnectorDependencies;
  readonly #config: NormalizedSlackSettings;

  constructor(dependencies: SlackConnectorDependencies) {
    validateDependencies(dependencies);
    this.#dependencies = dependencies;
    this.#config = normalizeSlackSettings(dependencies.settings);
    this.instanceId = dependencies.instanceId;
  }

  async authenticate(
    context: ConnectorAuthenticationContext,
  ): Promise<AuthState> {
    assertActive(context.cancellation);
    try {
      const credentialState = await this.#credentialAuthState(
        context.cancellation,
      );
      if (credentialState.status === "reauth-required") return credentialState;
      const response = await this.#api("auth.test", {}, context.cancellation);
      if (response["team_id"] !== this.#config.workspaceId) {
        throw slackError("permission-denied", false);
      }
      return Object.freeze({
        status: "ready" as const,
        secretRefs: [...credentialState.secretRefs],
        metadata: {
          ...credentialState.metadata,
          workspaceId: this.#config.workspaceId,
        },
      });
    } catch (error) {
      if (context.cancellation.cancelled) throw cancellationError();
      if (error instanceof SlackConnectorError) throw error;
      throw slackError("provider-unavailable");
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
      for await (const page of this.#pollUnchecked(cursor, context)) {
        assertActive(context.cancellation);
        yield page;
      }
    } catch (error) {
      if (context.cancellation.cancelled) throw cancellationError();
      if (error instanceof SlackConnectorError) throw error;
      throw slackError("provider-unavailable");
    }
  }

  async *#pollUnchecked(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    const parsed = parseCursor(cursor, this.#config, this.instanceId);
    let state = parsed.state;
    let sequence = parsed.sequence;
    let pagesEmitted = 0;

    for (;;) {
      assertActive(context.cancellation);
      if (pagesEmitted >= this.#config.maxPagesPerPoll) return;
      let result: StatePage;
      if (state.phase === "deletes") {
        result = await this.#deletePage(state, context.cancellation);
      } else {
        result = await this.#providerPage(state, context.cancellation);
      }
      sequence += 1;
      const page = await this.#sourcePage(
        state,
        result,
        sequence,
        context.cancellation,
      );
      assertActive(context.cancellation);
      yield page;
      pagesEmitted += 1;
      state = result.next;
      if (result.completesCycle === true) return;
    }
  }

  async #providerPage(
    state: PollState,
    cancellation: ConnectorCancellationSignal,
  ): Promise<StatePage> {
    const channelId = this.#config.channelIds[state.channelIndex];
    if (channelId === undefined) throw slackError("cursor-invalid", false);
    if (state.phase === "channel") {
      const body = await this.#api(
        "conversations.info",
        { channel: channelId },
        cancellation,
      );
      const item = await normalizeSlackChannel(
        body["channel"],
        channelId,
        this.#config,
        this.#dependencies.hasher,
      );
      const applied = applyItems(state, [item], this.#config);
      return {
        events: [item.event],
        next: {
          ...baseState(applied),
          phase: "history",
          channelIndex: state.channelIndex,
        },
        observedAt: applied.observedAt,
      };
    }
    if (state.phase === "history") {
      return this.#historyPage(state, channelId, cancellation);
    }
    if (state.phase === "replies") {
      return this.#replyPage(state, channelId, cancellation);
    }
    throw slackError("cursor-invalid", false);
  }

  async #historyPage(
    state: PollState,
    channelId: string,
    cancellation: ConnectorCancellationSignal,
  ): Promise<StatePage> {
    const body = await this.#api(
      "conversations.history",
      {
        channel: channelId,
        limit: String(this.#config.pageSize),
        ...(state.historyCursor === undefined
          ? {}
          : { cursor: state.historyCursor }),
      },
      cancellation,
    );
    const limited = responseBoolean(body, "is_limited");
    const hasMore = responseBoolean(body, "has_more");
    if (limited === true) {
      // Slack says history before this result is unavailable. Snapshot absence
      // is therefore not authoritative and must never reach delete comparison.
      throw slackError("permission-denied", false);
    }
    const messages = responseMessages(body, this.#config.pageSize);
    const items: NormalizedSlackItem[] = [];
    const threadRoots: string[] = [];
    for (const message of messages) {
      assertActive(cancellation);
      const item = await normalizeSlackMessage(
        message,
        channelId,
        this.#config,
        this.#dependencies.hasher,
      );
      items.push(item);
      if (item.threadRootTs !== undefined) threadRoots.push(item.threadRootTs);
    }
    requireUniqueItems(items);
    requireUniqueText(threadRoots);
    const nextCursor = responseCursor(body);
    if (hasMore === true && nextCursor === undefined) {
      throw slackError("response-invalid", false);
    }
    const applied = applyItems(state, items, this.#config);
    const next =
      threadRoots.length > 0
        ? ({
            ...baseState(applied),
            phase: "replies" as const,
            channelIndex: state.channelIndex,
            historyCursorAfterReplies: nextCursor ?? null,
            threadRoots: Object.freeze(threadRoots),
            threadIndex: 0,
          } satisfies PollState)
        : nextCursor === undefined
          ? advanceChannel(applied, this.#config)
          : ({
              ...baseState(applied),
              phase: "history" as const,
              channelIndex: state.channelIndex,
              historyCursor: nextCursor,
            } satisfies PollState);
    return {
      events: items.map(({ event }) => event),
      next,
      observedAt: applied.observedAt,
    };
  }

  async #replyPage(
    state: PollState,
    channelId: string,
    cancellation: ConnectorCancellationSignal,
  ): Promise<StatePage> {
    if (state.threadRoots === undefined || state.threadIndex === undefined) {
      throw slackError("cursor-invalid", false);
    }
    const roots = state.threadRoots;
    const rootIndex = state.threadIndex;
    const rootTs = roots[rootIndex];
    if (rootTs === undefined) throw slackError("cursor-invalid", false);
    const body = await this.#api(
      "conversations.replies",
      {
        channel: channelId,
        ts: rootTs,
        limit: String(this.#config.pageSize),
        ...(state.replyCursor === undefined
          ? {}
          : { cursor: state.replyCursor }),
      },
      cancellation,
    );
    const limited = responseBoolean(body, "is_limited");
    const hasMore = responseBoolean(body, "has_more");
    if (limited === true) throw slackError("permission-denied", false);
    const messages = responseMessages(body, this.#config.pageSize);
    const items: NormalizedSlackItem[] = [];
    for (const message of messages) {
      if (!isRecord(message) || !isSlackTimestamp(message["ts"])) {
        throw slackError("response-invalid", false);
      }
      if (message["ts"] === rootTs) continue;
      if (message["thread_ts"] !== rootTs) {
        throw slackError("response-invalid", false);
      }
      items.push(
        await normalizeSlackMessage(
          message,
          channelId,
          this.#config,
          this.#dependencies.hasher,
        ),
      );
    }
    requireUniqueItems(items);
    const nextCursor = responseCursor(body);
    if (hasMore === true && nextCursor === undefined) {
      throw slackError("response-invalid", false);
    }
    const applied = applyItems(state, items, this.#config);
    let next: PollState;
    if (nextCursor !== undefined) {
      next = {
        ...baseState(applied),
        phase: "replies",
        channelIndex: state.channelIndex,
        historyCursorAfterReplies: state.historyCursorAfterReplies ?? null,
        threadRoots: roots,
        threadIndex: rootIndex,
        replyCursor: nextCursor,
      };
    } else if (rootIndex + 1 < roots.length) {
      next = {
        ...baseState(applied),
        phase: "replies",
        channelIndex: state.channelIndex,
        historyCursorAfterReplies: state.historyCursorAfterReplies ?? null,
        threadRoots: roots,
        threadIndex: rootIndex + 1,
      };
    } else if (state.historyCursorAfterReplies !== null) {
      const historyCursor = state.historyCursorAfterReplies;
      if (historyCursor === undefined)
        throw slackError("cursor-invalid", false);
      next = {
        ...baseState(applied),
        phase: "history",
        channelIndex: state.channelIndex,
        historyCursor,
      };
    } else {
      next = advanceChannel(applied, this.#config);
    }
    return {
      events: items.map(({ event }) => event),
      next,
      observedAt: applied.observedAt,
    };
  }

  async #deletePage(
    state: PollState,
    cancellation: ConnectorCancellationSignal,
  ): Promise<StatePage> {
    const offset = state.deleteOffset ?? 0;
    const missing = [...state.previous.entries()]
      .filter(([externalId]) => !state.current.has(externalId))
      .sort(([left], [right]) => compareText(left, right));
    if (offset > missing.length) throw slackError("cursor-invalid", false);
    const selected = missing.slice(
      offset,
      offset + this.#config.deletePageSize,
    );
    const events: SourceEvent[] = [];
    for (const [externalId, previousRevision] of selected) {
      assertActive(cancellation);
      const digest = await this.#dependencies.hasher.digestJson(
        {
          domain: "memory-cortex:slack:snapshot-delete:v1",
          connectorInstanceId: this.instanceId,
          generation: state.generation,
          externalId,
          previousRevision,
        },
        "sha-256",
      );
      events.push({
        type: "delete",
        external_id: externalId,
        revision: `missing:${digest}`,
      });
    }
    const nextOffset = offset + selected.length;
    const complete = nextOffset >= missing.length;
    const next: PollState = complete
      ? {
          generation: state.generation + 1,
          phase: "channel",
          channelIndex: 0,
          previous: new Map(state.current),
          current: new Map(),
          observedAt: CHECKPOINT_EPOCH,
        }
      : {
          ...baseState(state),
          phase: "deletes",
          channelIndex: this.#config.channelIds.length,
          deleteOffset: nextOffset,
        };
    return {
      events,
      next,
      observedAt: state.observedAt,
      ...(complete ? { completesCycle: true } : {}),
    };
  }

  async #sourcePage(
    before: PollState,
    result: StatePage,
    sequence: number,
    cancellation: ConnectorCancellationSignal,
  ): Promise<SourcePage> {
    const nextPosition = serializeState(result.next, this.#config);
    const digest = await this.#dependencies.hasher.digestJson(
      {
        domain: "memory-cortex:slack:page-id:v1",
        connectorInstanceId: this.instanceId,
        previousSequence: sequence - 1,
        nextSequence: sequence,
        before: serializeState(before, this.#config),
        after: nextPosition,
        events: eventIdentity(result.events),
      },
      "sha-256",
    );
    const pageId = `slack-page:${digest}`;
    await this.#assertDeleteBatchAuthorized(
      result.events,
      pageId,
      sequence - 1,
      sequence,
      cancellation,
    );
    return {
      events: [...result.events],
      checkpoint: {
        connectorId: this.instanceId,
        cursor: {
          connectorId: this.instanceId,
          position: nextPosition,
          sequence,
        },
        pageId,
        eventCount: result.events.length,
        observedAt: result.observedAt,
      },
    };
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
      const result = await awaitCancellationBoundary(
        Promise.resolve().then(() =>
          Reflect.apply(approval.approveDeleteBatch, approval, [proposal]),
        ),
        cancellation,
      );
      if (
        isRecord(result) &&
        hasExactKeys(result, ["approved", "pageId"]) &&
        result["approved"] === true &&
        result["pageId"] === pageId
      ) {
        return;
      }
    } catch (error) {
      if (cancellation.cancelled) throw cancellationError();
      if (error instanceof SlackConnectorError && error.code === "cancelled") {
        throw error;
      }
    }
    throw slackError(
      "response-too-large",
      false,
      undefined,
      "delete-circuit-breaker",
    );
  }

  async #credentialAuthState(
    cancellation: ConnectorCancellationSignal,
  ): Promise<AuthState> {
    const provider = this.#dependencies.accessTokens;
    if (provider.authState === undefined) {
      return Object.freeze({ status: "ready", secretRefs: [], metadata: {} });
    }
    try {
      const raw = await awaitCancellationBoundary(
        Promise.resolve().then(() =>
          Reflect.apply(
            provider.authState as () => Promise<AuthState>,
            provider,
            [],
          ),
        ),
        cancellation,
      );
      const parsed = AuthStateSchema.safeParse(raw);
      if (!parsed.success) throw slackError("provider-unavailable", false);
      return parsed.data;
    } catch (error) {
      if (error instanceof SlackConnectorError) throw error;
      if (
        error instanceof OAuthCredentialError &&
        error.code === "authentication-required"
      ) {
        return Object.freeze({
          status: "reauth-required",
          secretRefs: [],
          metadata: {},
        });
      }
      throw slackError(
        "provider-unavailable",
        error instanceof OAuthCredentialError ? error.retryable : true,
      );
    }
  }

  async #api(
    method: SlackMethod,
    parameters: Readonly<Record<string, string>>,
    cancellation: ConnectorCancellationSignal,
  ): Promise<Record<string, unknown>> {
    assertActive(cancellation);
    const url = slackApiUrl(method, parameters);
    let refreshed = false;
    let throttles = 0;
    let lastRetryAfterMs = 1_000;

    for (;;) {
      assertActive(cancellation);
      const accessToken = await this.#accessToken(refreshed, cancellation);
      const controller = new AbortController();
      let response: SlackFetchResponse;
      try {
        const pending = this.#dependencies.fetch(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/json",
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
        if (error instanceof SlackConnectorError) throw error;
        if (cancellation.cancelled) throw cancellationError();
        throw slackError("provider-unavailable");
      }
      assertActive(cancellation, response);
      const status = responseStatus(response);
      if (status === 401 && !refreshed) {
        cancelResponseBody(response);
        refreshed = true;
        continue;
      }
      if (status === 401) {
        cancelResponseBody(response);
        throw slackError("authentication-failed", false);
      }
      if (status === 403) {
        cancelResponseBody(response);
        throw slackError("permission-denied", false);
      }
      if (status === 429) {
        lastRetryAfterMs = retryAfterMilliseconds(
          responseHeader(response, "Retry-After"),
          throttles,
          this.#config.maxRetryAfterMs,
        );
        cancelResponseBody(response);
        if (throttles >= this.#config.maxThrottleRetries) {
          throw slackError("throttled", true, lastRetryAfterMs);
        }
        throttles += 1;
        await this.#sleep(lastRetryAfterMs, cancellation);
        continue;
      }
      if (status !== 200) {
        cancelResponseBody(response);
        throw slackError(
          status >= 500 ? "provider-unavailable" : "response-invalid",
          status >= 500,
        );
      }
      const body = await readBoundedJson(response, this.#config, cancellation);
      if (body["ok"] === true) return body;
      if (body["ok"] !== false || typeof body["error"] !== "string") {
        throw slackError("response-invalid", false);
      }
      const code = body["error"];
      if (AUTH_ERRORS.has(code)) {
        if (!refreshed) {
          refreshed = true;
          continue;
        }
        throw slackError("authentication-failed", false);
      }
      if (PERMISSION_ERRORS.has(code)) {
        throw slackError("permission-denied", false);
      }
      if (CURSOR_ERRORS.has(code)) {
        throw slackError("cursor-expired", false);
      }
      if (code === "ratelimited") {
        lastRetryAfterMs = retryAfterMilliseconds(
          responseHeader(response, "Retry-After"),
          throttles,
          this.#config.maxRetryAfterMs,
        );
        if (throttles >= this.#config.maxThrottleRetries) {
          throw slackError("throttled", true, lastRetryAfterMs);
        }
        throttles += 1;
        await this.#sleep(lastRetryAfterMs, cancellation);
        continue;
      }
      if (TRANSIENT_ERRORS.has(code)) {
        throw slackError("provider-unavailable");
      }
      throw slackError("response-invalid", false);
    }
  }

  async #sleep(
    milliseconds: number,
    cancellation: ConnectorCancellationSignal,
  ): Promise<void> {
    try {
      await awaitCancellationBoundary(
        this.#dependencies.clock.sleep(milliseconds),
        cancellation,
      );
    } catch (error) {
      if (error instanceof SlackConnectorError) throw error;
      if (cancellation.cancelled) throw cancellationError();
      throw slackError("provider-unavailable");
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
        typeof token !== "string" ||
        token.length < 8 ||
        token.length > 16_384 ||
        /\s/u.test(token)
      ) {
        throw slackError("provider-unavailable", false);
      }
      return token;
    } catch (error) {
      if (error instanceof SlackConnectorError) throw error;
      if (
        error instanceof OAuthCredentialError &&
        error.code === "authentication-required"
      ) {
        throw slackError("authentication-failed", false);
      }
      throw slackError(
        "provider-unavailable",
        error instanceof OAuthCredentialError ? error.retryable : true,
      );
    }
  }
}

export function createSlackConnectorDefinition(
  options: SlackConnectorDefinitionOptions,
): ConnectorDefinition<import("./types.js").SlackConnectorSettings> {
  validateDefinitionOptions(options);
  const fetch = options.fetch ?? createSlackFetch();
  return defineConnector({
    manifest: SLACK_CONNECTOR_MANIFEST,
    parseSettings: parseSlackSettings,
    create: ({ instanceId, settings, context }) =>
      new SlackWorkspaceConnector({
        instanceId,
        settings,
        accessTokens: options.accessTokens,
        fetch,
        clock: context.clock,
        hasher: context.hasher,
        ...(options.deleteBatchApproval === undefined
          ? {}
          : { deleteBatchApproval: options.deleteBatchApproval }),
      }),
  });
}

const AUTH_ERRORS = new Set([
  "account_inactive",
  "invalid_auth",
  "not_authed",
  "token_expired",
  "token_revoked",
  "two_factor_setup_required",
]);
const PERMISSION_ERRORS = new Set([
  "access_denied",
  "accesslimited",
  "channel_is_limited_access",
  "channel_not_found",
  "ekm_access_denied",
  "enterprise_is_restricted",
  "missing_scope",
  "no_permission",
  "not_allowed_token_type",
  "not_in_channel",
  "team_access_not_granted",
]);
const CURSOR_ERRORS = new Set([
  "invalid_cursor",
  "message_not_found",
  "thread_not_found",
]);
const TRANSIENT_ERRORS = new Set([
  "fatal_error",
  "internal_error",
  "org_login_required",
  "request_timeout",
  "service_unavailable",
  "team_added_to_org",
]);
const CHECKPOINT_EPOCH = "1970-01-01T00:00:00.000Z";

function initialState(): PollState {
  return {
    generation: 0,
    phase: "channel",
    channelIndex: 0,
    previous: new Map(),
    current: new Map(),
    observedAt: CHECKPOINT_EPOCH,
  };
}

function baseState(
  state: PollState,
): Pick<PollState, "current" | "generation" | "observedAt" | "previous"> {
  return {
    generation: state.generation,
    previous: state.previous,
    current: state.current,
    observedAt: state.observedAt,
  };
}

function advanceChannel(
  state: PollState,
  config: NormalizedSlackSettings,
): PollState {
  const nextIndex = state.channelIndex + 1;
  return nextIndex >= config.channelIds.length
    ? {
        ...baseState(state),
        phase: "deletes",
        channelIndex: config.channelIds.length,
        deleteOffset: 0,
      }
    : {
        ...baseState(state),
        phase: "channel",
        channelIndex: nextIndex,
      };
}

function applyItems(
  state: PollState,
  items: readonly NormalizedSlackItem[],
  config: NormalizedSlackSettings,
): PollState {
  const previous = new Map(state.previous);
  const current = new Map(state.current);
  let observedAt = state.observedAt;
  for (const item of items) {
    if (item.snapshot !== undefined) {
      current.set(item.snapshot.externalId, item.snapshot.revision);
    }
    if (item.tombstoneExternalId !== undefined) {
      current.delete(item.tombstoneExternalId);
      previous.delete(item.tombstoneExternalId);
    }
    if (item.observedAt > observedAt) observedAt = item.observedAt;
  }
  if (
    previous.size > config.maxTrackedDocuments ||
    current.size > config.maxTrackedDocuments
  ) {
    throw slackError("response-too-large", false);
  }
  return {
    ...state,
    previous,
    current,
    observedAt,
  };
}

function responseMessages(
  value: Readonly<Record<string, unknown>>,
  maximum: number,
): readonly unknown[] {
  const messages = value["messages"];
  if (!Array.isArray(messages)) throw slackError("response-invalid", false);
  if (messages.length > maximum) throw slackError("response-too-large", false);
  return messages;
}

function responseBoolean(
  value: Readonly<Record<string, unknown>>,
  key: string,
): boolean | undefined {
  const field = value[key];
  if (field === undefined) return undefined;
  if (typeof field !== "boolean") throw slackError("response-invalid", false);
  return field;
}

function responseCursor(
  value: Readonly<Record<string, unknown>>,
): string | undefined {
  const metadata = value["response_metadata"];
  if (metadata === undefined) return undefined;
  if (!isRecord(metadata)) throw slackError("response-invalid", false);
  const cursor = metadata["next_cursor"];
  if (cursor === undefined || cursor === "") return undefined;
  if (typeof cursor !== "string" || cursor.length > 8_192) {
    throw slackError("response-invalid", false);
  }
  return cursor;
}

function requireUniqueItems(items: readonly NormalizedSlackItem[]): void {
  const seen = new Set<string>();
  for (const item of items) {
    const id =
      item.event.type === "upsert"
        ? item.event.document.external_id
        : item.event.external_id;
    if (seen.has(id)) throw slackError("response-invalid", false);
    seen.add(id);
  }
}

function requireUniqueText(values: readonly string[]): void {
  if (new Set(values).size !== values.length) {
    throw slackError("response-invalid", false);
  }
}

function parseCursor(
  cursor: ConnectorCursor | null,
  config: NormalizedSlackSettings,
  instanceId: string,
): ParsedCursor {
  try {
    return parseCursorUnchecked(cursor, config, instanceId);
  } catch (error) {
    if (error instanceof SlackConnectorError) throw error;
    throw slackError("cursor-invalid", false);
  }
}

function parseCursorUnchecked(
  cursor: ConnectorCursor | null,
  config: NormalizedSlackSettings,
  instanceId: string,
): ParsedCursor {
  if (cursor === null) return { sequence: 0, state: initialState() };
  if (
    cursor.connectorId !== instanceId ||
    !Number.isSafeInteger(cursor.sequence) ||
    cursor.sequence < 0 ||
    !isRecord(cursor.position)
  ) {
    throw slackError("cursor-invalid", false);
  }
  const value = cursor.position;
  if (
    value["formatVersion"] !== 1 ||
    value["kind"] !== "slack-web-api-snapshot" ||
    value["workspaceId"] !== config.workspaceId ||
    value["source"] !== config.source ||
    !sameTextArray(value["channelIds"], config.channelIds) ||
    !Number.isSafeInteger(value["generation"]) ||
    Number(value["generation"]) < 0 ||
    !Number.isSafeInteger(value["channelIndex"]) ||
    Number(value["channelIndex"]) < 0 ||
    !isCheckpointTimestamp(value["observedAt"])
  ) {
    throw slackError("cursor-invalid", false);
  }
  const phase = value["phase"];
  if (
    phase !== "channel" &&
    phase !== "history" &&
    phase !== "replies" &&
    phase !== "deletes"
  ) {
    throw slackError("cursor-invalid", false);
  }
  const previous = parseSnapshot(value["previous"], config.maxTrackedDocuments);
  const current = parseSnapshot(value["current"], config.maxTrackedDocuments);
  const common = {
    generation: Number(value["generation"]),
    channelIndex: Number(value["channelIndex"]),
    previous,
    current,
    observedAt: value["observedAt"] as string,
  };
  let state: PollState;
  if (phase === "channel") {
    requirePhaseKeys(value, []);
    if (common.channelIndex >= config.channelIds.length) {
      throw slackError("cursor-invalid", false);
    }
    state = { ...common, phase };
  } else if (phase === "history") {
    requirePhaseKeys(value, ["historyCursor"], true);
    if (common.channelIndex >= config.channelIds.length) {
      throw slackError("cursor-invalid", false);
    }
    const historyCursor = optionalCursor(value["historyCursor"]);
    state = {
      ...common,
      phase,
      ...(historyCursor === undefined ? {} : { historyCursor }),
    };
  } else if (phase === "replies") {
    requirePhaseKeys(
      value,
      [
        "historyCursorAfterReplies",
        "threadRoots",
        "threadIndex",
        "replyCursor",
      ],
      true,
    );
    if (common.channelIndex >= config.channelIds.length) {
      throw slackError("cursor-invalid", false);
    }
    const historyAfter = value["historyCursorAfterReplies"];
    if (historyAfter !== null && optionalCursor(historyAfter) === undefined) {
      throw slackError("cursor-invalid", false);
    }
    const roots = parseThreadRoots(value["threadRoots"], config.pageSize);
    const threadIndex = value["threadIndex"];
    if (
      !Number.isSafeInteger(threadIndex) ||
      Number(threadIndex) < 0 ||
      Number(threadIndex) >= roots.length
    ) {
      throw slackError("cursor-invalid", false);
    }
    const replyCursor = optionalCursor(value["replyCursor"]);
    state = {
      ...common,
      phase,
      historyCursorAfterReplies:
        historyAfter === null ? null : (historyAfter as string),
      threadRoots: roots,
      threadIndex: Number(threadIndex),
      ...(replyCursor === undefined ? {} : { replyCursor }),
    };
  } else {
    requirePhaseKeys(value, ["deleteOffset"]);
    const deleteOffset = value["deleteOffset"];
    if (
      common.channelIndex !== config.channelIds.length ||
      !Number.isSafeInteger(deleteOffset) ||
      Number(deleteOffset) < 0 ||
      Number(deleteOffset) > previous.size
    ) {
      throw slackError("cursor-invalid", false);
    }
    state = { ...common, phase, deleteOffset: Number(deleteOffset) };
  }
  return { sequence: cursor.sequence, state };
}

const COMMON_POSITION_KEYS = [
  "formatVersion",
  "kind",
  "workspaceId",
  "source",
  "channelIds",
  "generation",
  "phase",
  "channelIndex",
  "previous",
  "current",
  "observedAt",
] as const;

function requirePhaseKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  optional = false,
): void {
  const keys = new Set<string>([...COMMON_POSITION_KEYS, ...allowed]);
  if (Object.keys(value).some((key) => !keys.has(key))) {
    throw slackError("cursor-invalid", false);
  }
  if (!optional && allowed.some((key) => !(key in value))) {
    throw slackError("cursor-invalid", false);
  }
  if (optional) {
    for (const required of [
      "historyCursorAfterReplies",
      "threadRoots",
      "threadIndex",
    ]) {
      if (allowed.includes(required) && !(required in value)) {
        throw slackError("cursor-invalid", false);
      }
    }
  }
}

function parseSnapshot(
  value: unknown,
  maximum: number,
): ReadonlyMap<string, string> {
  if (!Array.isArray(value) || value.length > maximum) {
    throw slackError("cursor-invalid", false);
  }
  const output = new Map<string, string>();
  let prior = "";
  for (const item of value) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, ["externalId", "revision"]) ||
      typeof item["externalId"] !== "string" ||
      item["externalId"].length < 1 ||
      item["externalId"].length > 512 ||
      typeof item["revision"] !== "string" ||
      item["revision"].length < 1 ||
      item["revision"].length > 512 ||
      (prior !== "" && item["externalId"] <= prior)
    ) {
      throw slackError("cursor-invalid", false);
    }
    prior = item["externalId"];
    output.set(item["externalId"], item["revision"]);
  }
  return output;
}

function parseThreadRoots(value: unknown, maximum: number): readonly string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > maximum) {
    throw slackError("cursor-invalid", false);
  }
  const roots: string[] = [];
  for (const root of value) {
    if (!isSlackTimestamp(root) || roots.includes(root)) {
      throw slackError("cursor-invalid", false);
    }
    roots.push(root);
  }
  return Object.freeze(roots);
}

function serializeState(
  state: PollState,
  config: NormalizedSlackSettings,
): ConnectorJsonObject {
  const common = {
    formatVersion: 1,
    kind: "slack-web-api-snapshot",
    workspaceId: config.workspaceId,
    source: config.source,
    channelIds: [...config.channelIds],
    generation: state.generation,
    phase: state.phase,
    channelIndex: state.channelIndex,
    previous: serializeSnapshot(state.previous),
    current: serializeSnapshot(state.current),
    observedAt: state.observedAt,
  };
  if (state.phase === "history") {
    return {
      ...common,
      ...(state.historyCursor === undefined
        ? {}
        : { historyCursor: state.historyCursor }),
    };
  }
  if (state.phase === "replies") {
    if (
      state.historyCursorAfterReplies === undefined ||
      state.threadRoots === undefined ||
      state.threadIndex === undefined
    ) {
      throw slackError("cursor-invalid", false);
    }
    return {
      ...common,
      historyCursorAfterReplies: state.historyCursorAfterReplies,
      threadRoots: [...state.threadRoots],
      threadIndex: state.threadIndex,
      ...(state.replyCursor === undefined
        ? {}
        : { replyCursor: state.replyCursor }),
    };
  }
  if (state.phase === "deletes") {
    if (state.deleteOffset === undefined) {
      throw slackError("cursor-invalid", false);
    }
    return { ...common, deleteOffset: state.deleteOffset };
  }
  return common;
}

function serializeSnapshot(
  value: ReadonlyMap<string, string>,
): readonly SlackSnapshotEntry[] {
  return [...value.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .map(([externalId, revision]) => ({ externalId, revision }));
}

function eventIdentity(events: readonly SourceEvent[]): ConnectorJsonValue {
  return events.map((event) =>
    event.type === "upsert"
      ? {
          type: "upsert",
          externalId: event.document.external_id,
          revision: event.revision,
        }
      : {
          type: "delete",
          externalId: event.external_id,
          revision: event.revision,
        },
  );
}

function slackApiUrl(
  method: SlackMethod,
  parameters: Readonly<Record<string, string>>,
): string {
  const url = new URL(`${SLACK_ORIGIN}/api/${method}`);
  for (const [key, value] of Object.entries(parameters).sort(
    ([left], [right]) => compareText(left, right),
  )) {
    if (key === "token" || value.length > 8_192) {
      throw slackError("configuration-invalid", false);
    }
    url.searchParams.set(key, value);
  }
  if (url.toString().length > 16_384) {
    throw slackError("configuration-invalid", false);
  }
  return url.toString();
}

async function readBoundedJson(
  response: SlackFetchResponse,
  config: NormalizedSlackSettings,
  cancellation: ConnectorCancellationSignal,
): Promise<Record<string, unknown>> {
  assertActive(cancellation, response);
  let body: AsyncIterable<Uint8Array>;
  try {
    body = response.body;
  } catch {
    throw slackError("provider-unavailable");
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
    throw slackError("provider-unavailable");
  }
  try {
    for (;;) {
      const result = await awaitCancellationBoundary(
        iterator.next(),
        cancellation,
        () => cancelResponseBody(response),
      );
      if (result.done === true) {
        exhausted = true;
        break;
      }
      if (!(result.value instanceof Uint8Array)) {
        cancelResponseBody(response);
        throw slackError("response-invalid", false);
      }
      bytes += result.value.byteLength;
      if (bytes > config.maxResponseBytes) {
        cancelResponseBody(response);
        throw slackError("response-too-large", false);
      }
      let decoded: string;
      try {
        decoded = decoder.decode(result.value, { stream: true });
      } catch {
        cancelResponseBody(response);
        throw slackError("response-invalid", false);
      }
      characters += decoded.length;
      if (characters > config.maxResponseChars) {
        cancelResponseBody(response);
        throw slackError("response-too-large", false);
      }
      parts.push(decoded);
    }
    let tail: string;
    try {
      tail = decoder.decode();
    } catch {
      throw slackError("response-invalid", false);
    }
    characters += tail.length;
    if (characters > config.maxResponseChars) {
      throw slackError("response-too-large", false);
    }
    parts.push(tail);
    let parsed: unknown;
    try {
      parsed = JSON.parse(parts.join(""));
    } catch {
      throw slackError("response-invalid", false);
    }
    if (!isRecord(parsed)) throw slackError("response-invalid", false);
    return parsed;
  } catch (error) {
    if (error instanceof SlackConnectorError) throw error;
    throw slackError("provider-unavailable");
  } finally {
    if (!exhausted) closeBodyIterator(iterator);
  }
}

function responseStatus(response: SlackFetchResponse): number {
  try {
    if (
      !Number.isSafeInteger(response.status) ||
      response.status < 100 ||
      response.status > 599
    ) {
      throw slackError("response-invalid", false);
    }
    return response.status;
  } catch (error) {
    if (error instanceof SlackConnectorError) throw error;
    throw slackError("provider-unavailable");
  }
}

function responseHeader(
  response: SlackFetchResponse,
  name: string,
): string | null {
  try {
    return response.headers.get(name);
  } catch {
    throw slackError("provider-unavailable");
  }
}

function retryAfterMilliseconds(
  value: string | null,
  attempt: number,
  maximum: number,
): number {
  if (value !== null && /^(0|[1-9][0-9]{0,5})$/u.test(value.trim())) {
    return Math.max(1, Math.min(maximum, Number(value.trim()) * 1_000));
  }
  return Math.min(maximum, 1_000 * 2 ** Math.min(attempt, 8));
}

function optionalCursor(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length < 1 || value.length > 8_192) {
    throw slackError("cursor-invalid", false);
  }
  return value;
}

function sameTextArray(value: unknown, expected: readonly string[]): boolean {
  return (
    Array.isArray(value) &&
    value.length === expected.length &&
    value.every((item, index) => item === expected[index])
  );
}

function isCheckpointTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function validateDependencies(dependencies: SlackConnectorDependencies): void {
  try {
    if (
      typeof dependencies !== "object" ||
      dependencies === null ||
      typeof dependencies.instanceId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(dependencies.instanceId) ||
      typeof dependencies.fetch !== "function" ||
      typeof dependencies.accessTokens?.getAccessToken !== "function" ||
      (dependencies.accessTokens.authState !== undefined &&
        typeof dependencies.accessTokens.authState !== "function") ||
      typeof dependencies.clock?.now !== "function" ||
      typeof dependencies.clock?.sleep !== "function" ||
      typeof dependencies.hasher?.digestJson !== "function" ||
      (dependencies.deleteBatchApproval !== undefined &&
        typeof dependencies.deleteBatchApproval.approveDeleteBatch !==
          "function")
    ) {
      throw slackError("configuration-invalid", false);
    }
  } catch (error) {
    if (error instanceof SlackConnectorError) throw error;
    throw slackError("configuration-invalid", false);
  }
}

function validateDefinitionOptions(
  options: SlackConnectorDefinitionOptions,
): void {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.accessTokens?.getAccessToken !== "function" ||
    (options.fetch !== undefined && typeof options.fetch !== "function") ||
    (options.deleteBatchApproval !== undefined &&
      typeof options.deleteBatchApproval.approveDeleteBatch !== "function")
  ) {
    throw slackError("configuration-invalid", false);
  }
}

function closeBodyIterator(iterator: AsyncIterator<Uint8Array>): void {
  if (iterator.return === undefined) return;
  try {
    const pending = iterator.return();
    void Promise.resolve(pending).catch(() => undefined);
  } catch {
    // Cleanup is best effort and never changes the fixed outward failure.
  }
}

function cancelResponseBody(response: SlackFetchResponse): void {
  if (response.cancelBody === undefined) return;
  try {
    const pending = response.cancelBody();
    void Promise.resolve(pending).catch(() => undefined);
  } catch {
    // Cleanup is best effort and never changes the fixed outward failure.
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

function assertActive(
  cancellation: ConnectorCancellationSignal,
  response?: SlackFetchResponse,
): void {
  if (!cancellation.cancelled) return;
  if (response !== undefined) cancelResponseBody(response);
  throw cancellationError();
}

function cancellationError(): SlackConnectorError {
  return slackError("cancelled", false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
