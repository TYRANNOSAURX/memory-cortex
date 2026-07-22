import { z } from "zod";
import { AuthoritySchema } from "./identity.js";
import {
  HashSchema,
  JsonValueSchema,
  NonEmptyIdSchema,
  TimestampSchema,
} from "./primitives.js";

export const ProvenanceSchema = z
  .object({
    kind: z.enum(["interactive", "session", "connector", "promotion"]),
    sourceId: NonEmptyIdSchema,
    sourceRevision: z.string().min(1).optional(),
    connectorId: z.string().min(1).optional(),
    externalId: z.string().min(1).optional(),
    parentFactId: z.string().min(1).optional(),
    observedAt: TimestampSchema,
  })
  .strict();
export type Provenance = z.infer<typeof ProvenanceSchema>;

export const FactValueSchema = z
  .object({
    type: z.enum(["string", "number", "boolean", "json"]),
    value: JsonValueSchema,
  })
  .strict();
export type FactValue = z.infer<typeof FactValueSchema>;

export const FactRecordSchema = z
  .object({
    factId: NonEmptyIdSchema,
    factUuid: NonEmptyIdSchema,
    entityId: NonEmptyIdSchema,
    path: z.string().min(1),
    attribute: z.string().min(1),
    value: FactValueSchema.nullable(),
    valueHash: HashSchema,
    dedupeFingerprint: HashSchema.optional(),
    authority: AuthoritySchema,
    confidence: z.number().min(0).max(1),
    validAt: TimestampSchema.optional(),
    assertedAt: TimestampSchema,
    sourceAt: TimestampSchema.optional(),
    provenance: ProvenanceSchema,
    replacesFactId: z.string().min(1).optional(),
    tombstone: z.boolean(),
    chainSequence: z.number().int().positive(),
    chainHash: HashSchema,
  })
  .strict();
export type FactRecord = z.infer<typeof FactRecordSchema>;

/** Client-authored fact bodies intentionally have no identity, authority, or space fields. */
export const AssertFactRequestSchema = z
  .object({
    entityId: NonEmptyIdSchema,
    path: z.string().min(1),
    attribute: z.string().min(1),
    value: FactValueSchema,
    confidence: z.number().min(0).max(1).optional(),
    validAt: TimestampSchema.optional(),
  })
  .strict();
export type AssertFactRequest = z.infer<typeof AssertFactRequestSchema>;
