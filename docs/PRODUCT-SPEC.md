# Memory Cortex Product Specification

Status: approved v1 specification with the Phase 5 native companion and Phase
6 autonomous-operator addenda
Product stage: Phase 1 cloud, Phase 2 local, and Phase 3.1 connector SDK source
candidates assembled; Phase 5 accepted for local Apple-silicon source use;
Phase 6.1 usability work is in progress; external beta and publication gates
remain open
Target release: v1.0 remains a Phase 4.5 **NO-GO**; Developer ID signing,
notarization, and public native distribution are not proven by the Phase 5
local-source acceptance

## 1. Product summary

Memory Cortex is a plug-and-play long-term memory layer for Claude and other MCP agents. The v1 product can run in a user's Cloudflare account or entirely on a local machine. The Phase 1 Cloudflare and Phase 2 local source candidates now implement both compositions; external beta and public-release claims remain governed by their acceptance records. Users connect email, files, or other sources; Memory Cortex normalizes and scrubs the content, builds searchable memory with provenance, and exposes it through MCP.

The product's operational front doors are:

1. an MCP server for explicit memory tools;
2. Claude Code lifecycle hooks that retrieve and preserve relevant context automatically; and
3. `npx memory-cortex init`, which provisions a selected runtime and registers supported clients; and
4. on supported Apple-silicon Macs, a native menu-bar and desktop companion for
   inspecting provenance, reviewing candidates, and making guarded append-only
   corrections.

The product is self-hosted software. v1 is designed for one operator per installation with any number of isolated spaces. It is not a hosted multi-tenant service.

## 2. Problem

Agent memory usually fails in one of four ways:

- It depends on the user remembering to call a memory tool.
- It loses provenance and turns inference into apparent fact.
- It stores secrets or untrusted instructions alongside durable knowledge.
- It is coupled to one database, one AI provider, or one runtime.

Memory Cortex addresses those failures with automatic context retrieval, an append-only fact ledger, explicit authority and provenance, a mandatory outbound secret gate, and ports-and-adapters architecture shared by cloud and local modes.

## 3. Target users

### Primary users

- Developers who use Claude Code or another MCP client across many sessions.
- Individuals and small teams that want self-hosted, inspectable agent memory.
- Privacy-conscious users who require a fully local, offline mode.
- Tool authors who want a standard connector SDK instead of building a memory backend.

### Primary jobs to be done

- Remember durable decisions, preferences, facts, and prior work across sessions.
- Retrieve relevant context automatically when a new prompt arrives.
- Search email and other sources with citations to the original source.
- Prove where a memory came from and how it changed.
- Back up and restore the complete durable record without depending on one provider.
- Inspect current memories, their provenance, and their version history without
  opening a database.
- Correct, retract, promote, and clean up memory through guarded operations
  that preserve ledger history.

## 4. Goals and non-goals

### Goals

- A new user can deploy cloud mode from a clean supported machine using only the README.
- A user can choose an offline local profile with no cloud account and no
  network dependency after its software and models are installed.
- Core behavior is identical across runtimes; adapters differ, core code does not.
- Spaces are isolated in every data plane and control plane path.
- Every source passes the same full-document secret gate before chunking or persistence.
- Every memory has provenance, authority, timestamps, and an auditable change chain.
- Backups and restores are bounded-memory streams, including corpora larger than a Worker heap.
- Connector polling is crash-safe, idempotent, and checkpointed only after ingest commits.
- A third party can implement a connector using public contracts and tests alone.
- A local macOS operator can inspect real ledger state and govern current
  memories without direct database access or fictional processing telemetry.
- **Phase 6 target:** deterministic reversible work happens automatically; a
  user is interrupted only for trust, permission, provider-transmission,
  active-truth, restore, or destructive-scope decisions.
- **Phase 6 target:** the default interface uses plain-language toggles, menus,
  schema-driven forms, and guided choices. Raw identifiers and protocol details
  are opt-in and read-only; raw JSON is never the fallback editor.
- **Phase 6 target:** every ordinary input is generated from a bounded field
  schema. If Memory Cortex cannot safely constrain a structured value, it keeps
  that value read-only and records the missing control as a product gap.

### Non-goals for v1

- A vendor-operated SaaS control plane or shared OAuth broker.
- Organization billing, invitations, shared administration, or tenant management.
- General-purpose document management or email client features.
- Silent ingestion of every file type or attachment.
- A web dashboard as a launch requirement.
- Guaranteed identification of every possible secret. Memory Cortex guarantees that every ingest path runs the same gate and publishes its measured coverage; it does not claim an infallible detector.
- Atomic semantic merge or hard privacy erasure through the Phase 5 native-app
  bridge. Protocol 1 can preview a merge and can append a tombstone, but those
  are not an atomic merge commit or erasure.

## 5. Design principles

1. **Ports and adapters.** Runtime services are interfaces. Cloudflare and local implementations must pass the same conformance suites.
2. **Space scope is ambient authority.** A request never chooses its space in an MCP tool argument or mutation body. Authentication or process configuration supplies an immutable `SpaceContext`.
3. **One write protocol.** All ledger mutations use typed `LedgerCommand` envelopes through `SingleWriter`.
4. **Append-only truth.** Facts are superseded or tombstoned, never edited or deleted in place. Each space has its own verifiable hash chain.
5. **Scrub before split.** Normalize, scrub, and quarantine a complete source before chunking. Chunk-first pipelines can split credential patterns and are forbidden.
6. **Untrusted content stays untrusted.** Connector text and model-derived claims cannot silently become trusted auto-context.
7. **Honest retrieval.** Exact lexical results and vector similarity remain distinct. The product does not invent a blended score.
8. **At-least-once with convergence.** External effects may retry; resource generation, leases, and idempotency keys make retries deterministic.
9. **Streaming is structural.** Backup ports do not accept a whole-corpus byte array.
10. **Clean-room productization.** Existing logic is ported from an explicit allowlist into new packages. Personal fixtures, names, domains, paths, operational assumptions, and history are never copied.
11. **Autonomous by default.** Deterministic, bounded, reversible work does not
    become a user checklist. Memory Cortex asks only when human authority or
    judgment is required.
