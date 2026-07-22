import type { JsonValue } from "@memory-cortex/contracts";

import { installerError, InstallerError } from "./errors.js";
import {
  AppliedResourceSchema,
  HashSchema,
  InstallJournalSchema,
  InstallPlanSchema,
  InstallPlanStepSchema,
  ProviderResourceReceiptSchema,
  InstallRequestSchema,
  PrerequisiteReportSchema,
  ProvisioningCredentialRefSchema,
  SafeIdSchema,
} from "./schema.js";
import type {
  AppliedResource,
  ApplyResult,
  InstallJournal,
  InstallOperationKind,
  InstallOperationLease,
  InstallPlan,
  InstallPlanStep,
  InstallRequest,
  InstallerDependencies,
  InstallerErrorCode,
  PrerequisiteReport,
  ProvisioningCredentialRef,
  ProviderOwnershipState,
  ProviderResourceReceipt,
  RollbackResource,
  RollbackResult,
  StepOperation,
} from "./types.js";

const MIN_LEASE_MS = 1_000;
const MAX_LEASE_MS = 60 * 60_000;
const MIN_HEARTBEAT_MS = 250;
const LEASE_CAS_ATTEMPTS = 8;

export class InstallerEngine {
  readonly #dependencies: InstallerDependencies;

  constructor(dependencies: InstallerDependencies) {
    if (
      !Number.isSafeInteger(dependencies.leaseDurationMs) ||
      dependencies.leaseDurationMs < MIN_LEASE_MS ||
      dependencies.leaseDurationMs > MAX_LEASE_MS
    ) {
      throw new TypeError("Installer lease configuration is invalid");
    }
    this.#dependencies = dependencies;
  }

