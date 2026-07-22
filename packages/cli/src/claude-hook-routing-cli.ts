import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import {
  isRoutingRequired,
  readClaudeHookRoutingPolicy,
  resolveClaudeHookRealmFromState,
  writeClaudeHookRoutingPolicy,
  type ClaudeHookRoutingPolicy,
  type ValidatedClaudeHookRoutingPolicy,
} from "./claude-hook-routing.js";
import { CliRuntimeError, cliError } from "./errors.js";

const MAX_PATH_LENGTH = 4_096;
const MAX_RULES = 64;
const SAFE_INSTALL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export interface ClaudeHookRoutingCliDependencies {
  readonly stateDirectory: string;
  /**
   * Install identities a rule may name. Omitted in production so the writer
   * discovers them from the installed `*.local.json` configs; supplied by tests
   * that do not stand up full local runtimes. This narrows what `set` accepts —
   * it never widens it, and it never bypasses policy validation.
   */
  readonly knownInstallIds?: ReadonlySet<string> | undefined;
}

export interface ClaudeHookRoutingCliResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
}

type ParsedRoutingCommand =
  | { readonly command: "show" }
  | { readonly command: "verify" }
  | { readonly command: "test"; readonly cwd: string }
  | {
      readonly command: "set";
      readonly rules: readonly {
        readonly root: string;
        readonly installId: string;
      }[];
    };

type PolicyState =
  | { readonly status: "absent" }
  | { readonly status: "invalid" }
  | {
      readonly status: "present";
      readonly validated: ValidatedClaudeHookRoutingPolicy;
    };

/**
 * Operator surface for the fail-closed Claude hook routing policy.
 *
 * `show`/`verify`/`test` are strictly read-only. `test` deliberately resolves
 * through `resolveClaudeHookRealmFromState`, the same entry point the hook
 * guard uses, so an operator's dry run and the live hook cannot disagree.
 */
export async function executeClaudeHookRoutingCommand(
  argv: readonly string[],
  dependencies: ClaudeHookRoutingCliDependencies,
): Promise<ClaudeHookRoutingCliResult> {
  try {
    const parsed = parseRoutingArguments(argv);
    switch (parsed.command) {
      case "show":
        return await showRouting(dependencies);
      case "verify":
        return await verifyRouting(dependencies);
      case "test":
        return await testRouting(parsed.cwd, dependencies);
      case "set":
        return await setRouting(parsed.rules, dependencies);
    }
  } catch (error) {
    return failure(error);
  }
}

async function showRouting(
  dependencies: ClaudeHookRoutingCliDependencies,
): Promise<ClaudeHookRoutingCliResult> {
  const routingRequired = await isRoutingRequired(dependencies.stateDirectory);
  const state = await readPolicyState(dependencies.stateDirectory);
  return success("routing-show", {
    routingRequired,
    policyStatus: state.status,
    policy: state.status === "present" ? state.validated.policy : null,
    unresolvableRoots:
      state.status === "present" ? state.validated.unresolvableRoots : [],
  });
}

async function verifyRouting(
  dependencies: ClaudeHookRoutingCliDependencies,
): Promise<ClaudeHookRoutingCliResult> {
  const routingRequired = await isRoutingRequired(dependencies.stateDirectory);
  const state = await readPolicyState(dependencies.stateDirectory);

  if (state.status === "invalid") {
    return verifyFailure("policy-invalid", routingRequired);
  }
  if (state.status === "absent") {
    return routingRequired
      ? verifyFailure("policy-missing", routingRequired)
      : success("routing-verify", {
          routingRequired,
          status: "not-required",
          policyStatus: "absent",
        });
  }
  return success("routing-verify", {
    routingRequired,
    status: "valid",
    policyStatus: "present",
    revision: state.validated.policy.revision,
    ruleCount: state.validated.policy.rules.length,
    // A root that no longer canonicalizes denies every cwd beneath it. The
    // policy is still structurally valid, so this reports rather than fails.
    unresolvableRoots: state.validated.unresolvableRoots,
  });
}

/**
 * Resolve one cwd exactly as a hook invocation would, mutating nothing.
 *
 * The raw operator-supplied value is handed to the resolver unmodified — it is
 * NOT pre-checked for absoluteness here. A relative or unresolvable cwd must
 * reach the resolver so the printed reason is the reason the hook would record.
 */
async function testRouting(
  cwd: string,
  dependencies: ClaudeHookRoutingCliDependencies,
): Promise<ClaudeHookRoutingCliResult> {
  const routingRequired = await isRoutingRequired(dependencies.stateDirectory);
  const state = await readPolicyState(dependencies.stateDirectory);
  const resolution = await resolveClaudeHookRealmFromState(
    dependencies.stateDirectory,
    cwd,
  );
  return success("routing-test", {
    cwd,
    routingRequired,
    policyStatus: state.status,
    ...(resolution.status === "route"
      ? { status: "route", installId: resolution.installId }
      : { status: "deny", reason: resolution.reason }),
  });
}

