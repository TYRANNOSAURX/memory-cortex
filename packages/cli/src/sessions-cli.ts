import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { CliRuntimeError, cliError } from "./errors.js";
import { withLocalLifecycleLock } from "./local-durable-runtime.js";
import {
  ensurePrivateStateDirectory,
  localRuntimeConfigPath,
  localSessionMiningEnabled,
  readLocalRuntimeConfig,
  replaceLocalRuntimeConfig,
  type InstalledLocalRuntimeConfig,
} from "./local-runtime-config.js";

const SAFE_INSTALL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
/** Bounded by the lifecycle lock's own ceiling; matches the routing writer. */
const SESSIONS_LOCK_TIMEOUT_MS = 5_000;

export interface SessionsCliDependencies {
  readonly stateDirectory: string;
}

export interface SessionsCliResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
}

type ParsedSessionsCommand =
  | { readonly command: "show"; readonly installId: string | undefined }
  | {
      readonly command: "enable" | "disable";
      readonly installId: string;
    };

/**
 * Operator surface for the session-mining switch.
 *
 * `show` is strictly read-only. `enable`/`disable` mutate exactly one key of one
 * installation's config, through the same validated compare-and-swap writer
 * every other config mutation uses, under the installation's lifecycle lock.
 * Neither ever touches the spool: disabling is not a purge.
 */
export async function executeSessionsCommand(
  argv: readonly string[],
  dependencies: SessionsCliDependencies,
): Promise<SessionsCliResult> {
  try {
    const parsed = parseSessionsArguments(argv);
    if (parsed.command === "show")
      return await showSessions(parsed, dependencies);
    return await setSessions(parsed, dependencies);
  } catch (error) {
    return failure(error);
  }
}

async function showSessions(
  parsed: { readonly installId: string | undefined },
  dependencies: SessionsCliDependencies,
): Promise<SessionsCliResult> {
  const installIds =
    parsed.installId === undefined
      ? await discoverInstallIds(dependencies.stateDirectory)
      : [parsed.installId];

  const installs: {
    installId: string;
    enabled: boolean;
    explicit: boolean;
  }[] = [];
  for (const installId of installIds) {
    const config = await readConfig(dependencies.stateDirectory, installId);
    installs.push({
      installId,
      enabled: localSessionMiningEnabled(config),
      // Distinguishes "on by default" from "deliberately turned on", which is
      // what tells an operator whether the switch has ever been exercised.
      explicit: config.sessions?.enabled !== undefined,
    });
  }

  return success("sessions-show", { installs });
}

async function setSessions(
  parsed: {
    readonly command: "enable" | "disable";
    readonly installId: string;
  },
  dependencies: SessionsCliDependencies,
): Promise<SessionsCliResult> {
  const enabled = parsed.command === "enable";
  // Canonicalize BEFORE locking, for the same reason the routing writer does:
  // two callers naming this directory through different symlinked components
  // would otherwise take different locks and race the compare-and-swap.
  const stateRoot = await ensurePrivateStateDirectory(
    dependencies.stateDirectory,
  );

  await withLocalLifecycleLock(
    {
      installId: parsed.installId,
      stateDirectory: stateRoot,
      busyTimeoutMs: SESSIONS_LOCK_TIMEOUT_MS,
    },
    async () => {
      // Read INSIDE the lock so the compare-and-swap's `expected` snapshot
      // cannot be stale by the time it is used.
      const config = await readConfig(stateRoot, parsed.installId);
      const next: InstalledLocalRuntimeConfig = {
        ...config,
        // Preserve maxItems/leaseMilliseconds: this switch owns one key.
        sessions: { ...config.sessions, enabled },
      };
      await replaceLocalRuntimeConfig(
        localRuntimeConfigPath(stateRoot, parsed.installId),
        config,
        next,
      );
    },
  );

  // Read back through the same validator the runtime uses. A config that writes
  // cleanly but would not load is a capture outage, not a success.
  const persisted = await readConfig(stateRoot, parsed.installId);
  if (localSessionMiningEnabled(persisted) !== enabled)
    throw cliError("verification-failed");

  return success(`sessions-${parsed.command}`, {
    installId: parsed.installId,
    enabled,
  });
}

async function readConfig(
  stateDirectory: string,
  installId: string,
): Promise<InstalledLocalRuntimeConfig> {
  return readLocalRuntimeConfig(
    localRuntimeConfigPath(stateDirectory, installId),
  );
}

/** Every installed local config, so a bare `show` reports the whole machine. */
async function discoverInstallIds(
  stateDirectory: string,
): Promise<readonly string[]> {
  let names: readonly string[];
  try {
    names = await readdir(stateDirectory);
  } catch {
    throw cliError("state-invalid");
  }
  const installIds: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".local.json")) continue;
    // Read the config rather than trusting the filename: a renamed file must
    // never be able to report itself as a different installation.
    const config = await readLocalRuntimeConfig(join(stateDirectory, name));
    installIds.push(config.installId);
  }
  return installIds.sort();
}

function parseSessionsArguments(
  argv: readonly string[],
): ParsedSessionsCommand {
  if (argv[0] !== "sessions") throw cliError("command-invalid");
  const action = argv[1];
  const options = parseOptions(argv.slice(2));

  if (action === "show") {
    const installId = optionalInstallId(options);
    assertNoOptions(options);
    return { command: "show", installId };
  }
  if (action === "enable" || action === "disable") {
    const installId = optionalInstallId(options);
    assertNoOptions(options);
    // A mutation must name its target. Defaulting to "all installs" would let
    // one typo-free command silently reconfigure an unrelated realm.
    if (installId === undefined) throw cliError("command-invalid");
    return { command: action, installId };
  }
  throw cliError("command-invalid");
}

function parseOptions(argv: readonly string[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === undefined || !/^--[a-z][a-z-]*$/u.test(key))
      throw cliError("command-invalid");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw cliError("command-invalid");
    index += 1;
    const values = result.get(key) ?? [];
    values.push(value);
    result.set(key, values);
  }
  return result;
}

function optionalInstallId(options: Map<string, string[]>): string | undefined {
  const values = options.get("--install-id");
  options.delete("--install-id");
  if (values === undefined) return undefined;
  if (values.length !== 1) throw cliError("command-invalid");
  const value = values[0];
  if (value === undefined || !SAFE_INSTALL_ID.test(value))
    throw cliError("command-invalid");
  return value;
}

function assertNoOptions(options: Map<string, string[]>): void {
  if (options.size !== 0) throw cliError("command-invalid");
}

function success(
  command: string,
  data: Readonly<Record<string, unknown>>,
): SessionsCliResult {
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ ok: true, command, ...data })}\n`,
    stderr: "",
  };
}

function failure(error: unknown): SessionsCliResult {
  const code =
    error instanceof CliRuntimeError ? error.code : "operation-failed";
  return {
    exitCode: 1,
    stdout: `${JSON.stringify({ ok: false, code })}\n`,
    stderr: "",
  };
}
