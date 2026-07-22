import { GmailConnectorError, gmailError } from "./errors.js";
import type { GmailConnectorConfig } from "./types.js";

export const GMAIL_ORIGIN = "https://gmail.googleapis.com";

export interface NormalizedGmailConfig {
  readonly connectorInstanceId: string;
  readonly userId: string;
  readonly encodedUserId: string;
  readonly labelId: string;
  readonly source: string;
  readonly pageSize: number;
  readonly maxPagesPerPoll: number;
  readonly maxMessagesPerPage: number;
  readonly maxResponseBytes: number;
  readonly maxResponseChars: number;
  readonly maxBodyChars: number;
  readonly maxDecodedMimeBytes: number;
  readonly maxMimeDepth: number;
  readonly maxMimeParts: number;
  readonly maxThrottleRetries: number;
  readonly maxRetryAfterMs: number;
  readonly deleteCircuitBreakerThreshold: number;
}

const SAFE_CONNECTOR_ID = /^[a-z][a-z0-9.-]{1,127}$/u;
const CONFIG_KEYS = new Set([
  "connectorInstanceId",
  "userId",
  "labelId",
  "source",
  "pageSize",
  "maxPagesPerPoll",
  "maxMessagesPerPage",
  "maxResponseBytes",
  "maxResponseChars",
  "maxBodyChars",
  "maxDecodedMimeBytes",
  "maxMimeDepth",
  "maxMimeParts",
  "maxThrottleRetries",
  "maxRetryAfterMs",
  "deleteCircuitBreakerThreshold",
]);

export function normalizeConfig(
  input: GmailConnectorConfig,
): NormalizedGmailConfig {
  try {
    return normalizeUnchecked(input);
  } catch (error) {
    if (error instanceof GmailConnectorError) throw error;
    throw gmailError("configuration-invalid", false);
  }
}

function normalizeUnchecked(
  input: GmailConnectorConfig,
): NormalizedGmailConfig {
  if (
    !isRecord(input) ||
    Object.keys(input).some((key) => !CONFIG_KEYS.has(key)) ||
    !SAFE_CONNECTOR_ID.test(input.connectorInstanceId) ||
    !boundedToken(input.userId, 1, 320, true) ||
    input.userId === "." ||
    input.userId === ".." ||
    !boundedToken(input.labelId, 1, 512, false) ||
    !boundedToken(input.source, 1, 128, false)
  ) {
    throw gmailError("configuration-invalid", false);
  }
  return Object.freeze({
    connectorInstanceId: input.connectorInstanceId,
    userId: input.userId,
    encodedUserId: encodeURIComponent(input.userId),
    labelId: input.labelId,
    source: input.source,
    pageSize: boundedInteger(input.pageSize, 100, 1, 500),
    maxPagesPerPoll: boundedInteger(input.maxPagesPerPoll, 100, 1, 1_000),
    maxMessagesPerPage: boundedInteger(input.maxMessagesPerPage, 500, 1, 1_000),
    maxResponseBytes: boundedInteger(
      input.maxResponseBytes,
      4_000_000,
      1_024,
      25_000_000,
    ),
    maxResponseChars: boundedInteger(
      input.maxResponseChars,
      4_000_000,
      1_024,
      25_000_000,
    ),
    maxBodyChars: boundedInteger(input.maxBodyChars, 2_000_000, 1, 10_000_000),
    maxDecodedMimeBytes: boundedInteger(
      input.maxDecodedMimeBytes,
      4_000_000,
      1,
      20_000_000,
    ),
    maxMimeDepth: boundedInteger(input.maxMimeDepth, 16, 1, 64),
    maxMimeParts: boundedInteger(input.maxMimeParts, 1_000, 1, 10_000),
    maxThrottleRetries: boundedInteger(input.maxThrottleRetries, 3, 1, 10),
    maxRetryAfterMs: boundedInteger(input.maxRetryAfterMs, 60_000, 1, 300_000),
    deleteCircuitBreakerThreshold: boundedInteger(
      input.deleteCircuitBreakerThreshold,
      20,
      1,
      5_000,
    ),
  });
}

export function opaquePageToken(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 4_096 ||
    !/^[A-Za-z0-9._~+/-]+={0,4}$/u.test(value)
  ) {
    throw gmailError("response-invalid", false);
  }
  return value;
}

export function historyId(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9]{1,32}$/u.test(value)) {
    throw gmailError("response-invalid", false);
  }
  return value;
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) {
    throw gmailError("configuration-invalid", false);
  }
  return result;
}

function boundedToken(
  value: unknown,
  minimum: number,
  maximum: number,
  allowAt: boolean,
): value is string {
  if (
    typeof value !== "string" ||
    value.length < minimum ||
    value.length > maximum
  ) {
    return false;
  }
  const pattern = allowAt ? /^[A-Za-z0-9._@+~-]+$/u : /^[A-Za-z0-9._~:-]+$/u;
  return pattern.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
