import { SourceConnectorError } from "@memory-cortex/connector-sdk";

export type MicrosoftGraphConnectorErrorCode =
  | "authentication-failed"
  | "cancelled"
  | "configuration-invalid"
  | "cursor-expired"
  | "cursor-invalid"
  | "hostile-link"
  | "provider-unavailable"
  | "permission-denied"
  | "response-invalid"
  | "response-too-large"
  | "throttled";

export type MicrosoftGraphConnectorErrorDetail =
  "delete-circuit-breaker" | "invalid";

const MESSAGES: Readonly<Record<MicrosoftGraphConnectorErrorCode, string>> = {
  "authentication-failed": "Microsoft Graph authentication failed",
  cancelled: "Microsoft Graph connector operation was cancelled",
  "configuration-invalid": "Microsoft Graph connector configuration is invalid",
  "cursor-expired": "Microsoft Graph delta cursor has expired",
  "cursor-invalid": "Microsoft Graph connector cursor is invalid",
  "hostile-link": "Microsoft Graph continuation link is not allowed",
  "provider-unavailable": "Microsoft Graph is unavailable",
  "permission-denied": "Microsoft Graph permission was denied",
  "response-invalid": "Microsoft Graph returned an invalid response",
  "response-too-large": "Microsoft Graph response exceeds the configured limit",
  throttled: "Microsoft Graph request remained throttled",
};

/** Fixed-code error that never retains HTTP bodies, tokens, URLs, or causes. */
export class MicrosoftGraphConnectorError extends SourceConnectorError {
  constructor(
    code: MicrosoftGraphConnectorErrorCode,
    retryable: boolean,
    retryAfterMs?: number,
    readonly detail: MicrosoftGraphConnectorErrorDetail = "invalid",
  ) {
    super(code, retryable, retryAfterMs);
    this.message = MESSAGES[code];
    this.name = "MicrosoftGraphConnectorError";
    Object.freeze(this);
  }
}

export function graphError(
  code: MicrosoftGraphConnectorErrorCode,
  retryable = code === "provider-unavailable" || code === "throttled",
  retryAfterMs?: number,
  detail: MicrosoftGraphConnectorErrorDetail = "invalid",
): MicrosoftGraphConnectorError {
  return new MicrosoftGraphConnectorError(
    code,
    retryable,
    retryAfterMs,
    detail,
  );
}
