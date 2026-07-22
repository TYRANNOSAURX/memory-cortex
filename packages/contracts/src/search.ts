import { z } from "zod";
import { ProvenanceSchema } from "./facts.js";
import {
  JsonValueSchema,
  NonEmptyIdSchema,
  ProtocolVersionSchema,
} from "./primitives.js";

export const SearchFiltersSchema = z
  .object({
    entityIds: z.array(NonEmptyIdSchema).optional(),
    sourceKinds: z.array(NonEmptyIdSchema).optional(),
    authorities: z
      .array(z.enum(["interactive", "session-miner", "connector", "admin"]))
      .optional(),
    metadata: z.record(JsonValueSchema).optional(),
  })
  .strict();
export type SearchFilters = z.infer<typeof SearchFiltersSchema>;

/** Client payload: the authenticated transport supplies identity and space. */
export const SearchRequestSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    query: z.string().trim().min(1),
    limit: z.number().int().positive().max(100).default(20),
    filters: SearchFiltersSchema.optional(),
    includeProvenance: z.boolean().default(true),
  })
  .strict();
export type SearchRequest = z.infer<typeof SearchRequestSchema>;

export const SearchDocumentSchema = z
  .object({
    documentId: NonEmptyIdSchema,
    entityId: z.string().min(1).optional(),
    title: z.string().optional(),
    excerpt: z.string(),
    sourceKind: NonEmptyIdSchema,
    metadata: z.record(JsonValueSchema),
    provenance: z.array(ProvenanceSchema),
  })
  .strict();
export type SearchDocument = z.infer<typeof SearchDocumentSchema>;

export const ExactHitSchema = z
  .object({
    kind: z.literal("exact"),
    document: SearchDocumentSchema,
    rank: z.number().int().positive(),
    lexicalScore: z.number().finite(),
    matchedTerms: z.array(z.string()),
  })
  .strict();
export type ExactHit = z.infer<typeof ExactHitSchema>;

export const SemanticHitSchema = z
  .object({
    kind: z.literal("semantic"),
    document: SearchDocumentSchema,
    rank: z.number().int().positive(),
    metric: z.literal("cosine"),
    distance: z.number().finite().nonnegative(),
    similarity: z.number().min(-1).max(1),
    model: NonEmptyIdSchema,
    generation: z.number().int().nonnegative(),
  })
  .strict();
export type SemanticHit = z.infer<typeof SemanticHitSchema>;

/** Exact and semantic results remain separate; there is deliberately no blended score. */
export const SearchResultSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    exact: z.array(ExactHitSchema),
    semantic: z.array(SemanticHitSchema),
    partial: z.boolean(),
    warnings: z.array(z.string()),
  })
  .strict();
export type SearchResult = z.infer<typeof SearchResultSchema>;

export const OpenRequestSchema = z
  .object({ documentId: NonEmptyIdSchema })
  .strict();
export type OpenRequest = z.infer<typeof OpenRequestSchema>;

export const SimilarRequestSchema = z
  .object({
    query: z.string().trim().min(1),
    limit: z.number().int().positive().max(100).default(20),
    filters: SearchFiltersSchema.optional(),
    includeProvenance: z.boolean().default(true),
  })
  .strict();
export type SimilarRequest = z.infer<typeof SimilarRequestSchema>;

export const SimilarResultSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    semantic: z.array(SemanticHitSchema),
    partial: z.boolean(),
    warnings: z.array(z.string()),
  })
  .strict();
export type SimilarResult = z.infer<typeof SimilarResultSchema>;
