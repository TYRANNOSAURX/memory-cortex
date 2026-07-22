import { TimestampSchema } from "@memory-cortex/contracts";

import { LocalFolderExecutionState } from "./state.js";
import type {
  LocalFolderRetirementStateOptions,
  LocalFolderRuntimeStatus,
} from "./types.js";

/**
 * Durably disable scheduling and fence all future sync/reapproval before the
 * caller submits canonical source deletes. Repeating the same retirement ID is
 * idempotent; a different ID cannot reuse the connector identity.
 */
export function beginLocalFolderRetirement(
  options: LocalFolderRetirementStateOptions,
): LocalFolderRuntimeStatus {
  return withState(options, (state) => {
    const observedAt = timestampMilliseconds(options.observedAt);
    if (options.initialize !== undefined) {
      assertInitializationIdentity(options);
    }
    if (!state.exists()) {
      if (options.initialize === undefined) {
        throw new TypeError(
          "Local folder retirement requires configured initialization",
        );
      }
      state.ensure(
        options.initialize.approval,
        options.initialize.schedule,
        observedAt,
      );
    }
    state.beginRetirement(options.retirementId, observedAt);
    return state.status();
  });
}

function assertInitializationIdentity(
  options: LocalFolderRetirementStateOptions,
): void {
  const approval = options.initialize?.approval;
  if (
    typeof approval !== "object" ||
    approval === null ||
    Array.isArray(approval) ||
    approval.formatVersion !== 1 ||
    approval.approved !== true ||
    !/^[a-f0-9]{48}$/u.test(approval.approvalId) ||
    approval.spaceId !== options.spaceId ||
    approval.connectorInstanceId !== options.connectorInstanceId ||
    typeof approval.source !== "string" ||
    approval.source.length === 0 ||
    !/^[a-f0-9]{64}$/u.test(approval.policyFingerprint) ||
    !/^[a-f0-9]{64}$/u.test(approval.bindingDigest)
  ) {
    throw new TypeError("Local folder retirement identity is invalid");
  }
}

/** Mark the connector permanently retired only after source retirement converges. */
export function completeLocalFolderRetirement(
  options: LocalFolderRetirementStateOptions,
): LocalFolderRuntimeStatus {
  return withState(options, (state) => {
    state.completeRetirement(
      options.retirementId,
      timestampMilliseconds(options.observedAt),
    );
    return state.status();
  });
}

function timestampMilliseconds(value: string): number {
  const parsed = TimestampSchema.parse(value);
  const milliseconds = Date.parse(parsed);
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
    throw new TypeError("Local folder retirement timestamp is invalid");
  }
  return milliseconds;
}

export function readLocalFolderRetirementStatus(options: {
  readonly root: string;
  readonly spaceId: string;
  readonly connectorInstanceId: string;
}): LocalFolderRuntimeStatus {
  return withState(options, (state) => state.status());
}

function withState<T>(
  options: {
    readonly root: string;
    readonly spaceId: string;
    readonly connectorInstanceId: string;
  },
  operation: (state: LocalFolderExecutionState) => T,
): T {
  const state = new LocalFolderExecutionState({
    root: options.root,
    spaceId: options.spaceId,
    connectorId: options.connectorInstanceId,
  });
  try {
    return operation(state);
  } finally {
    state.close();
  }
}
