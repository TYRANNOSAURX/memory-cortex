export {
  SLACK_CONNECTOR_MANIFEST,
  SLACK_CONNECTOR_TYPE,
  SlackWorkspaceConnector,
  createSlackConnectorDefinition,
} from "./connector.js";
export {
  SLACK_ORIGIN,
  normalizeSlackSettings,
  parseSlackSettings,
  type NormalizedSlackSettings,
} from "./config.js";
export {
  SlackConnectorError,
  type SlackConnectorErrorCode,
  type SlackConnectorErrorDetail,
} from "./errors.js";
export { createSlackFetch, type SlackWebFetchOptions } from "./fetch.js";
export {
  channelExternalId,
  isSlackTimestamp,
  messageExternalId,
  normalizeSlackChannel,
  normalizeSlackMessage,
  slackTimestampToIso,
  type NormalizedSlackItem,
  type SlackSnapshotEntry,
} from "./normalize.js";
export type {
  SlackAccessTokenProvider,
  SlackApprovedDeleteBatch,
  SlackConnectorDefinitionOptions,
  SlackConnectorDependencies,
  SlackConnectorSettings,
  SlackDeleteBatchApproval,
  SlackDeleteBatchProposal,
  SlackFetch,
  SlackFetchRequest,
  SlackFetchResponse,
  SlackResponseHeaders,
} from "./types.js";
