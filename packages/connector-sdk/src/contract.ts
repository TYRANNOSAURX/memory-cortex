import { z } from "zod";

export type ConnectorJsonPrimitive = boolean | number | string | null;
export type ConnectorJsonValue =
  | ConnectorJsonPrimitive
  | readonly ConnectorJsonValue[]
  | { readonly [key: string]: ConnectorJsonValue };
export type ConnectorJsonObject = Readonly<Record<string, ConnectorJsonValue>>;

export const ConnectorJsonValueSchema: z.ZodType<ConnectorJsonValue> = z.lazy(
  () =>
    z.union([
      z.string(),
      z.number().finite(),
      z.boolean(),
      z.null(),
      z.array(ConnectorJsonValueSchema),
      z.record(ConnectorJsonValueSchema),
    ]),
);

const NonEmptyIdSchema = z.string().trim().min(1).max(512);
const TimestampSchema = z.string().datetime({ offset: true });
const SemanticVersionSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u);

export const SecretRefSchema = z
  .object({
    connectorInstanceId: NonEmptyIdSchema,
    provider: NonEmptyIdSchema,
    credentialVersion: z.number().int().positive(),
    name: NonEmptyIdSchema,
  })
  .strict();
export type SecretRef = z.infer<typeof SecretRefSchema>;

export const ConnectorConfigSchema = z
  .object({
    connectorInstanceId: NonEmptyIdSchema,
    settings: z.record(ConnectorJsonValueSchema),
  })
  .strict();
export type ConnectorConfig = z.infer<typeof ConnectorConfigSchema>;

/** Serializable authentication state contains references only, never credential bytes. */
export const AuthStateSchema = z
  .object({
    status: z.enum(["ready", "reauth-required"]),
    secretRefs: z.array(SecretRefSchema).max(128),
    metadata: z.record(ConnectorJsonValueSchema),
  })
  .strict();
export type AuthState = z.infer<typeof AuthStateSchema>;

export const SourceConnectorErrorCodeSchema = z.enum([
  "authentication-failed",
  "cancelled",
  "configuration-invalid",
  "cursor-expired",
  "cursor-invalid",
  "hostile-link",
  "permission-denied",
  "provider-unavailable",
  "response-invalid",
  "response-too-large",
  "throttled",
]);
export type SourceConnectorErrorCode = z.infer<
  typeof SourceConnectorErrorCodeSchema
>;

const SOURCE_CONNECTOR_ERROR_MESSAGES: Readonly<
  Record<SourceConnectorErrorCode, string>
> = {
  "authentication-failed": "Connector authentication failed",
  cancelled: "Connector operation was cancelled",
  "configuration-invalid": "Connector configuration is invalid",
  "cursor-expired": "Connector cursor has expired",
  "cursor-invalid": "Connector cursor is invalid",
  "hostile-link": "Connector continuation link is not allowed",
  "permission-denied": "Connector permission was denied",
  "provider-unavailable": "Connector provider is unavailable",
  "response-invalid": "Connector provider returned an invalid response",
  "response-too-large": "Connector provider response exceeded its limit",
  throttled: "Connector provider remained throttled",
};

export interface SourceConnectorFailure {
  readonly protocolVersion: 1;
  readonly code: SourceConnectorErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
}

/** Stable provider-neutral error. It intentionally retains no provider cause. */
export class SourceConnectorError extends Error {
  readonly protocolVersion = 1 as const;

  constructor(
    readonly code: SourceConnectorErrorCode,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(SOURCE_CONNECTOR_ERROR_MESSAGES[code]);
    if (
      retryAfterMs !== undefined &&
      (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0)
    ) {
      throw new TypeError("retryAfterMs must be a non-negative safe integer");
    }
    if (code === "cancelled" && (retryable || retryAfterMs !== undefined)) {
      throw new TypeError("cancelled failures must be non-retryable");
    }
    this.name = "SourceConnectorError";
    if (new.target === SourceConnectorError) Object.freeze(this);
  }
}