  async prepare(
    rawRequest: InstallRequest,
    rawCredential: ProvisioningCredentialRef,
  ): Promise<{
    readonly prerequisites: PrerequisiteReport;
    readonly plan: InstallPlan;
  }> {
    const credential = parseCredential(rawCredential);
    let succeeded = false;
    try {
      const request = parseRequest(rawRequest);
      let prerequisites: PrerequisiteReport;
      try {
        prerequisites = PrerequisiteReportSchema.parse(
          await this.#dependencies.driver.probe(request, credential),
        );
      } catch {
        throw installerError("prerequisite-unavailable", true);
      }
      if (
        prerequisites.checks.some(
          (check) => check.blocking && check.status !== "ready",
        )
      ) {
        throw installerError("prerequisite-unavailable", false);
      }

      const ownershipTag = ownershipFor(request.installId);
      let steps: readonly InstallPlanStep[];
      try {
        steps = (
          await this.#dependencies.driver.plan(
            request,
            prerequisites,
            ownershipTag,
          )
        ).map((step) => InstallPlanStepSchema.parse(step));
        validateSteps(steps);
      } catch {
        throw installerError("invalid-plan", false);
      }

      const unsigned = unsignedPlan({
        format: "memory-cortex/install-plan",
        version: 1,
        installId: request.installId,
        profile: request.profile,
        ownershipTag,
        steps,
        planHash: `sha256:${"0".repeat(64)}`,
      });
      const planHash = await this.#digest(unsigned, "invalid-plan");
      const parsed = InstallPlanSchema.safeParse({ ...unsigned, planHash });
      if (!parsed.success) throw installerError("invalid-plan", false);
      const result = deepFreeze({
        prerequisites: deepFreeze(prerequisites),
        plan: deepFreeze(parsed.data),
      });
      succeeded = true;
      return result;
    } finally {
      // A successful prepare transfers explicit ownership to the caller. Every
      // failed prepare releases immediately; cancel/release handles user abort.
      if (!succeeded) await this.#releaseCredential(credential);
    }
  }

  async releaseCredential(
    rawCredential: ProvisioningCredentialRef,
  ): Promise<void> {
    await this.#releaseCredential(parseCredential(rawCredential));
  }

  async apply(
    rawPlan: InstallPlan,
    confirmation: string,
    rawCredential: ProvisioningCredentialRef,
  ): Promise<ApplyResult> {
    const credential = parseCredential(rawCredential);
    try {
      const plan = await this.#validatePlan(rawPlan, confirmation);
      const operation = this.#newOperation("apply");
      const journal = await this.#loadAndAcquire(plan, operation, "applying");
      return await this.#applyAcquired(plan, credential, operation, journal);
    } finally {
      await this.#releaseCredential(credential);
    }
  }

  /**
   * Explicitly reconciles an owned installation to a newly confirmed plan.
   * Ordinary apply/resume never accepts a changed plan hash.
   */
  async update(
    rawPlan: InstallPlan,
    confirmation: string,
    rawCredential: ProvisioningCredentialRef,
  ): Promise<ApplyResult> {
    const credential = parseCredential(rawCredential);
    try {
      const plan = await this.#validatePlan(rawPlan, confirmation);
      const operation = this.#newOperation("apply");
      let journal = await this.#loadAndAcquireUpdate(
        plan,
        operation,
        credential,
      );
      journal = await this.#stageRepairs(plan, journal, operation, credential);
      return await this.#applyAcquired(plan, credential, operation, journal);
    } finally {
      await this.#releaseCredential(credential);
    }
  }

  async #applyAcquired(
    plan: InstallPlan,
    credential: ProvisioningCredentialRef,
    operation: InstallOperationLease,
    initialJournal: InstallJournal,
  ): Promise<ApplyResult> {
    let journal = initialJournal;
    for (const step of plan.steps) {
      if (journal.completedStepIds.includes(step.id)) continue;
      assertDependenciesComplete(step, journal);
      journal = await this.#renew(journal, operation.operationId);
      const prior = resourceForStep(journal, step.id);
      const receipt = receiptForStep(journal, step.id);
      let applied: AppliedResource;
      try {
        const run = await this.#runWithLeaseHeartbeat(
          journal,
          operation.operationId,
          async () => {
            const context = await this.#stepContext(
              plan,
              step,
              credential,
              operation.operationId,
              "apply",
              receipt,
              async (providerResourceId, ownershipProof) => {
                journal = await this.#recordProviderReceipt(
                  plan.installId,
                  step,
                  plan,
                  providerResourceId,
                  ownershipProof,
                  operation.operationId,
                );
              },
            );
            return this.#dependencies.driver.apply(step, prior, context);
          },
        );
        journal = run.journal;
        if (!run.ok) throw run.error;
        applied = AppliedResourceSchema.parse(run.value);
        assertAppliedMatches(step, plan, applied);
        assertResourceOrigin(step, applied);
      } catch (error) {
        await this.#markFailed(
          journal,
          operation.operationId,
          "provisioning-failed",
        );
        if (error instanceof InstallerError) throw error;
        throw installerError("provisioning-failed", true);
      }
      journal = await this.#recordApplied(
        journal,
        applied,
        operation.operationId,
      );
    }

    journal = await this.#transitionActive(
      journal,
      "verifying",
      operation.operationId,
    );
    for (const step of plan.steps) {
      const resource = resourceForStep(journal, step.id);
      if (resource === null) {
        await this.#markFailed(
          journal,
          operation.operationId,
          "verification-failed",
        );
        throw installerError("verification-failed", true);
      }
      journal = await this.#renew(journal, operation.operationId);
      const run = await this.#runWithLeaseHeartbeat(
        journal,
        operation.operationId,
        async () => {
          try {
            return await this.#dependencies.driver.verify(
              step,
              resource,
              await this.#stepContext(
                plan,
                step,
                credential,
                operation.operationId,
                "verify",
              ),
            );
          } catch {
            return false;
          }
        },
      );
      journal = run.journal;
      const verified = run.ok && run.value;
      if (!verified) {
        await this.#markFailed(
          journal,
          operation.operationId,
          "verification-failed",
        );
        throw installerError("verification-failed", true);
      }
    }
    journal = await this.#finish(journal, "ready", operation.operationId);
    return Object.freeze({ status: "ready", journal });
  }

  async #loadAndAcquireUpdate(
    plan: InstallPlan,
    operation: InstallOperationLease,
    credential: ProvisioningCredentialRef,
  ): Promise<InstallJournal> {
    let prior: InstallJournal | null;
    try {
      const loaded = await this.#dependencies.state.load(plan.installId);
      prior = loaded === null ? null : InstallJournalSchema.parse(loaded);
    } catch {
      throw installerError("state-conflict", true);
    }
    if (prior === null)
      return this.#loadAndAcquire(plan, operation, "applying");
    if (prior.planHash === plan.planHash)
      return this.#acquireLoaded(plan, prior, operation, "applying");
    assertUpdateCompatible(plan, prior);
    if (prior.status !== "ready") throw installerError("state-conflict", false);
    if (prior.operation !== undefined && !this.#leaseExpired(prior.operation))
      throw installerError("concurrent-install", true);

    const changed = new Set<string>();
    for (const resource of prior.resources) {
      const step = requiredStep(plan, resource.stepId);
      if (resource.desiredHash === step.desiredHash) continue;
      const ownership = await this.#dependencies.driver.verifyOwnership(
        step,
        resource,
        await this.#stepContext(
          plan,
          step,
          credential,
          operation.operationId,
          "verify",
        ),
      );
      if (ownership === "foreign" || ownership === "unknown")
        throw installerError("resource-collision", false);
      if (resource.origin !== "created")
        throw installerError("state-conflict", false);
      changed.add(step.id);
    }
    const receipts = prior.resources
      .filter(({ stepId }) => changed.has(stepId))
      .map((resource) =>
        receiptFromResource(resource, requiredStep(plan, resource.stepId)),
      );
    const candidate = activeJournal(
      {
        ...prior,
        planHash: plan.planHash,
        completedStepIds: prior.completedStepIds.filter(
          (stepId) => !changed.has(stepId),
        ),
        resources: prior.resources.filter(({ stepId }) => !changed.has(stepId)),
        providerReceipts: receipts,
      },
      "applying",
      { ...operation, expiresAt: this.#leaseExpiry() },
    );
    return this.#saveUnowned(prior, candidate, "concurrent-install");
  }

  async #loadAndAcquireRollback(
    plan: InstallPlan,
    operation: InstallOperationLease,
  ): Promise<InstallJournal> {
    let prior: InstallJournal | null;
    try {
      const loaded = await this.#dependencies.state.load(plan.installId);
      prior = loaded === null ? null : InstallJournalSchema.parse(loaded);
    } catch {
      throw installerError("state-conflict", true);
    }
    if (prior === null) throw installerError("state-conflict", false);
    if (prior.planHash === plan.planHash)
      return this.#acquireLoaded(plan, prior, operation, "rolling-back");
    assertRollbackCompatible(plan, prior);
    if (prior.operation !== undefined && !this.#leaseExpired(prior.operation))
      throw installerError("concurrent-install", true);
    const steps = new Map(plan.steps.map((step) => [step.id, step]));
    const desiredHash = (stepId: string) => {
      const step = steps.get(stepId);
      if (step === undefined) throw installerError("state-conflict", false);
      return step.desiredHash;
    };
    return this.#saveUnowned(
      prior,
      activeJournal(
        {
          ...prior,
          planHash: plan.planHash,
          resources: prior.resources.map((resource) => ({
            ...resource,
            desiredHash: desiredHash(resource.stepId),
          })),
          providerReceipts: prior.providerReceipts.map((receipt) => ({
            ...receipt,
            desiredHash: desiredHash(receipt.stepId),
          })),
        },
        "rolling-back",
        { ...operation, expiresAt: this.#leaseExpiry() },
      ),
      "concurrent-install",
    );
  }

  async #stageRepairs(
    plan: InstallPlan,
    initialJournal: InstallJournal,
    operation: InstallOperationLease,
    credential: ProvisioningCredentialRef,
  ): Promise<InstallJournal> {
    let journal = initialJournal;
    const repairs: AppliedResource[] = [];
    for (const step of plan.steps) {
      const resource = resourceForStep(journal, step.id);
      if (resource === null) continue;
      journal = await this.#renew(journal, operation.operationId);
      const verification = await this.#runWithLeaseHeartbeat(
        journal,
        operation.operationId,
        async () => {
          try {
            return await this.#dependencies.driver.verify(
              step,
              resource,
              await this.#stepContext(
                plan,
                step,
                credential,
                operation.operationId,
                "verify",
              ),
            );
          } catch {
            return false;
          }
        },
      );
      journal = verification.journal;
      const verified = verification.ok && verification.value;
      if (verified) continue;
      let ownership: ProviderOwnershipState;
      try {
        const run = await this.#runWithLeaseHeartbeat(
          journal,
          operation.operationId,
          async () =>
            this.#dependencies.driver.verifyOwnership(
              step,
              resource,
              await this.#stepContext(
                plan,
                step,
                credential,
                operation.operationId,
                "verify",
              ),
            ),
        );
        journal = run.journal;
        if (!run.ok) throw run.error;
        ownership = run.value;
      } catch {
        await this.#markFailed(
          journal,
          operation.operationId,
          "verification-failed",
        );
        throw installerError("verification-failed", true);
      }
      if (ownership === "foreign" || ownership === "unknown") {
        await this.#markFailed(
          journal,
          operation.operationId,
          "resource-collision",
        );
        throw installerError("resource-collision", false);
      }
      if (resource.origin !== "created") {
        await this.#markFailed(
          journal,
          operation.operationId,
          "state-conflict",
        );
        throw installerError("state-conflict", false);
      }
      repairs.push(resource);
    }
    if (repairs.length === 0) return journal;
    const ids = new Set(repairs.map(({ stepId }) => stepId));
    journal = await this.#saveOwned(
      journal,
      activeJournal(
        {
          ...journal,
          completedStepIds: journal.completedStepIds.filter(
            (stepId) => !ids.has(stepId),
          ),
          resources: journal.resources.filter(({ stepId }) => !ids.has(stepId)),
          providerReceipts: [
            ...journal.providerReceipts,
            ...repairs.map((resource) =>
              receiptFromResource(
                resource,
                requiredStep(plan, resource.stepId),
              ),
            ),
          ],
        },
        "applying",
        renewedOperation(journal, this.#leaseExpiry()),
      ),
      operation.operationId,
    );
    return journal;
  }

  async rollback(
    rawPlan: InstallPlan,
    confirmation: string,
    rawCredential: ProvisioningCredentialRef,
  ): Promise<RollbackResult> {
    const credential = parseCredential(rawCredential);
    try {
      const plan = await this.#validatePlan(rawPlan, confirmation);
      const operation = this.#newOperation("rollback");
      let journal = await this.#loadAndAcquireRollback(plan, operation);

      for (const step of [...plan.steps].reverse()) {
        const resource = resourceForStep(journal, step.id);
        const receipt = receiptForStep(journal, step.id);
        const target: RollbackResource | null = resource ?? receipt;
        if (target === null || !step.reversible) continue;
        if ("origin" in target && target.origin === "adopted") continue;
        assertRollbackTargetMatches(step, plan, target);
        journal = await this.#renew(journal, operation.operationId);
        try {
          const run = await this.#runWithLeaseHeartbeat(
            journal,
            operation.operationId,
            async () => {
              const context = await this.#stepContext(
                plan,
                step,
                credential,
                operation.operationId,
                "rollback",
                receipt,
              );
              // This live provider read is deliberately adjacent to the
              // destructive mutation; journal ownership is never sufficient.
              const ownership = await this.#dependencies.driver.verifyOwnership(
                step,
                target,
                context,
              );
              if (ownership === "foreign" || ownership === "unknown") {
                throw installerError("rollback-failed", false);
              }
              if (ownership === "owned") {
                await this.#dependencies.driver.rollback(step, target, context);
              }
              await this.#dependencies.driver.finalizeRollback?.(
                step,
                target,
                ownership,
                context,
              );
            },
          );
          journal = run.journal;
          if (!run.ok) throw run.error;
        } catch (error) {
          await this.#markFailed(
            journal,
            operation.operationId,
            "rollback-failed",
          );
          if (error instanceof InstallerError) throw error;
          throw installerError("rollback-failed", true);
        }
        journal = await this.#removeRollbackTarget(
          journal,
          step.id,
          operation.operationId,
        );
      }

      const status =
        journal.resources.length === 0 && journal.providerReceipts.length === 0
          ? ("rolled-back" as const)
          : ("rollback-incomplete" as const);
      journal = await this.#finish(journal, status, operation.operationId);
      if (status === "rolled-back") {
        return Object.freeze({
          status,
          journal,
          remainingResources: Object.freeze([]) as readonly [],
        });
      }
      return Object.freeze({
        status,
        journal,
        remainingResources: Object.freeze([
          ...journal.resources,
          ...journal.providerReceipts,
        ]),
      });
    } finally {
      await this.#releaseCredential(credential);
    }
  }

  /** Re-runs provider verification without applying any resource mutation. */
  async verify(
    rawPlan: InstallPlan,
    confirmation: string,
    rawCredential: ProvisioningCredentialRef,
  ): Promise<ApplyResult> {
    const credential = parseCredential(rawCredential);
    try {
      const plan = await this.#validatePlan(rawPlan, confirmation);
      const operation = this.#newOperation("apply");
      let journal = await this.#loadAndAcquire(
        plan,
        operation,
        "verifying",
        false,
      );
      if (journal.resources.length !== plan.steps.length) {
        await this.#markFailed(
          journal,
          operation.operationId,
          "verification-failed",
        );
        throw installerError("verification-failed", false);
      }

      for (const step of plan.steps) {
        const resource = resourceForStep(journal, step.id);
        if (resource === null) {
          await this.#markFailed(
            journal,
            operation.operationId,
            "verification-failed",
          );
          throw installerError("verification-failed", false);
        }
        journal = await this.#renew(journal, operation.operationId);
        const run = await this.#runWithLeaseHeartbeat(
          journal,
          operation.operationId,
          async () => {
            try {
              return await this.#dependencies.driver.verify(
                step,
                resource,
                await this.#stepContext(
                  plan,
                  step,
                  credential,
                  operation.operationId,
                  "verify",
                ),
              );
            } catch {
              return false;
            }
          },
        );
        journal = run.journal;
        const verified = run.ok && run.value;
        if (!verified) {
          await this.#markFailed(
            journal,
            operation.operationId,
            "verification-failed",
          );
          throw installerError("verification-failed", true);
        }
      }
      journal = await this.#finish(journal, "ready", operation.operationId);
      return Object.freeze({ status: "ready", journal });
    } finally {
      await this.#releaseCredential(credential);
    }
  }

  async #validatePlan(
    rawPlan: InstallPlan,
    confirmation: string,
  ): Promise<InstallPlan> {
    const parsed = InstallPlanSchema.safeParse(rawPlan);
    if (!parsed.success) throw installerError("invalid-plan", false);
    const plan = parsed.data;
    if (plan.ownershipTag !== ownershipFor(plan.installId)) {
      throw installerError("invalid-plan", false);
    }
    try {
      validateSteps(plan.steps);
    } catch {
      throw installerError("invalid-plan", false);
    }
    const recomputed = await this.#digest(
      unsignedPlan(plan),
      "confirmation-mismatch",
    );
    if (plan.planHash !== recomputed || confirmation !== recomputed) {
      throw installerError("confirmation-mismatch", false);
    }
    return deepFreeze(plan);
  }

  async #digest(
    value: Readonly<Record<string, unknown>>,
    failureCode: "confirmation-mismatch" | "invalid-plan",
  ): Promise<string> {
    try {
      return HashSchema.parse(
        await this.#dependencies.hasher.digestJson(
          value as unknown as JsonValue,
          "sha-256",
        ),
      );
    } catch {
      throw installerError(failureCode, false);
    }
  }

  #newOperation(kind: InstallOperationKind): InstallOperationLease {
    let operationId: string;
    try {
      operationId = SafeIdSchema.parse(
        this.#dependencies.ids.generate("install-operation"),
      );
    } catch {
      throw installerError("state-conflict", true);
    }
    return Object.freeze({
      operationId,
      kind,
      expiresAt: this.#leaseExpiry(),
    });
  }

  #leaseExpiry(): string {
    const now = this.#dependencies.clock.now().getTime();
    if (!Number.isFinite(now)) throw installerError("state-conflict", true);
    return new Date(now + this.#dependencies.leaseDurationMs).toISOString();
  }

  async #loadAndAcquire(
    plan: InstallPlan,
    operation: InstallOperationLease,
    status: ActiveStatus,
    allowCreate = true,
  ): Promise<InstallJournal> {
    let prior: InstallJournal | null;
    try {
      const loaded = await this.#dependencies.state.load(plan.installId);
      prior = loaded === null ? null : InstallJournalSchema.parse(loaded);
    } catch {
      throw installerError("state-conflict", true);
    }

    if (prior === null) {
      if (!allowCreate) throw installerError("state-conflict", false);
      const initial = InstallJournalSchema.parse({
        format: "memory-cortex/install-journal",
        version: 1,
        installId: plan.installId,
        planHash: plan.planHash,
        ownershipTag: plan.ownershipTag,
        status,
        revision: 0,
        completedStepIds: [],
        resources: [],
        providerReceipts: [],
        operation,
      });
      if (!(await this.#compareAndSwap(plan.installId, null, initial))) {
        throw installerError("concurrent-install", true);
      }
      return deepFreeze(initial);
    }

    return this.#acquireLoaded(plan, prior, operation, status);
  }

  async #acquireLoaded(
    plan: InstallPlan,
    prior: InstallJournal,
    operation: InstallOperationLease,
    status: ActiveStatus,
  ): Promise<InstallJournal> {
    assertJournalMatches(plan, prior);
    if (prior.operation !== undefined && !this.#leaseExpired(prior.operation)) {
      throw installerError("concurrent-install", true);
    }
    const next = activeJournal(prior, status, {
      ...operation,
      expiresAt: this.#leaseExpiry(),
    });
    return this.#saveUnowned(prior, next, "concurrent-install");
  }

  #leaseExpired(operation: InstallOperationLease): boolean {
    const now = this.#dependencies.clock.now().getTime();
    const expiresAt = Date.parse(operation.expiresAt);
    if (!Number.isFinite(now) || !Number.isFinite(expiresAt)) {
      throw installerError("state-conflict", false);
    }
    return expiresAt <= now;
  }

  async #runWithLeaseHeartbeat<T>(
    journal: InstallJournal,
    operationId: string,
    task: () => Promise<T>,
  ): Promise<LeaseTaskResult<T>> {
    assertOperationOwner(journal, operationId);
    const intervalMs = Math.max(
      MIN_HEARTBEAT_MS,
      Math.floor(this.#dependencies.leaseDurationMs / 3),
    );
    let stopped = false;
    let timer: unknown;
    let heartbeatFailure: unknown;
    let heartbeat = Promise.resolve();

    const schedule = () => {
      if (stopped || heartbeatFailure !== undefined) return;
      const timers = runtimeTimers();
      timer = timers.setTimeout(() => {
        timer = undefined;
        heartbeat = this.#renewLatest(journal.installId, operationId).then(
          () => schedule(),
          (error: unknown) => {
            heartbeatFailure = error;
          },
        );
      }, intervalMs);
      unrefTimer(timer);
    };
    schedule();

    let result:
      | { readonly ok: true; readonly value: T }
      | { readonly ok: false; readonly error: unknown };
    try {
      result = { ok: true, value: await task() };
    } catch (error) {
      result = { ok: false, error };
    } finally {
      stopped = true;
      if (timer !== undefined) runtimeTimers().clearTimeout(timer);
      await heartbeat;
    }
    if (heartbeatFailure !== undefined)
      throw installerError("state-conflict", true);
    const latest = await this.#loadOwnedJournal(journal.installId, operationId);
    return result.ok
      ? { ok: true, value: result.value, journal: latest }
      : { ok: false, error: result.error, journal: latest };
  }

  async #renewLatest(
    installId: string,
    operationId: string,
  ): Promise<InstallJournal> {
    return this.#mutateLatestOwned(installId, operationId, (journal) =>
      activeJournal(
        journal,
        journal.status as ActiveStatus,
        renewedOperation(journal, this.#leaseExpiry()),
      ),
    );
  }

  async #mutateLatestOwned(
    installId: string,
    operationId: string,
    mutate: (journal: InstallJournal) => Omit<InstallJournal, "revision">,
  ): Promise<InstallJournal> {
    for (let attempt = 0; attempt < LEASE_CAS_ATTEMPTS; attempt += 1) {
      const current = await this.#loadOwnedJournal(installId, operationId);
      const next = InstallJournalSchema.parse({
        ...mutate(current),
        revision: current.revision + 1,
      });
      if (await this.#compareAndSwap(installId, current.revision, next))
        return deepFreeze(next);
    }
    throw installerError("state-conflict", true);
  }

  async #loadOwnedJournal(
    installId: string,
    operationId: string,
  ): Promise<InstallJournal> {
    let journal: InstallJournal | null;
    try {
      const loaded = await this.#dependencies.state.load(installId);
      journal = loaded === null ? null : InstallJournalSchema.parse(loaded);
    } catch {
      throw installerError("state-conflict", true);
    }
    if (journal === null) throw installerError("state-conflict", true);
    assertOperationOwner(journal, operationId);
    return deepFreeze(journal);
  }

  async #renew(
    journal: InstallJournal,
    operationId: string,
  ): Promise<InstallJournal> {
    assertOperationOwner(journal, operationId);
    return this.#saveOwned(
      journal,
      activeJournal(journal, journal.status as ActiveStatus, {
        ...journal.operation,
        expiresAt: this.#leaseExpiry(),
      }),
      operationId,
    );
  }

  async #transitionActive(
    journal: InstallJournal,
    status: ActiveStatus,
    operationId: string,
  ): Promise<InstallJournal> {
    assertOperationOwner(journal, operationId);
    return this.#saveOwned(
      journal,
      activeJournal(journal, status, {
        ...journal.operation,
        expiresAt: this.#leaseExpiry(),
      }),
      operationId,
    );
  }

  async #recordProviderReceipt(
    installId: string,
    step: InstallPlanStep,
    plan: InstallPlan,
    providerResourceId: string,
    ownershipProof: string | undefined,
    operationId: string,
  ): Promise<InstallJournal> {
    return this.#mutateLatestOwned(installId, operationId, (journal) => {
      const prior = receiptForStep(journal, step.id);
      let receipt: ProviderResourceReceipt;
      try {
        receipt = ProviderResourceReceiptSchema.parse({
          receiptVersion: 1,
          stepId: step.id,
          resourceKey: step.resourceKey,
          resourceKind: step.resourceKind,
          providerResourceId,
          ...(ownershipProof === undefined ? {} : { ownershipProof }),
          desiredHash: step.desiredHash,
          ownershipTag: plan.ownershipTag,
          revision: (prior?.revision ?? 0) + 1,
        });
      } catch {
        throw installerError("provisioning-failed", false);
      }
      return activeJournal(
        {
          ...journal,
          providerReceipts: [
            ...journal.providerReceipts.filter(
              (item) => item.stepId !== step.id,
            ),
            receipt,
          ],
        },
        "applying",
        renewedOperation(journal, this.#leaseExpiry()),
      );
    });
  }

  async #recordApplied(
    journal: InstallJournal,
    resource: AppliedResource,
    operationId: string,
  ): Promise<InstallJournal> {
    const resources = [
      ...journal.resources.filter((item) => item.stepId !== resource.stepId),
      resource,
    ];
    return this.#saveOwned(
      journal,
      activeJournal(
        {
          ...journal,
          completedStepIds: [
            ...new Set([...journal.completedStepIds, resource.stepId]),
          ],
          resources,
          providerReceipts: journal.providerReceipts.filter(
            (item) => item.stepId !== resource.stepId,
          ),
        },
        "applying",
        renewedOperation(journal, this.#leaseExpiry()),
      ),
      operationId,
    );
  }

  async #removeRollbackTarget(
    journal: InstallJournal,
    stepId: string,
    operationId: string,
  ): Promise<InstallJournal> {
    return this.#saveOwned(
      journal,
      activeJournal(
        {
          ...journal,
          completedStepIds: journal.completedStepIds.filter(
            (id) => id !== stepId,
          ),
          resources: journal.resources.filter((item) => item.stepId !== stepId),
          providerReceipts: journal.providerReceipts.filter(
            (item) => item.stepId !== stepId,
          ),
        },
        "rolling-back",
        renewedOperation(journal, this.#leaseExpiry()),
      ),
      operationId,
    );
  }

  async #finish(
    journal: InstallJournal,
    status: "ready" | "rollback-incomplete" | "rolled-back",
    operationId: string,
  ): Promise<InstallJournal> {
    return this.#saveOwned(
      journal,
      terminalJournal(journal, status),
      operationId,
    );
  }

  async #markFailed(
    journal: InstallJournal,
    operationId: string,
    failureCode: InstallerErrorCode,
  ): Promise<void> {
    try {
      await this.#saveOwned(
        journal,
        failedJournal(journal, failureCode),
        operationId,
      );
    } catch {
      // A concurrent owner or the original stable failure remains authoritative.
    }
  }

  async #saveOwned(
    current: InstallJournal,
    candidate: Omit<InstallJournal, "revision">,
    operationId: string,
  ): Promise<InstallJournal> {
    assertOperationOwner(current, operationId);
    return this.#saveUnowned(current, candidate, "state-conflict");
  }

  async #saveUnowned(
    current: InstallJournal,
    candidate: Omit<InstallJournal, "revision">,
    conflictCode: "concurrent-install" | "state-conflict",
  ): Promise<InstallJournal> {
    const next = InstallJournalSchema.parse({
      ...candidate,
      revision: current.revision + 1,
    });
    const saved = await this.#compareAndSwap(
      current.installId,
      current.revision,
      next,
    );
    if (!saved) throw installerError(conflictCode, true);
    return deepFreeze(next);
  }

  async #compareAndSwap(
    installId: string,
    expectedRevision: number | null,
    next: InstallJournal,
  ): Promise<boolean> {
    try {
      return await this.#dependencies.state.compareAndSwap(
        installId,
        expectedRevision,
        next,
      );
    } catch {
      throw installerError("state-conflict", true);
    }
  }

  async #stepContext(
    plan: InstallPlan,
    step: InstallPlanStep,
    credential: ProvisioningCredentialRef,
    operationId: string,
    operation: StepOperation,
    providerReceipt: ProviderResourceReceipt | null = null,
    recordProviderReceipt: (
      providerResourceId: string,
      ownershipProof?: string,
    ) => Promise<void> = async () => {
      throw installerError("state-conflict", false);
    },
  ) {
    const idempotencyKey = await this.#digest(
      {
        format: "memory-cortex/install-idempotency",
        version: 1,
        planHash: plan.planHash,
        installId: plan.installId,
        stepId: step.id,
        desiredHash: step.desiredHash,
        operation,
      },
      "invalid-plan",
    );
    return Object.freeze({
      installId: plan.installId,
      ownershipTag: plan.ownershipTag,
      operation,
      operationId,
      idempotencyKey,
      credential,
      providerReceipt,
      recordProviderReceipt,
    });
  }

  async #releaseCredential(
    credential: ProvisioningCredentialRef,
  ): Promise<void> {
    try {
      await this.#dependencies.driver.releaseCredential(credential);
    } catch {
      throw installerError("credential-release-failed", true);
    }
  }
}

