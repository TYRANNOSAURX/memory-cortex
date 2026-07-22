# Local connector runtime

This package executes the root-fenced filesystem connector through the shared
`ConnectorHost` and a caller-provided, same-space local writer. It owns only the
connector checkpoint and scheduling state; it does not own or close the local
runtime.

```ts
const preview = await previewLocalFolder(runtime.space, {
  connectorInstanceId: "filesystem-notes",
  source: "local-notes",
  allowedRoots: ["/absolute/path/to/notes"],
});

// Present the canonical roots, policy, exclusions, and samples first.
const approval = approveLocalFolderPreview(preview);
const folders = await openLocalFolderRuntime({
  root: localDataRoot,
  target: runtime,
  config,
  approval,
  schedule: { enabled: true, intervalMs: 300_000 },
});

await folders.syncIfDue();
```

The approval is non-secret, but it is narrowly bound to the local space,
connector identity, source, canonical roots, effective allow/deny policy,
resource limits, and circuit-breaker thresholds. Configuration or canonical-root
drift fails closed. Content changes under an approved policy remain eligible for
incremental synchronization.

Checkpoints commit only after each ledger page is durable. A process interruption
therefore resumes at the next page after reopen. Excessive delete/rewrite events
or a previously populated root disappearing pause the connector. A newly issued
approval token is required to clear that pause after the source has been
inspected or restored.

Sync/status results contain only fixed codes, counts, timestamps, and connector
identity. Filesystem paths are returned only by the explicit preview API.

Disconnect is a durable retirement, not a config-file delete. Call
`beginLocalFolderRetirement()` first to turn scheduling off and fence sync and
reapproval, submit the connector's canonical source deletes with
`retireLocalConnectorSources()` from `@memory-cortex/local-runtime`, then call
`completeLocalFolderRetirement()` only after projection convergence succeeds.
The `(space, connectorInstanceId)` row remains permanently retired, so the ID
cannot be reused. Active exact/vector search content is removed while immutable
sanitized ledger history remains available for audit and deterministic restore.
