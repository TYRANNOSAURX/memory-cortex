import type { DoctorReport } from "./doctor.js";

const SUPPORT_BUNDLE_FORMAT = "memory-cortex/support-bundle";
const SUPPORT_BUNDLE_VERSION = 1;
const MAX_DOCTOR_CHECKS = 64;
const MAX_COUNT = 1_000_000;
export const MAX_SUPPORT_BUNDLE_BYTES = 4_096;

type DiagnosticStatus = DoctorReport["status"];

export interface SupportBundleInput {
  readonly doctor: DoctorReport;
  readonly versions: {
    readonly cli: string;
    readonly protocol: number;
    readonly stateSchema: number;
  };
  readonly flags: {
    readonly cloudConfigured: boolean;
    readonly schedulerEnabled: boolean;
    readonly semanticEnabled: boolean;
  };
  readonly counts: {
    readonly configuredConnectors: number;
    readonly configuredSpaces: number;
  };
}

export interface SupportBundle {
  readonly format: typeof SUPPORT_BUNDLE_FORMAT;
  readonly version: typeof SUPPORT_BUNDLE_VERSION;
  readonly doctor: {
    readonly status: DiagnosticStatus;
    readonly checks: {
      readonly total: number;
      readonly healthy: number;
      readonly degraded: number;
      readonly unavailable: number;
    };
  };
  readonly versions: SupportBundleInput["versions"];
  readonly flags: SupportBundleInput["flags"];
  readonly counts: SupportBundleInput["counts"];
}

/**
 * Projects only fixed diagnostic status/counts and closed boolean/count/version
 * fields. Doctor IDs/codes are validated but deliberately never copied.
 */
export function buildSupportBundle(rawInput: unknown): SupportBundle {
  const input = parseInput(rawInput);
  const checks = summarizeChecks(input.doctor);
  return validateBundle({
    format: SUPPORT_BUNDLE_FORMAT,
    version: SUPPORT_BUNDLE_VERSION,
    doctor: { status: input.doctor.status, checks },
    versions: input.versions,
    flags: input.flags,
    counts: input.counts,
  });
}

/** Deterministic wire form with a hard byte ceiling. */
export function serializeSupportBundle(rawBundle: unknown): string {
  const serialized = JSON.stringify(validateBundle(rawBundle));
  if (utf8Bytes(serialized) > MAX_SUPPORT_BUNDLE_BYTES)
    throw new TypeError("Support bundle is invalid");
  return serialized;
}

/** Parses only the exact public support-bundle schema. */
export function parseSupportBundle(serialized: string): SupportBundle {
  if (
    typeof serialized !== "string" ||
    utf8Bytes(serialized) > MAX_SUPPORT_BUNDLE_BYTES
  ) {
    throw new TypeError("Support bundle is invalid");
  }
  try {
    return validateBundle(JSON.parse(serialized) as unknown);
  } catch {
    throw new TypeError("Support bundle is invalid");
  }
}

function parseInput(value: unknown): SupportBundleInput {
  const input = exactRecord(value, ["counts", "doctor", "flags", "versions"]);
  const doctor = parseDoctor(input["doctor"]);
  const versions = parseVersions(input["versions"]);
  const flags = parseFlags(input["flags"]);
  const counts = parseCounts(input["counts"]);
  return Object.freeze({ doctor, versions, flags, counts });
}

function parseDoctor(value: unknown): DoctorReport {
  const doctor = exactRecord(value, ["checks", "status"]);
  const status = diagnosticStatus(doctor["status"]);
  if (
    !Array.isArray(doctor["checks"]) ||
    doctor["checks"].length > MAX_DOCTOR_CHECKS
  )
    throw new TypeError("Support bundle input is invalid");
  const checks = doctor["checks"].map((value) => {
    const check = exactRecord(value, ["code", "id", "status"]);
    if (!fixedCode(check["id"]) || !fixedCode(check["code"]))
      throw new TypeError("Support bundle input is invalid");
    return Object.freeze({
      id: check["id"],
      status: diagnosticStatus(check["status"]),
      code: check["code"],
    });
  });
  if (
    checks.length === 0 ||
    new Set(checks.map(({ id }) => id)).size !== checks.length
  )
    throw new TypeError("Support bundle input is invalid");
  const aggregate = aggregateStatus(checks.map(({ status }) => status));
  if (aggregate !== status)
    throw new TypeError("Support bundle input is invalid");
  return Object.freeze({ status, checks: Object.freeze(checks) });
}

function parseVersions(value: unknown): SupportBundleInput["versions"] {
  const versions = exactRecord(value, ["cli", "protocol", "stateSchema"]);
  if (
    typeof versions["cli"] !== "string" ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(versions["cli"])
  ) {
    throw new TypeError("Support bundle input is invalid");
  }
  return Object.freeze({
    cli: versions["cli"],
    protocol: positiveVersion(versions["protocol"]),
    stateSchema: positiveVersion(versions["stateSchema"]),
  });
}

