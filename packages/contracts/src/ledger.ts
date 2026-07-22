import { z } from "zod";
import { ConnectorCheckpointSchema } from "./connectors.js";
import { CortexErrorSchema } from "./errors.js";
import {
  AssertFactRequestSchema,
  FactRecordSchema,
  ProvenanceSchema,
} from "./facts.js";
import {
  HashSchema,
  JsonValueSchema,
  NonEmptyIdSchema,
  ProtocolVersionSchema,
  TimestampSchema,
} from "./primitives.js";
import type { JsonValue } from "./primitives.js";

/**
 * Durable source ingestion accepts only content that has already passed the
 * full-source scrub gate. Raw connector documents intentionally have no place
 * in these schemas.
 */
export const SanitizedChunkDescriptorSchema = z
  .object({
    chunkId: NonEmptyIdSchema,
    ordinal: z.number().int().nonnegative(),
    contentHash: HashSchema,
    storedText: z.string(),
    embeddingText: z.string(),
    location: JsonValueSchema,
    metadata: z.record(JsonValueSchema),
  })
  .strict();
export type SanitizedChunkDescriptor = z.infer<
  typeof SanitizedChunkDescriptorSchema
>;

export const SanitizedSourceManifestDescriptorSchema = z
  .object({
    externalId: NonEmptyIdSchema,
    source: NonEmptyIdSchema,
    revision: NonEmptyIdSchema,
    sourceTimestamp: TimestampSchema,
    observedAt: TimestampSchema,
    contentHash: HashSchema,
    generation: z.number().int().positive(),
    metadata: z.record(JsonValueSchema),
    chunkIds: z.array(NonEmptyIdSchema),
  })
  .strict();
export type SanitizedSourceManifestDescriptor = z.infer<
  typeof SanitizedSourceManifestDescriptorSchema
>;

export const SanitizedSourceUpsertDescriptorSchema = z
  .object({
    type: z.literal("upsert"),
    manifest: SanitizedSourceManifestDescriptorSchema,
    chunks: z.array(SanitizedChunkDescriptorSchema),
  })
  .strict()
  .superRefine(({ manifest, chunks }, context) => {
    const actualChunkIds = chunks.map((chunk) => chunk.chunkId);
    if (
      manifest.chunkIds.length !== actualChunkIds.length ||
      manifest.chunkIds.some(
        (chunkId, index) => chunkId !== actualChunkIds[index],
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["manifest", "chunkIds"],
        message: "manifest chunkIds must exactly match ordered chunks",
      });
    }
  });
export type SanitizedSourceUpsertDescriptor = z.infer<
  typeof SanitizedSourceUpsertDescriptorSchema
>;

export const SanitizedSourceDeleteDescriptorSchema = z
  .object({
    type: z.literal("delete"),
    externalId: NonEmptyIdSchema,
    revision: NonEmptyIdSchema,
    observedAt: TimestampSchema,
    generation: z.number().int().positive(),
  })
  .strict();
export type SanitizedSourceDeleteDescriptor = z.infer<
  typeof SanitizedSourceDeleteDescriptorSchema
>;

export const SourceQuarantineReasonCodeSchema = z.enum([
  "secret-detected",
  "policy-denied",
  "malformed-source",
  "oversized-source",
  "unsupported-content",
]);
export type SourceQuarantineReasonCode = z.infer<
  typeof SourceQuarantineReasonCodeSchema
>;

export const SourceQuarantineCategoryCodeSchema = z.enum([
  "body",
  "context",
  "error-summary",
  "filename",
  "label",
  "metadata",
  "source-id",
  "structural",
]);
export type SourceQuarantineCategoryCode = z.infer<
  typeof SourceQuarantineCategoryCodeSchema
>;

export const SanitizedSourceQuarantineDescriptorSchema = z
  .object({
    type: z.literal("quarantined"),
    externalId: NonEmptyIdSchema,
    revision: NonEmptyIdSchema,
    observedAt: TimestampSchema,
    generation: z.number().int().positive(),
    reasonCode: SourceQuarantineReasonCodeSchema,
    categoryCodes: z.array(SourceQuarantineCategoryCodeSchema).min(1),
  })
  .strict();
export type SanitizedSourceQuarantineDescriptor = z.infer<
  typeof SanitizedSourceQuarantineDescriptorSchema
>;

export const SanitizedSourceChangeDescriptorSchema = z.union([
  SanitizedSourceUpsertDescriptorSchema,
  SanitizedSourceDeleteDescriptorSchema,
  SanitizedSourceQuarantineDescriptorSchema,
]);
export type SanitizedSourceChangeDescriptor = z.infer<
  typeof SanitizedSourceChangeDescriptorSchema
