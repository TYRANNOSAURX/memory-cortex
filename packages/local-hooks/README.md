# `@memory-cortex/local-hooks`

Offline Claude Code hook integration for the local Memory Cortex runtime.

- Hook cache, prompt idempotency, sanitized session spool, leases, retry state,
  and dead letters live in the same private `cortex.sqlite` as local memory.
- Transcript paths must resolve beneath an approved Claude project root
  (`~/.claude/projects`, `CLAUDE_CONFIG_DIR/projects`, or an explicit root),
  then are opened with `O_NOFOLLOW`, checked against the owner-only descriptor
  before and after reading, cleaned, and scrubbed before SQLite sees any text.
  Raw paths and raw session identifiers are never persisted.
- `LocalClaudeHookRuntime` consumes a caller-owned `ComposedLocalRuntime` and
  keeps the existing bounded, fail-open Claude hook protocol.
- `LocalSessionSpoolDrainer` consumes a caller-owned session-miner runtime and
  commits through `ExtractionIngestService`. Exact-only runtimes do not spool or
  mine sessions.
- Completed and dead-letter rows immediately clear transcript text. Scheduled
  drains also prune old cache, prompt-idempotency, and terminal spool records
  using bounded per-space retention windows.

This package opens no listener and imports no CLI, cloud adapter, or network
transport.
