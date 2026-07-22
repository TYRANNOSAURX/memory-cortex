# Phase 3.6 upgrade and capacity acceptance

Date: 2026-07-19

Result: **source acceptance passed with explicit release- and
environment-owned gates remaining**.

This phase closes the local migration integrity gap, rehearses safe upgrade and
backup rollback, pins current backup bytes, verifies protocol/model generation
behavior, and records a local capacity calibration. It does not claim a
historical preview binary existed.

## Evidence summary

| Requirement | Evidence | Result |
| --- | --- | --- |
| Expand-migrate-contract policy | [`docs/UPGRADING.md`](../UPGRADING.md) | Passed, documented |
| Migration integrity | Shared contract requires one unique checksummed step per version; local SQLite requires a complete version-indexed build catalog, applies transactional SQL, persists step/checksum records, and validates every persisted marker against the catalog on reopen. Catalog gaps, marker tamper/drift, and newer schemas fail closed; D1 already applies catalogued checksummed SQL | Passed |
| Preview upgrade | `scripts/acceptance/phase36-upgrade-rehearsal.mjs` creates two isolated spaces, facts with provenance, chain heads, and two connector checkpoints; captures a verified backup; applies real expand SQL; reopens and compares all state | Passed |
| Rollback | The old schema build rejects the migrated database; the pre-upgrade snapshot restores into a new root and the old build reopens it with facts, provenance, chains, spaces, and checkpoints intact | Passed |
| Backup compatibility | Frozen `core-backup-v1` bytes restore and regenerate byte-for-byte; local snapshot v2 creates, verifies, and restores | Passed as current-format anchor |
| Mixed MCP clients | Supported `2025-06-18` is retained; unknown request receives latest `2025-11-25`; unsupported durable-session rehydration rejects | Passed |
| Connector SDK compatibility | Public SDK tests reject unsupported manifest versions and SDK ranges with stable compatibility codes | Passed |
| Adapter version rejection | Local ledger and local vector fail closed on schemas newer than the build; D1 rejects missing/checksum-drifted migration definitions | Passed |
| Model generation | Shadow generation stays inactive when incomplete, activates only at exact coverage, and model rollback is rehearsed as a new forward generation | Passed |
| Local load envelope | 25,000 records, 64 dimensions, 100 filtered exact-vector queries on Node v22.23.1/darwin/arm64 | Measured, not an SLA |
| Cost calculator | Parameterized usage/rate model emits no currency total until all provider rates are supplied | Passed |

## Commands run

```sh
export PATH=/opt/homebrew/opt/node@22/bin:$PATH

pnpm --filter @memory-cortex/contracts typecheck
pnpm --filter @memory-cortex/contracts test
pnpm --filter @memory-cortex/adapters-memory typecheck
pnpm --filter @memory-cortex/adapters-memory test
pnpm --filter @memory-cortex/adapters-local typecheck
pnpm --filter @memory-cortex/adapters-local test

pnpm --filter @memory-cortex/contracts build
pnpm --filter @memory-cortex/adapters-memory build
pnpm --filter @memory-cortex/adapters-local build
pnpm --filter @memory-cortex/local-backup build
node scripts/acceptance/phase36-upgrade-rehearsal.mjs

pnpm --filter @memory-cortex/adapters-local-vector typecheck
pnpm --filter @memory-cortex/adapters-local-vector test
pnpm --filter @memory-cortex/core typecheck
pnpm exec vitest run --config vitest.config.ts \
  packages/core/test/phase36-backup-compatibility.test.ts
pnpm --filter @memory-cortex/mcp test
pnpm --filter @memory-cortex/connector-sdk test

pnpm --filter @memory-cortex/adapters-local-vector build
node --expose-gc scripts/benchmarks/phase36-capacity-cost.mjs
```

Recommended root scripts for the integration owner to add after concurrent
package work settles (this work intentionally did not edit root
`package.json`):

```json
{
  "test:phase36-upgrade": "node scripts/acceptance/phase36-upgrade-rehearsal.mjs && vitest run --config vitest.config.ts packages/core/test/phase36-backup-compatibility.test.ts packages/mcp/test/phase36-version-negotiation.test.ts packages/adapters-local-vector/test/phase36-model-generation.test.ts",
  "bench:phase36": "node --expose-gc scripts/benchmarks/phase36-capacity-cost.mjs"
}
```

