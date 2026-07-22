import {
  type ConnectorJsonObject,
  type ConnectorJsonValue,
} from "@memory-cortex/connector-sdk";

import { SlackConnectorError, slackError } from "./errors.js";
import type { SlackConnectorSettings } from "./types.js";

export const SLACK_ORIGIN = "https://slack.com";

export interface NormalizedSlackSettings {
  readonly workspaceId: string;
  readonly channelIds: readonly string[];
  readonly source: string;
  readonly pageSize: number;
  readonly maxPagesPerPoll: number;
  readonly maxResponseBytes: number;
  readonly maxResponseChars: number;
  readonly maxBodyChars: number;
  readonly maxTrackedDocuments: number;
  readonly maxThrottleRetries: number;
  readonly maxRetryAfterMs: number;
  readonly deletePageSize: number;
  readonly deleteCircuitBreakerThreshold: number;
}

const ID_PATTERN = /^[A-Z][A-Z0-9]{1,31}$/u;
const SOURCE_PATTERN = /^[A-Za-z0-9._~:-]+$/u;
const SETTINGS_KEYS = new Set([
  "workspaceId",
  "channelIds",
  "source",
  "pageSize",
  "maxPagesPerPoll",
  "maxResponseBytes",
  "maxResponseChars",
  "maxBodyChars",
  "maxTrackedDocuments",
  "maxThrottleRetries",
  "maxRetryAfterMs",
  "deletePageSize",
  "deleteCircuitBreakerThreshold",
]);

export function parseSlackSettings(
  value: ConnectorJsonObject,
): SlackConnectorSettings {
  const normalized = normalizeSlackSettings(value as SlackConnectorSettings);
  return Object.freeze({
    workspaceId: normalized.workspaceId,
    channelIds: Object.freeze([...normalized.channelIds]),
    source: normalized.source,
    pageSize: normalized.pageSize,
    maxPagesPerPoll: normalized.maxPagesPerPoll,
    maxResponseBytes: normalized.maxResponseBytes,
    maxResponseChars: normalized.maxResponseChars,
    maxBodyChars: normalized.maxBodyChars,
    maxTrackedDocuments: normalized.maxTrackedDocuments,
    maxThrottleRetries: normalized.maxThrottleRetries,
    maxRetryAfterMs: normalized.maxRetryAfterMs,
    deletePageSize: normalized.deletePageSize,
    deleteCircuitBreakerThreshold: normalized.deleteCircuitBreakerThreshold,
  }) as SlackConnectorSettings;
}

export function normalizeSlackSettings(
  input: SlackConnectorSettings,
): NormalizedSlackSettings {
  try {
    return normalizeUnchecked(input);
  } catch (error) {
    if (error instanceof SlackConnectorError) throw error;
    throw slackError("configuration-invalid", false);
  }
}

function normalizeUnchecked(
  input: SlackConnectorSettings,
): NormalizedSlackSettings {
  if (
    !isPlainRecord(input) ||
    Object.keys(input).some((key) => !SETTINGS_KEYS.has(key)) ||
    typeof input.workspaceId !== "string" ||
    !ID_PATTERN.test(input.workspaceId) ||
    typeof input.source !== "string" ||
    input.source.length < 1 ||
    input.source.length > 128 ||
    !SOURCE_PATTERN.test(input.source) ||
    !Array.isArray(input.channelIds) ||
    input.channelIds.length < 1 ||
    input.channelIds.length > 1_000
  ) {
    throw slackError("configuration-invalid", false);
  }
  const channelIds: string[] = [];
  const unique = new Set<string>();
  for (const value of input.channelIds as readonly ConnectorJsonValue[]) {
    if (
      typeof value !== "string" ||
      !ID_PATTERN.test(value) ||
      unique.has(value)
    ) {
      throw slackError("configuration-invalid", false);
    }
    unique.add(value);
    channelIds.push(value);
  }

  return Object.freeze({
    workspaceId: input.workspaceId,
    channelIds: Object.freeze(channelIds),
    source: input.source,
    pageSize: integer(input.pageSize, 15, 1, 15),
    maxPagesPerPoll: integer(input.maxPagesPerPoll, 100, 1, 10_000),
    maxResponseBytes: integer(
      input.maxResponseBytes,
      4_000_000,
      1_024,
      25_000_000,
    ),
    maxResponseChars: integer(
      input.maxResponseChars,
      4_000_000,
      1_024,
      25_000_000,
    ),
    maxBodyChars: integer(input.maxBodyChars, 200_000, 1, 10_000_000),
    maxTrackedDocuments: integer(input.maxTrackedDocuments, 5_000, 1, 10_000),
    maxThrottleRetries: integer(input.maxThrottleRetries, 3, 0, 10),
    maxRetryAfterMs: integer(input.maxRetryAfterMs, 300_000, 1, 3_600_000),
    deletePageSize: integer(input.deletePageSize, 100, 1, 500),
    deleteCircuitBreakerThreshold: integer(
      input.deleteCircuitBreakerThreshold,
      20,
      1,
      5_000,
    ),
  });
}

function integer(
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
    throw slackError("configuration-invalid", false);
  }
  return resolved;
}

function isPlainRecord(value: unknown): value is ConnectorJsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
