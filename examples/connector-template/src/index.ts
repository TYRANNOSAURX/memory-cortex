import {
  ConnectorCursorSchema,
  SourceConnectorError,
  defineConnector,
  validateConnectorManifest,
  type AuthState,
  type ConnectorAuthorContext,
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

export const EXAMPLE_CONNECTOR_TYPE = "example.notes";
const MAX_CONFIGURED_CHANGES = 10_000;

export const manifest: ConnectorManifest = validateConnectorManifest({
  manifestVersion: 1,
  connectorType: EXAMPLE_CONNECTOR_TYPE,
  sdkCompatibility: {
    minimum: "1.0.0",
    maximumExclusive: "2.0.0",
  },
  displayName: "Example notes",
  capabilities: ["initial-sync", "incremental-sync", "deletes"],
  authType: "none",
  sourceKinds: ["note"],
  configuration: {
    schemaVersion: 1,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["pageSize", "changes"],
      properties: {
        pageSize: { type: "integer", minimum: 1, maximum: 100 },
        changes: {
          type: "array",
          maxItems: MAX_CONFIGURED_CHANGES,
          items: {
            oneOf: [
              {
                type: "object",
                additionalProperties: false,
                required: ["kind", "id", "revision", "observedAt", "body"],
                properties: {
                  kind: { const: "upsert" },
                  id: { type: "string", minLength: 1, maxLength: 8_192 },
                  revision: {
                    type: "string",
                    minLength: 1,
                    maxLength: 8_192,
                  },
                  observedAt: { type: "string", format: "date-time" },
                  body: { type: "string", minLength: 1, maxLength: 8_192 },
                },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["kind", "id", "revision", "observedAt"],
                properties: {
                  kind: { const: "delete" },
                  id: { type: "string", minLength: 1, maxLength: 8_192 },
                  revision: {
                    type: "string",
                    minLength: 1,
                    maxLength: 8_192,
                  },
                  observedAt: { type: "string", format: "date-time" },
                },
              },
            ],
          },
        },
      },
    },
  },
});

export type ExampleUpsert = ConnectorJsonObject & {
  readonly kind: "upsert";
  readonly id: string;
  readonly revision: string;
  readonly observedAt: string;
  readonly body: string;
};

export type ExampleDelete = ConnectorJsonObject & {
  readonly kind: "delete";
  readonly id: string;
  readonly revision: string;
  readonly observedAt: string;
};

export type ExampleChange = ExampleDelete | ExampleUpsert;

export type ExampleSettings = ConnectorJsonObject & {
  readonly pageSize: number;
  readonly changes: readonly ExampleChange[];
};

export interface ExampleNotesProvider {
  readChanges(input: {
    readonly offset: number;
    readonly limit: number;
    readonly cancellation: ConnectorCancellationSignal;
  }): Promise<readonly ExampleChange[]>;
}

class ExampleNotesConnector implements SourceConnector {
  readonly connectorType = EXAMPLE_CONNECTOR_TYPE;
  readonly manifest = manifest;
  readonly #settings: ExampleSettings;
  readonly #context: ConnectorAuthorContext;
  readonly #provider: ExampleNotesProvider;

  constructor(
    readonly instanceId: string,
    settings: ExampleSettings,
    context: ConnectorAuthorContext,
    provider: ExampleNotesProvider,
  ) {
    this.#settings = settings;
    this.#context = context;
    this.#provider = provider;
  }

  async authenticate(
    context: ConnectorAuthenticationContext,
  ): Promise<AuthState> {
    assertActive(context.cancellation);
    return Object.freeze({ status: "ready", secretRefs: [], metadata: {} });
  }

  async *poll(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    const prior = parseCursor(cursor, this.instanceId);
    assertActive(context.cancellation);
    const batch = await this.#provider.readChanges({
      offset: prior.offset,
      limit: this.#settings.pageSize,
      cancellation: context.cancellation,
    });
    assertActive(context.cancellation);
    if (batch.length === 0) return;
    if (batch.length > this.#settings.pageSize) {
      throw new SourceConnectorError("response-invalid", false);
    }
    const parsedBatch = batch.map((change) =>
      parseChange(change as ConnectorJsonValue, "response-invalid"),
    );
    const nextOffset = prior.offset + parsedBatch.length;
    const sequence = prior.sequence + 1;
    const events = parsedBatch.map(toEvent);
    const observedAt = parsedBatch
      .map((change) => change.observedAt)
      .sort()
      .at(-1);
    if (observedAt === undefined) return;
    const pageIdentity: ConnectorJsonObject = {
      connectorType: this.connectorType,
      instanceId: this.instanceId,
      sequence,
      offset: prior.offset,
      events: events as unknown as ConnectorJsonValue,
    };
    const digest = await this.#context.hasher.digestJson(
      pageIdentity,
      "sha-256",
    );
    assertActive(context.cancellation);
    yield {
      events,
      checkpoint: {
        connectorId: this.instanceId,
        cursor: {
          connectorId: this.instanceId,
          position: { offset: nextOffset },
          sequence,
        },
        pageId: `example-notes:${digest}`,
        eventCount: events.length,
        observedAt,
      },
    };
  }
}

