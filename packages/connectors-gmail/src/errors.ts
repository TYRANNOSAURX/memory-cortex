import { SourceConnectorError } from "@memory-cortex/connector-sdk";

export type GmailConnectorErrorCode =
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

export type GmailConnectorErrorDetail = "delete-circuit-breaker" | "invalid";

const MESSAGES: Readonly<Record<GmailConnectorErrorCode, string>> = {
  "authentication-failed": "Gmail authentication failed",
  cancelled: "Gmail connector operation was cancelled",
  "configuration-invalid": "Gmail connector configuration is invalid",
  "cursor-expired": "Gmail history cursor has expired",
  "cursor-invalid": "Gmail connector cursor is invalid",
  "hostile-link": "Gmail request is not allowed",
  "permission-denied": "Gmail permission was denied",
  "provider-unavailable": "Gmail is unavailable",
  "response-invalid": "Gmail returned an invalid response",
  "response-too-large": "Gmail response exceeds the configured limit",
  throttled: "Gmail request remained throttled",
};

export class GmailConnectorError extends SourceConnectorError {
  constructor(
    code: GmailConnectorErrorCode,
    retryable: boolean,
    retryAfterMs?: number,
    readonly detail: GmailConnectorErrorDetail = "invalid",
  ) {
    super(code, retryable, retryAfterMs);
    this.message = MESSAGES[code];
    this.name = "GmailConnectorError";
    Object.freeze(this);
  }
}

export function gmailError(
  code: GmailConnectorErrorCode,
  retryable = code === "provider-unavailable" || code === "throttled",
  retryAfterMs?: number,
  detail: GmailConnectorErrorDetail = "invalid",
): GmailConnectorError {
  return new GmailConnectorError(code, retryable, retryAfterMs, detail);
}
