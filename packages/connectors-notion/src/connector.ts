import {
  validateConnectorManifest,
  type AuthState,
  type ConnectorAuthenticationContext,
  type ConnectorCancellationSignal,
  type ConnectorCursor,
  type ConnectorJsonValue,
  type ConnectorManifest,
  type ConnectorPollContext,
  type SourceConnector,
  type SourceEvent,
  type SourcePage,
} from "@memory-cortex/connector-sdk";

import { assertNotionActive, awaitNotionCancellation } from "./cancellation.js";
import { NotionApiClient, NotionRequestBudget } from "./client.js";
import {
  NOTION_API_VERSION,
  normalizeNotionConfig,
  type NormalizedNotionConfig,
} from "./config.js";
import { NotionConnectorError, notionError } from "./errors.js";
import { compareNotionStrings } from "./ordering.js";
import {
  notionResourceKey,
  type NotionResourceKind,
  type ScannedNotionResource,
} from "./normalize.js";
import { scanNotionScope } from "./scanner.js";
import type { NotionConnectorDependencies } from "./types.js";

interface NotionInventoryEntry {
  readonly kind: NotionResourceKind;
  readonly id: string;
  readonly state: string;
}

interface NotionCursorPosition {
  readonly formatVersion: 1;
  readonly kind: "notion-scoped-snapshot";
  readonly apiVersion: string;
  readonly scopeKey: string;
  readonly inventory: readonly NotionInventoryEntry[];
}

interface PendingNotionEvent {
  readonly key: string;
  readonly stateToken: string;
  readonly observedAt: string;
  readonly event: SourceEvent;
}

export const NOTION_CONNECTOR_TYPE = "memory-cortex.notion";
const SAFE_NOTION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/u;

