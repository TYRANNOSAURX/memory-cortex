import { SourceConnectorError } from "@memory-cortex/connector-sdk";

export type CalDavConnectorErrorCode =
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

export type CalDavConnectorErrorDetail = "delete-circuit-breaker" | "invalid";

export class CalDavConnectorError extends SourceConnectorError {
  constructor(
    code: CalDavConnectorErrorCode,
    retryable: boolean,
    retryAfterMs?: number,
    readonly detail: CalDavConnectorErrorDetail = "invalid",
  ) {
    super(code, retryable, retryAfterMs);
    this.name = "CalDavConnectorError";
    Object.freeze(this);
  }
}

export function calDavError(
  code: CalDavConnectorErrorCode,
  retryable = code === "provider-unavailable" || code === "throttled",
  retryAfterMs?: number,
  detail: CalDavConnectorErrorDetail = "invalid",
): CalDavConnectorError {
  return new CalDavConnectorError(code, retryable, retryAfterMs, detail);
}