type ActiveStatus = "applying" | "rolling-back" | "verifying";

type LeaseTaskResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly journal: InstallJournal;
    }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly journal: InstallJournal;
    };

interface RuntimeTimers {
  setTimeout(callback: () => void, milliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
}

function runtimeTimers(): RuntimeTimers {
  const timers = globalThis as unknown as {
    readonly setTimeout?: unknown;
    readonly clearTimeout?: unknown;
  };
  if (
    typeof timers.setTimeout !== "function" ||
    typeof timers.clearTimeout !== "function"
  )
    throw installerError("state-conflict", true);
  return timers as RuntimeTimers;
}

function unrefTimer(timer: unknown): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof timer.unref === "function"
  )
    timer.unref();
}

function parseCredential(raw: ProvisioningCredentialRef) {
  const parsed = ProvisioningCredentialRefSchema.safeParse(raw);
  if (!parsed.success) throw installerError("invalid-plan", false);
  return parsed.data;
}

function parseRequest(raw: InstallRequest): InstallRequest {
  const parsed = InstallRequestSchema.safeParse(raw);
  if (!parsed.success) throw installerError("invalid-plan", false);
  return parsed.data;
}

function ownershipFor(installId: string): string {
  return `memory-cortex:${installId}`;
}

function unsignedPlan(plan: InstallPlan): Readonly<Record<string, unknown>> {
  return {
    format: plan.format,
    version: plan.version,
    installId: plan.installId,
    profile: plan.profile,
    ownershipTag: plan.ownershipTag,
    steps: plan.steps,
  };
}

