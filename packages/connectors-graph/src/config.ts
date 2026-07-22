import type {
  MicrosoftGraphCloud,
  MicrosoftGraphConnectorConfig,
} from "./types.js";
import { MicrosoftGraphConnectorError, graphError } from "./errors.js";

export const MICROSOFT_GRAPH_ORIGINS: Readonly<
  Record<MicrosoftGraphCloud, string>
> = Object.freeze({
  global: "https://graph.microsoft.com",
  "us-gov-l4": "https://graph.microsoft.us",
  "us-gov-l5": "https://dod-graph.microsoft.us",
  china: "https://microsoftgraph.chinacloudapi.cn",
});

export interface NormalizedGraphConfig {
  readonly connectorInstanceId: string;
  readonly cloud: MicrosoftGraphCloud;
  readonly origin: string;
  readonly mailboxPath: string;
  readonly mailboxKey: string;
  readonly folderId: string;
  readonly source: string;
  readonly pageSize: number;
  readonly maxPagesPerPoll: number;
  readonly maxItemsPerPage: number;
  readonly maxBodyChars: number;
  readonly maxResponseBytes: number;
  readonly maxResponseChars: number;
  readonly maxThrottleRetries: number;
  readonly maxRetryAfterMs: number;
  readonly deleteCircuitBreakerThreshold: number;
  readonly routePath: string;
  readonly initialUrl: string;
}

const SAFE_CONNECTOR_ID = /^[a-z][a-z0-9.-]{1,127}$/u;
const CLOUDS = new Set<string>(Object.keys(MICROSOFT_GRAPH_ORIGINS));
const CONFIG_KEYS = new Set([
  "connectorInstanceId",
  "cloud",
  "mailbox",
  "folderId",
  "source",
  "pageSize",
  "maxPagesPerPoll",
  "maxItemsPerPage",
  "maxBodyChars",
  "maxResponseBytes",
  "maxResponseChars",
  "maxThrottleRetries",
  "maxRetryAfterMs",
  "deleteCircuitBreakerThreshold",
]);
const SELECT_FIELDS = [
  "id",
  "changeKey",
  "receivedDateTime",
  "sentDateTime",
  "lastModifiedDateTime",
  "createdDateTime",
  "from",
  "toRecipients",
  "ccRecipients",
  "bccRecipients",
  "subject",
  "body",
  "parentFolderId",
  "internetMessageId",
  "conversationId",
].join(",");

export function normalizeConfig(
  input: MicrosoftGraphConnectorConfig,
): NormalizedGraphConfig {
  try {
    return normalizeConfigUnchecked(input);
  } catch (error) {
    if (error instanceof MicrosoftGraphConnectorError) throw error;
    throw graphError("configuration-invalid", false);
  }
}

function normalizeConfigUnchecked(
  input: MicrosoftGraphConnectorConfig,
): NormalizedGraphConfig {
  if (
    !isPlainRecord(input) ||
    !SAFE_CONNECTOR_ID.test(input.connectorInstanceId) ||
    !CLOUDS.has(input.cloud) ||
    !boundedString(input.folderId, 1, 512) ||
    !boundedString(input.source, 1, 128) ||
    !isPlainRecord(input.mailbox) ||
    Object.keys(input).some((key) => !CONFIG_KEYS.has(key))
  ) {
    throw graphError("configuration-invalid", false);
  }
  const cloud = input.cloud as MicrosoftGraphCloud;
  // Microsoft documents message delta as unavailable in China even though the
  // Graph service has a China origin. Keep the origin enum closed and explicit,
  // but fail configuration before attempting an unsupported API.
  if (cloud === "china") throw graphError("configuration-invalid", false);
  let mailboxPath: string;
  let mailboxKey: string;
  if (input.mailbox.kind === "me") {
    if (!hasExactKeys(input.mailbox, ["kind"])) {
      throw graphError("configuration-invalid", false);
    }
    mailboxPath = "me";
    mailboxKey = "me";
  } else if (
    input.mailbox.kind === "user" &&
    hasExactKeys(input.mailbox, ["kind", "userId"]) &&
    boundedString(input.mailbox.userId, 1, 320)
  ) {
    mailboxPath = `users/${encodeURIComponent(input.mailbox.userId)}`;
    mailboxKey = `user:${input.mailbox.userId}`;
  } else {
    throw graphError("configuration-invalid", false);
  }

  const pageSize = positiveBounded(input.pageSize, 50, 1, 500);
  const maxPagesPerPoll = positiveBounded(input.maxPagesPerPoll, 100, 1, 1_000);
  const maxItemsPerPage = positiveBounded(input.maxItemsPerPage, 500, 1, 5_000);
  const maxBodyChars = positiveBounded(
    input.maxBodyChars,
    2_000_000,
    1,
    10_000_000,
  );
  const maxResponseChars = positiveBounded(
    input.maxResponseChars,
    4_000_000,
    1_024,
    25_000_000,
  );
  const maxResponseBytes = positiveBounded(
    input.maxResponseBytes,
    4_000_000,
    1_024,
    25_000_000,
  );
  const maxThrottleRetries = positiveBounded(
    input.maxThrottleRetries,
    3,
    1,
    10,
  );
  const maxRetryAfterMs = positiveBounded(
    input.maxRetryAfterMs,
    60_000,
    1,
    300_000,
  );
  const deleteCircuitBreakerThreshold = positiveBounded(
    input.deleteCircuitBreakerThreshold,
    20,
    1,
    5_000,
  );
  const origin = MICROSOFT_GRAPH_ORIGINS[cloud];
  const routePath = `/v1.0/${mailboxPath}/mailFolders/${encodeURIComponent(input.folderId)}/messages/delta`;
  const url = new URL(`${origin}${routePath}`);
  url.searchParams.set("$select", SELECT_FIELDS);
  url.searchParams.set("$top", String(pageSize));

  return Object.freeze({
    connectorInstanceId: input.connectorInstanceId,
    cloud,
    origin,
    mailboxPath,
    mailboxKey,
    folderId: input.folderId,
    source: input.source,
    pageSize,
    maxPagesPerPoll,
    maxItemsPerPage,
    maxBodyChars,
    maxResponseBytes,
    maxResponseChars,
    maxThrottleRetries,
    maxRetryAfterMs,
    deleteCircuitBreakerThreshold,
    routePath,
    initialUrl: url.toString(),
  });
}

function positiveBounded(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < minimum ||
    resolved > maximum
  ) {
    throw graphError("configuration-invalid", false);
  }
  return resolved;
}

function boundedString(
  value: unknown,
  minimum: number,
  maximum: number,
): value is string {
  return (
    typeof value === "string" &&
    value.length >= minimum &&
    value.length <= maximum
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  return (
    actual.length === expected.length &&
    [...expected].sort().every((key, index) => actual[index] === key)
  );
}
