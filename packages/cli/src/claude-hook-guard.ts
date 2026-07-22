import { isAbsolute } from "node:path";

import { provesSoleClaudeHookInstallation } from "./client-config.js";
import {
  isRoutingRequired,
  readClaudeHookRoutingPolicy,
  resolveClaudeHookRealm,
} from "./claude-hook-routing.js";
import {
  claimClaudeHookDenialDiagnostic,
  decideClaudeHookSession,
} from "./claude-hook-session-binding.js";

const MAX_PATH_LENGTH = 4_096;

export type ClaudeHookAdmission =
  /**
   * This installation owns the session. Proceed, open its ledger, and run the
   * retrieval/injection path. `capture` carries whether SessionEnd may spool the
   * transcript for later extraction: it is `false` when session mining is
   * switched off for this installation. Recall runs either way — only capture is
   * gated — because recall is a local read that consumes no remote quota.
   */
  | { readonly status: "allow"; readonly capture: boolean }
  /** Another installation owns it. Return silently; this is not an error. */
  | { readonly status: "other" }
  | {
      readonly status: "deny";
      readonly reason: string;
      /** False when a peer hook process already claimed the one diagnostic. */
      readonly emitDiagnostic: boolean;
    };

/**
 * Decide whether this installation may process a Claude hook invocation.
 *
 * Fail-closed by construction: every unexpected condition — an unreadable
 * marker, an invalid policy, an unresolvable cwd, an identity mismatch, an
 * unprovable install topology — resolves to `deny`. There is no path through
 * this function that admits an invocation it could not positively justify.
 *
 * The caller MUST run this before opening any realm database.
 */
export async function admitClaudeHookInvocation(options: {
  readonly stateDirectory: string;
  readonly claudeSettingsPath: string;
  /** Candidate identity from the registered `--install-id` argument. */
  readonly candidateInstallId: string;
  /** Identity of the local config that argument selected. */
  readonly configInstallId: string;
  readonly payload: unknown;
  /** Absent means enabled, matching a config that never set the flag. */
  readonly sessionsEnabled?: boolean | undefined;
  readonly now?: number | undefined;
}): Promise<ClaudeHookAdmission> {
  const sessionId = readField(options.payload, "session_id");

  // Capture (spool the transcript, later extract it via remote quota) is the
  // expensive half and the ONLY half this flag gates. Recall/injection is a
  // local read and must run whenever the session routes to this install, mining
  // on or off. So the flag is carried THROUGH the routing decision, never
  // short-circuited ahead of it: a disabled install still learns whether it owns
  // the session so recall can run. The one property the old early return
  // protected — a disabled install must never consume this session's single
  // denial-diagnostic claim and silence the enabled peer — is preserved in
  // `denied()`, which stays silent and makes no claim when capture is off.
  const captureAllowed = options.sessionsEnabled !== false;

  try {
    // Identity comes from the registered command ARGUMENTS, asserted against
    // the config those arguments selected. Deriving it from a config filename
    // would let a renamed file reassign a realm.
    if (
      typeof options.candidateInstallId !== "string" ||
      options.candidateInstallId.length === 0 ||
      options.candidateInstallId !== options.configInstallId
    ) {
      return await denied(
        options,
        sessionId,
        "identity-mismatch",
        captureAllowed,
      );
    }

    const cwd = readField(options.payload, "cwd");
    // NEVER fall back to process.cwd(): inherited process state is not a
    // routing input, and a relative cwd is a malformed payload, not a hint.
    if (!safeAbsolutePath(cwd))
      return await denied(options, sessionId, "cwd-invalid", captureAllowed);

    const required = await isRoutingRequired(options.stateDirectory);
    const validated = await readClaudeHookRoutingPolicy(options.stateDirectory);

    if (validated === null) {
      if (required)
        return await denied(
          options,
          sessionId,
          "policy-missing",
          captureAllowed,
        );
      // Legacy single-install behavior is preserved only against a POSITIVE
      // proof of sole ownership. Inability to prove it denies.
      const sole = await provesSoleClaudeHookInstallation({
        stateDirectory: options.stateDirectory,
        installId: options.configInstallId,
        claudeSettingsPath: options.claudeSettingsPath,
      });
      return sole
        ? { status: "allow", capture: captureAllowed }
        : await denied(options, sessionId, "routing-unproven", captureAllowed);
    }

    const resolution = await resolveClaudeHookRealm(validated, cwd);
    const decision = await decideClaudeHookSession({
      stateDirectory: options.stateDirectory,
      sessionId,
      hookEventName: readField(options.payload, "hook_event_name"),
      policyRevision: validated.policy.revision,
      resolution,
      now: options.now,
    });

    if (decision.status !== "route")
      return await denied(options, sessionId, decision.reason, captureAllowed);
    return decision.installId === options.candidateInstallId
      ? { status: "allow", capture: captureAllowed }
      : { status: "other" };
  } catch {
    // A guard that throws must still deny. Never let an exception here unwind
    // into a code path that would open a ledger.
    return await denied(options, sessionId, "guard-failed", captureAllowed);
  }
}

async function denied(
  options: {
    readonly stateDirectory: string;
    readonly now?: number | undefined;
  },
  sessionId: unknown,
  reason: string,
  captureAllowed: boolean,
): Promise<ClaudeHookAdmission> {
  // A disabled install (capture off) must never consume this session's single
  // denial-diagnostic claim: taking it would silence the enabled peer that
  // genuinely needs to print `hook-not-routed`. It denies silently and claims
  // nothing. This is the exact property the old top-of-function early return
  // guaranteed, now scoped to the diagnostic instead of the whole routing path.
  if (!captureAllowed) return { status: "deny", reason, emitDiagnostic: false };
  // Every Claude-enabled install's hook fires for every event, so an unrouted
  // session would print one identical line per install. Exactly one process
  // wins the claim and speaks.
  const emitDiagnostic = await claimClaudeHookDenialDiagnostic({
    stateDirectory: options.stateDirectory,
    sessionId,
    now: options.now,
  }).catch(() => false);
  return { status: "deny", reason, emitDiagnostic };
}

function readField(payload: unknown, key: string): unknown {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload))
    return undefined;
  return (payload as Record<string, unknown>)[key];
}

function safeAbsolutePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PATH_LENGTH &&
    isAbsolute(value) &&
    !value.includes("\0")
  );
}