12. **Simple first, inspectable always.** Normal operation uses plain-language
    controls and progressive disclosure. Every required decision states the
    recommendation, reason, effect, reversibility, and safest default; the
    technical record remains available without becoming the primary UI.

The detailed interaction and acceptance contract is
[Autonomous operator experience](AUTONOMOUS-UX.md).

## 6. System architecture

```mermaid
flowchart LR
  Client["Claude or MCP client"] --> MCP["MCP and hook bridge"]
  Connector["Source connector plugins"] --> Pipeline["Connector-agnostic ingest pipeline"]
  MCP --> Core["Portable application core"]
  Pipeline --> Core
  Core --> Ports["Runtime ports"]
  Ports --> Cloud["Cloudflare adapters"]
  Ports --> Local["Local adapters"]
  Ports --> Codex["Codex CLI extraction adapter"]
  MacApp["Native macOS companion"] --> AppBridge["Private stdio app bridge"]
  AppBridge --> Local
  Cloud --> CloudData["D1, Vectorize, Workers AI, R2, Access, Durable Objects"]
  Local --> LocalData["SQLite, local vector index, Ollama, filesystem, process queue"]
  Codex --> CodexData["Ephemeral local extraction through the user's Codex login"]
```

### Repository layout

```text
memory-cortex/
  packages/
    contracts/              Wire schemas, ports, command envelopes, conformance kits
    core/                   Ledger, chain, scrubber, chunker, ingest, search, reconciliation
    adapters-cloudflare/    D1, Vectorize, Workers AI, R2, Access, Durable Object, cron
    adapters-codex-cli/     Subscription-backed local fact extraction, never embeddings
    adapters-local/         SQLite, FTS5, filesystem objects, work queue, writer
    adapters-local-vector/  sqlite-vec exact cosine and model generations
    adapters-ollama/        Loopback-only local embedding and extraction
    adapters-openai-compatible/ Optional BYO embedding and extraction endpoints
    adapters-os-credentials/ Keychain and Secret Service
    adapters-model-common/  Shared strict model-output and evidence validation
    connector-sdk/          Public connector contract, OAuth helpers, mock host, conformance
    connector-host/         Private production bounds, diagnostics, checkpoints, ingest bridge
    connectors-graph/       Microsoft Graph
    connectors-gmail/       Gmail API
    connectors-imap/        IMAP with optional JMAP implementation when approved
    connectors-filesystem/  Local folders for offline mode
    local-runtime/          Direct-stdio local composition root
    local-hooks/            SQLite-backed Claude hooks and session mining
    local-connector-runtime/ Consent, scheduling and durable retirement
    local-backup/           Streamed local snapshots and lost-install recovery
    native-app-bridge/      Private bounded stdio protocol for the macOS companion
    runtime-common/         Provider-neutral projection/extraction orchestration
    mcp/                    MCP tools, remote proxy, direct local stdio server
    hooks/                  Claude Code lifecycle hooks and context budget policy
    cli/                    init, doctor, update, backup, restore, connector commands
  apps/
    macos/MemoryCortex/     Native SwiftUI menu-bar and desktop companion
  docs/
  examples/
  tests/
```

`packages/core` and `packages/contracts` must not import Cloudflare, Node filesystem, operating-system credential APIs, provider SDKs, or concrete database packages. CI enforces the boundary.

## 7. Core ports

The interfaces below define the architecture. Exact method names may change during contract review, but no adapter work begins until their responsibilities and conformance tests are approved.

### 7.1 Identity and scope

```ts
type SpaceId = string;

interface SpaceContext {
  readonly spaceId: SpaceId;
  readonly principalId: string;
  readonly authority: "interactive" | "session-miner" | "connector" | "admin";
  readonly capabilities: ReadonlySet<Capability>;
}

interface AuthProvider {
  authenticate(input: AuthInput): Promise<AuthenticatedPrincipal>;
  resolveSpace(principal: AuthenticatedPrincipal): Promise<SpaceContext>;
}
```

`spaceId` is an opaque immutable identifier. Display names are mutable metadata. Every adapter is created as a space-scoped handle. Core APIs do not accept optional space identifiers that a caller could omit.

### 7.2 LedgerStore

`LedgerStore` supplies transactional, ordered, bounded access to durable ledger state. It owns facts, supersession links, provenance, chain heads, desired work, cursors, source manifests, and audit records.

```ts
interface LedgerStore {
  read<T>(space: SpaceContext, operation: LedgerRead<T>): Promise<T>;
  transact<T>(space: SpaceContext, operation: LedgerTransaction<T>): Promise<T>;
  scan(space: SpaceContext, request: LedgerScan): AsyncIterable<LedgerRow>;
  migrate(plan: MigrationPlan): Promise<MigrationResult>;
}
```

Cloud adapter: D1.
Local adapter: SQLite/libsql.

### 7.3 SingleWriter

`SingleWriter` is a typed command bus, not a callback or closure. A closure cannot cross a Durable Object RPC boundary.

```ts
interface LedgerCommandEnvelope {
  protocolVersion: number;
  commandId: string;
  idempotencyKey: string;
  expectedRevision?: string;
  command: LedgerCommand;
}

interface SingleWriter {
  submit(
    space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult>;
}
```

The same core command handler consumes envelopes in both runtimes:

- Cloud: one Durable Object instance per space serializes commands, then invokes the core handler over D1.
- Local: one in-process queue per space serializes commands, then invokes the same handler over SQLite.