>;

export const SanitizedSourcePageCommitSchema = z
  .object({
    formatVersion: z.literal(1),
    changes: z.array(SanitizedSourceChangeDescriptorSchema),
    candidateCheckpoint: ConnectorCheckpointSchema,
  })
  .strict()
  .superRefine(({ changes, candidateCheckpoint }, context) => {
    if (candidateCheckpoint.eventCount !== changes.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["candidateCheckpoint", "eventCount"],
        message: "candidate checkpoint eventCount must equal source changes",
      });
    }
    if (
      candidateCheckpoint.connectorId !== candidateCheckpoint.cursor.connectorId
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["candidateCheckpoint", "connectorId"],
        message: "candidate checkpoint and cursor connector IDs must match",
      });
    }
  });
export type SanitizedSourcePageCommit = z.infer<
  typeof SanitizedSourcePageCommitSchema
>;

export const LedgerCommandSchema = z
  .discriminatedUnion("type", [
    z
      .object({
        type: z.literal("assert-fact"),
        fact: AssertFactRequestSchema,
        provenance: ProvenanceSchema,
        /** Computed by the trusted host from the complete observation. */
        dedupeFingerprint: HashSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal("supersede-fact"),
        currentFactId: NonEmptyIdSchema,
        fact: AssertFactRequestSchema,
        provenance: ProvenanceSchema,
        /** Computed by the trusted host from the complete observation. */
        dedupeFingerprint: HashSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal("retract-fact"),
        currentFactId: NonEmptyIdSchema,
        reason: z.string().min(1),
        provenance: ProvenanceSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal("ingest-source-page"),
        connectorInstanceId: NonEmptyIdSchema,
        commit: SanitizedSourcePageCommitSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal("purge-source"),
        connectorInstanceId: NonEmptyIdSchema,
        externalId: NonEmptyIdSchema,
        reason: z.string().min(1),
      })
      .strict(),
  ])
  .superRefine((command, context) => {
    if (
      command.type === "ingest-source-page" &&
      command.connectorInstanceId !==
        command.commit.candidateCheckpoint.connectorId
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["commit", "candidateCheckpoint", "connectorId"],
        message: "candidate checkpoint must belong to the connector instance",
      });
    }
  });
export type LedgerCommand = z.infer<typeof LedgerCommandSchema>;

/** The serializable command unit. Space and principal are ambient and excluded. */
export const LedgerCommandEnvelopeSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    commandId: NonEmptyIdSchema,
    idempotencyKey: NonEmptyIdSchema,
    expectedRevision: z.string().min(1).optional(),
    issuedAt: TimestampSchema,
    command: LedgerCommandSchema,
  })
  .strict()
  .readonly();
export type LedgerCommandEnvelope = z.infer<typeof LedgerCommandEnvelopeSchema>;

const AppliedCommandResultSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    status: z.literal("applied"),
    commandId: NonEmptyIdSchema,
    revision: NonEmptyIdSchema,
    chainSequence: z.number().int().positive(),
    chainHash: HashSchema,
    generatedResourceIds: z.array(NonEmptyIdSchema),
  })
  .strict();

const IdempotentReplayResultSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    status: z.literal("idempotent-replay"),
    commandId: NonEmptyIdSchema,
    revision: NonEmptyIdSchema,
  })
  .strict();

const DuplicateCommandResultSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    status: z.literal("duplicate"),
    commandId: NonEmptyIdSchema,
    revision: NonEmptyIdSchema,
    existingResourceId: NonEmptyIdSchema,
    dedupeFingerprint: HashSchema,
  })
  .strict();

const StaleCommandResultSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    status: z.literal("stale-precondition"),
    commandId: NonEmptyIdSchema,
    currentRevision: NonEmptyIdSchema,
  })
  .strict();

const RejectedCommandResultSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    status: z.literal("rejected"),
    commandId: NonEmptyIdSchema,
    error: CortexErrorSchema,
  })
  .strict();

export const LedgerCommandResultSchema = z.discriminatedUnion("status", [
  AppliedCommandResultSchema,
  IdempotentReplayResultSchema,
  DuplicateCommandResultSchema,
  StaleCommandResultSchema,
  RejectedCommandResultSchema,
]);
export type LedgerCommandResult = z.infer<typeof LedgerCommandResultSchema>;

export const LedgerReadSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("get-fact"), factId: NonEmptyIdSchema }).strict(),
  z
    .object({
      type: z.literal("get-current-fact"),
      entityId: NonEmptyIdSchema,
      path: z.string().min(1),
      attribute: z.string().min(1),
    })
    .strict(),
  z.object({ type: z.literal("get-chain-head") }).strict(),
  z
    .object({
      type: z.literal("get-command-result"),
      idempotencyKey: NonEmptyIdSchema,
    })
    .strict(),
]);
export type LedgerRead = z.infer<typeof LedgerReadSchema>;

