import { calDavError } from "./errors.js";
import type { CalDavConnectorConfig } from "./types.js";

export interface NormalizedCalDavConfig {
  readonly connectorInstanceId: string;
  readonly collectionUrl: string;
  readonly collectionOrigin: string;
  readonly source: string;
  readonly pageSize: number;
  readonly maxItemsPerPage: number;
  readonly maxBodyChars: number;
  readonly maxResponseBytes: number;
  readonly maxThrottleRetries: number;
  readonly maxRetryAfterMs: number;
  readonly deleteCircuitBreakerThreshold: number;
}

const KEYS = new Set([
  "connectorInstanceId",
  "collectionUrl",
  "source",
  "pageSize",
  "maxItemsPerPage",
  "maxBodyChars",
  "maxResponseBytes",
  "maxThrottleRetries",
  "maxRetryAfterMs",
  "deleteCircuitBreakerThreshold",
]);

export function normalizeCalDavConfig(
  input: CalDavConnectorConfig,
): NormalizedCalDavConfig {
  if (!isRecord(input) || Object.keys(input).some((key) => !KEYS.has(key))) {
    throw calDavError("configuration-invalid", false);
  }
  const connectorInstanceId = boundedString(input.connectorInstanceId, 1, 512);
  const source = boundedString(input.source, 1, 128);
  let url: URL;
  try {
    url = new URL(input.collectionUrl);
  } catch {
    throw calDavError("configuration-invalid", false);
  }
  if (
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    (url.protocol !== "https:" && !isLoopbackHttp(url))
  ) {
    throw calDavError("configuration-invalid", false);
  }
  url.search = "";
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return Object.freeze({
    connectorInstanceId,
    collectionUrl: url.toString(),
    collectionOrigin: url.origin,
    source,
    pageSize: boundedInteger(input.pageSize, 100, 1, 1_000),
    maxItemsPerPage: boundedInteger(input.maxItemsPerPage, 1_000, 1, 5_000),
    maxBodyChars: boundedInteger(input.maxBodyChars, 2_000_000, 1, 10_000_000),
    maxResponseBytes: boundedInteger(
      input.maxResponseBytes,
      10_000_000,
      1_024,
      25_000_000,
    ),
    maxThrottleRetries: boundedInteger(input.maxThrottleRetries, 2, 0, 10),
    maxRetryAfterMs: boundedInteger(input.maxRetryAfterMs, 60_000, 1, 300_000),
    deleteCircuitBreakerThreshold: boundedInteger(
      input.deleteCircuitBreakerThreshold,
      100,
      1,
      5_000,
    ),
  });
}

function boundedString(value: unknown, min: number, max: number): string {
  if (typeof value !== "string") {
    throw calDavError("configuration-invalid", false);
  }
  const normalized = value.trim();
  if (normalized.length < min || normalized.length > max) {
    throw calDavError("configuration-invalid", false);
  }
  return normalized;
}

function boundedInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const candidate = value === undefined ? fallback : value;
  if (
    !Number.isSafeInteger(candidate) ||
    Number(candidate) < min ||
    Number(candidate) > max
  ) {
    throw calDavError("configuration-invalid", false);
  }
  return Number(candidate);
}

function isLoopbackHttp(url: URL): boolean {
  if (url.protocol !== "http:") return false;
  const hostname = url.hostname.toLowerCase();
  return (
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
