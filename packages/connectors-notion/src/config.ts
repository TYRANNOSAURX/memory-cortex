import { NotionConnectorError, notionError } from "./errors.js";
import { compareNotionStrings } from "./ordering.js";
import type { NotionConnectorConfig, NotionRoot } from "./types.js";

export const NOTION_API_ORIGIN = "https://api.notion.com";
export const NOTION_API_VERSION = "2026-03-11";

export interface NormalizedNotionConfig {
  readonly connectorInstanceId: string;
  readonly roots: readonly NotionRoot[];
  readonly scopeKey: string;
  readonly source: string;
  readonly pageSize: number;
  readonly maxPagesPerList: number;
  readonly maxRequestsPerPoll: number;
  readonly maxResourcesPerPoll: number;
  readonly maxBlocksPerPage: number;
  readonly maxBlockDepth: number;
  readonly maxBodyChars: number;
  readonly maxResponseBytes: number;
  readonly maxResponseChars: number;
  readonly maxScanCharacters: number;
  readonly maxEventsPerPage: number;
  readonly maxThrottleRetries: number;
  readonly maxTransientRetries: number;
  readonly maxRetryAfterMs: number;
  readonly deleteCircuitBreakerThreshold: number;
}

const SAFE_INSTANCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u;
const SAFE_NOTION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/u;
const CONFIG_KEYS = new Set([
  "connectorInstanceId",
  "roots",
  "source",
  "pageSize",
  "maxPagesPerList",
  "maxRequestsPerPoll",
  "maxResourcesPerPoll",
  "maxBlocksPerPage",
  "maxBlockDepth",
  "maxBodyChars",
  "maxResponseBytes",
  "maxResponseChars",
  "maxScanCharacters",
  "maxEventsPerPage",
  "maxThrottleRetries",
  "maxTransientRetries",
  "maxRetryAfterMs",
  "deleteCircuitBreakerThreshold",
]);

export function normalizeNotionConfig(
  input: NotionConnectorConfig,
): NormalizedNotionConfig {
  try {
    return normalizeUnchecked(input);
  } catch (error) {
    if (error instanceof NotionConnectorError) throw error;
    throw notionError("configuration-invalid", false);
  }
}

function normalizeUnchecked(
  input: NotionConnectorConfig,
): NormalizedNotionConfig {
  if (
    !isRecord(input) ||
    !SAFE_INSTANCE_ID.test(input.connectorInstanceId) ||
    !boundedString(input.source, 1, 128) ||
    !Array.isArray(input.roots) ||
    input.roots.length < 1 ||
    input.roots.length > 100 ||
    Object.keys(input).some((key) => !CONFIG_KEYS.has(key))
  ) {
    throw notionError("configuration-invalid", false);
  }

  const roots = input.roots.map(normalizeRoot).sort(compareRoots);
  const scopeEntries = roots.map((root) => `${root.kind}:${root.id}`);
  if (new Set(scopeEntries).size !== scopeEntries.length) {
    throw notionError("configuration-invalid", false);
  }
  Object.freeze(roots);

  const pageSize = boundedInteger(input.pageSize, 100, 1, 100);
  const maxPagesPerList = boundedInteger(input.maxPagesPerList, 100, 1, 100);
  const maxRequestsPerPoll = boundedInteger(
    input.maxRequestsPerPoll,
    2_000,
    1,
    20_000,
  );
  const maxResourcesPerPoll = boundedInteger(
    input.maxResourcesPerPoll,
    2_000,
    1,
    20_000,
  );
  const maxBlocksPerPage = boundedInteger(
    input.maxBlocksPerPage,
    10_000,
    1,
    100_000,
  );
  const maxBlockDepth = boundedInteger(input.maxBlockDepth, 32, 1, 128);
  const maxBodyChars = boundedInteger(
    input.maxBodyChars,
    2_000_000,
    1,
    10_000_000,
  );
  const maxResponseBytes = boundedInteger(
    input.maxResponseBytes,
    4_000_000,
    1_024,
    25_000_000,
  );
  const maxResponseChars = boundedInteger(
    input.maxResponseChars,
    4_000_000,
    1_024,
    25_000_000,
  );
  const maxScanCharacters = boundedInteger(
    input.maxScanCharacters,
    16_000_000,
    1_024,
    100_000_000,
  );
  const maxEventsPerPage = boundedInteger(input.maxEventsPerPage, 50, 1, 1_000);
  const maxThrottleRetries = boundedInteger(input.maxThrottleRetries, 3, 0, 10);
  const maxTransientRetries = boundedInteger(
    input.maxTransientRetries,
    3,
    0,
    10,
  );
  const maxRetryAfterMs = boundedInteger(
    input.maxRetryAfterMs,
    60_000,
    1,
    300_000,
  );
  const deleteCircuitBreakerThreshold = boundedInteger(
    input.deleteCircuitBreakerThreshold,
    20,
    1,
    5_000,
  );

  return Object.freeze({
    connectorInstanceId: input.connectorInstanceId,
    roots,
    scopeKey: scopeEntries.join("\n"),
    source: input.source,
    pageSize,
    maxPagesPerList,
    maxRequestsPerPoll,
    maxResourcesPerPoll,
    maxBlocksPerPage,
    maxBlockDepth,
    maxBodyChars,
    maxResponseBytes,
    maxResponseChars,
    maxScanCharacters,
    maxEventsPerPage,
    maxThrottleRetries,
    maxTransientRetries,
    maxRetryAfterMs,
    deleteCircuitBreakerThreshold,
  });
}

function normalizeRoot(value: unknown): NotionRoot {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["kind", "id"]) ||
    (value["kind"] !== "page" &&
      value["kind"] !== "database" &&
      value["kind"] !== "data_source") ||
    typeof value["id"] !== "string" ||
    !SAFE_NOTION_ID.test(value["id"])
  ) {
    throw notionError("configuration-invalid", false);
  }
  return Object.freeze({ kind: value["kind"], id: value["id"] });
}

function compareRoots(left: NotionRoot, right: NotionRoot): number {
  return compareNotionStrings(
    `${left.kind}:${left.id}`,
    `${right.kind}:${right.id}`,
  );
}

function boundedInteger(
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
    throw notionError("configuration-invalid", false);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return (
    actual.length === sortedExpected.length &&
    sortedExpected.every((key, index) => actual[index] === key)
  );
}
