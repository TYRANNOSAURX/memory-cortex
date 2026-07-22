# Memory Cortex Claude Code hooks

This package contains provider-neutral hook behavior. A platform composition
root supplies a space-bound memory source, opaque transcript locator, cache,
idempotency store, and session spool. Raw session IDs, transcript paths, and
unscrubbed prompts are never persisted by the hook runtime.

Every hook is fail-open and returns exit code zero. Provider exceptions are
reduced to fixed diagnostic codes. Hook registration and local filesystem
adapters belong to the installer package rather than this package.
