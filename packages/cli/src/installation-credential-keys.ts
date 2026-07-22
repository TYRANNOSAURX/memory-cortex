import { cliError } from "./errors.js";

/** Installation-owned local key used to authenticate the edge/core envelope. */
export function cloudRuntimeInternalCredentialKey(installId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(installId))
    throw cliError("client-config-invalid");
  return `install.${installId}.internal-envelope`;
}
