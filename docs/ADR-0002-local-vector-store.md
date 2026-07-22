# ADR-0002: sqlite-vec for the local vector store

- Status: accepted for Phase 2 beta
- Date: 2026-07-18

## Context

Local mode needs exact cosine search, arbitrary Memory Cortex metadata filters,
immediate deletion visibility, crash-safe persistence, model-generation
isolation, and a practical installer footprint on supported laptops. The Phase
2 roadmap required a bakeoff between sqlite-vec and LanceDB before selecting an
adapter.

The reproducible harness is
[`scripts/benchmarks/local-vector-bakeoff.mjs`](../scripts/benchmarks/local-vector-bakeoff.mjs).
It runs both engines against the same normalized vectors, a 10% pre-filter,
exact cosine search, an upsert batch, deletion visibility, and reopen recovery.
The benchmark dependencies are deliberately installed in a temporary project
so LanceDB's native packages do not become workspace runtime dependencies.

## Measured result

Host: Apple Silicon macOS, Node 22.23.1, 20,000 records, 384 dimensions, 30
filtered queries, limit 10. These numbers are evidence for the decision, not a
cross-platform performance guarantee.

| Measure | sqlite-vec 0.1.9 | LanceDB 0.31.0 |
| --- | ---: | ---: |
| Initial ingest | 195.11 ms | 339.46 ms |
| Upsert 100 | 0.76 ms | 8.53 ms |
| Filtered cosine query mean | 2.12 ms | 4.15 ms |
| Filtered cosine query p95 | 2.36 ms | 4.81 ms |
| Delete one | 0.34 ms | 2.02 ms |
| Immediate delete visible | yes | yes |
| Reopen persistence | yes | yes |
| Benchmark data size | 42.8 MB | 31.1 MB |

Installed platform footprint on the same host:

- sqlite-vec wrapper plus Darwin ARM64 binary: approximately 188 KiB.
- LanceDB wrapper plus Darwin ARM64 binary: approximately 117 MiB, before
  counting its broader dependency tree.

LanceDB supports a broader native platform matrix and offers ANN indexes that
will matter at larger scales. sqlite-vec 0.1.9 is pre-1.0 and performs
brute-force vector search. Those are real tradeoffs, not hidden caveats.

## Decision

Use sqlite-vec behind a dedicated `adapters-local-vector` package for the Phase
2 beta.

The adapter stores vectors as float32 BLOBs in ordinary SQLite tables and uses
sqlite-vec's scalar cosine-distance function. Metadata is normalized into an
exact-match table rather than mapped to fixed extension columns. This preserves
the provider-neutral contract's arbitrary top-level JSON metadata semantics
without candidate oversampling or post-filter truncation.

The vector database remains separate from the ledger database. Extension
loading is enabled only long enough to load the package-owned sqlite-vec binary
and is disabled immediately afterward. Ledger integrity therefore does not
depend on an extension-bearing SQLite connection.

Every space has explicit vector-generation rows. A model change is prepared as
a shadow generation, populated and validated while the old generation remains
active, then activated atomically. Vector primary keys include generation so a
rebuild cannot overwrite the active generation. Queries always state model and
generation and never combine them.

## Supported beta matrix

The sqlite-vec 0.1.9 npm package publishes binaries for:

- macOS x64 and ARM64;
- Linux x64 and ARM64;
- Windows x64.

Package availability is not live qualification. The measured bakeoff and
current local source run are macOS ARM64; Linux clean-machine evidence remains
tracked in the Phase 2 acceptance record.

Windows ARM64 is not an approved Phase 2 beta target. Node's built-in
`node:sqlite` is still marked experimental in Node 22; the repository pins the
exact Node major and treats a libSQL-backed replacement behind the adapter as a
contained fallback if Node changes this API incompatibly.

## Consequences and revisit trigger

- Local installs carry one small native extension and must pass packed-install
  tests for each approved OS/architecture.
- Exact search is intentionally flat. Re-run this bakeoff with representative
  data if a space exceeds 250,000 active vectors or p95 search exceeds 100 ms on
  the minimum supported machine.
- Keep a portable exact-cosine implementation available in tests as the
  semantic oracle, but do not silently fall back at runtime. A missing or
  incompatible sqlite-vec binary is an explicit doctor/install failure.
- Reconsider LanceDB when ANN scale or Windows ARM64 support becomes a product
  requirement and its package footprint can be reconciled with the installer
  contract.
