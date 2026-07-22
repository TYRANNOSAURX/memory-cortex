# Upgrade, rollback, and compatibility policy

Memory Cortex upgrades are forward migrations with verified backups, never
in-place downgrades. Schema migration and model reindexing are separate
operations: canonical facts and provenance are authoritative; lexical and
vector indexes are derived state.

## Expand, migrate, contract

Every canonical database change follows three release stages:

1. **Expand.** Add nullable columns, new tables, or new indexes. The release
   must keep reading the old representation. A checksummed migration catalog is
   part of the build; runtime input cannot supply arbitrary SQL.
2. **Migrate.** Backfill in bounded, restartable batches. Writers may dual-write
   during this stage. Health and index status must show incomplete work and the
   system must retain exact-search behavior when semantic state is incomplete.
3. **Contract.** Remove old representations only in a later release after the
   supported rollback window and backup rehearsal have passed. Contract SQL is
   never bundled with the release that first expands the schema.

Migration plans advance exactly one schema version per unique step. Step IDs
and content checksums are immutable. A local build carries a complete,
version-indexed catalog from version 1 through its declared maximum. Every open
compares the persisted version, step ID, and checksum sequence against that
catalog before ledger replay; missing markers, marker tamper, catalog gaps, and
catalog drift fail closed. Schema 0 is the only catalog-free state. The local
SQLite ledger and Cloudflare D1 adapter also reject a mismatched starting
version and unsupported targets. Migration metadata is committed atomically
with each local schema change. D1 prepares each trusted catalog statement and
its marker in one `batch()` transaction; any statement failure rolls back the
whole plan. A retry after a lost response succeeds only when the persisted
version, step IDs, and checksums exactly match the requested plan. A D1 plan is
limited to 40 prepared statements total, with each statement at most 100,000
UTF-8 bytes, so it remains below D1's documented statement limit and leaves
subrequest headroom.

## Required upgrade sequence

1. Quiesce lifecycle-changing operations for the installation.
2. Create and verify a backup. Keep it outside the active data root.
3. Record the running release, schema versions, active embedding generation,
   chain heads, connector checkpoints, and backup identity.
4. Deploy the new binary while the old representation remains readable.
5. Apply only the release's checksummed migration catalog.
6. Verify facts, provenance, spaces, chain integrity, connector checkpoints,
   backup readability, MCP initialization, and health.
7. Build a shadow embedding generation. Do not activate it until exact coverage
   validation passes.
8. Retain the old binary, database backup, and retired vector generation for
   the supported rollback window. Contract only in a later release.

The Phase 3.6 rehearsal is:

```sh
pnpm --filter @memory-cortex/contracts build
pnpm --filter @memory-cortex/adapters-memory build
pnpm --filter @memory-cortex/adapters-local build
pnpm --filter @memory-cortex/local-backup build
node scripts/acceptance/phase36-upgrade-rehearsal.mjs
```

## Rollback

There are two safe rollback modes:

- **Binary rollback before an incompatible schema advance.** Start the older
  binary only when it declares the persisted schema supported.
- **Backup rollback after an incompatible schema advance.** Restore the
  verified pre-upgrade backup into a new empty data root, validate it, then
  atomically change the installation pointer. Never downgrade the live
  database and never overwrite the active root.

The local ledger rejects a database newer than the build's declared maximum.
That rejection is intentional: it prevents an old binary from silently
misreading new canonical state. Cloud deployments use checksummed D1 migration
markers and deployment receipts; a worker rollback may proceed only while its
declared database range includes the live D1 version.

Connector credentials are not present in backups. Restore therefore returns
`reauth-required`; reauthorization is part of rollback completion.

## Version negotiation

| Boundary | Policy |
| --- | --- |
| Canonical local schema | The build declares a maximum and includes every migration definition through it. Newer databases or persisted marker sequences that differ by version, ID, or checksum fail closed before replay or writes. Schema 0 requires an empty catalog. |
| D1 schema | One checksummed catalog entry per version. Missing or drifted definitions fail closed. Schema statements and markers are one atomic `batch()`; an exact persisted marker match is the only lost-response recovery path. |
| Local vector schema | `PRAGMA user_version` newer than the build fails closed. |
| Connector manifest and SDK | Manifest v1 and SDK range `>=1.0.0 <2.0.0`; incompatible connectors receive a stable compatibility error. |
| MCP | `2025-11-25` and `2025-06-18` are supported. A supported request is retained. For an unknown request the server returns its latest supported version, as MCP initialization requires; a client that cannot use the returned version must disconnect. Restored sessions with an unsupported version are rejected. |
| Core wire envelopes | Protocol version `1` is strict; unknown versions fail schema validation. |
| Core streaming backup | Format v1 is the current supported format and has a frozen byte fixture. Unknown formats fail closed. |
| Local physical snapshot | Format v2 is the current supported format. Unknown formats fail closed. |

The checked-in core backup fixture is a format anchor created from this source
tree. It is explicitly **not** evidence from an older released binary. The first
RC must archive its package, database seed, and backup artifact; RC-2 and later
must restore the immediately preceding RC artifact before release.

## Embedding model changes

Model identity, dimensions, metric, and generation form one compatibility
tuple. Generations never mix. A model change uses a monotonically increasing
shadow generation:

1. prepare generation `N+1`;
2. embed and write the complete current corpus to `N+1`;
3. validate exact expected record coverage;
4. atomically activate `N+1`;
5. retain generation `N` as retired until the rollback window closes.

An incomplete generation cannot activate. Reverting to an older model is also
a forward operation: build generation `N+2` with the old model, validate it,
then activate it. Retired generation numbers are never reactivated. During an
embedding outage or rebuild, exact search remains available and semantic
results must report partial/unavailable state instead of silently mixing
generations.

## Capacity and cost calibration

Run the local calibration on deployment-class hardware and at the actual
embedding dimensions:

```sh
pnpm --filter @memory-cortex/adapters-local-vector build
PHASE36_CAPACITY_RECORDS=25000 \
PHASE36_CAPACITY_DIMENSIONS=768 \
node --expose-gc scripts/benchmarks/phase36-capacity-cost.mjs
```

The script reports ingest throughput, filtered-query p50/p95/p99, physical
bytes per vector record, and RSS growth. It is a calibration, not a hard limit
or service-level objective. Keep at least twice the measured RSS growth as
headroom, alert at 80 percent disk utilization, and rerun at the expected
record count and dimensions before setting a production limit. If the
deployment exceeds its query latency budget or semantic provider is
unavailable, expose degraded health and continue exact search rather than
changing result semantics.

Currency output has no provider-price defaults because pricing changes. Supply
all of these values to produce an estimate:

- `PHASE36_EMBED_USD_PER_MILLION_TOKENS`
- `PHASE36_VECTOR_GB_MONTH_USD`
- `PHASE36_QUERY_USD_PER_MILLION`

Usage inputs are `PHASE36_MONTHLY_DOCUMENTS`,
`PHASE36_AVERAGE_CHARACTERS`, `PHASE36_COST_DIMENSIONS`, and
`PHASE36_MONTHLY_QUERIES`. The output states its token and storage assumptions;
it is planning math, not a provider invoice.