function parseFlags(value: unknown): SupportBundleInput["flags"] {
  const flags = exactRecord(value, [
    "cloudConfigured",
    "schedulerEnabled",
    "semanticEnabled",
  ]);
  if (
    typeof flags["cloudConfigured"] !== "boolean" ||
    typeof flags["schedulerEnabled"] !== "boolean" ||
    typeof flags["semanticEnabled"] !== "boolean"
  ) {
    throw new TypeError("Support bundle input is invalid");
  }
  return Object.freeze({
    cloudConfigured: flags["cloudConfigured"],
    schedulerEnabled: flags["schedulerEnabled"],
    semanticEnabled: flags["semanticEnabled"],
  });
}

function parseCounts(value: unknown): SupportBundleInput["counts"] {
  const counts = exactRecord(value, [
    "configuredConnectors",
    "configuredSpaces",
  ]);
  return Object.freeze({
    configuredConnectors: boundedCount(counts["configuredConnectors"]),
    configuredSpaces: boundedCount(counts["configuredSpaces"]),
  });
}

function summarizeChecks(
  doctor: DoctorReport,
): SupportBundle["doctor"]["checks"] {
  let healthy = 0;
  let degraded = 0;
  let unavailable = 0;
  for (const check of doctor.checks) {
    if (check.status === "healthy") healthy += 1;
    else if (check.status === "degraded") degraded += 1;
    else unavailable += 1;
  }
  return Object.freeze({
    total: doctor.checks.length,
    healthy,
    degraded,
    unavailable,
  });
}

function validateBundle(value: unknown): SupportBundle {
  const bundle = exactRecord(value, [
    "counts",
    "doctor",
    "flags",
    "format",
    "version",
    "versions",
  ]);
  if (
    bundle["format"] !== SUPPORT_BUNDLE_FORMAT ||
    bundle["version"] !== SUPPORT_BUNDLE_VERSION
  ) {
    throw new TypeError("Support bundle is invalid");
  }
  const doctor = exactRecord(bundle["doctor"], ["checks", "status"]);
  const checks = exactRecord(doctor["checks"], [
    "degraded",
    "healthy",
    "total",
    "unavailable",
  ]);
  const parsedChecks = {
    total: boundedCount(checks["total"]),
    healthy: boundedCount(checks["healthy"]),
    degraded: boundedCount(checks["degraded"]),
    unavailable: boundedCount(checks["unavailable"]),
  };
  if (
    parsedChecks.total < 1 ||
    parsedChecks.total > MAX_DOCTOR_CHECKS ||
    parsedChecks.healthy + parsedChecks.degraded + parsedChecks.unavailable !==
      parsedChecks.total
  ) {
    throw new TypeError("Support bundle is invalid");
  }
  const parsed: SupportBundle = {
    format: SUPPORT_BUNDLE_FORMAT,
    version: SUPPORT_BUNDLE_VERSION,
    doctor: Object.freeze({
      status: diagnosticStatus(doctor["status"]),
      checks: Object.freeze(parsedChecks),
    }),
    versions: parseVersions(bundle["versions"]),
    flags: parseFlags(bundle["flags"]),
    counts: parseCounts(bundle["counts"]),
  };
  if (
    aggregateStatusFromCounts(parsed.doctor.checks) !== parsed.doctor.status ||
    utf8Bytes(JSON.stringify(parsed)) > MAX_SUPPORT_BUNDLE_BYTES
  ) {
    throw new TypeError("Support bundle is invalid");
  }
  return deepFreeze(parsed);
}

function aggregateStatus(
  statuses: readonly DiagnosticStatus[],
): DiagnosticStatus {
  return statuses.includes("unavailable")
    ? "unavailable"
    : statuses.includes("degraded")
      ? "degraded"
      : "healthy";
}

function aggregateStatusFromCounts(
  counts: SupportBundle["doctor"]["checks"],
): DiagnosticStatus {
  return counts.unavailable > 0
    ? "unavailable"
    : counts.degraded > 0
      ? "degraded"
      : "healthy";
}

function diagnosticStatus(value: unknown): DiagnosticStatus {
  if (value === "healthy" || value === "degraded" || value === "unavailable")
    return value;
  throw new TypeError("Support bundle is invalid");
}

function fixedCode(value: unknown): value is string {
  return (
    typeof value === "string" && /^[a-z0-9][a-z0-9._:-]{0,127}$/u.test(value)
  );
}

function positiveVersion(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1 ||
    (value as number) > MAX_COUNT
  )
    throw new TypeError("Support bundle input is invalid");
  return value as number;
}

function boundedCount(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 0 ||
    (value as number) > MAX_COUNT
  )
    throw new TypeError("Support bundle input is invalid");
  return value as number;
}

function exactRecord(
  value: unknown,
  expectedKeys: readonly string[],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new TypeError("Support bundle input is invalid");
  const record = value as Record<string, unknown>;
  const actual = Object.keys(record).sort();
  const expected = [...expectedKeys].sort();
  if (
    actual.length !== expected.length ||
    expected.some((key, index) => actual[index] !== key)
  ) {
    throw new TypeError("Support bundle input is invalid");
  }
  return record;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value))
    return value;
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}
