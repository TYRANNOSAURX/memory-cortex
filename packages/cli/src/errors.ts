export type CliRuntimeErrorCode =
  | "client-config-conflict"
  | "client-config-invalid"
  | "cloud-api-failed"
  | "cloud-collision"
  | "command-invalid"
  | "confirmation-required"
  | "connector-reauth-required"
  | "connector-unhealthy"
  | "credential-unavailable"
  | "deployment-unavailable"
  | "doctor-failed"
  | "folder-consent-drift"
  | "folder-consent-required"
  | "folder-change-approval-drift"
  | "folder-change-approval-required"
  | "folder-change-approval-reused"
  | "folder-identity-retired"
  | "folder-not-found"
  | "input-cancelled"
  | "input-invalid"
  | "isolation-failed"
  | "operation-failed"
  | "oauth-operation-failed"
  | "restore-consent-drift"
  | "restore-consent-required"
  | "snapshot-recovery-unavailable"
  | "state-busy"
  | "state-invalid"
  | "state-permissions"
  | "state-write-failed"
  | "verification-failed";

const MESSAGES: Readonly<Record<CliRuntimeErrorCode, string>> = {
  "client-config-conflict":
    "A client configuration entry is already owned by another command",
  "client-config-invalid": "A client configuration file is invalid or unsafe",
  "cloud-api-failed": "A Cloudflare operation failed",
  "cloud-collision": "A Cloudflare resource name is already in use",
  "command-invalid": "The command or its options are invalid",
  "confirmation-required": "The immutable plan has not been confirmed",
  "connector-reauth-required": "Connector authorization is required",
  "connector-unhealthy": "Connector synchronization is unhealthy",
  "credential-unavailable": "The process-local credential is unavailable",
  "deployment-unavailable": "The cloud deployment artifact is unavailable",
  "doctor-failed": "A diagnostic check failed",
  "folder-consent-drift":
    "The folder approval does not match the current roots and policy",
  "folder-consent-required":
    "Preview the folder and approve its exact binding digest first",
  "folder-change-approval-drift":
    "The folder change approval does not match the current target snapshot",
  "folder-change-approval-required":
    "Preview the pending folder changes and approve the exact digest first",
  "folder-change-approval-reused":
    "The folder change approval has already been consumed",
  "folder-identity-retired":
    "The local folder connector identity is permanently retired",
  "folder-not-found": "The local folder connector was not found",
  "input-cancelled": "The interactive input was cancelled",
  "input-invalid": "The noninteractive configuration is invalid",
  "isolation-failed": "The installed space isolation check failed",
  "operation-failed": "The requested operation failed",
  "oauth-operation-failed": "The OAuth provider operation failed",
  "restore-consent-drift":
    "The restore approval does not match the verified snapshot, recovered configuration, and target",
  "restore-consent-required":
    "Preview and approve the exact verified snapshot, recovered configuration, and target before activation",
  "snapshot-recovery-unavailable":
    "The snapshot does not contain an install recovery descriptor",
  "state-busy": "The installation state is busy",
  "state-invalid": "The installation state is invalid",
  "state-permissions": "The installation state permissions are unsafe",
  "state-write-failed": "The installation state could not be written",
  "verification-failed": "The requested verification failed",
};

export class CliRuntimeError extends Error {
  constructor(
    readonly code: CliRuntimeErrorCode,
    readonly retryable: boolean,
  ) {
    super(MESSAGES[code]);
    this.name = "CliRuntimeError";
    Object.freeze(this);
  }
}

export function cliError(
  code: CliRuntimeErrorCode,
  retryable = false,
): CliRuntimeError {
  return new CliRuntimeError(code, retryable);
}
