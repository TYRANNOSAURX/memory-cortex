# Claude Hook Realm Router (fail-closed cwd routing)

## Problem

Claude Code hook registration is GLOBAL (`/path/to/assistant-config/settings.json`). Each local install
registers its own hook entries via `hookHandler()` (packages/cli/src/client-config.ts),
which hardcodes `--install-id <id>`. There is no cwd awareness anywhere in the hook path.

With two Claude-enabled installs (`personal`, `work`), EVERY Claude session fires BOTH
hooks, so one session is persisted into BOTH ledgers. For a user whose `work` install holds
client-confidential data, that is a data-boundary violation.

## Non-goals / honest limits

- This routes and classifies SESSIONS. It does NOT prove provenance of transcript CONTENT:
  a session with a personal cwd can still read a work file, and the four hook events do not
  expose every file access. Document this; do not oversell it as a confidentiality boundary.
- Same-UID threat model only. This prevents accidental cross-routing and hook broadcast. It
  does not resist a hostile process running as the same macOS user (which can edit the policy
  or open either ledger directly). Real isolation needs an OS boundary.

## Design

### Placement (validated by trace)

The guard lives INSIDE `runLocalHookNode()` (packages/cli/src/local-hook-node.ts), immediately
after the bounded `JSON.parse` of the hook payload and BEFORE `reconcileConfiguredLocalRestore()`
/ `composeConfiguredLocalRuntime()`.

Call order is: bin.ts picks the install from `--install-id` and reads its local config ->
runLocalHookNode parses stdin -> reconcile -> compose -> LocalClaudeHookRuntime ->
LocalHookStateStore constructor OPENS the SQLite ledger. Guarding between parse and reconcile
means a denied invocation has ZERO realm-database side effects and consumes no reconciliation
markers.

`hookHandler()` and `isOwnedHookEntry()` are UNCHANGED. Handler args stay
`hook --install-id X --space Y`. Therefore `verifyClientRegistrations()` still matches exactly
and `verify local` stays green with zero registration drift. Each install's hook fires and
SELF-SELECTS.

### Policy file

ONE global standalone policy: `~/.memory-cortex/claude-hook-routing.json`.
Global Claude hook namespace => one global policy every candidate observes identically.
Do NOT duplicate the table into `personal.local.json` / `work.local.json` (schema migration +
permits divergence, which recreates broadcast).

Shape (exact keys, bounded, versioned):

    {
      "format": "memory-cortex/claude-hook-routing",
      "version": 1,
      "revision": <positive integer, bumped every write>,
      "rules": [ { "root": "<absolute canonical path>", "installId": "<id>" }, ... ]
    }

Rules: absolute canonical paths only. No `~`, no globs, no env expansion.
Written ONLY by a dedicated routing command, using the repo's existing primitives:
`ensurePrivateStateDirectory` (local-runtime-config.ts:306), bounded read, atomic write,
0600 mode, owner check, no-symlink, lifecycle lock. Ordinary install/repair/update MUST NOT
silently rewrite it.

At policy WRITE time, validate: realpath every root; reject nonexistent roots, duplicate
canonical roots, unknown installIds, non-absolute/malformed paths, and rule counts over a
hard cap. (Realpath at write time collapses a configured shared-work symlink to its
canonical storage root, so only one rule is needed.)

### Resolution (invocation time)

1. `cwd` must be present, a string, bounded length, absolute, NUL-free. Otherwise DENY.
   NEVER resolve a relative cwd against `process.cwd()` — that makes inherited process state
   a routing input.
2. `realpath(cwd)`. Failure (nonexistent, permission, loop) => DENY.
3. Component-safe longest-prefix match against canonical roots. `/path/to/work-projects` must NOT
   match `/path/to/work-tools` — compare path COMPONENTS, or use a relative-path test that
   rejects results starting with `..`.
4. Never lowercase paths; canonical realpath output already resolves APFS case aliases.
5. Longest matching root wins. EQUAL-specificity conflict => DENY (not a tie-break).
6. No match => DENY.

### Session binding (prevents split transcripts)

Per-event cwd routing gives at most one realm PER EVENT, not per SESSION. SessionStart,
UserPromptSubmit, PreCompact and SessionEnd can observe different cwds, so a session that
moves realms mid-flight could split its transcript across both ledgers.

Maintain a global routing-state store. It stores ONLY: an HMAC of session_id, the policy
revision, the selected installId, a status, and timestamps. NEVER cwd, transcript paths,
prompts, or transcript content.

- `SessionStart` may atomically ESTABLISH a binding.
- Every later event must resolve to the SAME bound installId AND the SAME policy revision.
- A differing / unknown / unresolvable cwd PERMANENTLY QUARANTINES that binding. It must not
  be allowed to switch, and must not be allowed to switch back later.
- A resume/compact/end event with NO existing binding is DENIED.
- Store must be private (0700/0600), concurrency-safe, TTL-pruned, and hard-capped.

### Enforcement is NOT opt-in

"Missing policy file = legacy behavior" is a footgun: deleting one file silently restores the
forbidden broadcast.

- A sticky `routing-required` marker is set atomically BEFORE a second Claude-enabled local
  install registers hook entries.
- If routing is required and the policy is missing/unreadable/unsupported/invalid => EVERY
  hook DENIES.
- Legacy behavior is preserved ONLY when the runtime can POSITIVELY PROVE there is exactly one
  owned local Claude hook installation and no routing-required marker. Inability to prove it
  means DENY.
- An existing two-install state must be detected and denied until configured.

### Candidate identity

The candidate installId must come from the registered COMMAND ARGUMENTS (`--install-id`),
passed separately and asserted equal to `config.installId`. Do not derive identity from a
possibly-misnamed `*.local.json` filename.

### Denial behavior

Denied or non-selected invocations exit 0 (hooks must never break the user's session) and
write at most ONE fixed, PATH-FREE code to stderr. Because both candidate hooks run, coordinate
a bounded diagnostic claim in the shared routing state so an unmatched session does not print
duplicate lines.

## Example routing table

| canonical root | installId |
|---|---|
| /path/to/personal-projects | personal |
| /path/to/assistant-config | personal |
| /path/to/work-projects | work |
| /path/to/work-volume | work |
| the bare parent directory (no rule) | DENY (persist nowhere) |
| anything else | DENY (persist nowhere) |

## Acceptance criteria

- `verify local --install-id personal` and `--install-id work` both remain `status: healthy`.
- A denied hook opens NO realm database and consumes NO reconciliation marker.
- personal cwd routes only to personal; work-projects cwd routes only to work; neither broadcasts.
- the bare parent directory, unknown cwd, missing/relative/NUL/nonexistent cwd all persist nowhere.
- `/path/to/work-tools` does NOT match the `/path/to/work-projects` rule.
- The Dropbox symlink path resolves to the same canonical root as the CloudStorage path.
- A session that changes realm mid-flight is quarantined, not reassigned, and cannot switch back.
- Concurrent hook processes for the same session do not double-bind.
- Missing/corrupt policy with routing-required set => deny, never fall back.

## Test matrix (packages/cli/test/claude-hook-routing.test.ts)

both realms; Dropbox symlink; bare workspace; work-tools boundary; nested longest-prefix;
duplicate canonical roots; equal-specificity conflict; missing cwd; relative cwd; NUL in cwd;
nonexistent cwd; realpath failure; denied hook opens no DB and consumes no marker; concurrent
hook processes; session cwd change; session cwd change and back; policy deletion; policy
corruption; routing-required with absent policy; exact registration verification for both installs.