/**
 * Parses the fixed wire-safe fields instead of relying on `instanceof`, which
 * is not reliable across duplicate package copies or a future process boundary.
 */
export function parseSourceConnectorFailure(
  value: unknown,
): SourceConnectorFailure | null {
  if (typeof value !== "object" || value === null) return null;
  try {
    const record = value as Readonly<Record<string, unknown>>;
    const protocolVersion = record["protocolVersion"];
    const codeValue = record["code"];
    const retryable = record["retryable"];
    const retryAfterMs = record["retryAfterMs"];
    if (protocolVersion !== 1) return null;
    const code = SourceConnectorErrorCodeSchema.safeParse(codeValue);
    if (!code.success || typeof retryable !== "boolean") return null;
    if (
      retryAfterMs !== undefined &&
      (!Number.isSafeInteger(retryAfterMs) || Number(retryAfterMs) < 0)
    ) {
      return null;
    }
    if (
      code.data === "cancelled" &&
      (retryable || retryAfterMs !== undefined)
    ) {
      return null;
    }
    return Object.freeze({
      protocolVersion: 1 as const,
      code: code.data,
      retryable,
      ...(retryAfterMs === undefined
        ? {}
        : { retryAfterMs: Number(retryAfterMs) }),
    });
  } catch {
    return null;
  }
}

export const ConnectorCursorSchema = z
  .object({
    connectorId: NonEmptyIdSchema,
    position: ConnectorJsonValueSchema,
    sequence: z.number().int().nonnegative(),
  })
  .strict();
export type ConnectorCursor = z.infer<typeof ConnectorCursorSchema>;

export const ConnectorCheckpointSchema = z
  .object({
    connectorId: NonEmptyIdSchema,
    cursor: ConnectorCursorSchema,
    pageId: NonEmptyIdSchema,
    eventCount: z.number().int().nonnegative(),
    observedAt: TimestampSchema,
  })
  .strict();
export type ConnectorCheckpoint = z.infer<typeof ConnectorCheckpointSchema>;

export const SourceDocSchema = z
  .object({
    external_id: NonEmptyIdSchema,
    source: NonEmptyIdSchema,
    timestamp: TimestampSchema,
    author: z.string().optional(),
    recipients: z.array(z.string()).optional(),
    subject: z.string().optional(),
    body: z.string(),
    metadata: z.record(ConnectorJsonValueSchema),
  })
  .strict();
export type SourceDoc = z.infer<typeof SourceDocSchema>;

export const SourceEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("upsert"),
      document: SourceDocSchema,
      revision: NonEmptyIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("delete"),
      external_id: NonEmptyIdSchema,
      revision: NonEmptyIdSchema,
    })
    .strict(),
]);
export type SourceEvent = z.infer<typeof SourceEventSchema>;

export const SourcePageSchema = z
  .object({
    events: z.array(SourceEventSchema),
    checkpoint: ConnectorCheckpointSchema,
  })
  .strict()
  .superRefine((page, context) => {
    if (page.checkpoint.eventCount !== page.events.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["checkpoint", "eventCount"],
        message: "checkpoint eventCount must equal the number of page events",
      });
    }
    if (page.checkpoint.connectorId !== page.checkpoint.cursor.connectorId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["checkpoint", "connectorId"],
        message: "checkpoint and cursor connector IDs must match",
      });
    }
  });
export type SourcePage = z.infer<typeof SourcePageSchema>;

export const ConnectorCapabilitySchema = z.enum([
  "initial-sync",
  "incremental-sync",
  "deletes",
  "auth-refresh",
]);
export type ConnectorCapability = z.infer<typeof ConnectorCapabilitySchema>;

export const ConnectorAuthTypeSchema = z.enum(["oauth2", "password", "none"]);
export type ConnectorAuthType = z.infer<typeof ConnectorAuthTypeSchema>;

