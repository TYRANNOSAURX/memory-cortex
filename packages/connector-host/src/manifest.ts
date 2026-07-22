import {
  ConnectorCompatibilityError,
  validateConnectorManifest,
  type ConnectorManifest,
  type SourceConnector,
} from "@memory-cortex/connector-sdk";

import { hostError } from "./errors.js";

const SAFE_INSTANCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u;

export function validateConnectorDefinition(
  connector: SourceConnector,
): ConnectorManifest {
  try {
    const manifest = validateConnectorManifest(connector.manifest);
    if (
      connector.connectorType !== manifest.connectorType ||
      !SAFE_INSTANCE_ID.test(connector.instanceId)
    ) {
      throw hostError("manifest-invalid", false);
    }
    return manifest;
  } catch (error) {
    if (error instanceof ConnectorCompatibilityError) throw error;
    throw hostError("manifest-invalid", false);
  }
}
