import path from "node:path";

import { filesystemError } from "./errors.js";
import {
  FILESYSTEM_TEXT_EXTENSIONS,
  type FilesystemConnectorConfig,
} from "./types.js";

export const DEFAULT_DENIED_PATH_SEGMENTS = Object.freeze([
  ".git",
  ".hg",
  ".memory-cortex",
  ".svn",
  "node_modules",
]);

export const DEFAULT_DENIED_FILE_NAMES = Object.freeze([
  ".env",
  ".netrc",
  ".npmrc",
  ".pypirc",
  "id_dsa",
  "id_ed25519",
  "id_ecdsa",
  "id_rsa",
]);

export interface NormalizedFilesystemConfig {
  readonly connectorInstanceId: string;
  readonly source: string;
  readonly allowedRoots: readonly string[];
  readonly consent:
    { readonly approved: true; readonly policyFingerprint: string } | undefined;
  readonly extensions: readonly string[];
  readonly deniedPathSegments: readonly string[];
  readonly deniedFileNames: readonly string[];
  readonly maxFileBytes: number;
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxEventsPerPage: number;
  readonly maxPreviewSamples: number;
  readonly allowInitiallyEmptyRoots: boolean;
  readonly circuitBreakerMinimumFiles: number;
  readonly maxDeleteFraction: number;
  readonly maxRewriteFraction: number;
}

const SAFE_ID = /^[a-z][a-z0-9.-]{1,127}$/u;
const SAFE_SOURCE = /^[A-Za-z0-9._~:-]{1,128}$/u;
const SAFE_SEGMENT = /^[^/\\]{1,255}$/u;
const CONFIG_KEYS = new Set([
  "connectorInstanceId",
  "source",
  "allowedRoots",
  "consent",
  "extensions",
  "deniedPathSegments",
  "deniedFileNames",
  "maxFileBytes",
  "maxFiles",
  "maxTotalBytes",
  "maxEventsPerPage",
  "maxPreviewSamples",
  "allowInitiallyEmptyRoots",
  "circuitBreakerMinimumFiles",
  "maxDeleteFraction",
  "maxRewriteFraction",
]);

export function normalizeConfig(
  input: FilesystemConnectorConfig,
): NormalizedFilesystemConfig {
  try {
    return normalizeUnchecked(input);
  } catch (error) {
    if (error instanceof Error && error.name === "FilesystemConnectorError") {
      throw error;
    }
    throw filesystemError("configuration-invalid", false);
  }
}

