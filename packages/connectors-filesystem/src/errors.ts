import { SourceConnectorError } from "@memory-cortex/connector-sdk";

export type FilesystemConnectorErrorCode =
  | "cancelled"
  | "configuration-invalid"
  | "cursor-invalid"
  | "permission-denied"
  | "provider-unavailable"
  | "response-invalid"
  | "response-too-large";

const MESSAGES: Readonly<Record<FilesystemConnectorErrorCode, string>> = {
  cancelled: "Filesystem connector operation was cancelled",
  "configuration-invalid": "Filesystem connector configuration is invalid",
  "cursor-invalid": "Filesystem connector cursor is invalid",
  "permission-denied": "Filesystem connector permission was denied",
  "provider-unavailable": "Filesystem source is unavailable",
  "response-invalid": "Filesystem source changed during its protected read",
  "response-too-large": "Filesystem change exceeded a safety limit",
};

export class FilesystemConnectorError extends SourceConnectorError {
  constructor(
    code: FilesystemConnectorErrorCode,
    retryable: boolean,
    readonly detail:
      | "consent-required"
      | "change-approval-mismatch"
      | "delete-circuit-breaker"
      | "empty-root"
      | "invalid"
      | "rewrite-circuit-breaker"
      | "root-device-changed"
      | "root-unavailable"
      | "scan-limit"
      | "source-raced" = "invalid",
  ) {
    super(code, retryable);
    this.message = MESSAGES[code];
    this.name = "FilesystemConnectorError";
    Object.freeze(this);
  }
}

export function filesystemError(
  code: FilesystemConnectorErrorCode,
  retryable = code === "provider-unavailable",
  detail: FilesystemConnectorError["detail"] = "invalid",
): FilesystemConnectorError {
  return new FilesystemConnectorError(code, retryable, detail);
}
