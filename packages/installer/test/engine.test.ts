import { describe, expect, it, vi } from "vitest";

import type { Hasher, JsonValue } from "@memory-cortex/contracts";

import {
  InstallerEngine,
  InstallerError,
  type AppliedResource,
  type InstallJournal,
  type InstallPlanStep,
  type InstallStepContext,
  type InstallerStateStore,
  type PrerequisiteReport,
  type ProvisioningCredentialRef,
  type ProvisioningDriver,
  type ProviderOwnershipState,
  type RollbackResource,
} from "../src/index.js";

const HASH_A = `sha256:${"a".repeat(64)}`;
const HASH_B = `sha256:${"b".repeat(64)}`;
const HASH_C = `sha256:${"c".repeat(64)}`;
const CREDENTIAL: ProvisioningCredentialRef = {
  provider: "synthetic-cloud",
  handle: "cred-v1:opaque-runtime-reference",
};

class StableHasher implements Pick<Hasher, "digestJson"> {
  async digestJson(value: JsonValue): Promise<string> {
    let hash = 2_166_136_261;
    for (const character of JSON.stringify(value)) {
      hash = Math.imul(hash ^ character.charCodeAt(0), 16_777_619);
    }
    return `sha256:${(hash >>> 0).toString(16).padStart(8, "0").repeat(8)}`;
  }
}

class FakeClock {
  milliseconds = Date.parse("2026-07-12T18:00:00.000Z");

  now(): Date {
    return new Date(this.milliseconds);
  }

  advance(milliseconds: number): void {
    this.milliseconds += milliseconds;
  }
}

class FakeIds {
  count = 0;

  generate(): string {
    this.count += 1;
    return `operation-${this.count}`;
  }
}

class MemoryState implements InstallerStateStore {
  value: InstallJournal | null = null;
  rejectNext = false;

  async load(): Promise<InstallJournal | null> {
    return this.value === null ? null : structuredClone(this.value);
  }

  async compareAndSwap(
    _installId: string,
    expectedRevision: number | null,
    next: InstallJournal,
  ): Promise<boolean> {
    if (this.rejectNext) {
      this.rejectNext = false;
      return false;
    }
    if ((this.value?.revision ?? null) !== expectedRevision) return false;
    this.value = structuredClone(next);
    return true;
  }
}

class SyntheticDriver implements ProvisioningDriver {
  readonly applied: string[] = [];
  readonly applyCounts = new Map<string, number>();
  readonly rolledBack: string[] = [];
  readonly finalized: { stepId: string; ownership: "absent" | "owned" }[] = [];
  readonly contexts: InstallStepContext[] = [];
  afterRollback: (() => void) | null = null;
  released = 0;
  failStep: string | null = null;
  failAfterSideEffectOnce = false;
  failFinalizeOnce = false;
  verifyResult = true;
  beforeVerify: (() => Promise<void>) | null = null;
  readonly unverifiedSteps = new Set<string>();
  ownershipResult: ProviderOwnershipState = "owned";
  omitRestoreToken = false;
  blockApply = false;
  readonly applyStarted: Promise<void>;
  #resolveApplyStarted!: () => void;
  #resumeApply: (() => void) | undefined;
  prerequisites: PrerequisiteReport = {
    checks: [
      { id: "api", status: "ready", blocking: true, reasonCode: "available" },
    ],
  };
  steps: readonly InstallPlanStep[] = [
    {
      id: "database",
      resourceKey: "database-primary",
      resourceKind: "d1-database",
      action: "create",
      desiredHash: HASH_A,
      dependsOn: [],
      reversible: true,
    },
    {
      id: "worker",
      resourceKey: "worker-edge",
      resourceKind: "worker",
      action: "create",
      desiredHash: HASH_B,
      dependsOn: ["database"],
      reversible: true,
    },
  ];

  constructor() {
    this.applyStarted = new Promise((resolve) => {
      this.#resolveApplyStarted = resolve;
    });
  }

  async probe(): Promise<PrerequisiteReport> {
    return this.prerequisites;
  }

  async plan(): Promise<readonly InstallPlanStep[]> {
    return this.steps;
  }

