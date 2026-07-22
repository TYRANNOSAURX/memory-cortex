import { z } from "zod";
import { JsonValueSchema, ProtocolVersionSchema } from "./primitives.js";

export const CortexErrorCodeSchema = z.enum([
  "invalid_request",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "stale_precondition",
  "rate_limited",
  "temporarily_unavailable",
  "quarantined",
  "internal",
]);
export type CortexErrorCode = z.infer<typeof CortexErrorCodeSchema>;

export const CortexErrorSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    code: CortexErrorCodeSchema,
    message: z.string().min(1),
    retryable: z.boolean(),
    retryAfterMs: z.number().int().nonnegative().optional(),
    details: z.record(JsonValueSchema).optional(),
  })
  .strict();
export type CortexError = z.infer<typeof CortexErrorSchema>;

export class ContractError extends Error {
  readonly error: CortexError;

  constructor(error: CortexError) {
    super(error.message);
    this.name = "ContractError";
    this.error = Object.freeze(error);
  }
}