function validateSteps(steps: readonly InstallPlanStep[]): void {
  if (steps.length === 0 || steps.length > 1024) {
    throw new TypeError("invalid steps");
  }
  const ids = new Set(steps.map(({ id }) => id));
  const resources = new Set(steps.map(({ resourceKey }) => resourceKey));
  if (ids.size !== steps.length || resources.size !== steps.length) {
    throw new TypeError("duplicate install step");
  }
  const seen = new Set<string>();
  for (const step of steps) {
    if (
      new Set(step.dependsOn).size !== step.dependsOn.length ||
      step.dependsOn.some((id) => !ids.has(id) || !seen.has(id))
    ) {
      throw new TypeError("install steps must be topologically ordered");
    }
    seen.add(step.id);
  }
}

function assertDependenciesComplete(
  step: InstallPlanStep,
  journal: InstallJournal,
): void {
  if (step.dependsOn.some((id) => !journal.completedStepIds.includes(id))) {
    throw installerError("invalid-plan", false);
  }
}

function assertJournalMatches(
  plan: InstallPlan,
  journal: InstallJournal,
): void {
  if (
    journal.installId !== plan.installId ||
    journal.planHash !== plan.planHash ||
    journal.ownershipTag !== plan.ownershipTag
  ) {
    throw installerError("state-conflict", false);
  }
  const planSteps = new Map(plan.steps.map((step) => [step.id, step]));
  if (
    journal.resources.some((resource) => {
      const step = planSteps.get(resource.stepId);
      if (step === undefined) return true;
      try {
        assertAppliedMatches(step, plan, resource);
        assertResourceOrigin(step, resource);
        return false;
      } catch {
        return true;
      }
    }) ||
    journal.providerReceipts.some((receipt) => {
      const step = planSteps.get(receipt.stepId);
      if (step === undefined) return true;
      try {
        assertRollbackTargetMatches(step, plan, receipt);
        return false;
      } catch {
        return true;
      }
    })
  ) {
    throw installerError("state-conflict", false);
  }
}