function normalizeUnchecked(
  input: FilesystemConnectorConfig,
): NormalizedFilesystemConfig {
  if (
    !isRecord(input) ||
    Object.keys(input).some((key) => !CONFIG_KEYS.has(key)) ||
    !SAFE_ID.test(input.connectorInstanceId) ||
    !SAFE_SOURCE.test(input.source) ||
    !Array.isArray(input.allowedRoots) ||
    input.allowedRoots.length === 0 ||
    input.allowedRoots.length > 32
  ) {
    throw filesystemError("configuration-invalid", false);
  }
  const roots = uniqueStrings(input.allowedRoots, 4_096).map((root) => {
    if (
      !path.isAbsolute(root) ||
      root.includes("\u0000") ||
      root.startsWith("//") ||
      root
        .split(path.sep)
        .some((segment) => segment === "." || segment === "..")
    ) {
      throw filesystemError("configuration-invalid", false);
    }
    const normalized = path.normalize(root);
    if (path.parse(normalized).root === normalized) {
      throw filesystemError("configuration-invalid", false);
    }
    return normalized;
  });
  if (roots.length !== input.allowedRoots.length) {
    throw filesystemError("configuration-invalid", false);
  }

  const allowedExtensions = new Set<string>(FILESYSTEM_TEXT_EXTENSIONS);
  const extensions = uniqueStrings(
    input.extensions ?? FILESYSTEM_TEXT_EXTENSIONS,
    32,
  )
    .map((extension) => extension.toLowerCase())
    .sort();
  if (
    extensions.length === 0 ||
    extensions.some(
      (extension) =>
        !/^\.[a-z0-9]{1,15}$/u.test(extension) ||
        !allowedExtensions.has(
          extension as (typeof FILESYSTEM_TEXT_EXTENSIONS)[number],
        ),
    )
  ) {
    throw filesystemError("configuration-invalid", false);
  }

  const deniedPathSegments = normalizeSegments([
    ...DEFAULT_DENIED_PATH_SEGMENTS,
    ...(input.deniedPathSegments ?? []),
  ]);
  const deniedFileNames = normalizeSegments([
    ...DEFAULT_DENIED_FILE_NAMES,
    ...(input.deniedFileNames ?? []),
  ]);

  let consent: NormalizedFilesystemConfig["consent"];
  if (input.consent !== undefined) {
    if (
      !isRecord(input.consent) ||
      Object.keys(input.consent).some(
        (key) => key !== "approved" && key !== "policyFingerprint",
      ) ||
      input.consent.approved !== true ||
      typeof input.consent.policyFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/u.test(input.consent.policyFingerprint)
    ) {
      throw filesystemError("configuration-invalid", false);
    }
    consent = Object.freeze({
      approved: true as const,
      policyFingerprint: input.consent.policyFingerprint,
    });
  }

  return Object.freeze({
    connectorInstanceId: input.connectorInstanceId,
    source: input.source,
    allowedRoots: Object.freeze(roots),
    consent,
    extensions: Object.freeze(extensions),
    deniedPathSegments,
    deniedFileNames,
    maxFileBytes: boundedInteger(input.maxFileBytes, 2_000_000, 1, 20_000_000),
    maxFiles: boundedInteger(input.maxFiles, 50_000, 1, 1_000_000),
    maxTotalBytes: boundedInteger(
      input.maxTotalBytes,
      1_000_000_000,
      1,
      10_000_000_000,
    ),
    maxEventsPerPage: boundedInteger(input.maxEventsPerPage, 100, 2, 1_000),
    maxPreviewSamples: boundedInteger(input.maxPreviewSamples, 20, 0, 100),
    allowInitiallyEmptyRoots: optionalBoolean(
      input.allowInitiallyEmptyRoots,
      false,
    ),
    circuitBreakerMinimumFiles: boundedInteger(
      input.circuitBreakerMinimumFiles,
      20,
      1,
      100_000,
    ),
    maxDeleteFraction: boundedFraction(input.maxDeleteFraction, 0.25),
    maxRewriteFraction: boundedFraction(input.maxRewriteFraction, 0.5),
  });
}

function normalizeSegments(values: readonly string[]): readonly string[] {
  const result = uniqueStrings(values, 256)
    .map((value) => value.toLowerCase())
    .sort();
  if (
    result.some(
      (value) => !SAFE_SEGMENT.test(value) || value.includes("\u0000"),
    )
  ) {
    throw filesystemError("configuration-invalid", false);
  }
  return Object.freeze(result);
}

function uniqueStrings(values: readonly string[], maximum: number): string[] {
  if (
    !Array.isArray(values) ||
    values.length > maximum ||
    values.some((value) => typeof value !== "string")
  ) {
    throw filesystemError("configuration-invalid", false);
  }
  return [...new Set(values)];
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) {
    throw filesystemError("configuration-invalid", false);
  }
  return result;
}

function boundedFraction(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isFinite(result) || result <= 0 || result > 1) {
    throw filesystemError("configuration-invalid", false);
  }
  return result;
}

function optionalBoolean(
  value: boolean | undefined,
  fallback: boolean,
): boolean {
  const result = value ?? fallback;
  if (typeof result !== "boolean") {
    throw filesystemError("configuration-invalid", false);
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
