import {
  parseSourceConnectorFailure,
  type SourceConnectorFailure,
} from "@memory-cortex/connector-sdk";
import type { Clock } from "@memory-cortex/contracts";

import {
  ConnectorHostError,
  hostError,
  type ConnectorHostErrorCode,
} from "./errors.js";
import type { ConnectorCancellationSignal } from "./types.js";

export const NEVER_CANCELLED: ConnectorCancellationSignal = Object.freeze({
  cancelled: false,
  wait: () => new Promise<void>(() => undefined),
});

interface BoundaryOptions {
  readonly clock: Clock;
  readonly cancellation: ConnectorCancellationSignal;
  readonly deadlineMs: number;
  readonly operationTimeoutMs: number;
  readonly timeoutCode: ConnectorHostErrorCode;
  readonly rejectionCode: ConnectorHostErrorCode;
  /** Cancels the provider operation when this boundary stops waiting. */
  readonly cancelOperation?: (() => void) | undefined;
}

export interface HostCancellationController {
  readonly signal: ConnectorCancellationSignal;
  cancel(): void;
}

export function linkedCancellation(
  parent: ConnectorCancellationSignal,
): HostCancellationController {
  let cancelled = parent.cancelled;
  let resolveWait: (() => void) | undefined;
  const waited = new Promise<void>((resolve) => {
    resolveWait = resolve;
  });
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    resolveWait?.();
  };
  if (cancelled) resolveWait?.();
  else {
    void Promise.resolve()
      .then(() => parent.wait())
      .then(cancel, cancel);
  }
  return Object.freeze({
    signal: Object.freeze({
      get cancelled() {
        return cancelled || parent.cancelled;
      },
      wait: () => waited,
    }),
    cancel,
  });
}

type BoundaryResult<T> =
  | { readonly type: "cancelled" }
  | { readonly type: "deadline" }
  | {
      readonly type: "rejected";
      readonly error: ConnectorHostError | SourceConnectorFailure | null;
    }
  | { readonly type: "timeout" }
  | { readonly type: "value"; readonly value: T };

export async function awaitBoundary<T>(
  operation: () => Promise<T>,
  options: BoundaryOptions,
): Promise<T> {
  if (options.cancellation.cancelled) throw hostError("cancelled", false);
  const remainingMs = options.deadlineMs - options.clock.now().getTime();
  if (remainingMs <= 0) throw hostError("deadline-exceeded", false);
  const waitMs = Math.min(remainingMs, options.operationTimeoutMs);
  const timeoutType =
    remainingMs <= options.operationTimeoutMs ? "deadline" : "timeout";
  let pending: Promise<T>;
  try {
    pending = Promise.resolve(operation());
  } catch (error) {
    pending = Promise.reject(error);
  }

  const result = await Promise.race<BoundaryResult<T>>([
    pending.then<BoundaryResult<T>, BoundaryResult<T>>(
      (value) => ({ type: "value", value }),
      (error: unknown) => ({
        type: "rejected",
        error: safeBoundaryError(error),
      }),
    ),
    options.clock.sleep(waitMs).then<BoundaryResult<T>, BoundaryResult<T>>(
      () => ({ type: timeoutType }),
      () => ({ type: "rejected", error: null }),
    ),
    options.cancellation.wait().then<BoundaryResult<T>, BoundaryResult<T>>(
      () => ({ type: "cancelled" }),
      () => ({ type: "cancelled" }),
    ),
  ]);

  if (options.cancellation.cancelled) {
    options.cancelOperation?.();
    throw hostError("cancelled", false);
  }

  switch (result.type) {
    case "value":
      return result.value;
    case "cancelled":
      options.cancelOperation?.();
      throw hostError("cancelled", false);
    case "deadline":
      options.cancelOperation?.();
      throw hostError("deadline-exceeded", false);
    case "timeout":
      options.cancelOperation?.();
      throw hostError(options.timeoutCode);
    case "rejected":
      if (result.error !== null) throw result.error;
      options.cancelOperation?.();
      throw hostError(options.rejectionCode);
  }
}

/** Preserve only fixed-code boundary errors; raw provider causes are discarded. */
function safeBoundaryError(
  error: unknown,
): ConnectorHostError | SourceConnectorFailure | null {
  if (error instanceof ConnectorHostError) return error;
  return parseSourceConnectorFailure(error);
}

export async function awaitBackoff(
  milliseconds: number,
  clock: Clock,
  cancellation: ConnectorCancellationSignal,
  deadlineMs: number,
): Promise<void> {
  if (cancellation.cancelled) throw hostError("cancelled", false);
  const remainingMs = deadlineMs - clock.now().getTime();
  if (remainingMs <= 0) throw hostError("deadline-exceeded", false);
  const waitMs = Math.min(milliseconds, remainingMs);
  const result = await Promise.race([
    Promise.resolve()
      .then(() => clock.sleep(waitMs))
      .then(
        () => "elapsed" as const,
        () => "failed" as const,
      ),
    cancellation.wait().then(
      () => "cancelled" as const,
      () => "cancelled" as const,
    ),
  ]);
  if (cancellation.cancelled || result === "cancelled") {
    throw hostError("cancelled", false);
  }
  if (result === "failed") throw hostError("internal", false);
  if (waitMs < milliseconds) throw hostError("deadline-exceeded", false);
}
