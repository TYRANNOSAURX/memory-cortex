# Migrating from Cortex v4

Memory Cortex can preflight and migrate the canonical fact history from two
legacy Cortex v4 archive formats:

- `cortex-ledger-export` version 2; and
- `memory-cortex-v4-canonical-snapshot` version 1.

Migration is deliberately narrower than a full database clone. It translates
validated fact history through the open-source ledger API. It does not copy
derived indexes, source documents, jobs, cursors, renders, vectors, clients, or
other legacy runtime state. It never writes to the source.

## Keep realms physically separate

Export, preflight, rehearse, and migrate each realm independently. Use a
different local installation, data root, output directory, and operator-declared
realm label for each one. Generic labels such as `source-a` and `source-b` are
sufficient. Never combine archives or infer a realm from fact content.

The version 2 export has no authenticated realm field. Its `--realm` value is an
operator declaration bound into the preflight digest. A canonical snapshot does
carry a realm field, which must exactly match `--realm`, but its embedded
checkpoint proves only internal chain binding. Keep independently authenticated
source backup evidence for either format.

## 1. Run the read-only preflight

Use one gzip NDJSON object and its matching JSON sidecar from the same backup:

```sh
memory-cortex migrate preflight \
  --export /absolute/path/source-a.ndjson.gz \
  --sidecar /absolute/path/source-a.manifest.json \
  --realm source-a
```

Input paths must be absolute regular files owned by the current user, have a
single filesystem link, and use exact mode `0600`; symbolic links are refused.
Prepare downloaded artifacts before preflight with
`chmod 600 archive.ndjson.gz archive.manifest.json`. The command streams the
gzip and performs no target writes. Success returns only
archive metadata, counts, hashes, the declared realm, and a `preflightDigest`.
It never prints fact values or local input paths.

Depending on the format, preflight verifies the exact durable table inventory,
gzip/object and body digests, embedded-manifest/sidecar agreement, framing,
counts, fact value hashes, monotonic fact IDs, and the rolling fact chain.
Canonical snapshots also verify their embedded checkpoint against that chain.

Preflight does not prove creation-time export authenticity. For version 2 it
also does not prove source-realm binding. Preserve the source system's separate
backup manifest, checkpoint, or authenticity record alongside the archive.

## 2. Prepare an isolated target

Create a new local installation containing exactly one space. The installation
must have its own non-overlapping data root and an empty canonical ledger. Stop
every MCP client, menu-bar app, hook, scheduler, or other process that can open
or write the target, then keep the target quiescent for the entire migration.
The migration lifecycle lock prevents another lifecycle command from racing it;
it cannot freeze a client process that was already running.

Use a private output directory. It contains a value-free, hash-chained ID mapping
and a digest-bound report. The target database itself contains the migrated fact
values, so protect its data root normally.

## 3. Apply the approved archive

Copy the exact `preflightDigest` from step 1 into the approval flag:

```sh
memory-cortex migrate apply \
  --export /absolute/path/source-a.ndjson.gz \
  --sidecar /absolute/path/source-a.manifest.json \
  --realm source-a \
  --approve-preflight-digest PRECISE_64_CHARACTER_DIGEST \
  --target-install source-a-rehearsal \
  --target-space personal \
  --output /absolute/private/path/source-a-migration
```

The command validates the entire mapping before opening the target, reruns the
full archive preflight, and refuses a changed digest. It then applies only public
ledger commands with deterministic command and idempotency IDs. A rerun resumes
from the hash-chained mapping artifact, including the crash window where a ledger
command committed immediately before its mapping record was flushed.

The current mapping is intentionally strict:

- non-tombstone legacy `text` values become target `string` values;
- tombstones become ledger retractions;
- `interactive` and `session-miner` authorities remain unchanged;
- `email-miner` becomes `connector`;
- `source_ref`, when present, becomes provenance `externalId`;
- legacy timestamps, confidence, logical keys, supersession order, value hashes,
  and source evidence are verified; and
- unsupported authorities, value types, archived/expiring facts, invalid target
  contracts, branched replacement histories, or cross-key replacements block
  the migration before the target opens.

Legacy `entity_type`, `kind`, `source_type`, `asserted_by`, and `schema_version`
remain in the authenticated source evidence but have no target fact field. The
report lists that transformation explicitly.

## 4. Verify before any activation

A successful apply report means `canonical-fact-ledger-history` is complete. It
does not claim that excluded legacy runtime tables were migrated, that clients
were registered, or that a cutover occurred. Keep the source service untouched.

With all writers still stopped, run:

```sh
memory-cortex verify local --install-id source-a-rehearsal
memory-cortex doctor local --install-id source-a-rehearsal
```

For semantic profiles, require healthy lexical/vector projection status before
testing search parity. Compare source and target fact-version counts, current
heads, tombstones, provenance, and representative exact/semantic searches. Treat
the generated mapping and report digests as rehearsal evidence.

Client registration, a final source delta/freeze, switchover, and rollback are
separate operator-controlled phases. `migrate apply` performs none of them.

## 5. Use a bounded lookup bridge when necessary

If active clients still require legacy numeric IDs, generated renders, or old
response shapes, keep that source available only through the
[legacy MCP read-only bridge](LEGACY-READONLY-BRIDGE.md). The bridge filters the
advertised catalog and rejects every non-allowlisted `tools/call` before it can
reach the source. It does not make the old and new APIs shape-compatible and it
does not freeze other legacy writers for you.

Make the new install-aware MCP servers the only write authority before enabling
the bridge. Retire it after dependent workflows have moved; it is deliberately
a migration aid, not a permanent dual-runtime architecture.
