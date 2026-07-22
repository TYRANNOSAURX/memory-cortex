export type LocalFolderRuntimeErrorCode =
  | "closed"
  | "configuration-invalid"
  | "connector-retired"
  | "connector-retiring"
  | "change-approval-drift"
  | "change-approval-required"
  | "change-approval-reused"
  | "consent-drift"
  | "consent-required"
  | "reapproval-token-reused"
  | "source-unavailable";

const MESSAGES: Readonly<Record<LocalFolderRuntimeErrorCode, string>> = {
  closed: "Local folder connector runtime is closed",
  "configuration-invalid": "Local folder connector configuration is invalid",
  "connector-retired":
    "Local folder connector identity was permanently retired",
  "connector-retiring": "Local folder connector retirement is in progress",
  "change-approval-drift":
    "Local folder change approval does not match the current proposal",
  "change-approval-required":
    "Local folder destructive change requires exact approval",
  "change-approval-reused":
    "Local folder change approval has already been consumed",
  "consent-drift":
    "Local folder connector consent does not match the current configuration",
  "consent-required": "Local folder connector consent is required",
  "reapproval-token-reused":
    "Local folder connector reapproval must use a new approval token",
  "source-unavailable": "Local folder source is unavailable",
};

/** Fixed-code error. It never retains a filesystem path or provider cause. */
export class LocalFolderRuntimeError extends Error {
  constructor(readonly code: LocalFolderRuntimeErrorCode) {
    super(MESSAGES[code]);
    this.name = "LocalFolderRuntimeError";
    Object.freeze(this);
  }
}

export function localFolderError(
  code: LocalFolderRuntimeErrorCode,
): LocalFolderRuntimeError {
  return new LocalFolderRuntimeError(code);
}