`test:phase36-upgrade` belongs in CI after `build`. `bench:phase36` is a
release-candidate measurement and should not be a pass/fail CI gate on shared
runners.

## Upgrade rehearsal measurement

Observed deterministic output:

```json
{
  "result": "passed",
  "migration": {
    "fromVersion": 0,
    "toVersion": 1,
    "appliedStepIds": ["phase36-expand-v1"]
  },
  "spaces": 2,
  "facts": 2,
  "chainHeadsRetained": true,
  "provenanceRetained": true,
  "connectorCheckpointsRetained": true,
  "persistedMigrationCatalogValidated": true,
  "incompatibleRollbackRejected": true,
  "backup": {
    "format": "memory-cortex/local-snapshot",
    "version": 2,
    "files": 1,
    "bytes": 45056
  },
  "restore": {
    "files": 1,
    "bytes": 45056,
    "requiresProjectionReconcile": true
  }
}
```

The restore deliberately requires projection reconciliation. Vector data is a
derived cache and local snapshot restore discards it rather than risking stale
semantic results. Connector credential material is not in the snapshot;
recovery metadata declares `reauth-required`.

## Capacity calibration

Default calibration parameters:

- 25,000 synthetic vector records
- 64 float dimensions
- 500-record write batches
- 100 filtered top-10 queries across 20 exact metadata cohorts
- single process, local sqlite-vec, generation 1

Measured on Node v22.23.1, Darwin arm64:

| Metric | Result |
| --- | ---: |
| Ingest time | 19,735.53 ms |
| Ingest rate | 1,266.75 records/s |
| Query p50 | 12.55 ms |
| Query p95 | 13.48 ms |
| Query p99 | 13.74 ms |
| Query max | 15.76 ms |
| Physical storage | 25,264,128 bytes |
| Physical bytes/record | 1,010.57 |
| Baseline RSS | 50,970,624 bytes |
| Peak RSS | 129,449,984 bytes |
| RSS growth | 78,479,360 bytes |

This is not a maximum and must not be extrapolated linearly to 768 dimensions
without rerunning. It excludes embedding inference time, concurrent writers,
multiple spaces, cloud network latency, and model memory. It does show the
measured local adapter envelope and provides a reproducible deployment sizing
command.

Default planning inputs for the cost model are 100,000 documents/month, 1,200
characters/document, 768 dimensions, and 50,000 queries/month. That produces
an estimated 30,000,000 embedding tokens and 0.35 GB of vector storage under
the documented float32-plus-15-percent assumption. Currency remains `null`
until all provider rates are explicitly supplied.

## Degraded modes and operator limits

- During model build or provider outage, canonical facts and exact search stay
  available. Semantic state reports partial/unavailable; generations never mix.
- Incomplete shadow generations cannot activate.
- Newer canonical or vector schemas fail closed on older binaries. Local
  canonical startup also rejects incomplete build catalogs and any persisted
  migration version, ID, or checksum that differs from the complete catalog.
- Unknown backup formats fail before scratch commit.
- Local restore is non-destructive and targets a new empty root.
- Keep at least 2x measured RSS-growth headroom and alert at 80 percent disk;
  rerun at production dimensions and record count before setting a limit.

## Honest remaining gates

1. **Historical binary compatibility is unproven.** No RC-1 or earlier preview
   artifact exists in this clean-room repository. The frozen core v1 fixture is
   labeled `format-anchor-not-prior-release`; it does not impersonate a prior
   release. RC-1 must archive a packed binary, database seed, and backups.
   RC-2 must upgrade and restore those actual RC-1 artifacts.
2. **Cloud capacity is unmeasured.** D1, Vectorize, R2, Workers AI, Access, and
   network concurrency require a configured non-production Cloudflare account.
3. **Default-model generation timing is unmeasured here.** The deterministic
   vector rehearsal proves state transitions, not Ollama/Workers AI throughput.
4. **Concurrent/multi-user load is unmeasured.** The local calibration is a
   single-process personal deployment envelope, not a shared-service SLA.
5. **Provider cost rates are environment-owned and time-varying.** The
   calculator intentionally refuses to bake in a potentially stale price.
6. **Contract migrations are future-release gates.** This phase proves expand
   SQL and backup rollback. No contract/destructive migration should ship until
   a later release has passed the support window and prior-RC rehearsal.

These gates are not source-code failures. They are mandatory RC/environment
evidence and must remain open until observed directly.
