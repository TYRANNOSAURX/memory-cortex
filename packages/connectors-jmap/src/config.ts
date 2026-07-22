import { JmapConnectorError, jmapError } from "./errors.js";
import type { JmapConnectorConfig } from "./types.js";

export interface NormalizedJmapConfig {
  readonly connectorInstanceId: string;
  readonly sessionUrl: string;
  readonly sessionOrigin: string;
  readonly approvedOrigins: readonly string[];
  readonly approvedOriginSet: ReadonlySet<string>;
  readonly accountId: string;
  readonly mailboxId: string;
  readonly source: string;
  readonly queryPageSize: number;
  readonly maxPagesPerPoll: number;
  readonly maxInitialItems: number;
  readonly maxBodyChars: number;
  readonly maxBodyParts: number;
  readonly maxMailboxIds: number;
  readonly maxResponseBytes: number;
  readonly maxResponseChars: number;
  readonly maxThrottleRetries: number;
  readonly maxRetryAfterMs: number;
  readonly maxSessionRedirects: number;
  readonly deleteCircuitBreakerThreshold: number;
}

const SAFE_CONNECTOR_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const CONFIG_KEYS = new Set([
  "connectorInstanceId",
  "sessionUrl",
  "approvedOrigins",
  "accountId",
  "mailboxId",
  "source",
  "queryPageSize",
  "maxPagesPerPoll",
  "maxInitialItems",
  "maxBodyChars",
  "maxBodyParts",
  "maxMailboxIds",
  "maxResponseBytes",
  "maxResponseChars",
  "maxThrottleRetries",
  "maxRetryAfterMs",
  "maxSessionRedirects",
  "deleteCircuitBreakerThreshold",
]);

export function normalizeJmapConfig(
  input: JmapConnectorConfig,
): NormalizedJmapConfig {
  try {
    return normalizeJmapConfigUnchecked(input);
  } catch (error) {
    if (error instanceof JmapConnectorError) throw error;
    throw jmapError("configuration-invalid", false);
  }
}

function normalizeJmapConfigUnchecked(
  input: JmapConnectorConfig,
): NormalizedJmapConfig {
  if (
    !isPlainRecord(input) ||
    !SAFE_CONNECTOR_ID.test(input.connectorInstanceId) ||
    !isJmapId(input.accountId) ||
    !isJmapId(input.mailboxId) ||
    !boundedString(input.source, 1, 128) ||
    Object.keys(input).some((key) => !CONFIG_KEYS.has(key))
  ) {
    throw jmapError("configuration-invalid", false);
  }

  const sessionUrl = normalizeEndpointUrl(input.sessionUrl, 8_192);
  const sessionOrigin = new URL(sessionUrl).origin;
  const rawApprovedOrigins = input.approvedOrigins ?? [];
  if (!Array.isArray(rawApprovedOrigins) || rawApprovedOrigins.length > 16) {
    throw jmapError("configuration-invalid", false);
  }
  const approved = new Set<string>([sessionOrigin]);
  for (const candidate of rawApprovedOrigins) {
    approved.add(normalizeApprovedOrigin(candidate));
  }
  const approvedOrigins = Object.freeze([...approved].sort());

  return Object.freeze({
    connectorInstanceId: input.connectorInstanceId,
    sessionUrl,
    sessionOrigin,
    approvedOrigins,
    approvedOriginSet: approved,
    accountId: input.accountId,
    mailboxId: input.mailboxId,
    source: input.source,
    queryPageSize: integer(input.queryPageSize, 100, 1, 500),
    maxPagesPerPoll: integer(input.maxPagesPerPoll, 100, 1, 1_000),
    maxInitialItems: integer(input.maxInitialItems, 100_000, 1, 1_000_000),
    maxBodyChars: integer(input.maxBodyChars, 2_000_000, 1, 10_000_000),
    maxBodyParts: integer(input.maxBodyParts, 100, 1, 1_000),
    maxMailboxIds: integer(input.maxMailboxIds, 1_000, 1, 10_000),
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
    maxThrottleRetries: integer(input.maxThrottleRetries, 3, 0, 10),
    maxRetryAfterMs: integer(input.maxRetryAfterMs, 60_000, 1, 300_000),
    maxSessionRedirects: integer(input.maxSessionRedirects, 3, 0, 10),
    deleteCircuitBreakerThreshold: integer(
      input.deleteCircuitBreakerThreshold,
      20,
      1,
      5_000,
    ),
  });
}

export function isJmapId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 255 &&
    /^[A-Za-z0-9_-]+$/u.test(value)
  );
}

/** Validate a Session/API URL before an injected transport can see a token. */
export function validateApprovedEndpoint(
  value: string,
  config: NormalizedJmapConfig,
): string {
  let normalized: string;
  try {
    normalized = normalizeEndpointUrl(value, 8_192);
  } catch {
    throw jmapError("hostile-link", false);
  }
  if (!config.approvedOriginSet.has(new URL(normalized).origin)) {
    throw jmapError("hostile-link", false);
  }
  return normalized;
}

export function resolveApprovedSessionRedirect(
  location: string,
  currentUrl: string,
  config: NormalizedJmapConfig,
): string {
  if (location.length < 1 || location.length > 8_192) {
    throw jmapError("hostile-link", false);
  }
  let resolved: string;
  try {
    resolved = new URL(location, currentUrl).toString();
  } catch {
    throw jmapError("hostile-link", false);
  }
  return validateApprovedEndpoint(resolved, config);
}

export function normalizeEndpointUrl(value: unknown, maximum: number): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum) {
    throw jmapError("configuration-invalid", false);
  }
  const url = new URL(value);
  if (
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    (url.protocol !== "https:" && !isLoopbackHttp(url))
  ) {
    throw jmapError("configuration-invalid", false);
  }
  return url.toString();
}

function normalizeApprovedOrigin(value: unknown): string {
  const normalized = normalizeEndpointUrl(value, 2_048);
  const url = new URL(normalized);
  if (url.pathname !== "/" || url.search !== "") {
    throw jmapError("configuration-invalid", false);
  }
  return url.origin;
}

function isLoopbackHttp(url: URL): boolean {
  const hostname = url.hostname.toLowerCase();
  return (
    url.protocol === "http:" &&
    (hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "[::1]")
  );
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
    throw jmapError("configuration-invalid", false);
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
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
