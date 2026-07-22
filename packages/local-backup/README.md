# Local backup adapter

Creates portable, integrity-checked directory snapshots for a local Memory
Cortex runtime. A snapshot contains the canonical SQLite database, referenced
object files, and (when present) the derived vector database. It never contains
OS-vault credentials.

Vector state is captured before canonical state so the backup can be inspected
and verified, but it is deliberately **never restored**. Vectors are a derived
cache; restoring an older copy could serve stale semantic results if a process
crashed before reconciliation. Restore writes a private
`.projection-reconcile-required.json` marker and leaves `vectors.sqlite`
absent, making a rebuild mandatory rather than advisory.

Restore is deliberately non-destructive: the target data root must not already
exist. The CLI can leave that root inactive for inspection or, after a
`restore local --activate` preview, use
`--activate --approve DIGEST --yes` with an approval bound to the exact verified
snapshot identity, recovery descriptor, and target to reconstruct a lost
non-secret install, rebuild all projections, and register a healthy runtime.
The approval invocation re-verifies and recomputes that binding before
comparison. The CLI supplies a content-bound ownership marker so an interrupted
activation may resume the exact restored root while rejecting an unrelated
pre-existing directory. It never overwrites an existing installation.

```ts
import { LocalSnapshotService } from "@memory-cortex/local-backup";

const snapshots = new LocalSnapshotService();
await snapshots.create({
  sourceRoot: "/private/runtime-data",
  snapshotRoot: "/private/backups/2026-07-18",
  // Optional, bounded JSON. Never include credential values.
  recoveryMetadata: {
    installId: "local-primary",
    profile: "exact-only",
    spaces: [{ spaceId: "stable-space-id", displayName: "Personal" }],
  },
});
await snapshots.verify({ snapshotRoot: "/private/backups/2026-07-18" });
await snapshots.restore({
  snapshotRoot: "/private/backups/2026-07-18",
  targetRoot: "/private/runtime-data-restored",
});
```

Creation and restore use private sibling staging directories and publish with
an atomic rename. SQLite files are captured online with `VACUUM INTO`. Large
objects are hashed and copied as streams using no-follow opens; only immutable
paths referenced by the captured canonical database are included. Each copied
object must match both the catalog size and its `sha256:` catalog checksum.
Verification rejects traversal, symbolic links, non-private permissions,
unexpected files, hash or size mismatches, object-catalog drift, and failed
SQLite integrity checks.

`LocalSnapshotService` is the streaming storage primitive; it does not own an
installation's config lifecycle. The `memory-cortex backup local` composition
holds the durable per-install lifecycle lease while it captures both canonical
state and the recovery descriptor. Any other embedder that supplies live
recovery metadata must provide equivalent serialization, especially against
folder add and permanent retirement.

These hashes prove internal consistency, not origin authenticity. The package
does not sign or MAC a snapshot with an external key. Activate lost-install
metadata only from backup storage whose provenance and access controls are
trusted.

The snapshot catalog is a strict `manifest.sqlite` database. File rows are
inserted, verified, and restored with SQLite iterators; the implementation does
not build an in-memory file array or impose an object-count ceiling. Copy and
hash windows are capped at 64 KiB and shrink to the size of small files. The
optional recovery descriptor is canonical JSON capped at 128 KiB. Its SHA-256
is verified whenever the manifest opens, and it is returned by both `verify`
and `restore`; callers can use it to reconstruct non-secret install metadata.
Credential values do not belong in this descriptor and are never collected by
the backup service.

The manifest intentionally carries no credential material and declares
`vectorRestorePolicy: "discard-and-rebuild"`. A successful restore returns
`requiresProjectionReconcile: true`; callers clear the marker only after normal
projection reconciliation has rebuilt current derived indexes.
