# Local filesystem connector

This connector indexes explicitly approved local directory roots without changing
the connector SDK or host contracts. It is intended for the Phase 2 local runtime.

```ts
import {
  approveFilesystemPreview,
  LocalFilesystemConnector,
  previewFilesystemSources,
} from "@memory-cortex/connectors-filesystem";

const proposed = {
  connectorInstanceId: "filesystem-notes",
  source: "local-notes",
  allowedRoots: ["/absolute/path/to/notes"],
};
const preview = await previewFilesystemSources(proposed);
// Present preview.roots, preview.policy, exclusions, and samples to the user.
const consent = approveFilesystemPreview(preview); // call only after approval
const connector = new LocalFilesystemConnector({
  config: { ...proposed, consent },
  clock,
});
```

Consent binds the canonical roots and effective read policy, not the current file
listing. Changing a root, allowlist, denylist, or byte limit requires a new preview
and approval. Content changes within an approved policy do not.

## Safety model

- Roots must be explicit absolute directories. The filesystem root, duplicates,
  and nested roots are rejected.
- Denied path and filename checks happen before any file open. Built-in denials
  include VCS metadata, dependency trees, Memory Cortex state, `.env*`, common
  package-manager credential files, and SSH private-key names.
- Only the exported conservative text-extension allowlist is accepted. Regular
  file, per-file, file-count, and aggregate-byte limits are enforced.
- Symlinks are never followed. Protected reads combine `realpath` containment,
  `O_NOFOLLOW`, device/inode checks before and after open, bounded reads, and a
  final descriptor stat to detect path or content races. A platform without
  `O_NOFOLLOW` support fails closed instead of weakening this boundary.
- Cursor checkpoints contain content hashes. Each checkpoint advances only the
  changes in its page, so replay from the last durable cursor is crash-safe.
- Rename provenance is emitted only for a globally unique content hash. The
  delete/upsert pair is never split across pages.
- A missing root, device replacement, formerly populated root becoming empty,
  excessive deletes, or excessive same-path rewrites stops the scan before the
  connector emits destructive events. The operator must inspect the source and
  deliberately establish a new baseline instead of silently accepting it.

The connector never includes canonical root paths in source-document metadata;
documents carry only root index, relative path, size, extension, and content hash.
