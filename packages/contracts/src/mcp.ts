import { z } from "zod";

import { CortexErrorSchema } from "./errors.js";
import { AssertFactRequestSchema, FactValueSchema } from "./facts.js";
import {
  JsonValueSchema,
  NonEmptyIdSchema,
  ProtocolVersionSchema,
  TimestampSchema,
} from "./primitives.js";
import { SearchFiltersSchema } from "./search.js";

/** Frozen v1 tool names. Space and identity are ambient and never tool input. */
export const McpToolNameSchema = z.enum([
  "memory.get",
  "memory.search",
  "memory.remember",
  "memory.update",
  "memory.assert_fact",
  "memory.retract",
  "memory.provenance",
  "memory.pending",
  "memory.promote",
  "memory.health",
  "search.search",
  "search.open",
  "search.similar",
  "search.index_status",
]);
export type McpToolName = z.infer<typeof McpToolNameSchema>;

export const McpGetArgumentsSchema = z
  .object({ factId: NonEmptyIdSchema })
  .strict();
export const McpSearchArgumentsSchema = z
  .object({
    query: z.string().trim().min(1),
    limit: z.number().int().positive().max(100).default(20),
    filters: SearchFiltersSchema.optional(),
    includeProvenance: z.boolean().default(true),
  })
  .strict();
export const McpRememberArgumentsSchema = z
  .object({
    entityId: NonEmptyIdSchema,
    path: z.string().min(1),
    attribute: z.string().min(1),
    content: z.string().min(1),
    confidence: z.number().min(0).max(1).optional(),
    validAt: TimestampSchema.optional(),
  })
  .strict();
export const McpUpdateArgumentsSchema = z
  .object({
    factId: NonEmptyIdSchema,
    value: FactValueSchema,
    confidence: z.number().min(0).max(1).optional(),
    validAt: TimestampSchema.optional(),
  })
  .strict();
export const McpAssertFactArgumentsSchema = AssertFactRequestSchema;
export const McpRetractArgumentsSchema = z
  .object({ factId: NonEmptyIdSchema, reason: z.string().trim().min(1) })
  .strict();
export const McpProvenanceArgumentsSchema = z
  .object({ factId: NonEmptyIdSchema })
  .strict();
export const McpPendingArgumentsSchema = z
  .object({
    cursor: z.string().min(1).optional(),
    limit: z.number().int().positive().max(100).default(20),
  })
  .strict();
export const McpPromoteArgumentsSchema = z
  .object({ factId: NonEmptyIdSchema })
  .strict();
export const McpHealthArgumentsSchema = z.object({}).strict();
export const McpOpenArgumentsSchema = z
  .object({ documentId: NonEmptyIdSchema })
  .strict();
export const McpSimilarArgumentsSchema = z
  .object({
    query: z.string().trim().min(1),
    limit: z.number().int().positive().max(100).default(20),
    filters: SearchFiltersSchema.optional(),
    includeProvenance: z.boolean().default(true),
  })
  .strict();
export const McpIndexStatusArgumentsSchema = z.object({}).strict();

/** Internal dispatch envelope. The MCP protocol version is negotiated separately. */
export const McpToolRequestSchema = z.discriminatedUnion("tool", [
  z
    .object({ tool: z.literal("memory.get"), arguments: McpGetArgumentsSchema })
    .strict(),
  z
    .object({
      tool: z.literal("memory.search"),
      arguments: McpSearchArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("memory.remember"),
      arguments: McpRememberArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("memory.update"),
      arguments: McpUpdateArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("memory.assert_fact"),
      arguments: McpAssertFactArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("memory.retract"),
      arguments: McpRetractArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("memory.provenance"),
      arguments: McpProvenanceArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("memory.pending"),
      arguments: McpPendingArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("memory.promote"),
      arguments: McpPromoteArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("memory.health"),
      arguments: McpHealthArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("search.search"),
      arguments: McpSearchArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("search.open"),
      arguments: McpOpenArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("search.similar"),
      arguments: McpSimilarArgumentsSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("search.index_status"),
      arguments: McpIndexStatusArgumentsSchema,
    })
    .strict(),
]);
export type McpToolRequest = z.infer<typeof McpToolRequestSchema>;

/** Every tool returns this envelope as both structuredContent and JSON text. */
export const McpToolOutcomeSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    tool: McpToolNameSchema,
    ok: z.boolean(),
    data: JsonValueSchema.optional(),
    error: CortexErrorSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const invalidSuccess =
      value.ok && (value.data === undefined || value.error !== undefined);
    const invalidFailure =
      !value.ok && (value.error === undefined || value.data !== undefined);
    if (invalidSuccess || invalidFailure) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "successful outcomes have data; failed outcomes have error",
      });
    }
  });
export type McpToolOutcome = z.infer<typeof McpToolOutcomeSchema>;
