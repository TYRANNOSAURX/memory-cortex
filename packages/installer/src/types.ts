import type { Clock, Hasher, IdGenerator } from "@memory-cortex/contracts";

export type InferenceProfile =
  "bring-your-own" | "cloud-native" | "codex-hybrid" | "exact-only";

export type InstallResourceKind =
  | "access-application"
  | "access-credential"
  | "client-configuration"
  | "d1-database"
  | "durable-object"
  | "r2-bucket"
  | "smoke-test"
  | "vector-index"
  | "worker";

export type InstallAction =
  "adopt" | "configure" | "create" | "update" | "verify";

export interface ProvisioningCredentialRef {
  readonly provider: string;
  readonly handle: string;
}

export interface InstallRequest {
  readonly installId: string;
  readonly profile: InferenceProfile;
  readonly spaceDisplayNames: readonly string[];
  readonly connectors: readonly ("gmail" | "imap" | "microsoft-graph")[];
  readonly clients: readonly ("claude-code" | "codex" | "generic-mcp")[];
}

export interface PrerequisiteCheck {
  readonly id: string;
  readonly status: "manual-required" | "ready" | "unavailable";
  readonly blocking: boolean;
  readonly reasonCode: string;
}

export interface PrerequisiteReport {
  readonly checks: readonly PrerequisiteCheck[];
}

export interface InstallPlanStep {
  readonly id: string;
  readonly resourceKey: string;
  readonly resourceKind: InstallResourceKind;
  readonly action: InstallAction;
  readonly desiredHash: string;
  readonly dependsOn: readonly string[];
  readonly reversible: boolean;
}

export interface InstallPlan {
  readonly format: "memory-cortex/install-plan";
  readonly version: 1;
  readonly installId: string;
  readonly profile: InferenceProfile;
  readonly ownershipTag: string;
  readonly steps: readonly InstallPlanStep[];
  readonly planHash: string;
}

interface AppliedResourceBase {
  readonly stepId: string;
  readonly resourceKey: string;
  readonly resourceKind: InstallResourceKind;
  readonly providerResourceId: string;
  readonly ownershipProof?: string | undefined;
  readonly desiredHash: string;
  readonly ownershipTag: string;
  readonly revision: number;
}

export type AppliedResource =
  | (AppliedResourceBase & {
      readonly origin: "adopted" | "created";
    })
  | (AppliedResourceBase & {
      readonly origin: "updated";
      /** Opaque provider-side snapshot/reference used to restore the old state. */
      readonly restoreToken: string;
    });

export interface ProviderResourceReceipt extends AppliedResourceBase {
  readonly receiptVersion: 1;
}

export type RollbackResource = AppliedResource | ProviderResourceReceipt;

export type ProviderOwnershipState = "absent" | "foreign" | "owned" | "unknown";

export type InstallOperationKind = "apply" | "rollback";

export interface InstallOperationLease {
  readonly operationId: string;
  readonly kind: InstallOperationKind;
  readonly expiresAt: string;
}

export type InstallJournalStatus =
  | "applying"
  | "failed"
  | "ready"
  | "rollback-incomplete"
  | "rolling-back"
  | "rolled-back"
  | "verifying";

export interface InstallJournal {
  readonly format: "memory-cortex/install-journal";
  readonly version: 1;
  readonly installId: string;
  readonly planHash: string;
  readonly ownershipTag: string;
  readonly status: InstallJournalStatus;
  readonly revision: number;
  readonly completedStepIds: readonly string[];
  readonly resources: readonly AppliedResource[];
  readonly providerReceipts: readonly ProviderResourceReceipt[];
  readonly operation?: InstallOperationLease | undefined;
  readonly failureCode?: InstallerErrorCode | undefined;
}

export interface InstallerStateStore {
  load(installId: string): Promise<InstallJournal | null>;
  compareAndSwap(
    installId: string,
    expectedRevision: number | null,
    next: InstallJournal,
  ): Promise<boolean>;
}

export type StepOperation = "apply" | "rollback" | "verify";

export interface InstallStepContext {
  readonly installId: string;
  readonly ownershipTag: string;
  readonly operation: StepOperation;
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly credential: ProvisioningCredentialRef;
  readonly providerReceipt: ProviderResourceReceipt | null;
  recordProviderReceipt(
    providerResourceId: string,
    ownershipProof?: string,
  ): Promise<void>;
}

export interface ProvisioningDriver {
  probe(
    request: InstallRequest,
    credential: ProvisioningCredentialRef,
  ): Promise<PrerequisiteReport>;
  plan(
    request: InstallRequest,
    prerequisites: PrerequisiteReport,
    ownershipTag: string,
  ): Promise<readonly InstallPlanStep[]>;
  apply(
    step: InstallPlanStep,
    prior: AppliedResource | null,
    context: InstallStepContext,
  ): Promise<AppliedResource>;
  verify(
    step: InstallPlanStep,
    resource: AppliedResource,
    context: InstallStepContext,
  ): Promise<boolean>;
  /** Must read current provider metadata; journal ownership alone is insufficient. */
  verifyOwnership(
    step: InstallPlanStep,
    resource: RollbackResource,
    context: InstallStepContext,
  ): Promise<ProviderOwnershipState>;
  /** Created resources are removed; updated resources are restored from restoreToken. */
  rollback(
    step: InstallPlanStep,
    resource: RollbackResource,
    context: InstallStepContext,
  ): Promise<void>;
  /**
   * Remove installation-local or auxiliary owned state after provider
   * rollback, or when the primary provider resource is already absent.
   * Failure retains the journal target so the cleanup can be retried.
   */
  finalizeRollback?(
    step: InstallPlanStep,
    resource: RollbackResource,
    ownership: Extract<ProviderOwnershipState, "absent" | "owned">,
    context: InstallStepContext,
  ): Promise<void>;
  releaseCredential(credential: ProvisioningCredentialRef): Promise<void>;
}

export interface InstallerDependencies {
  readonly driver: ProvisioningDriver;
  readonly state: InstallerStateStore;
  readonly hasher: Pick<Hasher, "digestJson">;
  readonly clock: Pick<Clock, "now">;
  readonly ids: Pick<IdGenerator, "generate">;
  readonly leaseDurationMs: number;
}

export type InstallerErrorCode =
  | "concurrent-install"
  | "confirmation-mismatch"
  | "credential-release-failed"
  | "invalid-plan"
  | "prerequisite-unavailable"
  | "provisioning-failed"
  | "resource-collision"
  | "rollback-failed"
  | "state-conflict"
  | "verification-failed";

export interface ApplyResult {
  readonly status: "ready";
  readonly journal: InstallJournal;
}

export type RollbackResult =
  | {
      readonly status: "rolled-back";
      readonly journal: InstallJournal;
      readonly remainingResources: readonly [];
    }
  | {
      readonly status: "rollback-incomplete";
      readonly journal: InstallJournal;
      readonly remainingResources: readonly RollbackResource[];
    };
