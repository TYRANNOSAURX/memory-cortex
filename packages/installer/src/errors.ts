import type { InstallerErrorCode } from "./types.js";

const MESSAGES: Readonly<Record<InstallerErrorCode, string>> = {
  "concurrent-install": "Another installation operation is active",
  "confirmation-mismatch": "The confirmed installation plan does not match",
  "credential-release-failed":
    "The provisioning credential could not be released",
  "invalid-plan": "The installation plan is invalid",
  "prerequisite-unavailable":
    "A required installation prerequisite is unavailable",
  "provisioning-failed": "Installation provisioning failed",
  "resource-collision": "A planned resource name is already in use",
  "rollback-failed": "Installation rollback failed",
  "state-conflict": "Installation state changed concurrently",
  "verification-failed": "Installation verification failed",
};

export class InstallerError extends Error {
  constructor(
    readonly code: InstallerErrorCode,
    readonly retryable: boolean,
  ) {
    super(MESSAGES[code]);
    this.name = "InstallerError";
    Object.freeze(this);
  }
}

export function installerError(
  code: InstallerErrorCode,
  retryable = false,
): InstallerError {
  return new InstallerError(code, retryable);
}
