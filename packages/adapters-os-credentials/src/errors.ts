export const CREDENTIAL_UNAVAILABLE_CODE = "credential-unavailable" as const;

/** Fixed, provider-neutral error that never retains command output or causes. */
export class CredentialUnavailableError extends Error {
  readonly code = CREDENTIAL_UNAVAILABLE_CODE;
  readonly retryable = false;

  constructor() {
    super("The process-local credential is unavailable");
    this.name = "CredentialUnavailableError";
    Object.freeze(this);
  }
}

export function credentialUnavailable(): CredentialUnavailableError {
  return new CredentialUnavailableError();
}

export function isCredentialUnavailableError(
  error: unknown,
): error is CredentialUnavailableError {
  return error instanceof CredentialUnavailableError;
}