export const NOTION_CONNECTOR_MANIFEST: ConnectorManifest =
  validateConnectorManifest({
    manifestVersion: 1,
    connectorType: NOTION_CONNECTOR_TYPE,
    sdkCompatibility: {
      minimum: "1.0.0",
      maximumExclusive: "2.0.0",
    },
    displayName: "Notion",
    capabilities: [
      "initial-sync",
      "incremental-sync",
      "deletes",
      "auth-refresh",
    ],
    authType: "oauth2",
    sourceKinds: ["notion-page", "notion-database", "notion-data-source"],
    configuration: {
      schemaVersion: 1,
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        required: ["roots", "source"],
        properties: {
          roots: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["kind", "id"],
              properties: {
                kind: {
                  type: "string",
                  enum: ["page", "database", "data_source"],
                },
                id: {
                  type: "string",
                  minLength: 1,
                  maxLength: 128,
                  pattern: "^[A-Za-z0-9][A-Za-z0-9-]{0,127}$",
                },
              },
            },
          },
          source: { type: "string", minLength: 1, maxLength: 128 },
          pageSize: { type: "integer", minimum: 1, maximum: 100 },
          maxPagesPerList: { type: "integer", minimum: 1, maximum: 100 },
          maxRequestsPerPoll: {
            type: "integer",
            minimum: 1,
            maximum: 20_000,
          },
          maxResourcesPerPoll: {
            type: "integer",
            minimum: 1,
            maximum: 20_000,
          },
          maxBlocksPerPage: {
            type: "integer",
            minimum: 1,
            maximum: 100_000,
          },
          maxBlockDepth: { type: "integer", minimum: 1, maximum: 128 },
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
          maxScanCharacters: {
            type: "integer",
            minimum: 1_024,
            maximum: 100_000_000,
          },
          maxEventsPerPage: {
            type: "integer",
            minimum: 1,
            maximum: 1_000,
          },
          maxThrottleRetries: {
            type: "integer",
            minimum: 0,
            maximum: 10,
          },
          maxTransientRetries: {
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

export class NotionConnector implements SourceConnector {
  readonly connectorType = NOTION_CONNECTOR_TYPE;
  readonly instanceId: string;
  readonly manifest = NOTION_CONNECTOR_MANIFEST;
  readonly #dependencies: NotionConnectorDependencies;
  readonly #config: NormalizedNotionConfig;

  constructor(dependencies: NotionConnectorDependencies) {
    validateDependencies(dependencies);
    this.#dependencies = dependencies;
    let config;
    try {
      config = dependencies.config;
    } catch {
      throw notionError("configuration-invalid", false);
    }
    this.#config = normalizeNotionConfig(config);
    this.instanceId = this.#config.connectorInstanceId;
  }

  async authenticate(
    context: ConnectorAuthenticationContext,
  ): Promise<AuthState> {
    assertNotionActive(context.cancellation);
    try {
      const client = this.#client(context.cancellation);
      validateSelf(await client.retrieveSelf());
      return readyAuthState();
    } catch (error) {
      if (context.cancellation.cancelled) {
        throw notionError("cancelled", false);
      }
      if (
        error instanceof NotionConnectorError &&
        error.code === "authentication-failed"
      ) {
        return reauthState();
      }
      if (error instanceof NotionConnectorError) throw error;
      throw notionError("provider-unavailable");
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
    assertNotionActive(context.cancellation);
    try {
      for await (const page of this.#pollUnchecked(cursor, context)) {
        assertNotionActive(context.cancellation);
        yield page;
      }
    } catch (error) {
      if (context.cancellation.cancelled) {
        throw notionError("cancelled", false);
      }
      if (error instanceof NotionConnectorError) throw error;
      throw notionError("provider-unavailable");
    }
  }

  async *#pollUnchecked(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    const parsed = parseCursor(cursor, this.#config, this.instanceId);
    const client = this.#client(context.cancellation);
    // The complete bounded scoped scan happens before the first yield. A
    // permission or pagination failure therefore cannot partially advance the
    // checkpoint or turn provider absence into a delete.
    const scanned = await scanNotionScope(
      client,
      this.#config,
      this.#dependencies.hasher,
      context.cancellation,
      resourcesFromInventory(parsed.inventory),
    );
    assertNotionActive(context.cancellation);
    const pending = changedEvents(scanned, parsed.inventory);
    await this.#authorizeDeletePlan(
      pending,
      parsed.sequence,
      context.cancellation,
    );

    const working = new Map(parsed.inventory);
    let sequence = parsed.sequence;
    const batches =
      pending.length === 0
        ? [Object.freeze([] as PendingNotionEvent[])]
        : chunk(pending, this.#config.maxEventsPerPage);

    for (const batch of batches) {
      assertNotionActive(context.cancellation);
      for (const item of batch) working.set(item.key, item.stateToken);
      if (working.size > this.#config.maxResourcesPerPoll) {
        throw notionError("response-too-large", false);
      }
      const previousSequence = sequence;
      sequence += 1;
      const inventory = inventoryEntries(working);
      const events = batch.map(({ event }) => event);
      const pageDigest = await this.#dependencies.hasher.digestJson(
        {
          domain: "memory-cortex:notion:page-id:v1",
          connectorInstanceId: this.instanceId,
          scopeKey: this.#config.scopeKey,
          previousSequence,
          nextSequence: sequence,
          events: eventIdentity(events),
          inventory: inventory.map(({ kind, id, state }) => ({
            kind,
            id,
            state,
          })),
        },
        "sha-256",
      );
      assertNotionActive(context.cancellation);
      yield {
        events,
        checkpoint: {
          connectorId: this.instanceId,
          cursor: {
            connectorId: this.instanceId,
            position: cursorPosition(
              this.#config,
              inventory,
            ) as unknown as ConnectorJsonValue,
            sequence,
          },
          pageId: `notion-page:${pageDigest}`,
          eventCount: events.length,
          observedAt: observedAt(batch, scanned),
        },
      };
    }
  }

  #client(cancellation: ConnectorCancellationSignal): NotionApiClient {
    return new NotionApiClient({
      config: this.#config,
      accessTokens: this.#dependencies.accessTokens,
      fetch: this.#dependencies.fetch,
      clock: this.#dependencies.clock,
      cancellation,
      requestBudget: new NotionRequestBudget(this.#config.maxRequestsPerPoll),
    });
  }

  async #authorizeDeletePlan(
    pending: readonly PendingNotionEvent[],
    previousSequence: number,
    cancellation: ConnectorCancellationSignal,
  ): Promise<void> {
    const deleteCount = pending.reduce(
      (count, item) => count + (item.event.type === "delete" ? 1 : 0),
      0,
    );
    if (deleteCount <= this.#config.deleteCircuitBreakerThreshold) return;
    const planId = `notion-delete:${await this.#dependencies.hasher.digestJson(
      {
        domain: "memory-cortex:notion:delete-plan:v1",
        connectorInstanceId: this.instanceId,
        scopeKey: this.#config.scopeKey,
        previousSequence,
        events: eventIdentity(pending.map(({ event }) => event)),
      },
      "sha-256",
    )}`;
    const proposal = Object.freeze({
      formatVersion: 1 as const,
      connectorInstanceId: this.instanceId,
      planId,
      previousSequence,
      deleteCount,
      eventCount: pending.length,
    });
    try {
      const approval = this.#dependencies.deletePlanApproval;
      if (approval === undefined) throw new Error("approval unavailable");
      const result = await awaitNotionCancellation(
        Promise.resolve().then(() =>
          Reflect.apply(approval.approveDeletePlan, approval, [proposal]),
        ),
        cancellation,
      );
      if (
        isRecord(result) &&
        hasExactKeys(result, ["approved", "planId"]) &&
        result["approved"] === true &&
        result["planId"] === planId
      ) {
        return;
      }
    } catch (error) {
      if (cancellation.cancelled) throw notionError("cancelled", false);
      if (error instanceof NotionConnectorError && error.code === "cancelled") {
        throw error;
      }
    }
    throw notionError(
      "response-too-large",
      false,
      undefined,
      "delete-circuit-breaker",
    );
  }
}

function changedEvents(
  scanned: readonly ScannedNotionResource[],
  previous: ReadonlyMap<string, string>,
): readonly PendingNotionEvent[] {
  return scanned
    .filter((resource) => previous.get(resource.key) !== resource.stateToken)
    .map((resource) => ({
      key: resource.key,
      stateToken: resource.stateToken,
      observedAt: resource.observedAt,
      event: resource.event,
    }))
    .sort((left, right) => compareNotionStrings(left.key, right.key));
}

function parseCursor(
  cursor: ConnectorCursor | null,
  config: NormalizedNotionConfig,
  connectorId: string,
): { readonly sequence: number; readonly inventory: Map<string, string> } {
  try {
    return parseCursorUnchecked(cursor, config, connectorId);
  } catch (error) {
    if (error instanceof NotionConnectorError) throw error;
    throw notionError("cursor-invalid", false);
  }
}

function parseCursorUnchecked(
  cursor: ConnectorCursor | null,
  config: NormalizedNotionConfig,
  connectorId: string,
): { readonly sequence: number; readonly inventory: Map<string, string> } {
  if (cursor === null) return { sequence: 0, inventory: new Map() };
  if (
    cursor.connectorId !== connectorId ||
    !Number.isSafeInteger(cursor.sequence) ||
    cursor.sequence < 0 ||
    !isRecord(cursor.position) ||
    !hasExactKeys(cursor.position, [
      "formatVersion",
      "kind",
      "apiVersion",
      "scopeKey",
      "inventory",
    ]) ||
    cursor.position["formatVersion"] !== 1 ||
    cursor.position["kind"] !== "notion-scoped-snapshot" ||
    cursor.position["apiVersion"] !== NOTION_API_VERSION ||
    cursor.position["scopeKey"] !== config.scopeKey ||
    !Array.isArray(cursor.position["inventory"]) ||
    cursor.position["inventory"].length > config.maxResourcesPerPoll
  ) {
    throw notionError("cursor-invalid", false);
  }
  const inventory = new Map<string, string>();
  let priorKey = "";
  for (const item of cursor.position["inventory"]) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, ["kind", "id", "state"]) ||
      !isResourceKind(item["kind"]) ||
      !boundedString(item["id"], 1, 128) ||
      !SAFE_NOTION_ID.test(item["id"]) ||
      !boundedString(item["state"], 1, 2_048)
    ) {
      throw notionError("cursor-invalid", false);
    }
    const key = notionResourceKey(item["kind"], item["id"]);
    if (key <= priorKey || inventory.has(key)) {
      throw notionError("cursor-invalid", false);
    }
    priorKey = key;
    inventory.set(key, item["state"]);
  }
  return { sequence: cursor.sequence, inventory };
}

