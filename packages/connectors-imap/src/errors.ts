import { SourceConnectorError } from "@memory-cortex/connector-sdk";

export type ImapConnectorErrorCode =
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

export type ImapConnectorErrorDetail = "delete-circuit-breaker" | "invalid";

const MESSAGES: Readonly<Record<ImapConnectorErrorCode, string>> = {
  "authentication-failed": "IMAP authentication failed",
  cancelled: "IMAP connector operation was cancelled",
  "configuration-invalid": "IMAP connector configuration is invalid",
  "cursor-expired": "IMAP folder cursor has expired",
  "cursor-invalid": "IMAP connector cursor is invalid",
  "hostile-link": "IMAP target is not allowed",
  "permission-denied": "IMAP permission or capability was denied",
  "provider-unavailable": "IMAP provider is unavailable",
  "response-invalid": "IMAP provider returned an invalid response",
  "response-too-large": "IMAP response exceeds the connector limit",
  throttled: "IMAP provider remained throttled",
};

export class ImapConnectorError extends SourceConnectorError {
  constructor(
    code: ImapConnectorErrorCode,
    retryable: boolean,
    retryAfterMs?: number,
    readonly detail: ImapConnectorErrorDetail = "invalid",
  ) {
    super(code, retryable, retryAfterMs);
    this.message = MESSAGES[code];
    this.name = "ImapConnectorError";
    Object.freeze(this);
  }
}

export function imapError(
  code: ImapConnectorErrorCode,
  retryable = code === "provider-unavailable" || code === "throttled",
  retryAfterMs?: number,
  detail: ImapConnectorErrorDetail = "invalid",
): ImapConnectorError {
  return new ImapConnectorError(code, retryable, retryAfterMs, detail);
}
