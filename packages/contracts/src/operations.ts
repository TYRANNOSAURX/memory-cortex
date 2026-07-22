import { z } from "zod";

import { FactRecordSchema } from "./facts.js";
import { NonEmptyIdSchema, ProtocolVersionSchema } from "./primitives.js";
import { VectorIndexStateSchema } from "./storage.js";

const SafeMachineCodeSchema = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/);

export const PendingFactsRequestSchema = z
  .object({
    cursor: z.string().min(1).optional(),
    limit: z.number().int().positive().max(100),
  })
  .strict();
export type PendingFactsRequest = z.infer<typeof PendingFactsRequestSchema>;

export const PendingFactsPageSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    facts: z.array(FactRecordSchema),
    nextCursor: z.string().min(1).optional(),
  })
  .strict();
export type PendingFactsPage = z.infer<typeof PendingFactsPageSchema>;

export const HealthComponentSchema = z
  .object({
    name: NonEmptyIdSchema,
    status: z.enum(["healthy", "degraded", "unavailable"]),
    code: SafeMachineCodeSchema,
  })
  .strict();
export type HealthComponent = z.infer<typeof HealthComponentSchema>;

export const HealthReportSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    status: z.enum(["healthy", "degraded", "unavailable"]),
    components: z.array(HealthComponentSchema),
  })
  .strict();
export type HealthReport = z.infer<typeof HealthReportSchema>;

export const SearchIndexStatusSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    status: z.enum(["ready", "degraded", "unavailable"]),
    lexical: z
      .object({
        status: z.enum(["ready", "degraded", "unavailable"]),
        code: SafeMachineCodeSchema,
      })
      .strict(),
    vector: VectorIndexStateSchema.nullable(),
    code: SafeMachineCodeSchema,
  })
  .strict();
export type SearchIndexStatus = z.infer<typeof SearchIndexStatusSchema>;