function assertUpdateCompatible(
  plan: InstallPlan,
  journal: InstallJournal,
): void {
  if (
    journal.installId !== plan.installId ||
    journal.ownershipTag !== plan.ownershipTag ||
    journal.providerReceipts.length !== 0 ||
    journal.resources.length !== plan.steps.length ||
    journal.completedStepIds.length !== plan.steps.length
  )
    throw installerError("state-conflict", false);
  const resources = new Map(
    journal.resources.map((resource) => [resource.stepId, resource]),
  );
  for (const step of plan.steps) {
    const resource = resources.get(step.id);
    if (
      resource === undefined ||
      resource.resourceKey !== step.resourceKey ||
      resource.resourceKind !== step.resourceKind ||
      resource.ownershipTag !== plan.ownershipTag ||
      !journal.completedStepIds.includes(step.id)
    )
      throw installerError("state-conflict", false);
  }
}

function assertRollbackCompatible(
  plan: InstallPlan,
  journal: InstallJournal,
): void {
  if (
    journal.installId !== plan.installId ||
    journal.ownershipTag !== plan.ownershipTag
  )
    throw installerError("state-conflict", false);
  const steps = new Map(plan.steps.map((step) => [step.id, step]));
  for (const resource of journal.resources) {
    const step = steps.get(resource.stepId);
    if (
      step === undefined ||
      resource.resourceKey !== step.resourceKey ||
      resource.resourceKind !== step.resourceKind ||
      resource.ownershipTag !== plan.ownershipTag
    )
      throw installerError("state-conflict", false);
    try {
      assertResourceOrigin(step, resource);
    } catch {
      throw installerError("state-conflict", false);
    }
  }
  for (const receipt of journal.providerReceipts) {
    const step = steps.get(receipt.stepId);
    if (
      step === undefined ||
      receipt.resourceKey !== step.resourceKey ||
      receipt.resourceKind !== step.resourceKind ||
      receipt.ownershipTag !== plan.ownershipTag
    )
      throw installerError("state-conflict", false);
  }
}

