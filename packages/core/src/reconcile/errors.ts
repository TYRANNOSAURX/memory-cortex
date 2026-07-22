export interface ReconcileOperationErrorOptions {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
}

/** Explicit, sanitized failure classification from an operation adapter. */
export class ReconcileOperationError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(options: ReconcileOperationErrorOptions) {
    super(options.message);
    this.name = "ReconcileOperationError";
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(options.code)) {
      throw new TypeError("error code must be a safe machine identifier");
    }
    if (
      options.retryAfterMs !== undefined &&
      (!Number.isSafeInteger(options.retryAfterMs) || options.retryAfterMs < 0)
    ) {
      throw new TypeError("retryAfterMs must be a nonnegative safe integer");
    }
    this.code = options.code;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export interface ClassifiedFailure {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
}

export function classifyReconcileFailure(error: unknown): ClassifiedFailure {
  if (error instanceof ReconcileOperationError) {
    return {
      code: error.code,
      message: "Reconcile operation failed",
      retryable: error.retryable,
      ...(error.retryAfterMs === undefined
        ? {}
        : { retryAfterMs: error.retryAfterMs }),
    };
  }
  return {
    code: "operation-failed",
    message: "Reconcile operation failed",
    retryable: true,
  };
}
