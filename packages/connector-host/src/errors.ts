export type ConnectorHostErrorCode =
  | "authentication-failed"
  | "authentication-state-invalid"
  | "cancelled"
  | "checkpoint-unavailable"
  | "commit-ambiguous"
  | "configuration-invalid"
  | "cursor-expired"
  | "deadline-exceeded"
  | "event-budget-exceeded"
  | "internal"
  | "manifest-invalid"
  | "page-budget-exceeded"
  | "page-invalid"
  | "page-rejected"
  | "page-timeout"
  | "page-too-large"
  | "permission-denied"
  | "provider-unavailable"
  | "throttled";

const MESSAGES: Readonly<Record<ConnectorHostErrorCode, string>> = {
  "authentication-failed": "Connector authentication failed",
  "authentication-state-invalid": "Connector authentication state is invalid",
  cancelled: "Connector operation was cancelled",
  "checkpoint-unavailable": "Connector checkpoint storage is unavailable",
  "commit-ambiguous": "Connector page commit has an ambiguous result",
  "configuration-invalid": "Connector host configuration is invalid",
  "cursor-expired": "Connector cursor has expired",
  "deadline-exceeded": "Connector operation deadline was exceeded",
  "event-budget-exceeded": "Connector event budget was exceeded",
  internal: "Connector host operation failed",
  "manifest-invalid": "Connector manifest is invalid or incompatible",
  "page-budget-exceeded": "Connector page budget was exceeded",
  "page-invalid": "Connector page is invalid",
  "page-rejected": "Connector page was rejected",
  "page-timeout": "Connector page polling timed out",
  "page-too-large": "Connector page exceeds the configured resource budget",
  "permission-denied": "Connector permission was denied",
  "provider-unavailable": "Connector provider is unavailable",
  throttled: "Connector provider remained throttled",
};

/** A fixed-code boundary error. It deliberately retains no provider cause. */
export class ConnectorHostError extends Error {
  constructor(
    readonly code: ConnectorHostErrorCode,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(MESSAGES[code]);
    if (
      retryAfterMs !== undefined &&
      (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0)
    ) {
      throw new TypeError("retryAfterMs must be a non-negative safe integer");
    }
    this.name = "ConnectorHostError";
    Object.freeze(this);
  }
}

export function hostError(
  code: ConnectorHostErrorCode,
  retryable = retryableByDefault(code),
  retryAfterMs?: number,
): ConnectorHostError {
  return new ConnectorHostError(code, retryable, retryAfterMs);
}

export function hostErrorFromSourceFailure(
  error: SourceConnectorFailure,
  phase: "authenticate" | "poll",
): ConnectorHostError {
  let code: ConnectorHostErrorCode;
  if (phase === "authenticate") {
    switch (error.code) {
      case "authentication-failed":
      case "cancelled":
      case "configuration-invalid":
      case "permission-denied":
      case "provider-unavailable":
      case "throttled":
        code = error.code;
        break;
      default:
        code = "authentication-failed";
    }
  } else {
    switch (error.code) {
      case "cancelled":
        code = "cancelled";
        break;
      case "configuration-invalid":
        code = "configuration-invalid";
        break;
      case "cursor-invalid":
      case "hostile-link":
      case "response-invalid":
      case "response-too-large":
        code = "page-invalid";
        break;
      case "authentication-failed":
      case "cursor-expired":
      case "permission-denied":
      case "provider-unavailable":
      case "throttled":
        code = error.code;
        break;
      default:
        code = "provider-unavailable";
    }
  }
  const retryable =
    code === "cancelled" ||
    code === "configuration-invalid" ||
    code === "page-invalid"
      ? false
      : error.retryable;
  return hostError(code, retryable, retryable ? error.retryAfterMs : undefined);
}

function retryableByDefault(code: ConnectorHostErrorCode): boolean {
  return (
    code === "authentication-failed" ||
    code === "checkpoint-unavailable" ||
    code === "commit-ambiguous" ||
    code === "page-timeout" ||
    code === "provider-unavailable" ||
    code === "throttled"
  );
}
import type { SourceConnectorFailure } from "@memory-cortex/connector-sdk";
