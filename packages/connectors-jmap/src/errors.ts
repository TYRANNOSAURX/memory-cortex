import { SourceConnectorError } from "@memory-cortex/connector-sdk";

export type JmapConnectorErrorCode =
  | "authentication-failed"
  | "cancelled"
  | "configuration-invalid"
  | "cursor-expired"
  | "cursor-invalid"
  | "hostile-link"
  | "permission-denied"
  | "provider-unavailable"
  | "response-invalid"
  | "response-too-large"
  | "throttled";

export type JmapConnectorErrorDetail = "delete-circuit-breaker" | "invalid";

const MESSAGES: Readonly<Record<JmapConnectorErrorCode, string>> =
  Object.freeze({
    "authentication-failed": "JMAP authentication failed",
    cancelled: "JMAP connector operation was cancelled",
    "configuration-invalid": "JMAP connector configuration is invalid",
    "cursor-expired": "JMAP Email state is no longer available",
    "cursor-invalid": "JMAP connector cursor is invalid",
    "hostile-link": "JMAP endpoint is not approved",
    "permission-denied": "JMAP permission was denied",
    "provider-unavailable": "JMAP provider is unavailable",
    "response-invalid": "JMAP provider returned an invalid response",
    "response-too-large": "JMAP response exceeds the configured limit",
    throttled: "JMAP provider remained throttled",
  });

/** Fixed-code error that never retains provider text, URLs, IDs, or tokens. */
export class JmapConnectorError extends SourceConnectorError {
  constructor(
    code: JmapConnectorErrorCode,
    retryable: boolean,
    retryAfterMs?: number,
    readonly detail: JmapConnectorErrorDetail = "invalid",
  ) {
    super(code, retryable, retryAfterMs);
    this.message = MESSAGES[code];
    this.name = "JmapConnectorError";
    Object.freeze(this);
  }
}

export function jmapError(
  code: JmapConnectorErrorCode,
  retryable = code === "provider-unavailable" || code === "throttled",
  retryAfterMs?: number,
  detail: JmapConnectorErrorDetail = "invalid",
): JmapConnectorError {
  return new JmapConnectorError(code, retryable, retryAfterMs, detail);
}
