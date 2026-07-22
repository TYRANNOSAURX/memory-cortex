import { isAbsolute } from "node:path";

import {
  applyLegacyV4FactHistory,
  LegacyV4MigrationError,
  type LegacyV4ApplyDependencies,
} from "./legacy-v4-apply.js";
import {
  LegacyV4PreflightError,
  isLegacyV4Realm,
  type LegacyRealm,
} from "./legacy-v4-preflight.js";
import { preflightLegacyV4Source } from "./legacy-v4-source.js";

export interface LegacyV4MigrationCliResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
}

export async function executeLegacyV4MigrationCommand(
  argv: readonly string[],
  dependencies?: LegacyV4ApplyDependencies,
): Promise<LegacyV4MigrationCliResult> {
  const command = argv[1] === "apply" ? "migrate-apply" : "migrate-preflight";
  try {
    if (argv[0] !== "migrate") invalidCommand();
    if (argv[1] === "preflight") {
      const parsed = parseArguments(argv, ["--export", "--sidecar", "--realm"]);
      const source = sourceArguments(parsed);
      const report = await preflightLegacyV4Source(source);
      return success(command, { report });
    }
    if (argv[1] === "apply") {
      if (dependencies === undefined) invalidCommand();
      const parsed = parseArguments(argv, [
        "--export",
        "--sidecar",
        "--realm",
        "--approve-preflight-digest",
        "--target-install",
        "--target-space",
        "--output",
      ]);
      const source = sourceArguments(parsed);
      const approvedPreflightDigest = required(
        parsed,
        "--approve-preflight-digest",
      );
      const targetInstallId = required(parsed, "--target-install");
      const targetSpaceKey = required(parsed, "--target-space");
      const outputDirectory = required(parsed, "--output");
      if (!isAbsolute(outputDirectory)) invalidCommand();
      const result = await applyLegacyV4FactHistory(
        {
          ...source,
          approvedPreflightDigest,
          targetInstallId,
          targetSpaceKey,
          outputDirectory,
        },
        dependencies,
      );
      return success(command, { result });
    }
    invalidCommand();
  } catch (error) {
    const code =
      error instanceof LegacyV4PreflightError ||
      error instanceof LegacyV4MigrationError
        ? error.code
        : command === "migrate-apply"
          ? "migration-apply-failed"
          : "archive-integrity-failed";
    return {
      exitCode: 1,
      stdout: `${JSON.stringify({ ok: false, command, code })}\n`,
      stderr: "",
    };
  }
}

function sourceArguments(values: ReadonlyMap<string, string>): {
  exportPath: string;
  sidecarPath: string;
  realm: LegacyRealm;
} {
  const exportPath = required(values, "--export");
  const sidecarPath = required(values, "--sidecar");
  const realm = required(values, "--realm");
  if (
    !isAbsolute(exportPath) ||
    !isAbsolute(sidecarPath) ||
    !isLegacyV4Realm(realm)
  )
    invalidCommand();
  return { exportPath, sidecarPath, realm: realm as LegacyRealm };
}

function parseArguments(
  argv: readonly string[],
  allowed: readonly string[],
): ReadonlyMap<string, string> {
  if (argv.length !== 2 + allowed.length * 2) invalidCommand();
  const values = new Map<string, string>();
  for (let index = 2; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (
      key === undefined ||
      value === undefined ||
      !allowed.includes(key) ||
      values.has(key)
    )
      invalidCommand();
    values.set(key, value);
  }
  if (values.size !== allowed.length) invalidCommand();
  return values;
}

function required(values: ReadonlyMap<string, string>, key: string): string {
  const value = values.get(key);
  if (value === undefined || value.length === 0) invalidCommand();
  return value;
}

function success(
  command: "migrate-apply" | "migrate-preflight",
  payload: Record<string, unknown>,
): LegacyV4MigrationCliResult {
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ ok: true, command, ...payload })}\n`,
    stderr: "",
  };
}

function invalidCommand(): never {
  throw new LegacyV4PreflightError("migration-command-invalid");
}
