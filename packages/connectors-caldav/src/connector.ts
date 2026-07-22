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

import {
  normalizeCalDavConfig,
  type NormalizedCalDavConfig,
} from "./config.js";
import { CalDavConnectorError, calDavError } from "./errors.js";
import { normalizeCalendarResource } from "./ical.js";
import type {
  CalDavConnectorDependencies,
  CalDavFetchResponse,
} from "./types.js";
import { parseCalDavMultistatus } from "./xml.js";

interface CalDavCursorPosition {
  readonly formatVersion: 1;
  readonly kind: "caldav-sync-collection";
  readonly collectionUrl: string;
  readonly syncToken: string;
}

const CHECKPOINT_EPOCH = "1970-01-01T00:00:00.000Z";

export const CALDAV_CONNECTOR_TYPE = "memory-cortex.caldav";

export const CALDAV_CONNECTOR_MANIFEST: ConnectorManifest =
  validateConnectorManifest({
    manifestVersion: 1,
    connectorType: CALDAV_CONNECTOR_TYPE,
    sdkCompatibility: {
      minimum: "1.0.0",
      maximumExclusive: "2.0.0",
    },
    displayName: "CalDAV calendar",
    capabilities: [
      "initial-sync",
      "incremental-sync",
      "deletes",
      "auth-refresh",
    ],
    authType: "password",
    sourceKinds: ["calendar-event", "calendar-task"],
    configuration: {
      schemaVersion: 1,
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        required: ["collectionUrl", "source"],
        properties: {
          collectionUrl: {
            type: "string",
            format: "uri",
            minLength: 8,
            maxLength: 2_048,
          },
          source: { type: "string", minLength: 1, maxLength: 128 },
          pageSize: { type: "integer", minimum: 1, maximum: 1_000 },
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
          deleteCircuitBreakerThreshold: {
            type: "integer",
            minimum: 1,
            maximum: 5_000,
          },
        },
      },
    },
  });

export class CalDavCalendarConnector implements SourceConnector {
  readonly connectorType = CALDAV_CONNECTOR_TYPE;
  readonly instanceId: string;
  readonly manifest = CALDAV_CONNECTOR_MANIFEST;
  readonly #dependencies: CalDavConnectorDependencies;
  readonly #config: NormalizedCalDavConfig;

  constructor(dependencies: CalDavConnectorDependencies) {
    validateDependencies(dependencies);
    this.#dependencies = dependencies;
    this.#config = normalizeCalDavConfig(dependencies.config);
    this.instanceId = this.#config.connectorInstanceId;
  }

  async authenticate(
    context: ConnectorAuthenticationContext,
  ): Promise<AuthState> {
    assertActive(context.cancellation);
    try {
      // Validate both the credential and access to the configured collection.
      // The response body is discarded, so this probe cannot advance state.
      const response = await this.#request("", context.cancellation);
      response.cancelBody();
      assertActive(context.cancellation);
      const secretRefs: AuthState["secretRefs"] = [];
      const metadata: AuthState["metadata"] = {
        protocol: "caldav",
        sync: "DAV:sync-collection",
      };
      Object.freeze(secretRefs);
      Object.freeze(metadata);
      return Object.freeze({
        status: "ready" as const,
        secretRefs,
        metadata,
      });
    } catch (error) {
      if (context.cancellation.cancelled) throw cancellationError();
      if (
        error instanceof CalDavConnectorError &&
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
      if (error instanceof CalDavConnectorError) throw error;
      throw calDavError("provider-unavailable");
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
      yield await this.#pollPage(cursor, context.cancellation);
    } catch (error) {
      if (context.cancellation.cancelled) throw cancellationError();
      if (error instanceof CalDavConnectorError) throw error;
      throw calDavError("provider-unavailable");
    }
  }

  async #pollPage(
    cursor: ConnectorCursor | null,
    cancellation: ConnectorCancellationSignal,
  ): Promise<SourcePage> {
    const parsedCursor = parseCursor(cursor, this.#config, this.instanceId);
    const response = await this.#request(parsedCursor.syncToken, cancellation);
    const xml = await readBody(
      response,
      this.#config.maxResponseBytes,
      cancellation,
    );
    const parsed = parseCalDavMultistatus(
      xml,
      this.#config.collectionUrl,
      this.#config.maxItemsPerPage,
      this.#config.maxBodyChars,
    );
    assertActive(cancellation);

    const events: SourceEvent[] = [];
    for (const change of parsed.changes) {
      assertActive(cancellation);
      const externalId = await this.#externalId(change.href);
      if (change.kind === "removed") {
        const revision = await this.#dependencies.hasher.digestJson(
          {
            domain: "memory-cortex:caldav:delete-revision:v1",
            connectorInstanceId: this.instanceId,
            href: change.href,
            syncToken: parsed.syncToken,
          },
          "sha-256",
        );
        events.push(
          Object.freeze({
            type: "delete" as const,
            external_id: externalId,
            revision,
          }),
        );
        continue;
      }
      const revision = await this.#dependencies.hasher.digestJson(
        {
          domain: "memory-cortex:caldav:upsert-revision:v1",
          connectorInstanceId: this.instanceId,
          href: change.href,
          etag: change.etag,
        },
        "sha-256",
      );
      events.push(
        Object.freeze({
          type: "upsert" as const,
          document: normalizeCalendarResource({
            externalId,
            source: this.#config.source,
            href: change.href,
            etag: change.etag,
            calendarData: change.calendarData,
            observedAt: CHECKPOINT_EPOCH,
          }),
          revision,
        }),
      );
    }

