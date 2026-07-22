import { cliError } from "./errors.js";

const MAX_CHECKS = 64;
const MAX_CODES_PER_CHECK = 16;
const DEFAULT_CHECK_TIMEOUT_MS = 10_000;

export interface DoctorCheckResult {
  readonly id: string;
  readonly status: "degraded" | "healthy" | "unavailable";
  readonly code: string;
}

export interface DoctorReport {
  readonly status: "degraded" | "healthy" | "unavailable";
  readonly checks: readonly DoctorCheckResult[];
}

export interface DoctorCheck {
  readonly id: string;
  /** Static codes registered by trusted composition code, never provider data. */
  readonly allowedCodes: readonly string[];
  run(signal: AbortSignal): Promise<DoctorCheckResult>;
}

export interface RunDoctorOptions {
  /** The plan/profile-specific checks that must be registered for this run. */
  readonly requiredCheckIds: readonly string[];
  readonly timeoutMs?: number;
}

/** Runs fixed-output diagnostics and discards all raw provider exceptions. */
export async function runDoctor(
  checks: readonly DoctorCheck[],
  options: RunDoctorOptions,
): Promise<DoctorReport> {
  const timeoutMs = boundedInteger(
    options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
    1,
    120_000,
  );
  if (checks.length === 0 || checks.length > MAX_CHECKS) {
    throw cliError("doctor-failed");
  }
  if (
    !Array.isArray(options.requiredCheckIds) ||
    options.requiredCheckIds.length === 0 ||
    options.requiredCheckIds.length > MAX_CHECKS ||
    new Set(options.requiredCheckIds).size !==
      options.requiredCheckIds.length ||
    options.requiredCheckIds.some(
      (id) => typeof id !== "string" || !isFixedCode(id),
    )
  ) {
    throw cliError("doctor-failed");
  }

  const ids = new Set<string>();
  try {
    for (const check of checks) {
      if (
        typeof check.id !== "string" ||
        typeof check.run !== "function" ||
        !Array.isArray(check.allowedCodes) ||
        !isFixedCode(check.id) ||
        ids.has(check.id)
      ) {
        throw cliError("doctor-failed");
      }
      ids.add(check.id);
      if (
        check.allowedCodes.length === 0 ||
        check.allowedCodes.length > MAX_CODES_PER_CHECK ||
        new Set(check.allowedCodes).size !== check.allowedCodes.length ||
        check.allowedCodes.some(
          (code) =>
            typeof code !== "string" ||
            !isFixedCode(code) ||
            code === "check-failed" ||
            code === "check-timeout",
        )
      ) {
        throw cliError("doctor-failed");
      }
    }
  } catch {
    throw cliError("doctor-failed");
  }
  if (options.requiredCheckIds.some((id) => !ids.has(id))) {
    throw cliError("doctor-failed");
  }

  const results = await Promise.all(
    checks.map((check) => runCheck(check, timeoutMs)),
  );
  const status = results.some(({ status: item }) => item === "unavailable")
    ? "unavailable"
    : results.some(({ status: item }) => item === "degraded")
      ? "degraded"
      : "healthy";
  return Object.freeze({ status, checks: Object.freeze(results) });
}

async function runCheck(
  check: DoctorCheck,
  timeoutMs: number,
): Promise<DoctorCheckResult> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([
      Promise.resolve()
        .then(() => check.run(controller.signal))
        .then((result) => ({ kind: "result" as const, result }))
        .catch(() => ({ kind: "failure" as const })),
      new Promise<{ readonly kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ kind: "timeout" });
        }, timeoutMs);
      }),
    ]);

    if (outcome.kind === "timeout") {
      return fixedResult(check.id, "unavailable", "check-timeout");
    }
    if (outcome.kind === "failure") {
      return fixedResult(check.id, "unavailable", "check-failed");
    }
    const projected = projectCheckResult(check, outcome.result);
    if (projected === null) {
      return fixedResult(check.id, "unavailable", "check-failed");
    }
    return projected;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function projectCheckResult(
  check: DoctorCheck,
  rawResult: unknown,
): DoctorCheckResult | null {
  try {
    if (
      rawResult === null ||
      typeof rawResult !== "object" ||
      Array.isArray(rawResult)
    ) {
      return null;
    }
    const result = rawResult as Record<string, unknown>;
    if (
      result["id"] !== check.id ||
      typeof result["status"] !== "string" ||
      !["degraded", "healthy", "unavailable"].includes(result["status"]) ||
      typeof result["code"] !== "string" ||
      !check.allowedCodes.includes(result["code"])
    ) {
      return null;
    }
    // Deliberately project only the registered public fields.
    return fixedResult(
      check.id,
      result["status"] as DoctorCheckResult["status"],
      result["code"],
    );
  } catch {
    return null;
  }
}

function fixedResult(
  id: string,
  status: DoctorCheckResult["status"],
  code: string,
): DoctorCheckResult {
  return Object.freeze({ id, status, code });
}

function isFixedCode(value: string): boolean {
  return /^[a-z0-9][a-z0-9._:-]{0,127}$/.test(value);
}

function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw cliError("doctor-failed");
  }
  return value;
}
