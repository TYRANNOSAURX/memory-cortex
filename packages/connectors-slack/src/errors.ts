import {
  SourceConnectorError,
  type SourceConnectorErrorCode,
} from "@memory-cortex/connector-sdk";

export type SlackConnectorErrorCode = SourceConnectorErrorCode;
export type SlackConnectorErrorDetail = "delete-circuit-breaker" | "invalid";

const MESSAGES: Readonly<Record<SlackConnectorErrorCode, string>> = {
  "authentication-failed": "Slack authentication failed",
  cancelled: "Slack connector operation was cancelled",
  "configuration-invalid": "Slack connector configuration is invalid",
  "cursor-expired": "Slack connector cursor has expired",
  "cursor-invalid": "Slack connector cursor is invalid",
  "hostile-link": "Slack request target is not allowed",
  "permission-denied": "Slack permission was denied",
  "provider-unavailable": "Slack is unavailable",
  "response-invalid": "Slack returned an invalid response",
  "response-too-large": "Slack response exceeds the configured limit",
  throttled: "Slack request remained throttled",
};

/** Fixed-code error that retains no Slack body, URL, token, or raw cause. */
export class SlackConnectorError extends SourceConnectorError {
  constructor(
    code: SlackConnectorErrorCode,
    retryable: boolean,
    retryAfterMs?: number,
    readonly detail: SlackConnectorErrorDetail = "invalid",
  ) {
    super(code, retryable, retryAfterMs);
    this.message = MESSAGES[code];
    this.name = "SlackConnectorError";
    Object.freeze(this);
  }
}

export function slackError(
  code: SlackConnectorErrorCode,
  retryable = code === "provider-unavailable" || code === "throttled",
  retryAfterMs?: number,
  detail: SlackConnectorErrorDetail = "invalid",
): SlackConnectorError {
  return new SlackConnectorError(code, retryable, retryAfterMs, detail);
}
