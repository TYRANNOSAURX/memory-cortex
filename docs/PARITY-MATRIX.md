# Cloud and local runtime parity matrix

Status: the Phase 1 Cloudflare composition and Phase 2 local composition are
implemented behind the same public contracts. Local mode added adapters,
composition, and CLI wiring without changing `packages/core` or
`packages/contracts` from the Phase 1 source-candidate commit.

Parity means the same product behavior and public MCP contract, not
byte-identical provider storage. The in-memory adapters remain the executable
oracle. Provider-specific metadata, model scores, visibility timing, backup
containers, authentication transport, and lifecycle operations are allowed to
differ only where listed below.

## Capability matrix

| Capability | Reference | Cloud composition | Local composition | Parity requirement and evidence boundary |
| --- | --- | --- | --- | --- |
| Space scope | Synthetic `SpaceContext` | Access credential resolves one immutable composite space | Direct stdio process is constructed for one immutable space | Tool payloads cannot select identity, authority, capabilities, or space; randomized cross-space tests use equal identifiers in separate spaces |
| Ledger | In-memory append-only store | D1 behind a per-space Durable Object | `cortex.sqlite` behind a per-space in-process writer | Same commands, revisions, idempotency, optimistic head checks, chain hashes, supersession and tombstones |
| Lexical search | In-memory lexical oracle | D1 FTS | SQLite FTS5 | Same exact-result labels, filters, pagination and current-document semantics |
| Vector search | In-memory exact cosine | Vectorize | sqlite-vec exact cosine over ordinary SQLite rows | Same model/dimension/metric/generation checks and arbitrary exact metadata filters; numeric scores can vary with embeddings |
| Embeddings | Deterministic fake | Workers AI | Ollama or OpenAI-compatible endpoint | Provider identity may differ; dimensions are probed/validated, model generations never mix, and exact search remains honest during provider failure |
| Fact extraction | Deterministic fake | Workers AI or sandboxed Codex CLI | Ollama, sandboxed Codex CLI, OpenAI-compatible endpoint, or disabled | Same strict candidate schema, exact-evidence validation, trusted host provenance and lower authority; provider output cannot assert provenance |
| Objects | In-memory streamed chunks | R2 streaming/multipart writes | Private filesystem streaming plus canonical SQLite catalog | Same commit/abort visibility, immutable keys, checksums, backpressure, and bounded-memory contract |
| Credentials | In-memory byte store | Envelope-encrypted runtime secret store and OS-held client credentials | macOS Keychain or Linux Secret Service | Same space/ref binding and callback-scoped bytes; no plaintext config, log, diagnostic or backup serialization |
| Authentication | Synthetic principal mapper | Full Cloudflare Access JWT and authenticated edge/core envelope | Local-process auth used only by direct stdio | Both create immutable server-owned context. Local unauthenticated mode cannot bind a listener |
| Work queue | Atomic in-memory leases | D1 plus Durable Object coordination | SQLite atomic leases | Same canonical work keys, generation fences, retry, expiry and acknowledgement behavior |
| Scheduling | Deterministic manual clock | Cloud desired work plus owned local launchd/systemd maintenance | Owned local launchd/systemd maintenance | Same task identity and idempotent effects; install mechanics are platform-specific |
| MCP | In-process protocol engine | Streamable HTTP behind Access plus local stdio proxy | Direct newline-delimited stdio | Identical MCP versions, tool names, input schemas, JSON-RPC results, provenance rules and fixed protocol errors |
| Prompt retrieval | Hook harness | Claude Code hook calling remote MCP | Claude Code hook reading local runtime | Same bounded, fail-open injection policy; transport/cache implementation differs |
| Session mining | Extraction harness | Private local spool, scheduled remote submission | Scrubbed rows inside `cortex.sqlite`, scheduled local submission | Same scrub-before-spool rule, lower-authority facts, bounded retries and dead letters; exact-only disables extraction in both modes |
| Connector host | Synthetic connector | Gmail, Graph and IMAP feed the cloud ledger | Filesystem connector feeds the local ledger | Same normalize, scrub/quarantine, page, commit-before-checkpoint, delete and retry semantics; provider authorization differs |
| Connector retirement | Synthetic source deletes | Connector cleanup and credential revocation | Durable folder retirement and install-global permanent ID fence | Current projections cannot survive canonical source deletion; sanitized immutable history can remain |
| Backup | Streaming fake object store | Per-space streamed NDJSON in R2 with authenticated manifest | Online SQLite image, streamed cataloged objects and strict `manifest.sqlite`; CLI capture shares the install lifecycle lease with folder state changes | Both exclude credential values, bound memory, validate hashes/integrity and restore only into empty targets; containers are intentionally provider-specific |
| Restore | Empty target harness | Scratch D1 verification; active cloud data unchanged | Inactive directory restore or explicit lost-install activation | Both reject malformed, inconsistent or integrity-invalid input. Local vectors are always rebuilt before service; local origin trust remains an operator responsibility; cloud active replacement is not a Phase 1 operation |
| Health and errors | In-memory providers | Remote provider and deployment diagnostics | SQLite/provider/client/scheduler diagnostics | Public MCP health shape and fixed error semantics agree; provider-specific details remain fixed-code and non-sensitive |

## Shared conformance and acceptance gates

Every applicable adapter/composition must pass:

1. required-space and randomized cross-space isolation tests;
2. identical resource identifiers in two spaces;
3. idempotency, stale-head, crash-boundary, lease-expiry and retry tests;
4. provider outage, partial semantic state and generation migration tests;
5. seeded-secret non-persistence across ledger, projections, objects, queues,
   hooks, diagnostics and backups;
6. backup corruption, truncation, wrong-target, catalog-drift and restore tests;
7. MCP lifecycle and tool fixtures generated only from synthetic data;
8. connector page/delete/checkpoint convergence and source-loss tests; and
9. lifecycle races across config, durable runtime, clients, scheduler, folder
   retirement/addition and recovery-metadata capture.

The Phase 2 offline acceptance harness additionally blocks every non-loopback
`fetch` and proves direct stdio MCP, prompt retrieval, SessionEnd mining, folder
ingest, quarantine, backup, restore, vector rebuild, and post-restore search.
The 512 MiB local backup gate separately measures peak RSS instead of inferring
streaming from API shape.

## Intentional differences

- Cloud uses Access and HTTP; local uses direct stdio and opens no network
  listener.
- Cloud and local model providers can produce different embeddings and ranked
  scores. Structure, filtering, provenance and generation honesty must match;
  numeric scores need not.
- Cloud backup is a per-space ledger stream. Local backup captures a complete
  single-operator data root because all spaces share the private SQLite/object
  store. Both formats are streamed and integrity checked, but not portable
  across deployment modes.
- Phase 1 cloud restore is a scratch verification drill. Phase 2 local restore
  can explicitly activate a lost install because it can atomically bind a new
  local root and rebuild every projection before serving.
- Cloud connector breadth is email-first. Local Phase 2 intentionally adds a
  folder connector so the offline claim has an offline-native source.
- Automatic lifecycle hooks are Claude Code-specific in both modes. Generic
  MCP clients receive the same tools, not Claude's hook protocol.

## Platform qualification

The code and workflow cover Linux x64 plus macOS ARM64. The currently recorded
live local qualification is macOS ARM64; the Linux hosted job is configured but
must not be described as a completed clean-machine run until an immutable CI
result is attached to [the Phase 2 acceptance record](PHASE2-ACCEPTANCE.md).
Windows is outside the Phase 2 beta matrix.

Live smoke tests supplement these gates; they never replace them.
