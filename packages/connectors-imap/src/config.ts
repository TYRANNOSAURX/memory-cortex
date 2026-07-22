import { ImapConnectorError, imapError } from "./errors.js";
import type { ImapConnectorConfig } from "./types.js";

export const IMAP_PAGE_SIZE = 100;
export const IMAP_MAX_PAGES_PER_POLL = 64;
export const IMAP_MAX_DEDUPE_ENTRIES = 128;
export const IMAP_OPERATION_TIMEOUT_MS = 30_000;
export const IMAP_MAX_BODY_BYTES = 4_000_000;
export const IMAP_MAX_BODY_CHARS = 2_000_000;
export const IMAP_MAX_MIME_DEPTH = 16;
export const IMAP_MAX_MIME_PARTS = 1_000;
export const IMAP_MAX_RECONNECTS = 1;
export const IMAP_MAX_THROTTLE_RETRIES = 2;
export const IMAP_MAX_RETRY_AFTER_MS = 60_000;
export const IMAP_DELETE_CIRCUIT_BREAKER_THRESHOLD = 20;

export interface NormalizedImapConfig {
  readonly connectorInstanceId: string;
  readonly host: string;
  readonly port: number;
  readonly account: string;
  readonly folders: readonly string[];
  readonly source: string;
  readonly deleteCircuitBreakerThreshold: number;
}

const CONFIG_KEYS = new Set([
  "connectorInstanceId",
  "host",
  "port",
  "account",
  "folders",
  "source",
  "deleteCircuitBreakerThreshold",
]);
const SAFE_CONNECTOR_ID = /^[a-z][a-z0-9.-]{1,127}$/u;
const SAFE_HOST =
  /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const SAFE_ACCOUNT = /^[A-Za-z0-9._@+~-]+$/u;
const SAFE_SOURCE = /^[A-Za-z0-9._~:-]+$/u;

export function normalizeConfig(
  input: ImapConnectorConfig,
): NormalizedImapConfig {
  try {
    if (
      !isRecord(input) ||
      Object.keys(input).some((key) => !CONFIG_KEYS.has(key)) ||
      !SAFE_CONNECTOR_ID.test(input.connectorInstanceId) ||
      typeof input.host !== "string" ||
      !SAFE_HOST.test(input.host.toLowerCase()) ||
      input.host !== input.host.toLowerCase() ||
      !/[a-z]/u.test(input.host) ||
      input.host.endsWith(".local") ||
      input.host.endsWith(".internal") ||
      input.host.endsWith(".localhost") ||
      !Number.isSafeInteger(input.port) ||
      input.port < 1 ||
      input.port > 65_535 ||
      typeof input.account !== "string" ||
      input.account.length < 1 ||
      input.account.length > 320 ||
      !SAFE_ACCOUNT.test(input.account) ||
      !Array.isArray(input.folders) ||
      input.folders.length < 1 ||
      input.folders.length > 64 ||
      typeof input.source !== "string" ||
      input.source.length < 1 ||
      input.source.length > 128 ||
      !SAFE_SOURCE.test(input.source)
    ) {
      throw imapError("configuration-invalid", false);
    }
    const folders = input.folders.map(validateFolder);
    const folded = new Set(folders.map((folder) => folder.toLowerCase()));
    if (folded.size !== folders.length) {
      throw imapError("configuration-invalid", false);
    }
    Object.freeze(folders);
    return Object.freeze({
      connectorInstanceId: input.connectorInstanceId,
      host: input.host,
      port: input.port,
      account: input.account,
      folders,
      source: input.source,
      deleteCircuitBreakerThreshold: boundedInteger(
        input.deleteCircuitBreakerThreshold,
        IMAP_DELETE_CIRCUIT_BREAKER_THRESHOLD,
        1,
        IMAP_PAGE_SIZE,
      ),
    });
  } catch (error) {
    if (error instanceof ImapConnectorError) throw error;
    throw imapError("configuration-invalid", false);
  }
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) {
    throw imapError("configuration-invalid", false);
  }
  return result;
}

function validateFolder(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 512 ||
    value.trim() !== value ||
    hasControl(value)
  ) {
    throw imapError("configuration-invalid", false);
  }
  return value;
}

function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
