# Backup and restore runbook

Memory Cortex uses different backup containers for cloud and local modes but
shares the same principles: stream data, verify integrity, exclude credentials,
restore only into isolated scratch or empty targets, and reconcile derived
indexes before serving.

## Local backup

```sh
memory-cortex backup local \
  --install-id INSTALL_ID \
  --to /absolute/path/snapshot
```

Success reports `created-and-verified`. The lifecycle lease prevents folder
addition, retirement, and backup metadata from racing. A snapshot contains the
canonical SQLite state, objects, non-secret recovery metadata, and a strict
`manifest.sqlite`. It excludes provider credentials, Ollama model files, and
the derived vector database.

Store snapshots on trusted encrypted media with owner-only access. A verified
hash detects corruption; it does not authenticate who created the snapshot.

## Local inactive restore

```sh
memory-cortex restore local \
  --from /absolute/path/snapshot \
  --to /absolute/path/new-empty-root
```

The destination must be new and empty. Restore validates the catalog, hashes,
sizes, SQLite integrity, object inventory, recovery metadata, and source
binding. It publishes no client or scheduler registration. Vectors are omitted
and must be rebuilt from canonical state.

## Local lost-install activation

Preview without approval first:

```sh
memory-cortex restore local \
  --from /absolute/path/snapshot \
  --to /absolute/path/new-empty-root \
  --activate
```

Review the exact snapshot identity, target, recovered config, registration,
model, connector, and credential requirements. Then repeat with the returned
digest:

```sh
memory-cortex restore local \
  --from /absolute/path/snapshot \
  --to /absolute/path/new-empty-root \
  --activate \
  --approve APPROVAL_DIGEST \
  --yes
```

The approved attempt re-verifies the snapshot, restores to an owned target,
reconciles every exact/vector projection, re-enters required provider keys,
and repairs clients and scheduling before service. If interrupted, preserve the
journal and target and repeat the identical command after fixing the stated
prerequisite.

## Cloud backup and scratch restore

```sh
memory-cortex backup --config ./memory-cortex.json --space SPACE_KEY
memory-cortex restore --config ./memory-cortex.json --space SPACE_KEY
```

Backup creates a new immutable per-space stream and verified receipt. Restore
streams the latest backup into scratch D1, verifies chain and row count, reports
credential reauthorization needs, and leaves active data unchanged. v1 has no
cloud command that replaces active data from backup.

## Upgrade and rollback

Before an upgrade, record the running artifact/version, schema version, chain
heads, connector checkpoints, active model generation, and backup identity.
Keep the old artifact and backup for the rollback window. If the new schema is
not readable by the old binary, restore the pre-upgrade snapshot to a new root;
never downgrade the live database in place.

See [UPGRADING.md](UPGRADING.md) for expand-migrate-contract rules and model
generation migration.

## Recovery drill checklist

- [ ] Backup command completed and verified.
- [ ] Snapshot/object bytes were copied outside the active data root.
- [ ] Restore target was empty and isolated.
- [ ] Corrupt/truncated input was rejected without partial publication.
- [ ] Facts, provenance, spaces, chain heads, and connector checkpoints match.
- [ ] Credentials were absent and reauthorization was required where expected.
- [ ] Exact search worked before semantic rebuild.
- [ ] Shadow vector generation reached complete coverage before activation.
- [ ] MCP initialization, write/read, doctor, and verify passed.
- [ ] The drill's peak memory stayed within the documented bound.
- [ ] Artifact version, platform, duration, and result were attached to release
      or operations evidence.

The checked-in backup fixture anchors the current format. It is not evidence of
compatibility with a real previous release; RC-2 and later must restore actual
artifacts archived from the prior RC.