    const nextSequence = parsedCursor.sequence + 1;
    const position: CalDavCursorPosition = Object.freeze({
      formatVersion: 1,
      kind: "caldav-sync-collection",
      collectionUrl: this.#config.collectionUrl,
      syncToken: parsed.syncToken,
    });
    const pageIdDigest = await this.#dependencies.hasher.digestJson(
      {
        domain: "memory-cortex:caldav:page-id:v1",
        connectorInstanceId: this.instanceId,
        previousSyncToken: parsedCursor.syncToken,
        nextSyncToken: parsed.syncToken,
        events: eventIdentity(events),
      },
      "sha-256",
    );
    const pageId = `caldav-page:${pageIdDigest}`;
    await this.#assertDeleteBatchAuthorized(
      events,
      pageId,
      parsedCursor.sequence,
      nextSequence,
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
          position: position as unknown as JsonValue,
          sequence: nextSequence,
        }),
        pageId,
        eventCount: events.length,
        observedAt: observedAtForEvents(events),
      }),
    });
  }

  async #externalId(href: string): Promise<string> {
    const digest = await this.#dependencies.hasher.digestJson(
      {
        domain: "memory-cortex:caldav:external-id:v1",
        connectorInstanceId: this.instanceId,
        href,
      },
      "sha-256",
    );
    return `caldav:${digest}`;
  }

  async #request(
    syncToken: string,
    cancellation: ConnectorCancellationSignal,
  ): Promise<CalDavFetchResponse> {
    let forceRefresh = false;
    let throttleAttempts = 0;
    for (;;) {
      assertActive(cancellation);
      let authorization: string;
      try {
        authorization = await this.#dependencies.authorization.getAuthorization(
          {
            forceRefresh,
          },
        );
      } catch {
        throw calDavError("authentication-failed", false);
      }
      if (
        typeof authorization !== "string" ||
        authorization.length < 1 ||
        authorization.length > 16_384 ||
        /[\r\n]/u.test(authorization)
      ) {
        throw calDavError("authentication-failed", false);
      }
      const response = await this.#dependencies.fetch(
        this.#config.collectionUrl,
        {
          method: "REPORT",
          headers: Object.freeze({
            Authorization: authorization,
            "Content-Type": "application/xml; charset=utf-8",
            Depth: "0",
            Accept: "application/xml, text/xml;q=0.9",
          }),
          body: syncCollectionRequest(syncToken, this.#config.pageSize),
          cancellation,
        },
      );
      assertActive(cancellation);
      if (response.status === 207) return response;
      response.cancelBody();
      if (response.status === 401) {
        if (forceRefresh) throw calDavError("authentication-failed", false);
        forceRefresh = true;
        continue;
      }
      if (response.status === 403) {
        throw calDavError("permission-denied", false);
      }
      if (response.status === 409 || response.status === 410) {
        throw calDavError("cursor-expired", false);
      }
      if (response.status === 429 || response.status === 503) {
        const retryAfterMs = retryDelay(
          response.headers.get("Retry-After"),
          throttleAttempts,
          this.#config.maxRetryAfterMs,
          this.#dependencies.clock.now().valueOf(),
        );
        if (throttleAttempts >= this.#config.maxThrottleRetries) {
          throw calDavError("throttled", true, retryAfterMs);
        }
        throttleAttempts += 1;
        await sleepWithCancellation(
          this.#dependencies.clock,
          retryAfterMs,
          cancellation,
        );
        continue;
      }
      if (response.status >= 500) throw calDavError("provider-unavailable");
      throw calDavError("response-invalid", false);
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
    if (deleteCount < this.#config.deleteCircuitBreakerThreshold) return;
    const digest = await this.#dependencies.hasher.digestJson(
      {
        domain: "memory-cortex:caldav:delete-approval:v1",
        connectorInstanceId: this.instanceId,
        pageId,
        previousSequence,
        nextSequence,
        deleteCount,
        eventCount: events.length,
        deletes: events
          .filter((event) => event.type === "delete")
          .map((event) => `${event.external_id}:${event.revision}`),
      },
      "sha-256",
    );
    const proposal = Object.freeze({
      proposalVersion: 1 as const,
      connectorInstanceId: this.instanceId,
      pageId,
      previousSequence,
      nextSequence,
      deleteCount,
      eventCount: events.length,
      digest,
    });
    assertActive(cancellation);
    const approval =
      await this.#dependencies.deleteBatchApproval?.approveDeleteBatch(
        proposal,
      );
    assertActive(cancellation);
    if (
      approval?.proposalVersion !== 1 ||
      approval.connectorInstanceId !== this.instanceId ||
      approval.digest !== digest ||
      Object.keys(approval).some(
        (key) =>
          key !== "proposalVersion" &&
          key !== "connectorInstanceId" &&
          key !== "digest",
      )
    ) {
      throw calDavError(
        "permission-denied",
        false,
        undefined,
        "delete-circuit-breaker",
      );
    }
  }
}