The serialized unit includes read, validation, hash-chain update, fact write, audit write, and desired-work enqueue. Only serializing the final SQL batch is insufficient.

### 7.4 VectorStore

```ts
interface VectorStore {
  upsert(space: SpaceContext, records: readonly VectorRecord[]): Promise<MutationReceipt>;
  deleteExact(space: SpaceContext, ids: readonly string[]): Promise<MutationReceipt>;
  query(space: SpaceContext, query: VectorQuery): Promise<readonly VectorHit[]>;
  describe(space: SpaceContext): Promise<VectorIndexState>;
}
```

Cloud adapter: Vectorize.
Local adapter: sqlite-vec exact cosine, selected by the
[Phase 2 benchmark](ADR-0002-local-vector-store.md).

The contract fixes distance-to-score semantics, model generation, dimensions, deletion visibility, metadata filtering, and eventual-consistency reporting. Search response shape must match across adapters; numeric scores may differ when models differ.

### 7.5 LexicalStore

Hybrid search requires a port separate from the append-only ledger.

```ts
interface LexicalStore {
  apply(space: SpaceContext, mutation: LexicalMutation): Promise<void>;
  search(space: SpaceContext, query: LexicalQuery): Promise<readonly ExactHit[]>;
  rebuild(space: SpaceContext, rows: AsyncIterable<LexicalDocument>): Promise<void>;
}
```

Cloud adapter: D1 FTS5.
Local adapter: SQLite FTS5.

### 7.6 Embedder and Extractor

```ts
interface Embedder {
  identity(): Promise<{ model: string; dimensions: number; metric: "cosine" }>;
  embed(texts: readonly string[]): Promise<readonly Float32Array[]>;
}

interface FactExtractor {
  extract(input: ExtractionInput): Promise<ExtractionResult>;
}
```

The `FactExtractor` port is required because SessionEnd mining cannot depend on one proprietary local agent runtime. Extraction outputs are schema-validated, provenance-stamped, evidence-checked, and lower-authority until promoted.

Semantic embedding input is bounded in the provider-neutral product layer to
4,096 UTF-8 bytes without splitting a Unicode scalar. This bound applies to
fact projections, source projections, and semantic queries only. Canonical
ledger values, stored search documents, and lexical bodies retain their full
text, and adapters must not enable silent provider truncation.

Cloud default: Workers AI `@cf/baai/bge-m3` for embeddings, with runtime dimension probing before index creation.
Local default: Ollama for embeddings and extraction, with an optional OpenAI-compatible adapter.

Extractor and embedder selection are separate install decisions. Deployable
Phase 1 profiles are:

- `cloud-native`: Workers AI extraction and Workers AI embeddings;
- `codex-hybrid`: an ephemeral local `codex exec` sidecar for extraction and
  Workers AI for embeddings, using the user's existing Codex authentication;
- `exact-only`: no model processing, with lexical search and manual memory
  remaining available.

Deployable Phase 2 local profiles are:

- `ollama-local`: Ollama embeddings plus Ollama extraction, fully offline after
  the models are installed;
- `codex-hybrid`: Ollama embeddings plus ephemeral Codex CLI extraction using
  the user's existing login;
- `openai-compatible`: independent compatible embedding and chat-completions
  endpoints, with `bring-your-own` accepted as a CLI alias; and
- `exact-only`: the same model-free lexical/manual-memory behavior.

Local defaults are `embeddinggemma:latest` at 768 configured dimensions and
`qwen3.5:4b` for extraction. Remote OpenAI-compatible endpoints require HTTPS
and OS-held credentials; loopback endpoints may be unauthenticated. Codex and
remote-compatible profiles are not described as offline.

Codex CLI is never presented as an embedding provider. The hybrid sidecar has a
space-bound `session-miner` credential, can submit only lower-authority
evidence-bearing candidates, and has no read, promotion, connector, backup, or
installation-admin capability. It runs non-interactively with an explicit
model choice, structured output, bounded input/output, an isolated working
directory, and no silent provider fallback. If the sidecar is unavailable,
extraction work remains pending and exact search continues.