  async apply(
    step: InstallPlanStep,
    prior: AppliedResource | null,
    context: InstallStepContext,
  ): Promise<AppliedResource> {
    this.contexts.push(context);
    this.#resolveApplyStarted();
    if (this.blockApply) {
      await new Promise<void>((resolve) => {
        this.#resumeApply = resolve;
      });
    }
    if (!this.applied.includes(step.id)) this.applied.push(step.id);
    this.applyCounts.set(step.id, (this.applyCounts.get(step.id) ?? 0) + 1);
    this.unverifiedSteps.delete(step.id);
    if (this.failStep === step.id) {
      this.failStep = null;
      throw new Error("provider detail must not escape");
    }
    if (prior === null && context.providerReceipt === null) {
      await context.recordProviderReceipt(`provider-${step.id}`);
    }
    if (this.failAfterSideEffectOnce) {
      this.failAfterSideEffectOnce = false;
      throw new Error("crash after provider side effect");
    }
    if (prior !== null) return prior;
    const base = {
      stepId: step.id,
      resourceKey: step.resourceKey,
      resourceKind: step.resourceKind,
      providerResourceId:
        context.providerReceipt?.providerResourceId ?? `provider-${step.id}`,
      desiredHash: step.desiredHash,
      ownershipTag: context.ownershipTag,
      revision: 1,
    } as const;
    if (step.action === "adopt" || step.action === "verify") {
      return { ...base, origin: "adopted" };
    }
    if (step.action === "update") {
      if (this.omitRestoreToken) {
        return { ...base, origin: "updated" } as unknown as AppliedResource;
      }
      return {
        ...base,
        origin: "updated",
        restoreToken: `restore-${step.id}`,
      };
    }
    return { ...base, origin: "created" };
  }

  async verify(
    _step: InstallPlanStep,
    _resource: AppliedResource,
    context: InstallStepContext,
  ): Promise<boolean> {
    this.contexts.push(context);
    await this.beforeVerify?.();
    return this.verifyResult && !this.unverifiedSteps.has(_step.id);
  }

  async verifyOwnership(
    _step: InstallPlanStep,
    _resource: RollbackResource,
    context: InstallStepContext,
  ): Promise<ProviderOwnershipState> {
    this.contexts.push(context);
    return this.ownershipResult;
  }

  async rollback(
    step: InstallPlanStep,
    _resource: RollbackResource,
    context: InstallStepContext,
  ): Promise<void> {
    this.contexts.push(context);
    this.rolledBack.push(step.id);
    this.afterRollback?.();
  }

  async finalizeRollback(
    step: InstallPlanStep,
    _resource: RollbackResource,
    ownership: "absent" | "owned",
    context: InstallStepContext,
  ): Promise<void> {
    this.contexts.push(context);
    this.finalized.push({ stepId: step.id, ownership });
    if (this.failFinalizeOnce) {
      this.failFinalizeOnce = false;
      throw new Error("synthetic finalizer failure");
    }
  }

  async releaseCredential(): Promise<void> {
    this.released += 1;
  }

  resume(): void {
    this.blockApply = false;
    this.#resumeApply?.();
  }
}

function request() {
  return {
    installId: "install-synthetic",
    profile: "codex-hybrid" as const,
    spaceDisplayNames: ["Primary"],
    connectors: ["gmail" as const],
    clients: ["codex" as const],
  };
}

function fixture(driver = new SyntheticDriver(), state = new MemoryState()) {
  const clock = new FakeClock();
  return {
    clock,
    driver,
    state,
    engine: new InstallerEngine({
      driver,
      state,
      hasher: new StableHasher(),
      clock,
      ids: new FakeIds(),
      leaseDurationMs: 60_000,
    }),
  };
}

