# Local-folder connector authoring example

This standalone package is an educational connector written as an ecosystem
author would write it. It imports only the published surfaces
`@memory-cortex/connector-sdk` and `@memory-cortex/connector-sdk/testing`; it
does not import Memory Cortex internals or reuse the repository's production
filesystem connector.

It recursively ingests bounded UTF-8 `.md` and `.txt` files from one explicit
allow-root. The example is intentionally read-only.

## SDK concept walkthrough

1. **Identity and manifest:** `LOCAL_FOLDER_CONNECTOR_TYPE` is package-stable;
   the host-supplied `instanceId` distinguishes installations. The frozen v1
   manifest declares initial sync, incremental sync, and deletes.
2. **Closed settings:** `parseSettings` independently enforces the manifest's
   JSON Schema. `allowRoot` must be absolute. Operators must choose finite
   limits for depth, directory entries, files, per-file bytes, total bytes, and
   page size.
3. **Public author context:** content, revision, external-ID, delete, and page
   digests use the SDK's injected `hasher`. There are no imports from a host,
   ledger, index, checkpoint store, or storage adapter.
4. **Stable documents:** an external ID hashes `instanceId + relativePath`, so
   editing a file preserves identity. A revision hashes its content, size, and
   modification time, so content and metadata modifications become upserts.
5. **Authoritative deletes:** a delete is emitted only after a complete,
   successful bounded scan proves that a previously checkpointed path is gone.
   A permission, limit, or I/O failure aborts the scan instead of inventing
   deletions.
6. **Checkpoint/replay:** the cursor contains a bounded prior inventory plus an
   in-progress inventory and page offset. Page events and page IDs are
   deterministic. An apply-before-checkpoint crash therefore replays the exact
   page; if a not-yet-materialized file changes during an in-progress scan,
   polling fails with `cursor-expired` instead of emitting mismatched metadata
   and content. A change to an already-materialized file is caught on the next
   bounded scan.
7. **Cancellation:** authentication, traversal, every directory entry, every
   file chunk, and event materialization check the SDK cancellation signal.
8. **Conformance:** the tests run the public `MockConnectorHost` and
   `runConnectorConformance`, including initial/incremental sync, delete,
   cancellation, and crash replay.

The implementation resolves the allow-root before each poll, ignores static
directory-entry symlinks, rejects cursor path traversal, verifies every
resolved path remains inside the resolved root, and opens files with
`O_NOFOLLOW`. It never emits the absolute allow-root in document metadata.

This example is only for a trusted owner-controlled, non-adversarial local
tree. `O_NOFOLLOW` protects the final path component; it does not make the full
path traversal race-free. An attacker with concurrent rename or write control
over the allow-root or an intermediate directory can race the JavaScript path
checks by replacing an intermediate component. Ordinary Node path APIs do not
provide a portable directory-descriptor/openat traversal that would eliminate
that race. These controls narrow accidental escape and block static symlink and
cursor-path attacks, but this package is not an OS sandbox. Do not point it at a
tree writable by an untrusted process; isolate the connector and source with OS
permissions or a sandbox when the local tree is not fully trusted.

For the complete contract and threat model, read the SDK's
[authoring guide](../../packages/connector-sdk/AUTHORING.md) and
[security guide](../../packages/connector-sdk/SECURITY.md).

## Try it against the repository SDK candidate

The example is deliberately outside the pnpm workspace so the test proves the
package can stand alone. From the repository root:

```sh
pnpm --filter @memory-cortex/connector-sdk build

TMP_DIR="$(mktemp -d)"
pnpm --filter @memory-cortex/connector-sdk pack --pack-destination "$TMP_DIR"
cp -R examples/local-folder-connector "$TMP_DIR/connector"

cd "$TMP_DIR/connector"
npm install "$TMP_DIR/memory-cortex-connector-sdk-1.0.0.tgz"
npm run typecheck
npm test
npm pack --dry-run
```

After the SDK has a real Phase 4 registry release, a third-party package can
replace the tarball install with:

```sh
npm install @memory-cortex/connector-sdk@^1.0.0
```

Do not interpret that future command as evidence that the package is currently
published.