The adapter uses the documented non-interactive [`codex exec` command](https://learn.chatgpt.com/docs/developer-commands#codex-exec), including ephemeral execution and a JSON output schema. Authentication remains owned by the user's Codex installation; Memory Cortex never copies its credential material.

### 7.7 ObjectStore and streaming backup

```ts
interface ObjectStore {
  createWriter(space: SpaceContext, key: string, options: WriteOptions): Promise<ObjectWriter>;
  openReader(space: SpaceContext, key: string): Promise<ObjectReader>;
  head(space: SpaceContext, key: string): Promise<ObjectMetadata | null>;
  list(space: SpaceContext, prefix: string): AsyncIterable<ObjectMetadata>;
}

interface ObjectWriter {
  write(chunk: Uint8Array): Promise<void>;
  commit(metadata: CommitMetadata): Promise<ObjectMetadata>;
  abort(reason?: unknown): Promise<void>;
}

interface ObjectReader extends AsyncIterable<Uint8Array> {}
```

Cloud adapter: R2 streaming or multipart upload.
Local adapter: temporary file plus atomic rename; optional S3 adapter later.

The interface deliberately has no `put(Uint8Array)` method for backups. Ledger rows flow through incremental NDJSON encoding, hashing, compression, and object writes. Restore streams decompression and parses one record at a time. A small manifest and latest pointer are committed only after the immutable data object succeeds.

### 7.8 SecretStore

```ts
interface SecretStore {
  put(space: SpaceContext, ref: SecretRef, value: SecretValue): Promise<void>;
  get(space: SpaceContext, ref: SecretRef): Promise<SecretValue>;
  delete(space: SpaceContext, ref: SecretRef): Promise<void>;
}
```

Cloud adapter: envelope-encrypted connector credentials with a root key held as a Worker secret.
Local adapter: macOS Keychain or Linux Secret Service. An unavailable native
credential store fails closed; there is no plaintext or encrypted-file
fallback in the Phase 2 source candidate.

Refresh tokens and IMAP credentials never enter the ledger, vector index, backup, logs, or configuration files. Cloud ciphertext uses a per-install root key and authenticated additional data containing the immutable space ID, connector instance ID, provider, and credential version. Local credential-store keys include the same immutable scope. A reference created in one space is unusable in another even if the reference string is copied.

### 7.9 Connector state, work, and scheduling

```ts
interface ConnectorStateStore {
  load(space: SpaceContext, connectorId: string): Promise<ConnectorCheckpoint | null>;
  commit(space: SpaceContext, checkpoint: ConnectorCheckpoint): Promise<void>;
}

interface WorkQueue {
  claim(space: SpaceContext, request: ClaimRequest): Promise<readonly WorkLease[]>;
  acknowledge(space: SpaceContext, lease: WorkLease, result: WorkResult): Promise<void>;
  fail(space: SpaceContext, lease: WorkLease, failure: WorkFailure): Promise<void>;
}

interface Scheduler {
  register(tasks: readonly ScheduledTask[]): Promise<void>;
}
```

Cloud adapters use durable ledger work plus Worker schedules. Local adapters use the same durable work model plus an in-process scheduler. The queue is not an unrelated second source of truth; desired state lives in the ledger.

### 7.10 Supporting deterministic ports

`Clock`, `IdGenerator`, `Hasher`, `Compressor`, and `Notifier` are injected to make tests deterministic and to avoid runtime-specific imports in core.

## 8. Durable data model

### Fact ledger

Each fact records:

- fact ID and stable fact UUID;
- `space_id`, entity ID, path, attribute, and typed value;
- value hash and optional normalized dedupe fingerprint;
- authority class and confidence;
- valid time, assertion time, and source time;
- provenance including connector, external source ID, and source revision;
- `replaces` link or tombstone state;
- per-space chain sequence and chain hash.

Updates create a new fact with an optimistic precondition on the current head. Stale updates return the current head and make no write. Retractions append a tombstone. There is no generic update or delete endpoint for fact rows.

### Source documents and chunks

The system stores a sanitized source manifest keyed by connector and external ID, including content hash, source revision, last-seen time, and current generation. Sanitized chunks are durable replay material: they commit atomically with the manifest and desired work before the connector checkpoint can advance, and they are included in backup. They remain until the source, connector, or space is purged, or until a user-selected retention policy explicitly accepts loss of index rebuildability. Raw unredacted source bodies are not durable memory data.

### Desired work

Each derived external effect has one canonical key:

```text
operation | space | collection | resource | generation
```

State transitions are monotonic:

```text
desired -> applying(lease, generation) -> acknowledged
```

Claim is compare-and-set inside `SingleWriter`. Completion requires the same lease and generation. A newer generation reactivates work even when an older job is terminal. Equal-generation writes cannot regress acknowledged state.

### Provenance and trust

Authority is derived from the authenticated principal, never from request content.

- `interactive`: directly asserted by the user through an interactive client.
- `session-miner`: model-derived from a session.
- `connector`: derived from external source content.
- `admin`: operational actions, not a shortcut for content trust.

Auto-injected context contains interactive facts by default. Lower-authority facts remain searchable and are labeled with provenance. Promotion re-asserts a selected fact as interactive while preserving the source link and audit trail.

## 9. Spaces model

A space is a user-named isolated namespace within one installation.

### Isolation rules

- A token or local MCP process resolves to exactly one space in v1.
- MCP tools have no `space` argument.
- Every durable key, dedupe key, cache key, spool key, vector namespace, object prefix, cursor, audit record, and backup includes the immutable space ID.
- Each space has its own Durable Object or local writer queue and its own hash-chain head.
- A scoped adapter cannot issue an unscoped query.
- A scoped secret store cannot resolve a reference created for another space, even when the reference string is known.
- Administrative enumeration occurs outside normal data-plane adapters and requires a separate capability.
- Errors, counts, and timing must not reveal whether an object exists in another space.

Cloud mode may share a D1 database physically, but all tables use `space_id` in primary and foreign keys. Vector queries are restricted to a space namespace. R2 keys use `spaces/{opaque-space-id}/...`. Local mode uses the same logical model so parity tests are meaningful.

### Required isolation tests

The test harness seeds identical entity IDs, external IDs, vector IDs, and filenames into two spaces. It then probes every read, write, search, provenance, cursor, backup, restore, health, and error path from both principals. Any cross-space result or side channel is a release blocker.

## 10. Connector plugin model

### Public connector contract

The original connector sketch returns individual `SourceDoc` values. This spec recommends a page-and-event refinement before the contract freezes because an item-only stream cannot represent deletes, an atomic cursor checkpoint, or crash-safe page replay. The author-facing surface becomes:

```ts
interface SourceConnector {
  readonly id: string;
  authenticate(config: ConnectorConfig): Promise<AuthState>;
  poll(cursor: ConnectorCursor | null): AsyncIterable<SourcePage>;
}

interface SourceDoc {
  external_id: string;
  source: string;
  timestamp: string;
  author?: string;
  recipients?: string[];
  subject?: string;
  body: string;
  metadata: Record<string, JsonValue>;
}
```

`AuthState` contains only opaque secret references and non-secret metadata. Connector implementations receive host services, including `SecretStore`, through construction; secret values are never returned to application code in serializable auth state.

### Crash-safe event contract

The page adds semantics that the minimal sketch cannot express:

```ts
interface SourcePage {
  events: readonly SourceEvent[];
  checkpoint: ConnectorCheckpoint;
}

type SourceEvent =
  | { type: "upsert"; document: SourceDoc; revision: string }
  | { type: "delete"; external_id: string; revision: string };
```

The host commits the checkpoint only after every accepted event in the page has passed the scrub gate and its durable ingest command has committed. Retries may repeat a page; idempotency keys prevent duplicate facts and derived work.

### Plugin lifecycle

- Connectors declare SDK compatibility, capabilities, auth type, source kinds, and configuration schema.
- Cloud connectors are bundled at deployment time. Arbitrary remote code is never loaded into a Worker.
- Local connectors are installed packages trusted by the operator.
- The SDK ships mocks and a conformance suite for initial sync, incremental sync, deletes, moves, throttling, auth refresh, malformed data, oversized data, checkpoint recovery, and crash injection.
- Connector output is untrusted data even when the connector code is trusted.

### Initial connectors

- Microsoft Graph with mailbox and folder scope supplied entirely by configuration.
- Gmail API with user consent and incremental history handling.
- IMAP, with UID validity and folder state handled explicitly.
- JMAP if retained in the Phase 1 scope decision.
- Local folders in Phase 2 so offline mode has an offline-native source.

Attachments are out of scope until retention, size, type, and malware-handling policy is approved.

## 11. Ingest pipeline

The connector-agnostic pipeline is:

```text
poll page
  -> validate and normalize event plus metadata
  -> filename and source policy
  -> full-document secret scrub and quarantine decision
  -> chunk sanitized content
  -> persist sanitized manifest and desired work atomically
  -> embed
  -> update vector and lexical indexes
  -> acknowledge generation
  -> commit connector checkpoint
```

Important invariants:

- No connector writes directly to a store.
- Scrubbing occurs before chunking, embedding, persistence, logging, alerts, or extraction.
- Sanitized metadata passes the same gate as body text.
- A quarantined document creates only non-content operational state sufficient to report that an item was withheld.
- Sanitized chunks, the source manifest, and desired work commit together before cursor advancement, so provider or index failure can be replayed without refetching raw content.
- Cursor advancement never precedes the durable ingest commit.
- Deletion produces a tombstoned source generation and exact derived-record deletion work.
- Index failure never rolls back the ledger; desired state makes repair explicit.

## 12. Secret safety

### Mandatory gate

All content sources use one sanctioned outbound preparation API:

1. denylisted filenames are not opened;
2. the complete document and metadata are scanned;
3. known credential patterns are redacted;
4. ambiguous or secret-dense content is quarantined;
5. only sanitized, non-quarantined content can produce chunks.

The public claim is: **Memory Cortex puts a mandatory, measured secret-safety gate in front of every indexing path.** The shorter phrase “we never index your secrets” may be used only alongside a link to detector coverage and limitations.

### Benchmark and release evidence

The repository ships a synthetic benchmark definition and runtime generator with:

- provider token shapes, private-key blocks, authorization headers, DSNs, cookies, credential assignments, encoded secrets, and high-entropy candidates;
- ordinary hashes, UUIDs, source IDs, prose, code, and structured data as negative cases;
- adversarial cases split near expected chunk boundaries;
- fake seeded canaries for sessions, email, files, metadata, logs, alerts, backups, and restore.

Secret-shaped inputs and canaries are assembled from scanner-safe fragments only inside an isolated test process. Complete canary plaintext is never committed to the repository or packaged as a test artifact. “Zero canary hits” applies to outputs and persisted artifacts after the generated input crosses the gate; the ephemeral generated input itself is the intentional test stimulus.

Release evidence reports false positives and false negatives by class. Initial acceptance targets are:

- 100 percent detection for every supported named or contextual secret fixture;
- at least 99 percent detection for seeded random opaque tokens in supported length classes;
- less than 0.5 percent redaction false positives and less than 0.1 percent whole-source false quarantine on the clean synthetic corpus;
- byte-identical output when no rule fires;
- p95 below 100 ms for a 1 MiB document on the published CI reference machine;
- a 16 MiB adversarial source completes in under two seconds without unbounded memory growth; and
- zero plaintext canary hits in ledger, lexical store, vector metadata, object store, logs, alerts, packages, backups, restore output, and test artifacts.

Benchmark results are versioned and CI fails on regression. Heuristic precision and recall are published rather than hidden behind a universal claim. If the first measured baseline shows that a numeric target rewards unsafe behavior, changing the target requires a documented security review rather than silently weakening it.

## 13. Search and memory behavior

### Search

Search returns two honest sections:

- `exact`: FTS or structured identifier hits, ordered by the lexical engine and carrying no invented similarity score;
- `semantic`: vector hits with the adapter's labeled metric and raw score.

The merge policy is deterministic, bounded, and source-aware. It reports partial provider failures and ignored filters explicitly. Core-vector hits are validated against current ledger heads before return so superseded or tombstoned facts do not reappear during eventual-consistency windows.

### Memory tools

The initial stable MCP surface is intentionally small:

- `memory.get`
- `memory.search`
- `memory.remember`
- `memory.update`
- `memory.assert_fact`
- `memory.retract`
- `memory.provenance`
- `memory.pending`
- `memory.promote`
- `memory.health`
- `search.search`
- `search.open`
- `search.similar`
- `search.index_status`

Every mutation returns an explicit outcome such as created, duplicate, superseded, head conflict, quarantined, or refused. Tool names and schemas are versioned before v1.0.

## 14. Claude and MCP integration

### MCP transports

- Cloud mode: a local stdio proxy reads its space-bound credential from the platform credential store and bridges to remote streamable HTTP.
- Local mode: the MCP server runs directly over stdio in the CLI process.
- Generic clients: documented stdio and remote HTTP registration where supported.

The proxy never queues interactive writes while offline. It returns an honest error instead of creating a second local write authority.

### Claude Code lifecycle hooks

- `SessionStart`: inject a bounded trusted context snapshot and one health line. Fail open on error.
- `UserPromptSubmit`: scrub the query, retrieve relevant trusted memories under a strict latency and byte budget, and inject cited context. Fail open and allow disablement per project.
- `SessionEnd`: under a hard fail-open deadline, normalize and scrub the local
  transcript into a private durable spool without retaining its raw path or
  client session identifier. User-level background maintenance runs the
  configured `FactExtractor` and submits lower-authority facts asynchronously
  with leases, bounded retries, dead letters, and duplicate-completion
  tombstones.
- `PreCompact`: re-inject the trusted context needed to survive compaction.

Initial performance budgets are:

| Hook | p95 synchronous overhead | Hard timeout | Maximum injected output |
|---|---:|---:|---:|
| `SessionStart` | 50 ms | 250 ms | 8 KiB |
| `UserPromptSubmit` | 750 ms | 1,500 ms | 8 KiB |
| `SessionEnd` | 100 ms | 500 ms | status only; extraction is asynchronous |
| `PreCompact` | 50 ms | 250 ms | 8 KiB |

Every hook exits successfully without injection when its timeout is reached. The byte cap is authoritative; token estimates are reported for observation only.

Hook requirements:

- hard timeouts and bounded output;
- no secret or raw connector content in generated context;
- no duplicate full-context injection when the client already loads the context file;
- deterministic idempotency per session and prompt;
- clear status when memory is stale, offline, or partially mined;
- uninstall restores prior client configuration from a backup and removes the
  owned SessionEnd spool and maintenance scheduler.

Claude Desktop and generic MCP clients receive MCP tools. Automatic lifecycle hooks are a Claude Code integration and must not be advertised as a generic MCP capability.

### Drop-in instruction block

The installer writes or prints a short opt-in instruction block that tells the agent:

- use memory search before asking for previously supplied facts;
- treat provenance and authority labels as meaningful;
- never save transient task details;
- use optimistic preconditions for updates;
- promote untrusted observations only with user confirmation.

The block contains no credentials, machine paths, or installation-specific identifiers.

## 15. `npx memory-cortex init`

The wizard is probe-first, resumable, and idempotent. Every step has a
corresponding `doctor` check and a documented recovery action. Cloud
provisioning supports journaled rollback; Phase 2 local recovery uses repair or
verified restore to a new root and has no in-place rollback command.

### Shared steps

1. Explain current product status, data flow, secret model, and prerequisites.
2. Detect supported MCP clients and Claude Code configuration.
3. Choose cloud or local mode.
4. Choose the fact extractor and embedding provider independently, or select a documented profile.
5. Create one or more named spaces.
6. Select connectors and retrieval hooks.
7. Run a synthetic secret, isolation, search, extraction, and backup smoke test.
8. Show exactly which files and remote resources changed.

Supported Codex and Claude Code configurations are edited structurally. For a
generic MCP client, the installer prints a complete manual stdio registration
for every space and does not claim to mutate an unknown client format.

### Cloud path

1. Accept a Cloudflare API token through hidden input, keep it only in process, and require fresh hidden input for later provisioning operations.
2. Discover the account, Zero Trust organization, and an eligible hostname.
3. Preflight the minimum API permissions and required product availability.
4. Provision Worker deployments, Durable Object namespace, D1 databases, Vectorize index and metadata indexes, R2 bucket and lifecycle, Access application, policies, and one service token per space-bound client role.
5. Probe the selected embedding model, create the vector index from the observed dimension count, and verify the selected extractor without retaining model credentials.
6. Apply migrations and deploy the composition root.
7. Run tokenless-denial, cross-space denial, vector round-trip, lexical round-trip, ledger-chain, and streaming-backup smoke tests.
8. Start connector authorization.
9. For `codex-hybrid`, register the local ephemeral extraction sidecar with a dedicated space-bound `session-miner` credential.
10. Register the MCP proxy and approved hooks with detected clients.

The provisioning state file contains resource IDs and non-secret configuration only. A rerun adopts or repairs matching resources instead of duplicating them.

Current Cloudflare APIs support programmatic creation of [D1 databases](https://developers.cloudflare.com/api/resources/d1/subresources/database/), [Vectorize indexes](https://developers.cloudflare.com/api/resources/vectorize/), [R2 buckets](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/create/), [Access applications](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/create/), and [Access service tokens](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/service_tokens/methods/create/). One-account macOS rehearsals have proven the composed path. Independent-account, Linux, quota-boundary, and provider-drift acceptance remain external beta gates because account plans, Zero Trust setup, hostname ownership, and exact API-token permissions can change.

### Local path

1. Choose a data directory and platform credential store.
2. Create SQLite and filesystem stores.
3. Benchmark or validate the installed vector adapter.
4. Detect Ollama, validate the selected embedding model, and offer explicit model-pull instructions.
5. Create a local space-bound direct stdio registration.
6. Install hooks and a local scheduler where supported.
7. Disable network access during the final acceptance test and prove write, retrieve, ingest, and backup behavior.

### Native macOS companion path

The optional Apple-silicon companion is a control surface for an existing
local installation, not another runtime or database owner.

1. The native app supervises the CLI bundled inside its own application bundle
   over versioned NDJSON stdio. It opens no listener, never searches `PATH`, and
   forwards only an explicit environment allowlist. The UI is not an LLM host
   and does not invoke a model to generate operational state; extractor and
   embedder choices remain properties of the selected local installation.
2. A handshake precedes `spaces.open`. The helper returns an opaque,
   process-local space session required by every scoped request; Swift never
   supplies a raw space identifier to a read or mutation.
3. Today, Memories, Review, Clean Up, Sources, System, and Privacy display
   bounded/redacted runtime DTOs. Settings controls appearance, refresh,
   installation selection, launch at login, notifications, and privacy lock.
4. Corrections append a replacement fact, retractions append a tombstone with
   a reason, and promotions follow the existing authority path. Each operation
   captures the selected fact and chain revision before confirmation so a
   changed head fails closed. Protocol 1 does not store a free-text correction
   rationale.
5. Clean Up is proposal-driven. Supported single-fact actions require a fresh
   preview and confirmation token. Duplicate merge is preview-only because the
   ledger has no atomic provenance-preserving merge command. Dismissing a
   proposal is app-local and can reappear on a future scan.
6. Protocol 1 exposes no hard purge. Privacy lock removes content and search
   state from the app and accessibility tree, but it is not storage encryption
   or erasure and does not stop independent MCP clients or maintenance.
7. The local source artifact is ad-hoc signed. Developer ID signing,
   notarization, Gatekeeper distribution, Intel support, and a public update
   channel remain separate release gates.

### Ten-minute promise

The recommended qualifying path is under ten minutes from `npx` start to: cloud resources healthy, one space created, MCP write and retrieval successful, and Claude Code hooks active using the built-in session/manual source. This is an OAuth-free working-memory path available to a stranger with a Cloudflare account. A Cloudflare token cannot create the user's Google or Microsoft OAuth application or grant organization consent. Phase 1 must measure and publish separately:

- core cloud provisioning time;
- connector authorization time when provider credentials already exist; and
- any provider-side setup excluded from the timer.

Operating a shared OAuth broker would make onboarding shorter but would create a centralized service, privacy boundary, incident-response obligation, and project expense. It is not assumed in this spec.

## 16. Backup, restore, and reconciliation

### Streaming backup protocol

1. Capture bounded row and generation fences for one space.
2. Keyset-page ledger rows as an `AsyncIterable`.
3. Encode NDJSON one record at a time.
4. Update counts and cryptographic hashes incrementally.
5. Compress and stream to a unique immutable object key with backpressure.
6. Abort the writer on any source, transform, or destination failure.
7. Commit a sidecar manifest containing counts, fences, schema version, hashes, and chain head.
8. Publish a small latest pointer last.

Restore verifies the sidecar, streams decompression, validates each row and the per-space chain, and applies into an empty target through the same writer protocol. It never loads the full compressed or uncompressed corpus.

### Reconciler hardening

The reconciler uses one canonical work key and an atomic generation lease. Embeddings are content-addressed where possible to avoid paying twice after a crash. Required tests run many `reconcileOnce()` calls concurrently and inject failures:

- before external side effect;
- after side effect but before acknowledgement;
- during lease expiry;
- during provider throttling;
- while a newer generation arrives.

The final state must converge with one acknowledged generation, no chain fork, no status regression, and no suppressed repair.

## 17. Security model

### Assets

- sanitized memory facts and source chunks;
- provenance and audit history;
- connector refresh tokens and service credentials;
- space authorization mappings;
- backups and restore manifests;
- auto-injected context.

### Trust boundaries and mitigations

| Threat | Required mitigation |
|---|---|
| Cross-space access | Space derived from authenticated context; scoped handles; black-box isolation suite |
| Secret ingestion | Full-source mandatory scrub gate; quarantine; seeded end-to-end canaries |
| Connector prompt injection | Connector authority class; no default auto-render; schema validation; provenance |
| Model hallucination | Lower authority; confidence; source quote; promotion required for trusted context |
| Stolen client token | One space per token; least privilege; rotation and revocation; no secrets in config |
| Forged edge identity | Full Access JWT verification; authenticated edge-to-core envelope covering principal, space, request digest, and protocol version |
| OAuth token theft | `SecretStore`; envelope encryption in cloud; native credential store locally |
| Ledger tampering | Append-only commands; per-space chain; nightly verification; external backup |
| Duplicate or stale work | Generation keys; atomic lease; idempotent exact-ID side effects |
| Backup corruption or memory exhaustion | Streamed immutable objects; sidecar hash; restore drill; bounded-memory tests |
| Malicious connector package | Explicit operator trust; bundled cloud plugins; no runtime remote code loading |
| Installer overreach | Permission preflight; change plan; idempotent state; rollback; no token logging |

### Data lifecycle

- Sanitized facts remain until tombstoned or the space is exported and archived.
- Derived vectors and lexical rows are rebuildable and may be pruned by generation.
- Connector source-body retention defaults to the minimum required for extraction and replay, then purges on a documented schedule.
- Connector credentials follow provider revocation and local deletion.
- Raw transcript archives are disabled by default. If enabled, they are scrubbed before upload and stored with client-side authenticated encryption under a space-specific recovery key.
- Operational backups default to 30 daily and 12 monthly recovery points unless the operator changes retention.
- Telemetry is off by default. If enabled, it is content-free.
- Deleting a space is a deliberate administrative operation with export confirmation. It is not exposed as an ordinary MCP tool.
- Logs, metrics, and alerts contain IDs and counts, never source text or secret values.

Append-only integrity and privacy erasure are different operations. A tombstone preserves history and is not erasure. The recommended hard-purge design deletes active ledger rows, derived indexes, object prefixes, connector credentials, caches, and recoverable backup keys for the selected space, then emits a non-content purge receipt. Historical chain verification for purged material is intentionally no longer possible. The product must state that tradeoff plainly and must not promise both immutable recovery of deleted material and complete erasure.

## 18. Porting policy

The existing implementation is a read-only behavioral donor, not a repository template.

### Port nearly as-is after zero-trace review

- scrubber algorithms and full-source outbound ordering;
- prose, table, and session chunking behavior;
- hash-chain canonicalization and verification;
- FTS query compilation and honest search merge;
- byte-budget helpers and generic render eligibility;
- synthetic forms of ledger, chunker, scrubber, and reconciliation tests.

### Refactor behind ports

- transactional ledger service;
- vector and embedding services;
- object export and restore;
- auth and principal derivation;
- MCP transport and client registration;
- scanner filesystem operations;
- scheduling, notifications, and health.

### Rewrite

- fixed namespace and principal models into spaces;
- provider-specific email ingestion into connector plugins;
- backup and restore into true streams;
- reconciler keys and rapid-call concurrency state machine;
- operating-system credential access;
- installer and provisioning;
- all fixtures, examples, prompts, paths, domains, and operational docs.

### Exclude from core

- credential, project, people, email-domain, and action-item index renders;
- organization-specific identifiers and search grammars;
- legacy numeric IDs and migration-only compatibility behavior;
- real mailbox diagnostics and real-data fixtures.

Before Phase 1 porting, the exact donor revision and any separately reviewed uncommitted fixes must be recorded outside published artifacts. No dirty working tree is an implicit source of truth.

## 19. Quality and acceptance strategy

Every adapter ships with a shared contract suite. Every vertical slice adds failure tests before another adapter is introduced.

Hard product gates:

- core compiles with no runtime-specific dependencies;
- cloud and local ledger behavior suites pass unchanged;
- black-box space isolation passes across all operations;
- seeded secret canaries have zero plaintext storage or log hits;
- a corpus larger than 512 MB backs up and restores with bounded memory;
- twenty concurrent reconciler calls converge with one effect per generation;
- connector crash tests prove checkpoint-after-commit behavior;
- local mode passes with network disabled;
- README-only installs work on the supported OS matrix;
- source tree, history, packages, fixtures, and artifacts pass personal-identifier and secret scans;
- a third party authors a connector without private guidance.

## 20. Approved Phase 1 decisions

| Decision | Recommendation | Impact if changed |
|---|---|---|
| License | Apache-2.0 | A different license changes dependency and contribution review but not architecture. |
| Product name | Keep **Memory Cortex** | Package and repository names should freeze before npm publication. |
| Repository location and visibility | Keep the current local path; remain private through the build; make public only after the release-candidate zero-trace audit | Publishing earlier increases leak risk while clean-room porting is active. |
| Local mode in v1.0 | Yes. Cloud-only releases are v0.x previews | The launch positioning explicitly promises local self-hosting. |
| Tenancy | One operator per installation, N isolated spaces; design contracts for later users but build no multi-tenant SaaS | Multi-user support adds identity lifecycle, sharing, quotas, and authorization complexity throughout. |
| Token-to-space mapping | One token or MCP process per space | Multi-space tokens make isolation errors and accidental mixed context more likely. |
| Cloud embedding default | Workers AI `@cf/baai/bge-m3`, pinned and dimension-probed | Changing a model requires a new vector generation and rebuild. |
| Local embedding default | Ollama `embeddinggemma:latest`, dimension-validated; default local extractor `qwen3.5:4b` | A model change requires explicit compatible dimensions plus a new vector generation and rebuild. |
| Session fact extraction | Add `FactExtractor`; Ollama-capable local default; optional OpenAI-compatible provider | Without this port, SessionEnd mining is coupled to one agent runtime and offline mode is false. |
| v1 email connectors | Graph, Gmail, and IMAP required; defer JMAP to Phase 3 unless a launch user requires it | Keeping JMAP in Phase 1 adds protocol and test scope to an already large cloud beta. |
| OAuth strategy | Bring-your-own provider applications; exclude provider app creation from the ten-minute timer | A hosted broker shortens setup but turns this project into an online service with new privacy and security duties. |
| Ten-minute acceptance | Measure from `npx` start through healthy cloud resources, one space, successful MCP write/retrieval, and active hooks using the built-in session/manual source; measure email authorization separately | Requiring third-party OAuth in the same timer is not achievable from a Cloudflare credential alone without a hosted broker. |
| Supported systems | macOS and Linux first; Windows or WSL experimental until native vector and credential-store packaging passes | A broader launch matrix adds installer and native dependency risk. |
| Attachments | Defer until a separate retention and malware-handling spec | Enabling attachments casually expands data volume and threat surface. |
| Connector contract refinement | Approve `SourcePage` plus upsert/delete `SourceEvent` and checkpoint-after-commit semantics | Keeping the item-only sketch makes crash-safe cursors and deletions impossible to express in the one public contract. |
| Raw transcript archive | Disabled by default; when enabled, scrub before upload and use client-side authenticated encryption with a space-specific recovery key | Enabling plaintext or default-on raw archives enlarges breach impact. |
| Hard erasure | Provide an explicit destructive space purge; accept that purged material can no longer participate in historical chain verification | Tombstones alone do not meet an erasure request. |
| Backup retention | Default to 30 daily and 12 monthly points; offer an off-account target | Forever retention is an unsafe default for private source content. |
| Connector execution | Trusted in-process packages for v1; design a constrained subprocess protocol as later hardening | Installing a connector grants code-execution trust in v1 and must be disclosed. |
| Hook budgets | Approve the p95, hard-timeout, and 8 KiB output limits in Section 14 as initial release targets | Looser budgets increase friction on every prompt; tighter budgets may reduce retrieval usefulness. |
| Recipe renders | Keep generic project and people examples in an optional package; do not ship a credential recipe | Recipes must never turn secret values into a normalized indexing target. |
| Dashboard | Not a v1 gate; read-only health and search first if built | A mutation-capable dashboard adds web auth, CSRF, audit, and recovery scope. |

Approval of this document freezes product intent, not every implementation detail. Any change to a security invariant, port boundary, space rule, connector checkpoint rule, or v1 launch gate requires a documented architecture decision and renewed approval.
