import { z } from "zod";
import {
  HashSchema,
  JsonValueSchema,
  NonEmptyIdSchema,
  TimestampSchema,
} from "./primitives.js";

export const MutationReceiptSchema = z
  .object({
    accepted: z.number().int().nonnegative(),
    generation: z.number().int().nonnegative(),
    visibility: z.enum(["immediate", "eventual"]),
  })
  .strict();
export type MutationReceipt = z.infer<typeof MutationReceiptSchema>;

export const VectorRecordSchema = z
  .object({
    id: NonEmptyIdSchema,
    values: z.array(z.number().finite()),
    model: NonEmptyIdSchema,
    generation: z.number().int().nonnegative(),
    metadata: z.record(JsonValueSchema),
  })
  .strict();
export type VectorRecord = z.infer<typeof VectorRecordSchema>;

export const VectorQuerySchema = z
  .object({
    values: z.array(z.number().finite()),
    model: NonEmptyIdSchema,
    generation: z.number().int().nonnegative(),
    limit: z.number().int().positive().max(100),
    metadata: z.record(JsonValueSchema).optional(),
  })
  .strict();
export type VectorQuery = z.infer<typeof VectorQuerySchema>;

export const VectorHitSchema = z
  .object({
    id: NonEmptyIdSchema,
    metric: z.literal("cosine"),
    distance: z.number().finite().nonnegative(),
    similarity: z.number().min(-1).max(1),
    model: NonEmptyIdSchema,
    generation: z.number().int().nonnegative(),
    metadata: z.record(JsonValueSchema),
  })
  .strict();
export type VectorHit = z.infer<typeof VectorHitSchema>;

export const VectorIndexStateSchema = z
  .object({
    model: NonEmptyIdSchema,
    dimensions: z.number().int().positive(),
    metric: z.literal("cosine"),
    generation: z.number().int().nonnegative(),
    visibility: z.enum(["immediate", "eventual"]),
  })
  .strict();
export type VectorIndexState = z.infer<typeof VectorIndexStateSchema>;

export const LexicalDocumentSchema = z
  .object({
    id: NonEmptyIdSchema,
    title: z.string().optional(),
    body: z.string(),
    metadata: z.record(JsonValueSchema),
    generation: z.number().int().nonnegative(),
  })
  .strict();
export type LexicalDocument = z.infer<typeof LexicalDocumentSchema>;

export const LexicalMutationSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("upsert"),
      documents: z.array(LexicalDocumentSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal("delete"),
      ids: z.array(NonEmptyIdSchema),
      generation: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type LexicalMutation = z.infer<typeof LexicalMutationSchema>;

export const LexicalQuerySchema = z
  .object({
    query: z.string().trim().min(1),
    limit: z.number().int().positive().max(100),
    metadata: z.record(JsonValueSchema).optional(),
  })
  .strict();
export type LexicalQuery = z.infer<typeof LexicalQuerySchema>;

export const LexicalHitSchema = z
  .object({
    id: NonEmptyIdSchema,
    rank: z.number().int().positive(),
    score: z.number().finite(),
    matchedTerms: z.array(z.string()),
    metadata: z.record(JsonValueSchema),
  })
  .strict();
export type LexicalHit = z.infer<typeof LexicalHitSchema>;

export const WriteOptionsSchema = z
  .object({
    contentType: z.string().min(1),
    contentEncoding: z.string().min(1).optional(),
    expectedAbsent: z.boolean().default(true),
    metadata: z.record(z.string()),
  })
  .strict();
export type WriteOptions = z.infer<typeof WriteOptionsSchema>;

export const CommitMetadataSchema = z
  .object({
    checksum: HashSchema,
    uncompressedBytes: z.number().int().nonnegative(),
    recordCount: z.number().int().nonnegative(),
    metadata: z.record(z.string()).optional(),
  })
  .strict();
export type CommitMetadata = z.infer<typeof CommitMetadataSchema>;

export const ObjectMetadataSchema = z
  .object({
    key: NonEmptyIdSchema,
    size: z.number().int().nonnegative(),
    checksum: HashSchema,
    contentType: z.string().min(1),
    contentEncoding: z.string().min(1).optional(),
    createdAt: TimestampSchema,
    metadata: z.record(z.string()),
  })
  .strict();
export type ObjectMetadata = z.infer<typeof ObjectMetadataSchema>;

export const BackupManifestSchema = z
  .object({
    formatVersion: z.literal(1),
    backupId: NonEmptyIdSchema,
    createdAt: TimestampSchema,
    ledgerObjectKey: NonEmptyIdSchema,
    ledgerChecksum: HashSchema,
    ledgerRecords: z.number().int().nonnegative(),
    compression: z.enum(["gzip", "none"]),
    chainHead: HashSchema.nullable(),
  })
  .strict();
export type BackupManifest = z.infer<typeof BackupManifestSchema>;