function requiredStep(plan: InstallPlan, stepId: string): InstallPlanStep {
  const step = plan.steps.find(({ id }) => id === stepId);
  if (step === undefined) throw installerError("state-conflict", false);
  return step;
}

function receiptFromResource(
  resource: AppliedResource,
  step: InstallPlanStep,
): ProviderResourceReceipt {
  return ProviderResourceReceiptSchema.parse({
    receiptVersion: 1,
    stepId: resource.stepId,
    resourceKey: resource.resourceKey,
    resourceKind: resource.resourceKind,
    providerResourceId: resource.providerResourceId,
    ...(resource.ownershipProof === undefined
      ? {}
      : { ownershipProof: resource.ownershipProof }),
    desiredHash: step.desiredHash,
    ownershipTag: resource.ownershipTag,
    revision: resource.revision + 1,
  });
}

function assertAppliedMatches(
  step: InstallPlanStep,
  plan: InstallPlan,
  resource: AppliedResource,
): void {
  if (
    resource.stepId !== step.id ||
    resource.resourceKey !== step.resourceKey ||
    resource.resourceKind !== step.resourceKind ||
    resource.desiredHash !== step.desiredHash ||
    resource.ownershipTag !== plan.ownershipTag
  ) {
    throw installerError("provisioning-failed", false);
  }
}