describe("installer engine", () => {
  it("builds a strict frozen plan and explicitly releases a cancelled session", async () => {
    const subject = fixture();
    const prepared = await subject.engine.prepare(request(), CREDENTIAL);

    expect(prepared.plan.planHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(prepared.plan.ownershipTag).toBe("memory-cortex:install-synthetic");
    expect(JSON.stringify(prepared)).not.toContain(CREDENTIAL.handle);
    expect(Object.isFrozen(prepared.plan)).toBe(true);
    expect(subject.driver.released).toBe(0);
    await subject.engine.releaseCredential(CREDENTIAL);
    expect(subject.driver.released).toBe(1);
  });

  it("recomputes the confirmed plan hash before any provider mutation", async () => {
    const subject = fixture();
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    const mutated = {
      ...plan,
      steps: plan.steps.map((step, index) =>
        index === 0 ? { ...step, reversible: !step.reversible } : step,
      ),
    };

    await expect(
      subject.engine.apply(mutated, plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "confirmation-mismatch" });
    expect(subject.driver.applied).toEqual([]);
    expect(subject.driver.released).toBe(1);
  });

  it("denies concurrent apply and rollback while an operation lease is live", async () => {
    const subject = fixture();
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    subject.driver.blockApply = true;
    const first = subject.engine.apply(plan, plan.planHash, CREDENTIAL);
    await subject.driver.applyStarted;

    await expect(
      subject.engine.apply(plan, plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "concurrent-install" });
    await expect(
      subject.engine.rollback(plan, plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "concurrent-install" });

    subject.driver.resume();
    await expect(first).resolves.toMatchObject({ status: "ready" });
  });

  it("heartbeats a verify lease beyond 60 seconds so another operation cannot reclaim it", async () => {
    vi.useFakeTimers();
    let resumeVerify: (() => void) | undefined;
    try {
      const subject = fixture();
      subject.driver.steps = [subject.driver.steps[0]!];
      const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
      await subject.engine.apply(plan, plan.planHash, CREDENTIAL);

      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        resumeVerify = resolve;
      });
      subject.driver.beforeVerify = async () => {
        markStarted();
        await blocked;
      };
      const verification = subject.engine.verify(
        plan,
        plan.planHash,
        CREDENTIAL,
      );
      await started;

      for (const milliseconds of [20_000, 20_000, 20_000, 5_001]) {
        subject.clock.advance(milliseconds);
        await vi.advanceTimersByTimeAsync(milliseconds);
      }
      expect(subject.clock.milliseconds).toBe(
        Date.parse("2026-07-12T18:01:05.001Z"),
      );
      await expect(
        subject.engine.apply(plan, plan.planHash, CREDENTIAL),
      ).rejects.toMatchObject({ code: "concurrent-install" });

      resumeVerify?.();
      resumeVerify = undefined;
      await expect(verification).resolves.toMatchObject({ status: "ready" });
      expect(subject.state.value?.operation).toBeUndefined();
    } finally {
      resumeVerify?.();
      vi.useRealTimers();
    }
  });

  it("reclaims an expired operation lease by CAS and resumes", async () => {
    const subject = fixture();
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    subject.state.value = {
      format: "memory-cortex/install-journal",
      version: 1,
      installId: plan.installId,
      planHash: plan.planHash,
      ownershipTag: plan.ownershipTag,
      status: "applying",
      revision: 0,
      completedStepIds: [],
      resources: [],
      providerReceipts: [],
      operation: {
        operationId: "stale-operation",
        kind: "apply",
        expiresAt: "2026-07-12T17:00:00.000Z",
      },
    };

    await expect(
      subject.engine.apply(plan, plan.planHash, CREDENTIAL),
    ).resolves.toMatchObject({ status: "ready" });
    expect(subject.state.value?.operation).toBeUndefined();
  });

  it("uses stable operation-specific keys across crash recovery", async () => {
    const subject = fixture();
    subject.driver.steps = [subject.driver.steps[0]!];
    subject.driver.failAfterSideEffectOnce = true;
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);

    await expect(
      subject.engine.apply(plan, plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "provisioning-failed" });
    await expect(
      subject.engine.apply(plan, plan.planHash, CREDENTIAL),
    ).resolves.toMatchObject({ status: "ready" });

    const applyKeys = subject.driver.contexts
      .filter(({ operation }) => operation === "apply")
      .map(({ idempotencyKey }) => idempotencyKey);
    const verifyKey = subject.driver.contexts.find(
      ({ operation }) => operation === "verify",
    )!.idempotencyKey;
    expect(new Set(applyKeys).size).toBe(1);
    expect(verifyKey).not.toBe(applyKeys[0]);
  });

  it("requires explicit update for a changed desired plan and converges once", async () => {
    const subject = fixture();
    const initial = await subject.engine.prepare(request(), CREDENTIAL);
    await subject.engine.apply(initial.plan, initial.plan.planHash, CREDENTIAL);
    subject.driver.steps = subject.driver.steps.map((step) =>
      step.id === "worker" ? { ...step, desiredHash: HASH_C } : step,
    );
    const changed = await subject.engine.prepare(request(), CREDENTIAL);

    await expect(
      subject.engine.apply(changed.plan, changed.plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "state-conflict" });
    expect(subject.driver.applyCounts).toEqual(
      new Map([
        ["database", 1],
        ["worker", 1],
      ]),
    );

    await expect(
      subject.engine.update(changed.plan, changed.plan.planHash, CREDENTIAL),
    ).resolves.toMatchObject({ status: "ready" });
    expect(subject.driver.applyCounts.get("database")).toBe(1);
    expect(subject.driver.applyCounts.get("worker")).toBe(2);
    expect(subject.state.value).toMatchObject({
      planHash: changed.plan.planHash,
      status: "ready",
      providerReceipts: [],
      resources: expect.arrayContaining([
        expect.objectContaining({ stepId: "worker", desiredHash: HASH_C }),
      ]),
    });

    await subject.engine.update(
      changed.plan,
      changed.plan.planHash,
      CREDENTIAL,
    );
    expect(subject.driver.applyCounts.get("worker")).toBe(2);
  });

  it("repairs an absent owned component without reapplying healthy steps", async () => {
    const subject = fixture();
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    await subject.engine.apply(plan, plan.planHash, CREDENTIAL);
    subject.driver.unverifiedSteps.add("worker");

    await expect(
      subject.engine.update(plan, plan.planHash, CREDENTIAL),
    ).resolves.toMatchObject({ status: "ready" });
    expect(subject.driver.applyCounts.get("database")).toBe(1);
    expect(subject.driver.applyCounts.get("worker")).toBe(2);
  });

  it.each(["foreign", "unknown"] as const)(
    "clears the repair lease after %s ownership and permits immediate retry",
    async (ownershipResult) => {
      const subject = fixture();
      const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
      await subject.engine.apply(plan, plan.planHash, CREDENTIAL);
      subject.driver.unverifiedSteps.add("worker");
      subject.driver.ownershipResult = ownershipResult;

      await expect(
        subject.engine.update(plan, plan.planHash, CREDENTIAL),
      ).rejects.toMatchObject({ code: "resource-collision" });
      expect(subject.state.value).toMatchObject({
        status: "failed",
        failureCode: "resource-collision",
      });
      expect(subject.state.value?.operation).toBeUndefined();

      subject.driver.ownershipResult = "owned";
      await expect(
        subject.engine.update(plan, plan.planHash, CREDENTIAL),
      ).resolves.toMatchObject({ status: "ready" });
      expect(subject.driver.applyCounts.get("database")).toBe(1);
      expect(subject.driver.applyCounts.get("worker")).toBe(2);
      expect(subject.state.value?.operation).toBeUndefined();
    },
  );

  it("refuses changed-plan reconciliation when exact ownership is foreign", async () => {
    const subject = fixture();
    const initial = await subject.engine.prepare(request(), CREDENTIAL);
    await subject.engine.apply(initial.plan, initial.plan.planHash, CREDENTIAL);
    subject.driver.steps = subject.driver.steps.map((step) =>
      step.id === "worker" ? { ...step, desiredHash: HASH_C } : step,
    );
    const changed = await subject.engine.prepare(request(), CREDENTIAL);
    subject.driver.ownershipResult = "foreign";

    await expect(
      subject.engine.update(changed.plan, changed.plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "resource-collision" });
    expect(subject.state.value).toMatchObject({
      planHash: initial.plan.planHash,
      status: "ready",
    });
    expect(subject.driver.applyCounts.get("worker")).toBe(1);
  });

  it("rolls back owned resources after the desired bundle changes", async () => {
    const subject = fixture();
    const initial = await subject.engine.prepare(request(), CREDENTIAL);
    await subject.engine.apply(initial.plan, initial.plan.planHash, CREDENTIAL);
    subject.driver.steps = subject.driver.steps.map((step) =>
      step.id === "worker" ? { ...step, desiredHash: HASH_C } : step,
    );
    const changed = await subject.engine.prepare(request(), CREDENTIAL);

    await expect(
      subject.engine.rollback(changed.plan, changed.plan.planHash, CREDENTIAL),
    ).resolves.toMatchObject({ status: "rolled-back" });
    expect(subject.driver.rolledBack).toEqual(["worker", "database"]);
    expect(subject.state.value).toMatchObject({
      planHash: changed.plan.planHash,
      status: "rolled-back",
      resources: [],
      providerReceipts: [],
    });
  });

  it("rolls back an exact provider receipt after apply crashes before final journal CAS", async () => {
    const subject = fixture();
    subject.driver.steps = [subject.driver.steps[0]!];
    subject.driver.failAfterSideEffectOnce = true;
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);

    await expect(
      subject.engine.apply(plan, plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "provisioning-failed" });
    expect(subject.state.value?.providerReceipts).toMatchObject([
      { stepId: "database", providerResourceId: "provider-database" },
    ]);

    await expect(
      subject.engine.rollback(plan, plan.planHash, CREDENTIAL),
    ).resolves.toMatchObject({ status: "rolled-back" });
    expect(subject.driver.rolledBack).toEqual(["database"]);
    expect(subject.state.value?.providerReceipts).toEqual([]);
  });

  it("treats confirmed absence as completed after remote delete beats journal CAS", async () => {
    const subject = fixture();
    subject.driver.steps = [subject.driver.steps[0]!];
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    await subject.engine.apply(plan, plan.planHash, CREDENTIAL);
    subject.driver.afterRollback = () => {
      subject.driver.ownershipResult = "absent";
      subject.state.rejectNext = true;
      subject.driver.afterRollback = null;
    };

    await expect(
      subject.engine.rollback(plan, plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "state-conflict" });
    subject.clock.advance(60_001);
    await expect(
      subject.engine.rollback(plan, plan.planHash, CREDENTIAL),
    ).resolves.toMatchObject({ status: "rolled-back" });
    expect(subject.driver.rolledBack).toEqual(["database"]);
    expect(subject.driver.finalized).toEqual([
      { stepId: "database", ownership: "owned" },
      { stepId: "database", ownership: "absent" },
    ]);
  });

  it("retains an absent provider target until local rollback finalization succeeds", async () => {
    const subject = fixture();
    subject.driver.steps = [subject.driver.steps[0]!];
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    await subject.engine.apply(plan, plan.planHash, CREDENTIAL);
    subject.driver.ownershipResult = "absent";
    subject.driver.failFinalizeOnce = true;

    await expect(
      subject.engine.rollback(plan, plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "rollback-failed" });
    expect(subject.driver.rolledBack).toEqual([]);
    expect(subject.state.value?.resources).toHaveLength(1);

    subject.clock.advance(60_001);
    await expect(
      subject.engine.rollback(plan, plan.planHash, CREDENTIAL),
    ).resolves.toMatchObject({ status: "rolled-back" });
    expect(subject.driver.finalized).toEqual([
      { stepId: "database", ownership: "absent" },
      { stepId: "database", ownership: "absent" },
    ]);
  });

  it("never deletes adopted resources and reports rollback-incomplete", async () => {
    const driver = new SyntheticDriver();
    driver.steps = [{ ...driver.steps[0]!, action: "adopt", reversible: true }];
    const subject = fixture(driver);
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    await subject.engine.apply(plan, plan.planHash, CREDENTIAL);

    const result = await subject.engine.rollback(
      plan,
      plan.planHash,
      CREDENTIAL,
    );
    expect(result.status).toBe("rollback-incomplete");
    expect(result.remainingResources).toHaveLength(1);
    expect(driver.rolledBack).toEqual([]);
  });

  it("fails closed when live ownership verification rejects a resource", async () => {
    const subject = fixture();
    subject.driver.steps = [subject.driver.steps[0]!];
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    await subject.engine.apply(plan, plan.planHash, CREDENTIAL);
    subject.driver.ownershipResult = "foreign";

    await expect(
      subject.engine.rollback(plan, plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "rollback-failed" });
    expect(subject.driver.rolledBack).toEqual([]);
    expect(subject.state.value).toMatchObject({ status: "failed" });
  });

  it("retains irreversible resources with an explicit incomplete result", async () => {
    const driver = new SyntheticDriver();
    driver.steps = [{ ...driver.steps[0]!, reversible: false }];
    const subject = fixture(driver);
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    await subject.engine.apply(plan, plan.planHash, CREDENTIAL);

    await expect(
      subject.engine.rollback(plan, plan.planHash, CREDENTIAL),
    ).resolves.toMatchObject({
      status: "rollback-incomplete",
      remainingResources: [{ origin: "created" }],
    });
  });

  it("restores updated resources with a distinct rollback key", async () => {
    const driver = new SyntheticDriver();
    driver.steps = [{ ...driver.steps[0]!, action: "update" }];
    const subject = fixture(driver);
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    await subject.engine.apply(plan, plan.planHash, CREDENTIAL);
    const result = await subject.engine.rollback(
      plan,
      plan.planHash,
      CREDENTIAL,
    );

    expect(result.status).toBe("rolled-back");
    expect(driver.rolledBack).toEqual(["database"]);
    const applyKey = driver.contexts.find(
      ({ operation }) => operation === "apply",
    )!.idempotencyKey;
    const rollbackKeys = driver.contexts
      .filter(({ operation }) => operation === "rollback")
      .map(({ idempotencyKey }) => idempotencyKey);
    expect(rollbackKeys).not.toContain(applyKey);
  });

  it("rejects updated resources without a restore snapshot", async () => {
    const driver = new SyntheticDriver();
    driver.steps = [{ ...driver.steps[0]!, action: "update" }];
    driver.omitRestoreToken = true;
    const subject = fixture(driver);
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);

    await expect(
      subject.engine.apply(plan, plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "provisioning-failed" });
    expect(subject.state.value).toMatchObject({
      status: "failed",
      failureCode: "provisioning-failed",
    });
  });

  it("clears stale failure metadata before reaching ready", async () => {
    const subject = fixture();
    subject.driver.steps = [subject.driver.steps[0]!];
    subject.driver.verifyResult = false;
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    await expect(
      subject.engine.apply(plan, plan.planHash, CREDENTIAL),
    ).rejects.toMatchObject({ code: "verification-failed" });
    expect(subject.state.value?.failureCode).toBe("verification-failed");

    subject.driver.verifyResult = true;
    await subject.engine.apply(plan, plan.planHash, CREDENTIAL);
    expect(subject.state.value).toMatchObject({ status: "ready" });
    expect(subject.state.value?.failureCode).toBeUndefined();
    expect(subject.state.value?.operation).toBeUndefined();
  });

  it("runs verify without reapplying resources", async () => {
    const subject = fixture();
    subject.driver.steps = [subject.driver.steps[0]!];
    const { plan } = await subject.engine.prepare(request(), CREDENTIAL);
    await subject.engine.apply(plan, plan.planHash, CREDENTIAL);
    const applied = [...subject.driver.applied];

    await expect(
      subject.engine.verify(plan, plan.planHash, CREDENTIAL),
    ).resolves.toMatchObject({ status: "ready" });
    expect(subject.driver.applied).toEqual(applied);
    expect(
      subject.driver.contexts.filter(({ operation }) => operation === "verify"),
    ).toHaveLength(2);
  });

  it("releases credentials after failed prepare and sanitizes provider errors", async () => {
    const subject = fixture();
    subject.driver.prerequisites = {
      checks: [
        {
          id: "service",
          status: "manual-required",
          blocking: true,
          reasonCode: "setup-required",
        },
      ],
    };

    let failure: unknown;
    try {
      await subject.engine.prepare(request(), CREDENTIAL);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(InstallerError);
    expect(failure).toMatchObject({ code: "prerequisite-unavailable" });
    expect(subject.driver.released).toBe(1);
  });
});
