# `@memory-cortex/adapters-local-vector`

The Phase 2 local `VectorStore` implementation uses Node 22's built-in SQLite
and sqlite-vec's cosine-distance function. Vectors live in ordinary strict
SQLite tables so the adapter can preserve exact arbitrary JSON metadata filters
and isolate spaces and model generations.

The database is private to the current OS user. Extension loading is enabled
only during construction, the package-owned sqlite-vec extension is loaded, and
extension loading is immediately disabled.

Model upgrades use `prepareGeneration`, populate the shadow generation through
normal `upsert` calls, and `activateGeneration` with an expected record count.
Activation is atomic and the prior generation stays queryable until it is
explicitly discarded.

See [`docs/ADR-0002-local-vector-store.md`](../../docs/ADR-0002-local-vector-store.md)
for the benchmark and supported beta platform matrix.