function assertRollbackTargetMatches(
  step: InstallPlanStep,
  plan: InstallPlan,
  resource: RollbackResource,
): void {
  if (
    resource.stepId !== step.id ||
    resource.resourceKey !== step.resourceKey ||
    resource.resourceKind !== step.resourceKind ||
    resource.desiredHash !== step.desiredHash ||
    resource.ownershipTag !== plan.ownershipTag
  ) {
    throw installerError("rollback-failed", false);
  }
}

function assertResourceOrigin(
  step: InstallPlanStep,
  resource: AppliedResource,
): void {
  const valid =
    (step.action === "create" && resource.origin === "created") ||
    (step.action === "adopt" && resource.origin === "adopted") ||
    (step.action === "verify" && resource.origin === "adopted") ||
    (step.action === "update" && resource.origin === "updated") ||
    (step.action === "configure" && resource.origin !== "adopted");
  if (!valid) throw installerError("provisioning-failed", false);
}

function resourceForStep(
  journal: InstallJournal,
  stepId: string,
): AppliedResource | null {
  return (
    journal.resources.find((resource) => resource.stepId === stepId) ?? null
  );
}

function receiptForStep(
  journal: InstallJournal,
  stepId: string,
): ProviderResourceReceipt | null {
  return (
    journal.providerReceipts.find((receipt) => receipt.stepId === stepId) ??
    null
  );
}

