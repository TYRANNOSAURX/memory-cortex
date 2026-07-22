/**
 * Transitional internal re-exports. Connector authors import these contracts
 * from `@memory-cortex/connector-sdk`; internal portable packages retain this
 * path while the Phase 3 migration is completed.
 */
export {
  AuthStateSchema,
  ConnectorAuthTypeSchema,
  ConnectorCapabilitySchema,
  ConnectorCheckpointSchema,
  ConnectorConfigSchema,
  ConnectorCursorSchema,
  ConnectorManifestSchema,
  SecretRefSchema,
  SourceConnectorError,
  SourceConnectorErrorCodeSchema,
  SourceDocSchema,
  SourceEventSchema,
  SourcePageSchema,
  parseSourceConnectorFailure,
  type AuthState,
  type ConnectorAuthType,
  type ConnectorAuthenticationContext,
  type ConnectorCancellationSignal,
  type ConnectorCapability,
  type ConnectorCheckpoint,
  type ConnectorConfig,
  type ConnectorCursor,
  type ConnectorManifest,
  type ConnectorPollContext,
  type SecretRef,
  type SourceConnector,
  type SourceConnectorErrorCode,
  type SourceConnectorFailure,
  type SourceDoc,
  type SourceEvent,
  type SourcePage,
} from "@memory-cortex/connector-sdk";