export function createExampleConnectorDefinition(
  provider: ExampleNotesProvider,
): ConnectorDefinition<ExampleSettings> {
  return definition(() => provider);
}

export const connector = definition(
  (settings) => new ConfiguredChangeProvider(settings.changes),
);

function definition(
  provider: (settings: ExampleSettings) => ExampleNotesProvider,
): ConnectorDefinition<ExampleSettings> {
  return defineConnector<ExampleSettings>({
    manifest,
    parseSettings,
    create: ({ instanceId, settings, context }) =>
      new ExampleNotesConnector(
        instanceId,
        settings,
        context,
        provider(settings),
      ),
  });
}

class ConfiguredChangeProvider implements ExampleNotesProvider {
  constructor(readonly changes: readonly ExampleChange[]) {}

  async readChanges(input: {
    readonly offset: number;
    readonly limit: number;
    readonly cancellation: ConnectorCancellationSignal;
  }): Promise<readonly ExampleChange[]> {
    assertActive(input.cancellation);
    return this.changes.slice(input.offset, input.offset + input.limit);
  }
}

function parseSettings(settings: ConnectorJsonObject): ExampleSettings {
  const pageSize = settings["pageSize"];
  const changes = settings["changes"];
  if (
    !Number.isSafeInteger(pageSize) ||
    Number(pageSize) < 1 ||
    Number(pageSize) > 100 ||
    !Array.isArray(changes) ||
    changes.length > MAX_CONFIGURED_CHANGES ||
    !hasOnlyKeys(settings, ["pageSize", "changes"])
  ) {
    throw new SourceConnectorError("configuration-invalid", false);
  }
  const parsedChanges = changes.map((change) =>
    parseChange(change, "configuration-invalid"),
  );
  return deepFreeze({ pageSize: Number(pageSize), changes: parsedChanges });
}

function parseChange(
  value: ConnectorJsonValue,
  errorCode: "configuration-invalid" | "response-invalid",
): ExampleChange {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new SourceConnectorError(errorCode, false);
  }
  const record = value as ConnectorJsonObject;
  const kind = record["kind"];
  const id = requireText(record["id"], errorCode);
  const revision = requireText(record["revision"], errorCode);
  const observedAt = requireTimestamp(record["observedAt"], errorCode);
  if (kind === "delete") {
    if (!hasOnlyKeys(record, ["kind", "id", "revision", "observedAt"])) {
      throw new SourceConnectorError(errorCode, false);
    }
    return { kind, id, revision, observedAt };
  }
  if (kind === "upsert") {
    const body = requireText(record["body"], errorCode);
    if (
      !hasOnlyKeys(record, ["kind", "id", "revision", "observedAt", "body"])
    ) {
      throw new SourceConnectorError(errorCode, false);
    }
    return { kind, id, revision, observedAt, body };
  }
  throw new SourceConnectorError(errorCode, false);
}

function parseCursor(
  value: ConnectorCursor | null,
  instanceId: string,
): { readonly offset: number; readonly sequence: number } {
  if (value === null) return { offset: 0, sequence: -1 };
  const parsed = ConnectorCursorSchema.safeParse(value);
  if (!parsed.success || parsed.data.connectorId !== instanceId) {
    throw new SourceConnectorError("cursor-invalid", false);
  }
  const position = parsed.data.position;
  if (
    position === null ||
    typeof position !== "object" ||
    Array.isArray(position)
  ) {
    throw new SourceConnectorError("cursor-invalid", false);
  }
  const record = position as ConnectorJsonObject;
  if (
    !hasOnlyKeys(record, ["offset"]) ||
    !Number.isSafeInteger(record["offset"]) ||
    Number(record["offset"]) < 0
  ) {
    throw new SourceConnectorError("cursor-invalid", false);
  }
  return { offset: Number(record["offset"]), sequence: parsed.data.sequence };
}

function toEvent(change: ExampleChange): SourceEvent {
  if (change.kind === "delete") {
    return {
      type: "delete",
      external_id: change.id,
      revision: change.revision,
    };
  }
  return {
    type: "upsert",
    revision: change.revision,
    document: {
      external_id: change.id,
      source: "example-notes",
      timestamp: change.observedAt,
      body: change.body,
      metadata: { connectorType: EXAMPLE_CONNECTOR_TYPE },
    },
  };
}

function requireText(
  value: ConnectorJsonValue | undefined,
  errorCode: "configuration-invalid" | "response-invalid",
): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 8_192) {
    throw new SourceConnectorError(errorCode, false);
  }
  return value;
}

function requireTimestamp(
  value: ConnectorJsonValue | undefined,
  errorCode: "configuration-invalid" | "response-invalid",
): string {
  const text = requireText(value, errorCode);
  const milliseconds = Date.parse(text);
  if (!Number.isFinite(milliseconds)) {
    throw new SourceConnectorError(errorCode, false);
  }
  return new Date(milliseconds).toISOString();
}

function hasOnlyKeys(
  value: ConnectorJsonObject,
  allowed: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === allowed.length && keys.every((key) => allowed.includes(key))
  );
}

function assertActive(cancellation: ConnectorCancellationSignal): void {
  if (cancellation.cancelled) {
    throw new SourceConnectorError("cancelled", false);
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
