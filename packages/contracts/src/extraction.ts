import { z } from "zod";
import { AssertFactRequestSchema, ProvenanceSchema } from "./facts.js";
import { NonEmptyIdSchema, TimestampSchema } from "./primitives.js";

export const ExtractionInputSchema = z
  .object({
    sourceId: NonEmptyIdSchema,
    sourceKind: z.enum(["session", "document"]),
    text: z.string(),
    observedAt: TimestampSchema,
    maxFacts: z.number().int().positive().max(100),
  })
  .strict();
export type ExtractionInput = z.infer<typeof ExtractionInputSchema>;

export const ExtractedFactSchema = z
  .object({
    fact: AssertFactRequestSchema,
    confidence: z.number().min(0).max(1),
    evidence: z.string().min(1),
    provenance: ProvenanceSchema,
  })
  .strict();
export type ExtractedFact = z.infer<typeof ExtractedFactSchema>;

export const ExtractionResultSchema = z
  .object({
    model: NonEmptyIdSchema,
    facts: z.array(ExtractedFactSchema),
    warnings: z.array(z.string()),
  })
  .strict();
export type ExtractionResult = z.infer<typeof ExtractionResultSchema>;
