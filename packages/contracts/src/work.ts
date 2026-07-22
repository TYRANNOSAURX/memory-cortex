import { z } from "zod";
import {
  JsonValueSchema,
  NonEmptyIdSchema,
  TimestampSchema,
} from "./primitives.js";

export const ClaimRequestSchema = z
  .object({
    workerId: NonEmptyIdSchema,
    kinds: z.array(NonEmptyIdSchema),
    limit: z.number().int().positive().max(100),
    leaseDurationMs: z.number().int().positive(),
  })
  .strict();
export type ClaimRequest = z.infer<typeof ClaimRequestSchema>;

/**
 * One generation of a desired external effect. `workId` is the canonical hash
 * of operation, ambient space, collection, resource, and generation. Queue
 * implementations use the remaining fields as the monotonic target identity.
 */
export const DesiredWorkScheduleSchema = z
  .object({
    workId: NonEmptyIdSchema,
    operation: NonEmptyIdSchema,
    collection: NonEmptyIdSchema,
    resourceKey: NonEmptyIdSchema,
    generation: z.number().int().nonnegative(),
    payload: JsonValueSchema,
    availableAt: TimestampSchema.optional(),
    maxAttempts: z.number().int().positive().max(1_000).default(8),
  })
  .strict();
export type DesiredWorkSchedule = z.infer<typeof DesiredWorkScheduleSchema>;

export const ScheduleResultSchema = z
  .object({
    disposition: z.enum(["scheduled", "unchanged", "superseded", "stale"]),
    workId: NonEmptyIdSchema,
    generation: z.number().int().nonnegative(),
    currentGeneration: z.number().int().nonnegative(),
  })
  .strict();
export type ScheduleResult = z.infer<typeof ScheduleResultSchema>;

export const WorkLeaseSchema = z
  .object({
    workId: NonEmptyIdSchema,
    leaseId: NonEmptyIdSchema,
    kind: NonEmptyIdSchema,
    resourceKey: NonEmptyIdSchema,
    generation: z.number().int().nonnegative(),
    attempt: z.number().int().positive(),
    leasedAt: TimestampSchema,
    expiresAt: TimestampSchema,
    payload: JsonValueSchema,
  })
  .strict();
export type WorkLease = z.infer<typeof WorkLeaseSchema>;

export const WorkRenewalResultSchema = z.discriminatedUnion("disposition", [
  z
    .object({ disposition: z.literal("renewed"), lease: WorkLeaseSchema })
    .strict(),
  z.object({ disposition: z.literal("stale") }).strict(),
  z.object({ disposition: z.literal("lease-lost") }).strict(),
]);
export type WorkRenewalResult = z.infer<typeof WorkRenewalResultSchema>;

export const WorkResultSchema = z
  .object({
    completedAt: TimestampSchema,
    output: JsonValueSchema.optional(),
  })
  .strict();
export type WorkResult = z.infer<typeof WorkResultSchema>;

export const WorkAcknowledgeResultSchema = z
  .object({
    disposition: z.enum(["acknowledged", "stale", "lease-lost"]),
  })
  .strict();
export type WorkAcknowledgeResult = z.infer<typeof WorkAcknowledgeResultSchema>;

export const WorkFailureSchema = z
  .object({
    failedAt: TimestampSchema,
    code: NonEmptyIdSchema,
    message: z.string().min(1),
    retryable: z.boolean(),
    retryAfterMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export type WorkFailure = z.infer<typeof WorkFailureSchema>;

export const WorkFailureResultSchema = z
  .object({
    disposition: z.enum([
      "retry-scheduled",
      "dead-lettered",
      "stale",
      "lease-lost",
    ]),
  })
  .strict();
export type WorkFailureResult = z.infer<typeof WorkFailureResultSchema>;

export const ScheduledTaskSchema = z
  .object({
    id: NonEmptyIdSchema,
    schedule: z.discriminatedUnion("kind", [
      z
        .object({ kind: z.literal("cron"), expression: z.string().min(1) })
        .strict(),
      z
        .object({
          kind: z.literal("interval"),
          intervalMs: z.number().int().positive(),
        })
        .strict(),
    ]),
    workKind: NonEmptyIdSchema,
    enabled: z.boolean(),
    payload: JsonValueSchema,
  })
  .strict();
export type ScheduledTask = z.infer<typeof ScheduledTaskSchema>;
