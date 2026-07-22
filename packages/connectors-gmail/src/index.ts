export {
  GMAIL_CONNECTOR_MANIFEST,
  GMAIL_CONNECTOR_TYPE,
  GmailMailConnector,
} from "./connector.js";
export { GMAIL_ORIGIN } from "./config.js";
export {
  GmailConnectorError,
  type GmailConnectorErrorCode,
  type GmailConnectorErrorDetail,
} from "./errors.js";
export { createGmailFetch, type GmailWebFetchOptions } from "./fetch.js";
export type {
  GmailAccessTokenProvider,
  GmailApprovedDeleteBatch,
  GmailConnectorConfig,
  GmailConnectorDependencies,
  GmailDeleteBatchApproval,
  GmailDeleteBatchProposal,
  GmailFetch,
  GmailFetchRequest,
  GmailFetchResponse,
  GmailResponseHeaders,
} from "./types.js";