export const LedgerReadResultSchema = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("fact"), fact: FactRecordSchema.nullable() })
    .strict(),
  z
    .object({
      type: z.literal("chain-head"),
      revision: NonEmptyIdSchema.nullable(),
      sequence: z.number().int().nonnegative(),
      hash: HashSchema.nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal("command-result"),
      result: LedgerCommandResultSchema.nullable(),
    })
    .strict(),
]);
export type LedgerReadResult = z.infer<typeof LedgerReadResultSchema>;

export const LedgerTransactionSchema = z
  .object({
    type: z.literal("apply-command"),
    envelope: LedgerCommandEnvelopeSchema,
  })
  .strict();
export type LedgerTransaction = z.infer<typeof LedgerTransactionSchema>;

export const LedgerRowKindSchema = z.enum([
  "fact",
  "audit",
  "source-manifest",
  "desired-work",
]);
export type LedgerRowKind = z.infer<typeof LedgerRowKindSchema>;

export const LedgerScanSchema = z
  .object({
    afterSequence: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().max(10_000),
    kinds: z.array(LedgerRowKindSchema).optional(),
  })
  .strict();
export type LedgerScan = z.infer<typeof LedgerScanSchema>;

export const LedgerRowSchema = z
  .object({
    sequence: z.number().int().positive(),
    kind: LedgerRowKindSchema,
    payload: JsonValueSchema,
    previousChainHash: HashSchema.nullable(),
    payloadHash: HashSchema,
    chainHash: HashSchema,
  })
  .strict()
  .superRefine((row, context) => {
    if (row.kind !== "fact") return;
    const fact = FactRecordSchema.safeParse(row.payload);
    if (!fact.success) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["payload"],
        message: "fact ledger payload must be a FactRecord",
      });
      return;
    }
    if (
      fact.data.chainSequence !== row.sequence ||
      fact.data.chainHash !== row.chainHash
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["payload"],
        message: "fact payload chain fields must match its ledger row",
      });
    }
  });
export type LedgerRow = z.infer<typeof LedgerRowSchema>;

export const LedgerChainMaterialSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    previousChainHash: HashSchema.nullable(),
    sequence: z.number().int().positive(),
    kind: LedgerRowKindSchema,
    payloadHash: HashSchema,
  })
  .strict();
export type LedgerChainMaterial = z.infer<typeof LedgerChainMaterialSchema>;

/**
 * Returns the exact JSON material hashed into `LedgerRow.payloadHash`.
 * Fact payloads embed their resulting chain hash for retrieval, so that one
 * circular field is omitted. Every other payload is hashed in full.
 */
export function ledgerPayloadHashMaterial(
  kind: LedgerRowKind,
  payload: JsonValue,
): JsonValue {
  if (
    kind !== "fact" ||
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return payload;
  }
  const material: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key !== "chainHash") material[key] = value;
  }
  return material;
}

export function ledgerChainHashMaterial(input: {
  readonly previousChainHash: string | null;
  readonly sequence: number;
  readonly kind: LedgerRowKind;
  readonly payloadHash: string;
}): LedgerChainMaterial {
  return LedgerChainMaterialSchema.parse({
    protocolVersion: 1,
    previousChainHash: input.previousChainHash,
    sequence: input.sequence,
    kind: input.kind,
    payloadHash: input.payloadHash,
  });
}

export const MigrationPlanSchema = z
  .object({
    fromVersion: z.number().int().nonnegative(),
    toVersion: z.number().int().positive(),
    steps: z.array(
      z.object({ id: NonEmptyIdSchema, checksum: HashSchema }).strict(),
    ),
  })
  .strict()
  .superRefine((plan, context) => {
    if (plan.toVersion <= plan.fromVersion) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Migration target must advance the schema version",
        path: ["toVersion"],
      });
    }
    if (plan.steps.length !== plan.toVersion - plan.fromVersion) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Migration plan must advance exactly one version per step",
        path: ["steps"],
      });
    }
    if (new Set(plan.steps.map(({ id }) => id)).size !== plan.steps.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Migration step IDs must be unique",
        path: ["steps"],
      });
    }
  });
export type MigrationPlan = z.infer<typeof MigrationPlanSchema>;

export const MigrationResultSchema = z
  .object({
    fromVersion: z.number().int().nonnegative(),
    toVersion: z.number().int().positive(),
    appliedStepIds: z.array(NonEmptyIdSchema),
  })
  .strict();
export type MigrationResult = z.infer<typeof MigrationResultSchema>;
