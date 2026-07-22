import { isAbsolute } from "node:path";

import { LocalConnectorStateStore } from "@memory-cortex/adapters-local";
import {
  ConnectorHost,
  ConnectorHostError,
} from "@memory-cortex/connector-host";
import {
  LocalFilesystemConnector,
  previewFilesystemChanges,
} from "@memory-cortex/connectors-filesystem";

import { bindFolderChange, withApprovalState } from "./changes.js";
import {
  assertApprovalMatches,
  cloneConfig,
  previewLocalFolder,
} from "./consent.js";
import { LocalFolderRuntimeError, localFolderError } from "./errors.js";
import { LocalConnectorClock, LocalConnectorHasher } from "./platform.js";
import { LocalFolderExecutionState } from "./state.js";
import type {
  LocalFolderApprovalToken,
  LocalFolderChangePreviewOptions,
  LocalFolderChangeProposal,
  LocalFolderFailureCode,
  LocalFolderPauseReason,
  LocalFolderPreview,
  LocalFolderRuntimeStatus,
  LocalFolderSchedule,
  LocalFolderSyncResult,
  OpenLocalFolderRuntimeOptions,
} from "./types.js";

const DEFAULT_CHUNK_OPTIONS = Object.freeze({
  targetChars: 4_000,
  maxChars: 6_000,
  overlapChars: 400,
});

export interface LocalFolderRuntime {
  readonly connectorInstanceId: string;
  status(): LocalFolderRuntimeStatus;
  setSchedule(schedule: LocalFolderSchedule): void;
  sync(): Promise<LocalFolderSyncResult>;
  syncIfDue(): Promise<LocalFolderSyncResult>;
  changes(
    options?: LocalFolderChangePreviewOptions,
  ): Promise<LocalFolderChangeProposal | null>;
  approveChange(approvalDigest: string): Promise<void>;
  reapprove(token: LocalFolderApprovalToken): Promise<void>;
  close(): Promise<void>;
}

export async function openLocalFolderRuntime(
  options: OpenLocalFolderRuntimeOptions,
): Promise<LocalFolderRuntime> {
  if (!isAbsolute(options.root)) {
    throw localFolderError("configuration-invalid");
  }
  const config = cloneConfig(options.config);
  const clock = options.clock ?? new LocalConnectorClock();
  const hasher = options.hasher ?? new LocalConnectorHasher();
  const now = safeNow(clock);
  const executionState = new LocalFolderExecutionState({
    root: options.root,
    spaceId: options.target.space.spaceId,
    connectorId: config.connectorInstanceId,
  });
  try {
    if (!executionState.exists()) {
      const preview = await previewLocalFolder(options.target.space, config);
      assertApprovalMatches(preview, options.approval);
    }
    executionState.ensure(options.approval, options.schedule, now);
    return new LocalFolderRuntimeImpl({
      root: options.root,
      target: options.target,
      config,
      approval: options.approval,
      clock,
      hasher,
      chunkOptions: options.chunkOptions ?? DEFAULT_CHUNK_OPTIONS,
      executionState,
    });
  } catch (error) {
    executionState.close();
    throw error;
  }
}

interface RuntimeDependencies {
  readonly root: string;
  readonly target: OpenLocalFolderRuntimeOptions["target"];
  readonly config: ReturnType<typeof cloneConfig>;
  readonly approval: LocalFolderApprovalToken;
  readonly clock: NonNullable<OpenLocalFolderRuntimeOptions["clock"]>;
  readonly hasher: NonNullable<OpenLocalFolderRuntimeOptions["hasher"]>;
  readonly chunkOptions: NonNullable<
    OpenLocalFolderRuntimeOptions["chunkOptions"]
  >;
  readonly executionState: LocalFolderExecutionState;
}

class LocalFolderRuntimeImpl implements LocalFolderRuntime {
  readonly connectorInstanceId: string;
  readonly #root: string;
  readonly #target: RuntimeDependencies["target"];
  readonly #config: RuntimeDependencies["config"];
  readonly #clock: RuntimeDependencies["clock"];
  readonly #hasher: RuntimeDependencies["hasher"];
  readonly #chunkOptions: RuntimeDependencies["chunkOptions"];
  readonly #executionState: LocalFolderExecutionState;
  #approval: LocalFolderApprovalToken;
  #closed = false;
  #tail: Promise<void> = Promise.resolve();

