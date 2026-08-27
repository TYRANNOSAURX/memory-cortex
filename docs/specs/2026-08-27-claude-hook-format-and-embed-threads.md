# Blueprint: Claude-legal hook format + self-heal, and embedder thread pinning

Rev 2 — incorporates the two-AI plan cross-challenge (Sol/GPT-5.6 review 2026-08-27,
verdict NEEDS_CHANGES, 6 high + 1 medium; all findings accepted, F5's fix adapted).

## Goal

Two field incidents (2026-08-27, the reporting install) traced to structural defects in this repo:

1. **Hook registration writes a shape Claude Code does not support.** `hookHandler()` in
   `packages/cli/src/client-config.ts` emits `{type, command, args: [...], timeout, async?}`.
   Claude Code's hook schema is a single `command` shell string with `type` and `timeout`;
   it has no `args` and no `async`. When Claude Code rewrites `~/.claude/settings.json`, it
   strips unknown fields — leaving `{type, command: "<node path>", timeout}`. Bare `node`
   evals the hook's stdin JSON as JavaScript → SyntaxError exit 1 on every prompt, silently.
   Field evidence: all 8 hook entries stripped since ~2026-07-11; `type`, `command`,
   `timeout` survived; `args` and `async` did not.
2. **No self-heal exists.** (a) The stripped shape is invisible to `claimsHookEntry` /
   `claimsInstallHookEntry` (both require `args`), so `mergeClaudeHooks` pushes a NEW entry
   alongside the zombie — accumulating broken duplicates. (b) Nothing converges hooks on
   ordinary app/bridge startup: `bin.ts`'s `app-bridge` branch verifies assets and serves,
   never calling `registerClients` (only init/repair/update do).
3. **Embedder thread count trusts llama.cpp's host-core detection.** In an LXC, sysfs is
   not namespaced, so ollama sized 14 threads inside a 4-core container → spin-wait
   collapse: 11–14 s per 7-token embed (measured; 113 ms after pinning). The field fix
   (model-tag `num_thread 4`) is silently reverted by any `ollama pull`. The engine's Node
   process reads CPU count through sched_getaffinity (cgroup-aware) — on Linux loopback its
   view is authoritative.

## Requirements & Non-Goals

Must be true when done:

- **R1 — Legal emission.** Hook entries emitted for Claude Code contain ONLY fields Claude
  Code preserves: `type: "command"`, `command: <single shell string>`, `timeout: <number>`.
  No `args`, no `async`. The command string is the runtime command and script, each
  double-quoted (paths contain spaces), followed by
  ` hook --install-id <id> --space <space>`. Once emitted in this shape, Claude Code
  settings rewrites are lossless — the original failure mode is structurally gone.
- **R2 — Convergence, three generations.** Registration over a settings file holding
  (a) exact legacy args-format entries owned by this runtime+script+install, or
  (b) corroborated stripped zombies (see R3), converges to exactly ONE new-format entry
  per event — migrate/sweep, never duplicate, never conflict-error on our own wreckage.
  Genuinely foreign entries: preserved untouched when they don't claim us, and
  `client-config-conflict` when they claim us but match no owned/migratable shape —
  unchanged protection.
- **R3 — Zombie adoption is corroborated, never guessed** (Sol F2). A zombie is adopted
  only when ALL hold: single-hook entry; hook keys are exactly a subset of
  `{type, command, timeout}` with `type === "command"`; `command === runtimeCommand`
  exactly (no arguments in the string); no `args` key; AND the mutating install's receipt
  establishes that this runtimeCommand registered Claude hooks. A bare-node entry that
  fails corroboration → `client-config-conflict`, not deletion. (Rationale: CLI installs
  may use shared `/usr/bin/node`; a foreign stripped hook is indistinguishable by command
  alone.)
- **R4 — Migration permission is exact, claims stay loose** (Sol F3). A distinct
  exact-legacy-owner predicate (single-hook entry; exact legacy key set incl. `args`;
  exact command; exact six-element argv `[script, "hook", "--install-id", id, "--space",
  space]`; event-correct timeout/async shape) is the ONLY legacy shape migration may
  remove. The existing loose `claimsHookEntry` / `claimsInstallHookEntry` logic remains
  conflict-only — it never authorizes removal.
- **R5 — SessionEnd is synchronous with headroom** (Sol F4). SessionEnd emits
  `timeout: 5` (same as other events). Dropping `async` is an intentional behavior change:
  document it in CHANGELOG.md and update `docs/PHASE1-ACCEPTANCE.md` where it describes
  SessionEnd as asynchronous. A test proves the durable spool write completes within the
  budget via a real spawned-shell invocation.
- **R6 — Startup self-heal** (Sol F1). The `app-bridge` startup path
  (`packages/cli/src/bin.ts` `app-bridge` branch, before `runNativeAppBridgeNode` serves)
  runs a drift-gated hook convergence: read the Claude settings file; if and only if the
  install's expected hook entries deviate (missing / legacy / zombie), run the serialized
  registration repair for hooks (through `serializeClientMutation` — same lock discipline
  as registerClients). On `client-config-conflict` or any convergence failure: write a
  single `[memory-cortex] hook_converge_failed ...` stderr diagnostic and CONTINUE serving
  the bridge (memory must not brick because settings are weird). Equivalent trigger for
  CLI-only installs: the same drift-gated converge at `mcp-proxy` startup, gated on the
  install's receipt actually claiming claude-code hooks and the settings path existing;
  same never-fatal semantics. Drift-gated means the common case is read-only.
- **R7 — Routing proofs distinguish generations** (Sol F6). Recognition is a five-state
  model — `exact-current`, `exact-legacy-owned`, `canonical-zombie`, `foreign-claim`,
  `absent` — and call sites choose explicitly:
  - `mergeClaudeHooks`: removes exact-current (rebuild) + own exact-legacy (migrate) +
    corroborated zombies (sweep); conflicts on foreign-claim; preserves the rest.
  - `hasOtherValidClaudeInstallation`: a PEER's exact-current OR exact-legacy entry counts
    as a valid other installation (a legacy peer hook still executes → must force
    routing).
  - `provesSoleClaudeHookInstallation` (and the receipt-counting proof ~lines 870–1010):
    any canonical-zombie or unattributable claim present → sole ownership NOT proven
    (fail closed).
- **R8 — Embedder pinning is deployment-aware** (Sol F5, fix adapted). `OllamaEmbedder`
  sends `options: { num_thread: N }` on `/api/embed` when EITHER (a) the caller passed an
  explicit `numThreads` (always sent, any platform — operator override), or (b) no
  override was given AND the transport target is loopback AND `process.platform ===
  "linux"` — then `N = min(availableParallelism(), 256)`. Otherwise the `options` field is
  omitted entirely (macOS app, remote ollama: the server's own detection is trusted).
  `numThreads` is validated 1..256 via `boundedInteger`. Rationale vs Sol's `min(x, 4)`:
  a fixed cap of 4 under-uses correct larger containers; the Linux-loopback gate removes
  the macOS/remote hazard Sol identified while keeping the authoritative case pinned.

Non-goals (out of scope — do not touch):
- MCP server registration (`.claude.json` stdio servers legitimately use `command`+`args`).
- Codex client registration; routing policy file format; receipts schema; spaces model.
- The hook runtime's argv parsing (the shell splits the single string into the same argv).
- Any change to what hooks DO.

## Approach

**Chunk A — packages/cli (hook format, recognizers, self-heal):**

1. `hookHandler()` → `{ type: "command", command: <quoted string per R1>, timeout: 5 }`
   (all four events; SessionEnd loses `async`, gains timeout 5 per R5). Update the
   `HookHandler` type; keep it the single source of the expected shape.
2. Quoting helper in `client-config.ts`: wrap each path in double quotes; throw
   `cliError("client-config-invalid")` if a path contains `"`, `\`, `` ` ``, `$`, or any
   control character (incl. newline). Reject, don't escape.
3. Recognizer set (R4/R7): `isOwnedHookEntry` (exact new shape; sorted keys
   `command,timeout,type`), `isExactLegacyOwnedHookEntry` (per R4),
   `isCanonicalZombieHook` (shape half of R3), plus the existing loose claims kept
   conflict-only. Zombie corroboration (receipt half of R3) lives at the merge call site
   where receipts are in hand.
4. `mergeClaudeHooks` / `rewriteClaudeHookCommand` / the presence-verification block
   (~870–1010): apply the R7 call-site table. Read those functions fully first; preserve
   the receipt-proof style. `rewriteClaudeHookCommand`'s source/target handlers inherit
   the new shape via `hookHandler`; its migration must also accept exact-legacy and
   corroborated-zombie source entries (crash-recovery paths — Sol F7).
5. Startup converge (R6): a small exported `convergeClaudeHooksIfDrifted(...)` used by
   the `app-bridge` branch in `bin.ts` and the `mcp-proxy` startup path. Never fatal.
6. Tests (`packages/cli/test/`): update `claude-hook-install-fixture.ts` + every test
   asserting the old shape (incl. the tampered-`async` test — its premise dies with R5).
   Add regressions:
   a. Register over a corroborated stripped zombie → swept, one new-format entry/event,
      foreign non-claiming entries untouched.
   b. Register over own exact-legacy entries → migrated, no conflict, no duplicate.
   c. Foreign bare-node entry (no receipt corroboration for that command) →
      `client-config-conflict`, nothing deleted (Sol F2).
   d. Loose-claiming foreign entry (wrong space / extra args / reordered) → conflict,
      never removed (Sol F3).
   e. Quoting: spacey paths round-trip to the same argv through `sh -c` (assert via real
      shell split); hostile chars throw.
   f. Hook-level JSON keys are exactly `type,command,timeout` (R1 assertion).
   g. `app-bridge` startup over seeded zombies → converged without an explicit repair;
      over clean settings → settings file byte-identical (drift gate is read-only);
      converge failure → bridge still serves, diagnostic on stderr (Sol F1).
   h. Rebind/process-loss: legacy source entries, old-command zombies, target-command
      zombies after simulated process loss, mixed generations, rollback after hooks
      written but receipt uncommitted (Sol F7).
   i. Two-install routing: current/current, current/legacy-peer (peer forces routing),
      zombie-peer (sole ownership not proven) (Sol F6).
   j. SessionEnd durability: spawned-shell SessionEnd completes its spool write within
      the timeout budget (Sol F4).

**Chunk B — packages/adapters-ollama (request-level thread pinning per R8):**

1. `OllamaEmbedderOptions.numThreads?: number` (bounded 1..256). Resolution per R8 —
   the embedder needs to know whether its transport target is loopback: reuse/expose the
   existing loopback determination in `http.ts` (it already implements a loopback fence)
   rather than re-parsing the URL.
2. `#run` conditionally includes `options: Object.freeze({ num_thread: N })`; both
   `embed()` and the identity probe flow through `#run`.
3. Tests: explicit override always sent (any platform); Linux+loopback default sent and
   equals `min(availableParallelism(), 256)`; macOS or remote without override → no
   `options` key; bounds enforced. Platform gating testable via injected platform/
   parallelism values (small seam, not `process.platform` monkey-patching).

**Docs:** CHANGELOG.md entry covering both fixes, the migration/self-heal behavior, and
the SessionEnd sync change; `docs/PHASE1-ACCEPTANCE.md` async wording updated. No other
doc shows hook JSON (verified).

## Acceptance Criteria

- `pnpm --filter memory-cortex test` (the cli package's real name — the
  `@memory-cortex/cli` filter matches nothing and false-greens) and
  `pnpm --filter @memory-cortex/adapters-ollama test` pass; root `pnpm lint`,
  `pnpm typecheck`, `pnpm build` pass.
- Regression tests (a)–(j) exist and pass; (a)–(d) demonstrably fail against the old
  implementation or encode behavior the old code cannot produce.
- Emitted hook JSON keys exactly `type,command,timeout`; command string shell-splits to
  the legacy argv (asserted through a real shell).
- Embed POST: pinned on Linux loopback + explicit override; omitted on macOS/remote
  default — all asserted on the actual request body.

## Shared Source Registry

- Reuse `HOOK_EVENTS`, `cliError`, `boundedInteger`, `serializeClientMutation`, the
  `http.ts` loopback determination. New quoting helper stays in `client-config.ts`.

## Chunks (file-owned assignments)

1. **Chunk A** → Sol (Codex write mode) | Effort: MAX — config-mutation code with receipt
   proofs; high blast radius on users' settings files.
   Files: `packages/cli/src/client-config.ts`, `packages/cli/src/bin.ts` (app-bridge +
   mcp-proxy startup wiring only), `packages/cli/test/claude-hook-install-fixture.ts`,
   `packages/cli/test/*.ts` (hook-shape tests), `CHANGELOG.md`,
   `docs/PHASE1-ACCEPTANCE.md`.
2. **Chunk B** → Sol (Codex write mode) | Effort: HIGH.
   Files: `packages/adapters-ollama/src/embedder.ts`,
   `packages/adapters-ollama/src/http.ts` (loopback exposure only),
   `packages/adapters-ollama/test/ollama.test.ts`.

## Dependencies

Chunks A and B independent (disjoint files); build sequentially (stateless Codex, one tree).

## Review tier: DUO

No auth/PII/schema triggers. Escalate on any Sol critical or unresolved disagreement.
