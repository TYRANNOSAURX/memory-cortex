import { rm } from "node:fs/promises";
import { join } from "node:path";

import {
  connectorSecretKey,
  NodeConnectorAuthStateStore,
} from "./connector-auth-state.js";
import { imapCredentialKey } from "./connector-authorization.js";
import type { PersistentCredentialPort } from "./cloudflare-driver.js";
import type { CliInstallConfig } from "./config.js";

/**
 * Deletes only keys whose names are deterministically scoped to this install.
 * The auth pointer is retained until every key deletion succeeds so a failed
 * uninstall can safely resume.
 */
export async function removeConnectorInstallationState(options: {
  readonly config: CliInstallConfig;
  readonly stateDirectory: string;
  readonly persistentCredentials: PersistentCredentialPort;
}): Promise<void> {
  const authPath = join(
    options.stateDirectory,
    `${options.config.installId}.connector-auth.json`,
  );
  const authState = new NodeConnectorAuthStateStore(authPath);
  const oauthRefs = await authState.ownedSecretRefs();
  // Keep the ownership journal intact until every provider deletion succeeds.
  // Live metadata pointers must remain covered by that journal, and retaining
  // it makes a partially completed uninstall safe to resume.
  for (const ref of oauthRefs)
    await options.persistentCredentials.delete(
      connectorSecretKey(options.config.installId, ref),
    );
  for (const connector of options.config.connectorConfigs) {
    if (connector.kind === "imap")
      await options.persistentCredentials.delete(
        imapCredentialKey(
          options.config.installId,
          connector.connectorInstanceId,
        ),
      );
  }
  await authState.removeFile();
  await rm(
    join(options.stateDirectory, "connector-cursors", options.config.installId),
    { recursive: true, force: true },
  );
}
