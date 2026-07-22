# Runtime Contract Semantics

Status: Phase 1 contract freeze, protocol version 1

The public schemas and provider ports live in `@memory-cortex/contracts`. This
document records the semantics that are intentionally stricter than TypeScript
types alone can express.

## Ambient security context

Authentication adapters create an immutable `SpaceContext`. Client, MCP,
connector, and ledger command payloads cannot contain a space, principal, or
authority claim. A provider adapter must reject an untrusted object that merely
looks like a context.

Every durable port operation takes a required trusted context. Secret access
can be bound once with `bindSecretStore`; the returned handle contains no
space-selector argument.

## Ledger commands

Every mutation is a JSON-serializable `LedgerCommandEnvelope` with:

- protocol version;
- command and idempotency identifiers;
- issue time;
- an optional expected revision; and
- a closed, versioned command body.

`SingleWriter.submit` returns one of four typed outcomes:

- `applied`: the mutation advanced the chain;
- `idempotent-replay`: the same idempotency key already completed;
- `stale-precondition`: the expected revision is not the current head; or
- `rejected`: a typed `CortexError` explains a non-applied command.

Adapters must not throw for those normal outcomes. Transport loss, corrupted
provider responses, and programming errors may throw. Callers must treat an
unknown result after transport loss as ambiguous and look up the idempotency
key before retrying with new command data.

## Connectors and checkpoints

A connector yields `SourcePage` values containing upsert or delete events plus
a candidate checkpoint. The checkpoint names the connector, cursor sequence,
page, event count, and observation time. The host validates the page and commits
the checkpoint only after all sanitized source manifests and desired-work rows
for that page commit durably.

Authentication state contains secret references, never secret values. Connector
code receives no ledger, vector, lexical, or object-storage capability.

## Storage visibility

Vector mutations report whether visibility is immediate or eventual and name a
monotonic generation. A search result never disguises eventual visibility by
claiming a write is already searchable.

Object writes use a streaming writer with explicit commit and abort. A body is
not discoverable as a complete object until `commit` succeeds. Compression and
hashing ports are incremental and accept streams only.

## Search honesty

Exact and semantic results are separate arrays with separate ranks and native
scores. The core does not invent a blended score. Semantic hits identify model,
generation, cosine distance, and derived similarity. Partial results and stale
or unavailable indexes are stated in warnings.

## Error rules

`CortexError.retryable` is authoritative. `retryAfterMs`, when present, is a
lower bound. Authorization failures use a stable outward shape that does not
confirm whether a resource exists in another space. Quarantined content is not
retryable until the source or policy changes.

Contract changes require a new protocol version or a backward-compatible schema
extension, conformance tests for both sides of the boundary, and an architecture
decision record.