function cursorPosition(
  config: NormalizedNotionConfig,
  inventory: readonly NotionInventoryEntry[],
): NotionCursorPosition {
  return Object.freeze({
    formatVersion: 1,
    kind: "notion-scoped-snapshot",
    apiVersion: NOTION_API_VERSION,
    scopeKey: config.scopeKey,
    inventory,
  });
}

function inventoryEntries(
  inventory: ReadonlyMap<string, string>,
): readonly NotionInventoryEntry[] {
  return [...inventory.entries()]
    .sort(([left], [right]) => compareNotionStrings(left, right))
    .map(([key, state]) => {
      const separator = key.indexOf(":");
      const kind = key.slice(0, separator);
      const id = key.slice(separator + 1);
      if (!isResourceKind(kind) || id.length === 0) {
        throw notionError("cursor-invalid", false);
      }
      return Object.freeze({ kind, id, state });
    });
}

function resourcesFromInventory(
  inventory: ReadonlyMap<string, string>,
): readonly { readonly kind: NotionResourceKind; readonly id: string }[] {
  return [...inventory.keys()].map((key) => {
    const separator = key.indexOf(":");
    const kind = key.slice(0, separator);
    const id = key.slice(separator + 1);
    if (!isResourceKind(kind) || id.length === 0) {
      throw notionError("cursor-invalid", false);
    }
    return Object.freeze({ kind, id });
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

function observedAt(
  batch: readonly PendingNotionEvent[],
  scanned: readonly ScannedNotionResource[],
): string {
  const values =
    batch.length > 0
      ? batch.map(({ observedAt: value }) => value)
      : scanned.map(({ observedAt: value }) => value);
  return values.reduce(
    (maximum, value) => (value > maximum ? value : maximum),
    "1970-01-01T00:00:00.000Z",
  );
}

function chunk<T>(
  values: readonly T[],
  size: number,
): readonly (readonly T[])[] {
  const output: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    output.push(values.slice(index, index + size));
  }
  return output;
}

function readyAuthState(): AuthState {
  const secretRefs: AuthState["secretRefs"] = [];
  const metadata: AuthState["metadata"] = {
    notionApiVersion: NOTION_API_VERSION,
  };
  Object.freeze(secretRefs);
  Object.freeze(metadata);
  return Object.freeze({
    status: "ready" as const,
    secretRefs,
    metadata,
  });
}

function reauthState(): AuthState {
  const secretRefs: AuthState["secretRefs"] = [];
  const metadata: AuthState["metadata"] = {
    notionApiVersion: NOTION_API_VERSION,
  };
  Object.freeze(secretRefs);
  Object.freeze(metadata);
  return Object.freeze({
    status: "reauth-required" as const,
    secretRefs,
    metadata,
  });
}

function validateSelf(value: unknown): void {
  if (
    !isRecord(value) ||
    value["object"] !== "user" ||
    !boundedString(value["id"], 1, 128)
  ) {
    throw notionError("response-invalid", false);
  }
}

function validateDependencies(dependencies: NotionConnectorDependencies): void {
  try {
    if (
      typeof dependencies.fetch !== "function" ||
      typeof dependencies.accessTokens?.getAccessToken !== "function" ||
      typeof dependencies.clock?.now !== "function" ||
      typeof dependencies.clock?.sleep !== "function" ||
      typeof dependencies.hasher?.digestJson !== "function" ||
      (dependencies.deletePlanApproval !== undefined &&
        typeof dependencies.deletePlanApproval?.approveDeletePlan !==
          "function")
    ) {
      throw notionError("configuration-invalid", false);
    }
  } catch (error) {
    if (error instanceof NotionConnectorError) throw error;
    throw notionError("configuration-invalid", false);
  }
}

function isResourceKind(value: unknown): value is NotionResourceKind {
  return value === "page" || value === "database" || value === "data_source";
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

function hasExactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const sorted = [...expected].sort();
  return (
    actual.length === sorted.length &&
    sorted.every((key, index) => actual[index] === key)
  );
}