  constructor(dependencies: RuntimeDependencies) {
    this.connectorInstanceId = dependencies.config.connectorInstanceId;
    this.#root = dependencies.root;
    this.#target = dependencies.target;
    this.#config = dependencies.config;
    this.#clock = dependencies.clock;
    this.#hasher = dependencies.hasher;
    this.#chunkOptions = dependencies.chunkOptions;
    this.#executionState = dependencies.executionState;
    this.#approval = dependencies.approval;
  }

  status(): LocalFolderRuntimeStatus {
    this.#assertOpen();
    return this.#executionState.status();
  }

  setSchedule(schedule: LocalFolderSchedule): void {
    this.#assertOpen();
    this.#executionState.setSchedule(schedule, safeNow(this.#clock));
  }

  sync(): Promise<LocalFolderSyncResult> {
    return this.#enqueue(() => this.#sync(false));
  }

  syncIfDue(): Promise<LocalFolderSyncResult> {
    return this.#enqueue(() => this.#sync(true));
  }

  changes(
    options: LocalFolderChangePreviewOptions = {},
  ): Promise<LocalFolderChangeProposal | null> {
    return this.#enqueue(() => this.#previewChanges(options));
  }

  approveChange(approvalDigest: string): Promise<void> {
    return this.#enqueue(async () => {
      this.#executionState.approvePendingChange(
        approvalDigest,
        safeNow(this.#clock),
      );
    });
  }

  reapprove(token: LocalFolderApprovalToken): Promise<void> {
    return this.#enqueue(async () => {
      const preview = await previewLocalFolder(
        this.#target.space,
        this.#config,
      );
      assertApprovalMatches(preview, token);
      this.#executionState.reapprove(token, safeNow(this.#clock));
      this.#approval = deepFreeze(structuredClone(token));
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#tail.catch(() => undefined);
    this.#executionState.close();
  }

  async #sync(scheduledOnly: boolean): Promise<LocalFolderSyncResult> {
    const before = this.#executionState.read();
    if (before.state === "retiring") {
      throw localFolderError("connector-retiring");
    }
    if (before.state === "retired") {
      throw localFolderError("connector-retired");
    }
    if (before.state === "paused" && before.pauseReason !== null) {
      const pending = this.#executionState.pendingChange();
      if (
        before.pauseReason !== "source-change-safety" ||
        pending?.approvalState !== "approved"
      ) {
        return paused(this.connectorInstanceId, before.pauseReason, pending);
      }
    }
    const now = safeNow(this.#clock);
    if (scheduledOnly && !before.scheduleEnabled) {
      return deepFreeze({
        formatVersion: 1 as const,
        outcome: "schedule-disabled" as const,
        connectorInstanceId: this.connectorInstanceId,
        nextRunAt: null,
      });
    }
    if (
      scheduledOnly &&
      before.nextScanMs !== null &&
      before.nextScanMs > now
    ) {
      return deepFreeze({
        formatVersion: 1 as const,
        outcome: "not-due" as const,
        connectorInstanceId: this.connectorInstanceId,
        nextRunAt: new Date(before.nextScanMs).toISOString(),
      });
    }

    let preview: LocalFolderPreview;
    try {
      preview = await previewLocalFolder(this.#target.space, this.#config);
      assertApprovalMatches(preview, this.#approval);
    } catch (error) {
      if (
        error instanceof LocalFolderRuntimeError &&
        error.code === "source-unavailable"
      ) {
        if (before.lastCheckpointSequence !== null) {
          this.#executionState.pause("source-disappeared", now);
          return paused(this.connectorInstanceId, "source-disappeared");
        }
        this.#executionState.recordFailure(now);
        return failed(this.connectorInstanceId, "source-unavailable", true);
      }
      if (
        error instanceof LocalFolderRuntimeError &&
        error.code !== "consent-drift"
      ) {
        this.#executionState.recordFailure(now);
        return failed(this.connectorInstanceId, "configuration-invalid", false);
      }
      this.#executionState.pause("consent-drift", now);
      return paused(this.connectorInstanceId, "consent-drift");
    }

    const connectorState = new LocalConnectorStateStore({ root: this.#root });
    try {
      const checkpoint = await connectorState.load(
        this.#target.space,
        this.connectorInstanceId,
      );
      const sourceChange = await previewFilesystemChanges(
        this.#filesystemConfig(),
        checkpoint?.cursor ?? null,
      );
      const proposedChange = bindFolderChange(
        this.#target.space,
        this.#config,
        this.#approval,
        sourceChange,
      );
      const pendingChange = this.#executionState.pendingChange();
      let approvedTargetSnapshotDigest: string | null = null;
      if (
        pendingChange?.approvalState === "approved" &&
        pendingChange.targetSnapshotDigest ===
          proposedChange.targetSnapshotDigest
      ) {
        approvedTargetSnapshotDigest = pendingChange.targetSnapshotDigest;
      } else if (
        sourceChange.requiresApproval ||
        pendingChange !== null ||
        before.pauseReason === "source-change-safety"
      ) {
        const staged = this.#executionState.stagePendingChange(
          proposedChange,
          safeNow(this.#clock),
        );
        return paused(this.connectorInstanceId, "source-change-safety", staged);
      }
      const connector = new LocalFilesystemConnector({
        config: this.#filesystemConfig(),
        clock: this.#clock,
        ...(approvedTargetSnapshotDigest === null
          ? {}
          : {
              approvedChange: {
                approved: true as const,
                targetSnapshotDigest: approvedTargetSnapshotDigest,
              },
            }),
      });
      const maxEventsPerPage = this.#config.maxEventsPerPage ?? 100;
      const maxFileBytes = this.#config.maxFileBytes ?? 2_000_000;
      const host = new ConnectorHost({
        space: this.#target.space,
        connector,
        connectorState,
        writer: this.#target.writer,
        hasher: this.#hasher,
        clock: this.#clock,
        chunkOptions: this.#chunkOptions,
        limits: {
          maxAttempts: 1,
          maxEventsPerPage,
          maxEventsPerRun: Math.max(5_000, maxEventsPerPage * 100),
          maxPageChars: Math.max(4_000_000, maxFileBytes + 100_000),
          maxSourceChars: Math.max(2_000_000, maxFileBytes + 10_000),
        },
      });
      await host.authenticate({
        config: {
          connectorInstanceId: this.connectorInstanceId,
          settings: {},
        },
      });
      const result = await host.run();
      if (result.stopReason !== undefined) {
        this.#executionState.recordFailure(safeNow(this.#clock));
        return failed(this.connectorInstanceId, "sync-failed", false);
      }
      if (approvedTargetSnapshotDigest === null) {
        this.#executionState.recordSuccess(
          safeNow(this.#clock),
          result.lastCheckpointSequence,
        );
      } else {
        this.#executionState.completePendingChange(
          approvedTargetSnapshotDigest,
          safeNow(this.#clock),
          result.lastCheckpointSequence,
        );
      }
      return deepFreeze({
        formatVersion: 1 as const,
        outcome: "synced" as const,
        connectorInstanceId: this.connectorInstanceId,
        pagesCommitted: result.pagesCommitted,
        eventsCommitted: result.eventsCommitted,
        sourcesQuarantined: result.sourcesQuarantined,
        lastCheckpointSequence: result.lastCheckpointSequence,
        attempts: result.attempts,
        nextRunAt: this.#executionState.status().schedule.nextRunAt,
      });
    } catch (error) {
      const action = classifyHostFailure(
        error,
        preview,
        before.lastCheckpointSequence,
      );
      const failedAt = safeNow(this.#clock);
      if (action.type === "pause") {
        if (
          action.reason === "source-change-safety" &&
          this.#executionState.pendingChange()?.approvalState === "approved"
        ) {
          try {
            const refreshed = await this.#analyzeChanges(connectorState, {});
            const staged = this.#executionState.stagePendingChange(
              refreshed,
              failedAt,
            );
            return paused(
              this.connectorInstanceId,
              "source-change-safety",
              staged,
            );
          } catch {
            // The stable paused state below is safer than retaining a stale
            // approval when the changed source cannot be assessed.
          }
        }
        this.#executionState.pause(action.reason, failedAt);
        return paused(
          this.connectorInstanceId,
          action.reason,
          this.#executionState.pendingChange(),
        );
      }
      this.#executionState.recordFailure(failedAt);
      return failed(this.connectorInstanceId, action.code, action.retryable);
    } finally {
      connectorState.close();
    }
  }

  async #previewChanges(
    options: LocalFolderChangePreviewOptions,
  ): Promise<LocalFolderChangeProposal | null> {
    const current = this.#executionState.read();
    if (current.state === "retiring") {
      throw localFolderError("connector-retiring");
    }
    if (current.state === "retired") {
      throw localFolderError("connector-retired");
    }
    const connectorState = new LocalConnectorStateStore({ root: this.#root });
    try {
      const proposal = await this.#analyzeChanges(connectorState, options);
      const pending = this.#executionState.pendingChange();
      if (!proposal.reasons.length && pending === null) return null;
      const stored = this.#executionState.stagePendingChange(
        proposal,
        safeNow(this.#clock),
      );
      return proposal.pathSamples === undefined
        ? stored
        : withApprovalState(proposal, stored.approvalState);
    } finally {
      connectorState.close();
    }
  }

  async #analyzeChanges(
    connectorState: LocalConnectorStateStore,
    options: LocalFolderChangePreviewOptions,
  ): Promise<LocalFolderChangeProposal> {
    const checkpoint = await connectorState.load(
      this.#target.space,
      this.connectorInstanceId,
    );
    const source = await previewFilesystemChanges(
      this.#filesystemConfig(),
      checkpoint?.cursor ?? null,
      options,
    );
    return bindFolderChange(
      this.#target.space,
      this.#config,
      this.#approval,
      source,
    );
  }

  #filesystemConfig() {
    return {
      ...this.#config,
      consent: {
        approved: true as const,
        policyFingerprint: this.#approval.policyFingerprint,
      },
    };
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.#assertOpen();
    const pending = this.#tail.then(operation, operation);
    this.#tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  #assertOpen(): void {
    if (this.#closed) throw localFolderError("closed");
  }
}

type FailureAction =
  | { readonly type: "pause"; readonly reason: LocalFolderPauseReason }
  | {
      readonly type: "fail";
      readonly code: LocalFolderFailureCode;
      readonly retryable: boolean;
    };

function classifyHostFailure(
  error: unknown,
  preview: LocalFolderPreview,
  lastCheckpointSequence: number | null,
): FailureAction {
  if (!(error instanceof ConnectorHostError)) {
    return { type: "fail", code: "sync-failed", retryable: false };
  }
  if (
    error.code === "page-invalid" ||
    error.code === "page-too-large" ||
    error.code === "event-budget-exceeded"
  ) {
    return { type: "pause", reason: "source-change-safety" };
  }
  const includedFiles = preview.roots.reduce(
    (total, root) => total + root.includedFiles,
    0,
  );
  if (
    (error.code === "provider-unavailable" ||
      error.code === "permission-denied") &&
    lastCheckpointSequence !== null &&
    includedFiles === 0
  ) {
    return { type: "pause", reason: "source-disappeared" };
  }
  if (error.code === "permission-denied") {
    return { type: "pause", reason: "consent-drift" };
  }
  switch (error.code) {
    case "cancelled":
      return { type: "fail", code: "cancelled", retryable: false };
    case "checkpoint-unavailable":
      return {
        type: "fail",
        code: "checkpoint-unavailable",
        retryable: true,
      };
    case "commit-ambiguous":
      return { type: "fail", code: "commit-ambiguous", retryable: true };
    case "configuration-invalid":
    case "authentication-state-invalid":
    case "manifest-invalid":
    case "page-budget-exceeded":
    case "page-rejected":
      return {
        type: "fail",
        code: "configuration-invalid",
        retryable: false,
      };
    case "deadline-exceeded":
    case "page-timeout":
      return { type: "fail", code: "deadline-exceeded", retryable: true };
    case "authentication-failed":
    case "cursor-expired":
    case "provider-unavailable":
    case "throttled":
      return { type: "fail", code: "source-unavailable", retryable: true };
    case "internal":
      return { type: "fail", code: "sync-failed", retryable: false };
  }
}

function paused(
  connectorInstanceId: string,
  reason: LocalFolderPauseReason,
  pendingChange: LocalFolderChangeProposal | null = null,
): LocalFolderSyncResult {
  return deepFreeze({
    formatVersion: 1 as const,
    outcome: "paused" as const,
    connectorInstanceId,
    reason,
    reapprovalRequired: true as const,
    ...(pendingChange === null ? {} : { pendingChange }),
  });
}

function failed(
  connectorInstanceId: string,
  code: LocalFolderFailureCode,
  retryable: boolean,
): LocalFolderSyncResult {
  return deepFreeze({
    formatVersion: 1 as const,
    outcome: "failed" as const,
    connectorInstanceId,
    code,
    retryable,
  });
}

function safeNow(clock: { now(): Date }): number {
  const value = clock.now().getTime();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw localFolderError("configuration-invalid");
  }
  return value;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
