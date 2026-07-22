export {
  JMAP_CONNECTOR_MANIFEST,
  JMAP_CONNECTOR_TYPE,
  JmapMailConnector,
} from "./connector.js";
export { createJmapFetch, type JmapWebFetchOptions } from "./fetch.js";
export {
  JmapConnectorError,
  type JmapConnectorErrorCode,
  type JmapConnectorErrorDetail,
} from "./errors.js";
export { JMAP_CORE_CAPABILITY, JMAP_MAIL_CAPABILITY } from "./protocol.js";
export type {
  JmapAccessTokenProvider,
  JmapApprovedDeleteBatch,
  JmapConnectorConfig,
  JmapConnectorDependencies,
  JmapDeleteBatchApproval,
  JmapDeleteBatchProposal,
  JmapFetch,
  JmapFetchRequest,
  JmapFetchResponse,
  JmapResponseHeaders,
} from "./types.js";
