import { TimestampSchema } from "@memory-cortex/contracts";
import { z } from "zod";

export const SafeIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const HashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

const OpaqueStringSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) =>
    [...value].every((character) => {
      const code = character.charCodeAt(0);
      return code > 31 && code !== 127;
    }),
  );
const OwnershipTagSchema = z
  .string()
  .regex(/^memory-cortex:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const DisplayNameSchema = OpaqueStringSchema.transform((value) =>
  value.trim(),
).pipe(z.string().min(1).max(128));

export const InstallRequestSchema = z
  .object({
    installId: SafeIdSchema,
    profile: z.enum([
      "bring-your-own",
      "cloud-native",
      "codex-hybrid",
      "exact-only",
    ]),
    spaceDisplayNames: z.array(DisplayNameSchema).min(1).max(32),
    connectors: z.array(z.enum(["gmail", "imap", "microsoft-graph"])).max(3),
    clients: z
      .array(z.enum(["claude-code", "codex", "generic-mcp"]))
      .min(1)
      .max(3),
  })
  .strict();

export const ProvisioningCredentialRefSchema = z
  .object({ provider: SafeIdSchema, handle: OpaqueStringSchema })
  .strict();

export const PrerequisiteReportSchema = z
  .object({
    checks: z
      .array(
        z
          .object({
            id: SafeIdSchema,
            status: z.enum(["manual-required", "ready", "unavailable"]),
            blocking: z.boolean(),
            reasonCode: SafeIdSchema,
          })
          .strict(),
      )
      .max(256),
  })
  .strict();

export const InstallPlanStepSchema = z
  .object({
    id: SafeIdSchema,
    resourceKey: SafeIdSchema,
    resourceKind: z.enum([
      "access-application",
      "access-credential",
      "client-configuration",
      "d1-database",
      "durable-object",
      "r2-bucket",
      "smoke-test",
      "vector-index",
      "worker",
    ]),
    action: z.enum(["adopt", "configure", "create", "update", "verify"]),
    desiredHash: HashSchema,
    dependsOn: z.array(SafeIdSchema).max(64),
    reversible: z.boolean(),
  })
  .strict();

export const InstallPlanSchema = z
  .object({
    format: z.literal("memory-cortex/install-plan"),
    version: z.literal(1),
    installId: SafeIdSchema,
    profile: InstallRequestSchema.shape.profile,
    ownershipTag: OwnershipTagSchema,
    steps: z.array(InstallPlanStepSchema).min(1).max(1024),
    planHash: HashSchema,
  })
  .strict();

const AppliedResourceBase = z
  .object({
    stepId: SafeIdSchema,
    resourceKey: SafeIdSchema,
    resourceKind: InstallPlanStepSchema.shape.resourceKind,
    providerResourceId: OpaqueStringSchema,
    ownershipProof: OpaqueStringSchema.optional(),
    desiredHash: HashSchema,
    ownershipTag: OwnershipTagSchema,
    revision: z.number().int().positive(),
  })
  .strict();

export const AppliedResourceSchema = z.discriminatedUnion("origin", [
  AppliedResourceBase.extend({ origin: z.literal("adopted") }),
  AppliedResourceBase.extend({ origin: z.literal("created") }),
  AppliedResourceBase.extend({
    origin: z.literal("updated"),
    restoreToken: OpaqueStringSchema,
  }),
]);

export const ProviderResourceReceiptSchema = AppliedResourceBase.extend({
  receiptVersion: z.literal(1),
});

export const InstallOperationLeaseSchema = z
  .object({
    operationId: SafeIdSchema,
    kind: z.enum(["apply", "rollback"]),
    expiresAt: TimestampSchema,
  })
  .strict();

export const InstallerErrorCodeSchema = z.enum([
  "concurrent-install",
  "confirmation-mismatch",
  "credential-release-failed",
  "invalid-plan",
  "prerequisite-unavailable",
  "provisioning-failed",
  "resource-collision",
  "rollback-failed",
  "state-conflict",
  "verification-failed",
]);

export const InstallJournalSchema = z
  .object({
    format: z.literal("memory-cortex/install-journal"),
    version: z.literal(1),
    installId: SafeIdSchema,
    planHash: HashSchema,
    ownershipTag: OwnershipTagSchema,
    status: z.enum([
      "applying",
      "failed",
      "ready",
      "rollback-incomplete",
      "rolling-back",
      "rolled-back",
      "verifying",
    ]),
    revision: z.number().int().nonnegative(),
    completedStepIds: z.array(SafeIdSchema).max(1024),
    resources: z.array(AppliedResourceSchema).max(1024),
    providerReceipts: z.array(ProviderResourceReceiptSchema).max(1024),
    operation: InstallOperationLeaseSchema.optional(),
    failureCode: InstallerErrorCodeSchema.optional(),
  })
  .strict()
  .superRefine((journal, context) => {
    const completed = new Set(journal.completedStepIds);
    const resourceSteps = new Set(
      journal.resources.map(({ stepId }) => stepId),
    );
    const receiptSteps = new Set(
      journal.providerReceipts.map(({ stepId }) => stepId),
    );
    if (
      completed.size !== journal.completedStepIds.length ||
      resourceSteps.size !== journal.resources.length ||
      receiptSteps.size !== journal.providerReceipts.length ||
      completed.size !== resourceSteps.size ||
      [...completed].some((stepId) => !resourceSteps.has(stepId)) ||
      journal.resources.some(
        (resource) => resource.ownershipTag !== journal.ownershipTag,
      ) ||
      journal.providerReceipts.some(
        (receipt) =>
          receipt.ownershipTag !== journal.ownershipTag ||
          resourceSteps.has(receipt.stepId),
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "state mismatch",
      });
    }

    const activeApply =
      journal.status === "applying" || journal.status === "verifying";
    const activeRollback = journal.status === "rolling-back";
    if (
      (activeApply && journal.operation?.kind !== "apply") ||
      (activeRollback && journal.operation?.kind !== "rollback") ||
      (!activeApply && !activeRollback && journal.operation !== undefined) ||
      (journal.status === "failed" && journal.failureCode === undefined) ||
      (journal.status !== "failed" && journal.failureCode !== undefined) ||
      (journal.status === "rolled-back" &&
        (journal.resources.length !== 0 ||
          journal.providerReceipts.length !== 0)) ||
      (journal.status === "rollback-incomplete" &&
        journal.resources.length === 0 &&
        journal.providerReceipts.length === 0)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "status mismatch",
      });
    }
  });
