import { SourceConnectorError } from "@memory-cortex/connector-sdk";

export type NotionConnectorErrorCode =
  | "authentication-failed"
  | "cancelled"
  | "configuration-invalid"
  | "cursor-invalid"
  | "hostile-link"
  | "permission-denied"
  | "provider-unavailable"
  | "response-invalid"
  | "response-too-large"
  | "throttled";

export type NotionConnectorErrorDetail = "delete-circuit-breaker" | "invalid";

const MESSAGES: Readonly<Record<NotionConnectorErrorCode, string>> =
  Object.freeze({
    "authentication-failed": "Notion authentication failed",
    cancelled: "Notion connector operation was cancelled",
    "configuration-invalid": "Notion connector configuration is invalid",
    "cursor-invalid": "Notion connector cursor is invalid",
    "hostile-link": "Notion request link is not allowed",
    "permission-denied": "Notion permission was denied",
    "provider-unavailable": "Notion is unavailable",
    "response-invalid": "Notion returned an invalid response",
    "response-too-large": "Notion response exceeded the configured limit",
    throttled: "Notion request remained throttled",
  });

/** Fixed provider-neutral failure that never retains bodies, URLs, or causes. */
export class NotionConnectorError extends SourceConnectorError {
  constructor(
    code: NotionConnectorErrorCode,
    retryable: boolean,
    retryAfterMs?: number,
    readonly detail: NotionConnectorErrorDetail = "invalid",
  ) {
    super(code, retryable, retryAfterMs);
    this.message = MESSAGES[code];
    this.name = "NotionConnectorError";
    Object.freeze(this);
  }
}

export function notionError(
  code: NotionConnectorErrorCode,
  retryable = code === "provider-unavailable" || code === "throttled",
  retryAfterMs?: number,
  detail: NotionConnectorErrorDetail = "invalid",
): NotionConnectorError {
  return new NotionConnectorError(code, retryable, retryAfterMs, detail);
}