export const ConnectorManifestSchema = z
  .object({
    manifestVersion: z.literal(1),
    connectorType: NonEmptyIdSchema,
    sdkCompatibility: z
      .object({
        minimum: SemanticVersionSchema,
        maximumExclusive: SemanticVersionSchema,
      })
      .strict(),
    displayName: z.string().trim().min(1).max(120),
    capabilities: z.array(ConnectorCapabilitySchema).min(1).max(32),
    authType: ConnectorAuthTypeSchema,
    sourceKinds: z.array(NonEmptyIdSchema).min(1).max(32),
    configuration: z
      .object({
        schemaVersion: z.literal(1),
        jsonSchema: z.record(ConnectorJsonValueSchema),
      })
      .strict(),
  })
  .strict();
export type ConnectorManifest = z.infer<typeof ConnectorManifestSchema>;

export interface ConnectorCancellationSignal {
  readonly cancelled: boolean;
  /** Resolves once cancellation is requested. It must never reject. */
  wait(): Promise<void>;
}

export interface ConnectorAuthenticationContext {
  readonly cancellation: ConnectorCancellationSignal;
}

export interface ConnectorPollContext {
  readonly cancellation: ConnectorCancellationSignal;
}

export interface ConnectorClock {
  now(): Date;
  sleep(milliseconds: number): Promise<void>;
}

export interface ConnectorIncrementalHasher {
  update(chunk: Uint8Array): void;
  digest(): Promise<string>;
}

export interface ConnectorHasher {
  create(algorithm: "sha-256"): ConnectorIncrementalHasher;
  digestJson(value: ConnectorJsonValue, algorithm: "sha-256"): Promise<string>;
}

export interface ConnectorScopedSecretStore {
  /**
   * Before writing secret material, the store must durably register `ref` as
   * owned so a crash between this write and a higher-level metadata commit
   * remains discoverable through `ownedRefs`. The store must copy `value`
   * before this promise resolves and must not retain the caller's buffer
   * reference. The caller retains ownership and should zero the buffer as soon
   * as the operation completes.
   */
  put(ref: SecretRef, value: Uint8Array): Promise<void>;
  /**
   * Returns a fresh caller-owned buffer. The caller must zero it in a finally
   * block and must not retain it beyond the immediate credential operation.
   */
  get(ref: SecretRef): Promise<Uint8Array>;
  /**
   * Deletes secret material before releasing its durable ownership record.
   * A failed delete must leave ownership discoverable for a later retry.
   */
  delete(ref: SecretRef): Promise<void>;
  /** Returns every durably owned reference, including interrupted writes. */
  ownedRefs(): Promise<readonly SecretRef[]>;
}

export interface ConnectorCredentialAccess {
  /**
   * Provides a borrowed buffer only for the duration of `operation`. The host
   * zeros it after the callback settles. Connector code must not retain the
   * buffer or a view over it; copy only when a provider API requires ownership,
   * and zero that copy in a finally block.
   */
  withSecret<T>(
    name: string,
    operation: (value: Uint8Array) => Promise<T>,
  ): Promise<T>;
}

export interface ConnectorAuthorContext {
  readonly clock: ConnectorClock;
  readonly hasher: ConnectorHasher;
  readonly credentials: ConnectorCredentialAccess;
}

/**
 * A connector instance has a stable package/type identity and a distinct
 * installation-scoped instance identity. Checkpoints always use instanceId.
 */
export interface SourceConnector {
  readonly connectorType: string;
  readonly instanceId: string;
  readonly manifest: ConnectorManifest;
  authenticate(context: ConnectorAuthenticationContext): Promise<AuthState>;
  poll(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage>;
}

export interface ConnectorCreateInput<
  Settings extends ConnectorJsonObject = ConnectorJsonObject,
> {
  readonly instanceId: string;
  readonly settings: Settings;
  readonly context: ConnectorAuthorContext;
}

export interface ConnectorDefinition<
  Settings extends ConnectorJsonObject = ConnectorJsonObject,
> {
  readonly manifest: ConnectorManifest;
  parseSettings(settings: ConnectorJsonObject): Settings;
  create(input: ConnectorCreateInput<Settings>): SourceConnector;
}