async function setRouting(
  rules: readonly { readonly root: string; readonly installId: string }[],
  dependencies: ClaudeHookRoutingCliDependencies,
): Promise<ClaudeHookRoutingCliResult> {
  // Lockout guard, evaluated BEFORE the write. An empty rule set is
  // structurally valid but routes nothing, so with routing required it silently
  // denies every session in every realm. There is no legitimate reason to
  // install one, and no flag to force it.
  if (rules.length === 0 || rules.length > MAX_RULES)
    throw cliError("command-invalid");
  for (const rule of rules) {
    if (!safeAbsolutePath(rule.root) || !SAFE_INSTALL_ID.test(rule.installId))
      throw cliError("command-invalid");
    // Fail here rather than partway through the validated writer so a typo'd
    // root is reported before any lifecycle lock is taken.
    if (!(await isDirectory(rule.root))) throw cliError("command-invalid");
  }

  const revision = (await currentRevision(dependencies.stateDirectory)) + 1;
  const policy: ClaudeHookRoutingPolicy = {
    format: "memory-cortex/claude-hook-routing",
    version: 1,
    revision,
    rules: rules.map((rule) => ({
      root: rule.root,
      installId: rule.installId,
    })),
  };

  // The validated writer canonicalizes roots, rejects unknown install ids,
  // duplicate canonical roots, non-descendants of home, and stale revisions,
  // all inside the lifecycle lock and all before any bytes reach disk.
  await writeClaudeHookRoutingPolicy(
    dependencies.stateDirectory,
    policy,
    dependencies.knownInstallIds,
  );

  // Read back through the READ validator: the write and read validators differ
  // (read demands already-canonical roots), so a policy that writes cleanly but
  // would not load is a lockout. Report it instead of claiming success.
  const persisted = await readPolicyState(dependencies.stateDirectory);
  if (persisted.status !== "present") throw cliError("verification-failed");
  if (persisted.validated.policy.revision !== revision)
    throw cliError("verification-failed");
  if (persisted.validated.unresolvableRoots.length > 0)
    throw cliError("verification-failed");

  return success("routing-set", {
    revision: persisted.validated.policy.revision,
    rules: persisted.validated.policy.rules,
  });
}

/**
 * Content invalidity must not brick the operator surface: a corrupt policy has
 * to stay inspectable and repairable without a manual `rm`. Ownership and
 * permission faults still propagate — a foreign-owned or symlinked policy file
 * is a security condition, not a reportable state.
 */
async function readPolicyState(stateDirectory: string): Promise<PolicyState> {
  try {
    const validated = await readClaudeHookRoutingPolicy(stateDirectory);
    return validated === null
      ? { status: "absent" }
      : { status: "present", validated };
  } catch (error) {
    if (isCliErrorCode(error, "state-invalid")) return { status: "invalid" };
    throw error;
  }
}

async function currentRevision(stateDirectory: string): Promise<number> {
  const state = await readPolicyState(stateDirectory);
  return state.status === "present" ? state.validated.policy.revision : 0;
}

function parseRoutingArguments(argv: readonly string[]): ParsedRoutingCommand {
  if (argv[0] !== "routing") throw cliError("command-invalid");
  const action = argv[1];
  const options = parseOptions(argv.slice(2));

  if (action === "show" || action === "verify") {
    assertNoOptions(options);
    return { command: action };
  }
  if (action === "test") {
    const cwd = requiredRawPath(options, "--cwd");
    assertNoOptions(options);
    return { command: "test", cwd };
  }
  if (action === "set") {
    const raw = takeRepeated(options, "--rule");
    assertNoOptions(options);
    return { command: "set", rules: raw.map(parseRule) };
  }
  throw cliError("command-invalid");
}

/** `<ABSOLUTE_PATH>=<installId>`; split on the LAST `=` so roots may contain one. */
function parseRule(value: string): {
  readonly root: string;
  readonly installId: string;
} {
  const separator = value.lastIndexOf("=");
  if (separator <= 0) throw cliError("command-invalid");
  const root = value.slice(0, separator);
  const installId = value.slice(separator + 1);
  if (!safeAbsolutePath(root) || !SAFE_INSTALL_ID.test(installId))
    throw cliError("command-invalid");
  return { root, installId };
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

function takeRepeated(options: Map<string, string[]>, key: string): string[] {
  const values = options.get(key) ?? [];
  options.delete(key);
  return values;
}

/**
 * A cwd under test is deliberately NOT required to be absolute: rejecting it at
 * parse time would hide the resolver's own `cwd-invalid` denial, which is the
 * behavior the operator is trying to observe.
 */
function requiredRawPath(options: Map<string, string[]>, key: string): string {
  const values = options.get(key);
  options.delete(key);
  if (values === undefined || values.length !== 1)
    throw cliError("command-invalid");
  const value = values[0];
  if (
    value === undefined ||
    value.length === 0 ||
    value.length > MAX_PATH_LENGTH ||
    [...value].some((character) => {
      const code = character.codePointAt(0) ?? -1;
      return code === 0 || code === 10 || code === 13;
    })
  ) {
    throw cliError("command-invalid");
  }
  return value;
}

function assertNoOptions(options: Map<string, string[]>): void {
  if (options.size !== 0) throw cliError("command-invalid");
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function safeAbsolutePath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_PATH_LENGTH &&
    isAbsolute(value) &&
    !value.includes("\0")
  );
}

function verifyFailure(
  reason: string,
  routingRequired: boolean,
): ClaudeHookRoutingCliResult {
  return {
    exitCode: 1,
    stdout: `${JSON.stringify({
      ok: false,
      code: "verification-failed",
      command: "routing-verify",
      routingRequired,
      reason,
    })}\n`,
    stderr: "",
  };
}

function success(
  command: string,
  data: Readonly<Record<string, unknown>>,
): ClaudeHookRoutingCliResult {
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ ok: true, command, ...data })}\n`,
    stderr: "",
  };
}

function failure(error: unknown): ClaudeHookRoutingCliResult {
  const code =
    error instanceof CliRuntimeError ? error.code : "operation-failed";
  return {
    exitCode: 1,
    stdout: `${JSON.stringify({ ok: false, code })}\n`,
    stderr: "",
  };
}

function isCliErrorCode(error: unknown, code: string): boolean {
  return error instanceof CliRuntimeError && error.code === code;
}