function parseCursor(
  cursor: ConnectorCursor | null,
  config: NormalizedCalDavConfig,
  connectorId: string,
): { readonly sequence: number; readonly syncToken: string } {
  if (cursor === null) return Object.freeze({ sequence: 0, syncToken: "" });
  if (
    cursor.connectorId !== connectorId ||
    !Number.isSafeInteger(cursor.sequence) ||
    cursor.sequence < 0 ||
    !isRecord(cursor.position) ||
    !hasExactKeys(cursor.position, [
      "formatVersion",
      "kind",
      "collectionUrl",
      "syncToken",
    ]) ||
    cursor.position["formatVersion"] !== 1 ||
    cursor.position["kind"] !== "caldav-sync-collection" ||
    cursor.position["collectionUrl"] !== config.collectionUrl ||
    typeof cursor.position["syncToken"] !== "string" ||
    cursor.position["syncToken"].length < 1 ||
    cursor.position["syncToken"].length > 4_096
  ) {
    throw calDavError("cursor-invalid", false);
  }
  return Object.freeze({
    sequence: cursor.sequence,
    syncToken: cursor.position["syncToken"],
  });
}

async function readBody(
  response: CalDavFetchResponse,
  maximumBytes: number,
  cancellation: ConnectorCancellationSignal,
): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let output = "";
  let bytes = 0;
  try {
    for await (const chunk of response.body) {
      assertActive(cancellation);
      if (!(chunk instanceof Uint8Array)) {
        throw calDavError("response-invalid", false);
      }
      bytes += chunk.byteLength;
      if (bytes > maximumBytes) {
        response.cancelBody();
        throw calDavError("response-too-large", false);
      }
      output += decoder.decode(chunk, { stream: true });
      if (output.length > maximumBytes) {
        response.cancelBody();
        throw calDavError("response-too-large", false);
      }
    }
    output += decoder.decode();
    return output;
  } catch (error) {
    response.cancelBody();
    if (error instanceof CalDavConnectorError) throw error;
    throw calDavError("response-invalid", false);
  }
}

function syncCollectionRequest(syncToken: string, pageSize: number): string {
  return `<?xml version="1.0" encoding="utf-8"?>\n<D:sync-collection xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:sync-token>${escapeXml(syncToken)}</D:sync-token><D:sync-level>1</D:sync-level><D:limit><D:nresults>${pageSize}</D:nresults></D:limit><D:prop><D:getetag/><C:calendar-data/></D:prop></D:sync-collection>`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

function retryDelay(
  value: string | null,
  attempt: number,
  maximum: number,
  now: number,
): number {
  if (!Number.isFinite(now)) throw calDavError("provider-unavailable");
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
  clock: CalDavConnectorDependencies["clock"],
  milliseconds: number,
  cancellation: ConnectorCancellationSignal,
): Promise<void> {
  assertActive(cancellation);
  await Promise.race([clock.sleep(milliseconds), cancellation.wait()]);
  assertActive(cancellation);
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

function assertActive(cancellation: ConnectorCancellationSignal): void {
  if (cancellation.cancelled) throw cancellationError();
}

function cancellationError(): CalDavConnectorError {
  return calDavError("cancelled", false);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateDependencies(dependencies: CalDavConnectorDependencies): void {
  if (
    !isRecord(dependencies) ||
    !isRecord(dependencies.config) ||
    typeof dependencies.clock?.now !== "function" ||
    typeof dependencies.clock?.sleep !== "function" ||
    typeof dependencies.hasher?.digestJson !== "function" ||
    typeof dependencies.authorization?.getAuthorization !== "function" ||
    typeof dependencies.fetch !== "function" ||
    (dependencies.deleteBatchApproval !== undefined &&
      typeof dependencies.deleteBatchApproval.approveDeleteBatch !== "function")
  ) {
    throw calDavError("configuration-invalid", false);
  }
}
