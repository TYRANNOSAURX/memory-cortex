import type { ConnectorCancellationSignal } from "@memory-cortex/connector-sdk";

import { notionError } from "./errors.js";

type CancellationResult<T> =
  | { readonly type: "cancelled" }
  | { readonly type: "error"; readonly error: unknown }
  | { readonly type: "value"; readonly value: T };

export function assertNotionActive(
  cancellation: ConnectorCancellationSignal,
  onCancel?: () => void,
): void {
  if (!cancellation.cancelled) return;
  invokeCleanup(onCancel);
  throw notionError("cancelled", false);
}

export async function awaitNotionCancellation<T>(
  operation: Promise<T>,
  cancellation: ConnectorCancellationSignal,
  onCancel?: () => void,
): Promise<T> {
  assertNotionActive(cancellation, onCancel);
  const result = await Promise.race<CancellationResult<T>>([
    operation.then<CancellationResult<T>, CancellationResult<T>>(
      (value) => ({ type: "value", value }),
      (error: unknown) => ({ type: "error", error }),
    ),
    cancellation.wait().then<CancellationResult<T>, CancellationResult<T>>(
      () => ({ type: "cancelled" }),
      () => ({ type: "cancelled" }),
    ),
  ]);
  if (result.type === "cancelled" || cancellation.cancelled) {
    invokeCleanup(onCancel);
    throw notionError("cancelled", false);
  }
  if (result.type === "error") throw result.error;
  return result.value;
}

function invokeCleanup(cleanup: (() => void) | undefined): void {
  try {
    cleanup?.();
  } catch {
    // Best effort only. Cancellation remains fixed and content-free.
  }
}