function assertOperationOwner(
  journal: InstallJournal,
  operationId: string,
): asserts journal is InstallJournal & {
  readonly operation: InstallOperationLease;
} {
  if (journal.operation?.operationId !== operationId) {
    throw installerError("state-conflict", true);
  }
}

function renewedOperation(
  journal: InstallJournal,
  expiresAt: string,
): InstallOperationLease {
  if (journal.operation === undefined) {
    throw installerError("state-conflict", true);
  }
  return { ...journal.operation, expiresAt };
}

function journalCore(journal: InstallJournal) {
  return {
    format: journal.format,
    version: journal.version,
    installId: journal.installId,
    planHash: journal.planHash,
    ownershipTag: journal.ownershipTag,
    completedStepIds: journal.completedStepIds,
    resources: journal.resources,
    providerReceipts: journal.providerReceipts,
  } as const;
}

function activeJournal(
  journal: InstallJournal,
  status: ActiveStatus,
  operation: InstallOperationLease,
): Omit<InstallJournal, "revision"> {
  return { ...journalCore(journal), status, operation };
}

function terminalJournal(
  journal: InstallJournal,
  status: "ready" | "rollback-incomplete" | "rolled-back",
): Omit<InstallJournal, "revision"> {
  return { ...journalCore(journal), status };
}

function failedJournal(
  journal: InstallJournal,
  failureCode: InstallerErrorCode,
): Omit<InstallJournal, "revision"> {
  return { ...journalCore(journal), status: "failed", failureCode };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
