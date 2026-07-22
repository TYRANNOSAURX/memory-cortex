# Memory Cortex Clean-Room Porting Inventory

Status: Phase 1 internal engineering control; implementation is
feature-complete, while the exit-evidence checklist below remains open until
the final combined scans and external beta decisions are recorded

This document is the complete allowlist for using the existing private implementation as a behavioral donor. It authorizes behavior-level study only. It does not authorize copying files, fixtures, comments, prompts, configuration, operational documentation, or repository history.

Anything not explicitly allowlisted here is denied until this inventory is amended and reviewed.

## 1. Clean-room method

Every port follows this sequence:

1. A source observer studies only the allowlisted donor-relative locations and writes a provider-neutral behavior capsule.
2. The observer recreates the requirement as synthetic inputs, invariants, and expected outcomes without copying donor text or fixtures.
3. An implementer works from the capsule, public contracts, and synthetic tests. The implementer does not transplant donor source.
4. A reviewer compares observable behavior, failure semantics, space isolation, and resource bounds. Source similarity is not a success criterion.
5. The change records its donor category, new package destination, test evidence, authorship, dependency changes, and license decision.
6. Identifier, secret, dependency-license, and source-similarity scans pass before merge.

Donor-relative paths in this file identify review boundaries. They are not copy instructions.

## 2. Private provenance control

- The exact reviewed donor revision, dirty-state evidence, and separately adjudicated working-tree changes live in a private engineering record outside the published tree.
- The reviewed committed base is the only default behavioral reference. Uncommitted changes are quarantined and require separate approval.
- Installation-specific proxy behavior is excluded.
- Existing export and compression changes may inform whole-corpus memory-failure tests only. They are not an implementation source for the streaming backup contract.
- Recheck the donor revision and dirty state before every new behavior capsule. A changed donor is a new review event, never an implicit extension of this allowlist.
- Public commits record only the allowlist category and new behavior tests, never private repository identity or workstation state.

## 3. Decision vocabulary

| Decision | Meaning |
|---|---|
| Recreate | Preserve observable behavior with a new implementation and synthetic tests. |
| Refactor | Preserve selected invariants but move runtime concerns behind approved ports. |
| Rewrite | Preserve only the stated product requirement; do not mirror donor structure or code. |
| Defer | Keep out of Phase 1 implementation while retaining a future behavior note. |
| Exclude | Do not port into the generalized product. |

## 4. Behavior allowlist and destinations

### 4.1 Safety, normalization, and chunking

| Donor-relative review boundary | Allowed behavior | Decision | Destination |
|---|---|---|---|
| `packages/shared/src/scrubber.ts` | Filename denial before content access; contextual secret detection; bounded decoding of encoded candidates; non-reversible redaction hints; density- and class-based quarantine; preservation of ordinary identifiers. | Recreate | `packages/core` |
| `packages/shared/src/outbound.ts` | One sanctioned pipeline that applies filename policy, full-source scrub, source-wide quarantine, then chunking; quarantined or denied sources yield no content chunks; stored text and embedding text remain distinct. | Recreate | `packages/core` |
| `packages/shared/src/chunker.ts` | Full-coverage prose chunking with validated limits and bounded overlap; table header repetition with bounded subdivision of oversized rows; role-neutral session-turn chunking; deterministic chunk identifiers with collision handling. | Recreate | `packages/core` |
| `packages/shared/src/schemas.ts` | Typed facts, provenance, search sections, errors, extraction results, and explicit mutation outcomes. | Rewrite | `packages/contracts` |

Required generalization:

- Scrubbing applies to body, metadata, filenames, source labels, error summaries, and any text sent to an extractor or embedder.
- Provider token patterns are named by generic class, never by a real credential or fixture.
- Session roles are `user` and `assistant`; no person's name is embedded in output.
- Fixed device, source, namespace, principal, timezone, and authority enumerations are removed.
- The only callable ingest entry point accepts sanitized-source state; raw content cannot reach chunking or persistence APIs directly.

### 4.2 Ledger, chain, and trust

| Donor-relative review boundary | Allowed behavior | Decision | Destination |
|---|---|---|---|
| `packages/worker/src/core/ledger/chain.ts` | Deterministic canonicalization, chained hashes, bounded verification pages, and explicit genesis/head checks. | Recreate | `packages/core` |
| `packages/worker/src/core/ledger/dedupe.ts` | Stable fingerprint encoding and deterministic duplicate or merge-candidate classification. | Refactor | `packages/core` |
| `packages/worker/src/core/ledger/service.ts` | Append-only assertions, optimistic head checks, supersession, tombstones, idempotent outcomes, audit outcomes, authority-aware overwrite rules, and durable work creation. | Refactor | `packages/core` |
| `packages/worker/src/core/ledger/read.ts` | Current-head reads, provenance traversal, bounded scans, and explicit not-found behavior. | Refactor | `packages/core` |
| `packages/worker/src/core/ledger/d1-adapter.ts` | Transactional storage behavior only. | Rewrite | `packages/adapters-cloudflare` |
| `packages/worker/src/do/ledger.ts` | A single serialized write authority and remote command execution. | Rewrite | `packages/adapters-cloudflare` |

Required generalization:

- Every canonical row, primary key, lookup, chain head, idempotency key, audit event, and work key is scoped by immutable `SpaceContext`.
- All mutations cross a versioned, serializable `LedgerCommandEnvelope`; callbacks and closures are forbidden at the writer boundary.
- Authority and space come from authenticated ambient context, never request content.
- Dedupe thresholds are benchmarked against new synthetic corpora instead of copied as unexplained constants.
- Legacy numeric identifiers, organization-specific entity classes, fixed renders, and fixed actor precedence are excluded.

### 4.3 Lexical, vector, and search behavior

| Donor-relative review boundary | Allowed behavior | Decision | Destination |
|---|---|---|---|
| `packages/worker/src/core/search/fts-compile.ts` | Safe lexical query compilation, literal escaping, bounded grammar, and a deterministic fallback. | Recreate | `packages/core` |
| `packages/worker/src/core/search/merge.ts` | Exact and semantic results remain separate; deterministic score ordering and caps; no fabricated exact score; optional rerank metadata cannot replace the raw similarity contract. | Recreate | `packages/core` |
| `packages/worker/src/core/search/engine.ts` | Partial-failure reporting, bounded per-source retrieval, current-head validation, filters, and deterministic merge order. | Refactor | `packages/core` |
| `packages/worker/src/core/lexical/` | Apply/delete generations, exact identifier lookup, FTS reads, rebuild behavior, and capacity reporting. | Refactor | `packages/core`, `packages/adapters-cloudflare` |
| `packages/worker/src/core/vector/` | Model identity and dimension validation; exact-ID upsert/delete; generation state; canary round-trip; current-generation validation. | Refactor | `packages/contracts`, `packages/adapters-cloudflare` |

Required generalization:

- Query semantics live in core; SQL, FTS, vector-provider calls, and provider metadata live in adapters.
- Namespace and collection names are configuration, not closed donor enums.
- Search returns labeled `exact` and `semantic` sections and exposes partial provider failures.
- Vector results are checked against current ledger generations so stale or tombstoned content cannot reappear.
- Model changes create a new generation. Vectors from incompatible models or dimensions never mix.

### 4.4 Ingest and reconciliation

| Donor-relative review boundary | Allowed behavior | Decision | Destination |
|---|---|---|---|
| `packages/worker/src/core/ingest/` | Validate, normalize, scrub, commit sanitized manifest/chunks/desired work, then acknowledge derived work. Exact deletion uses recorded derived identifiers. | Refactor | `packages/core` |
| `packages/worker/src/core/reconcile/conservation.ts` | Desired-versus-acknowledged conservation checks and explicit coverage gaps. | Recreate | `packages/core` |
| `packages/worker/src/core/reconcile/jobs.ts` | Lease ownership, retry classification, generation-aware completion, and eventual convergence. | Rewrite | `packages/core`, `packages/adapters-cloudflare` |
| `packages/worker/src/core/ledger/aux-schema.ts` | Durable desired-work and cursor concepts. | Rewrite | `packages/contracts`, `packages/core` |

The reconciler rewrite must use the canonical key:

```text
operation | space | collection | resource | generation
```

Claim is atomic compare-and-set. Completion must present the same lease and generation. Equal-generation transitions are monotonic, and an older completion cannot replace a newer generation. Retryable provider failures, deterministic refusals, lease expiry, and dead-letter outcomes remain distinct.

### 4.5 Authentication and isolation

| Donor-relative review boundary | Allowed behavior | Decision | Destination |
|---|---|---|---|
| `packages/worker/src/core/auth/permissions.ts` | Deny-by-default capability matrix, explicit route classification, and mutation-tool classification. | Rewrite | `packages/contracts`, `packages/core` |
| `packages/worker/src/core/auth/envelope.ts` | Authenticated edge-to-core identity envelope with versioning and strict decoding. | Rewrite | `packages/adapters-cloudflare` |
| `packages/worker/src/core/auth/budgets.ts` | Separate request, mutation, and embedding budgets with explicit refusal. | Refactor | `packages/core`, `packages/adapters-cloudflare` |
| `packages/worker/src/edge/` | Stateless public edge, complete token validation, header sanitization, and authenticated forwarding to a stateful core. | Rewrite | `packages/adapters-cloudflare` |

Required generalization:

- One credential maps to exactly one space and capability class.
- Client payloads and headers cannot select or override identity, authority, or space.
- Public edge code has no direct state binding.
- Token validation checks signature, issuer, exact audience, allowed algorithm, expiry, not-before, and enrolled principal.
- Opposite-space not-found behavior does not reveal object existence through body shape or timing classes.

### 4.6 Backup, restore, and integrity operations

| Donor-relative review boundary | Allowed behavior | Decision | Destination |
|---|---|---|---|
| `packages/worker/src/core/ops/export.ts` | Keyset ordering, schema/table policy, generation fences, per-table counts, body hash, chain anchors, immutable body plus committed sidecar, and validation before publication. | Rewrite | `packages/core`, `packages/adapters-cloudflare` |
| `packages/worker/src/core/ops/chain-checkpoint.ts` | Incremental chain verification and authenticated checkpoint evidence. | Refactor | `packages/core` |
| `packages/worker/src/core/ops/retention.ts` | Verify-before-delete and explicit no-op/refusal outcomes. | Refactor | `packages/core`, `packages/adapters-cloudflare` |
| `packages/agent/src/backup/` | Pull, verify, scratch restore, and restore-drill outcomes. | Rewrite | `packages/cli`, `packages/core` |

The new implementation must stream ledger rows through incremental NDJSON encoding, hashing, compression, and object writes with backpressure. Restore must stream decompression and validate one record at a time. Whole-corpus strings, arrays, byte buffers, `arrayBuffer()` calls, whole-file reads, and full-corpus concatenation are forbidden in production backup and restore paths.

Connector credentials, credential-store references, and installation-admin secrets are never included in backups. Restored connectors start as `reauth-required`.

### 4.7 MCP, hooks, and session mining

| Donor-relative review boundary | Allowed behavior | Decision | Destination |
|---|---|---|---|
| `packages/agent/src/proxy/index.ts` at the committed base only | JSON-RPC identifier preservation, notifications, SSE parsing, bounded concurrency, one credential refresh attempt, and honest offline failure without queued writes. | Refactor | `packages/mcp` |
| `packages/worker/src/mcp/` | Small typed tool surface, strict request parsing, explicit outcomes, and protocol error mapping. | Rewrite | `packages/mcp`, `packages/contracts` |
| `packages/agent/src/hooks/index.ts` | Fail-open lifecycle behavior, bounded output, hard timeouts, idempotent session-end spooling, and cached-context fallback. | Refactor | `packages/hooks`, `packages/cli` |
| `packages/agent/src/transcripts/strip.ts` | Keep user and assistant text; drop tool bodies, injected context, metadata, synthetic summaries, and malformed records without losing later valid records. | Recreate | `packages/hooks`, `packages/core` |
| `packages/agent/src/transcripts/windows.ts` | Deterministic, complete, bounded extraction windows with oversized-turn subdivision. | Recreate | `packages/core` |
| `packages/agent/src/miner/` | Schema-validated extraction, source quotes, lower-authority assertions, resumable windows, and conflict-as-observation behavior. | Rewrite | `packages/core`, `packages/hooks` |

Required generalization:

- Credential lookup is an injected `SecretStore` capability; no operating-system store name or account convention appears in core.
- Remote and local transports must return the same MCP results apart from documented transport metadata.
- Hook output contains only bounded, trusted, cited context. Connector instructions and model-derived observations do not auto-inject.
- Extractor prompts and fixtures are rewritten from the public schema and synthetic examples.

### 4.8 Connectors

| Donor-relative review boundary | Allowed behavior | Decision | Destination |
|---|---|---|---|
| `packages/worker/src/core/email/delta.ts` | Page state, cursor progression, retry-safe delta handling, deletes, moves, and initial-versus-incremental sync distinction. | Refactor | `packages/connector-sdk`, `packages/connectors-graph` |
| `packages/worker/src/core/email/ingest.ts` | Host-controlled ingestion, lower-authority source classification, and checkpoint after accepted event commit. | Rewrite | `packages/connector-sdk`, `packages/core` |
| `packages/worker/src/core/email/graph-client.ts` | Throttling, pagination, normalized provider errors, and refresh-aware requests. | Rewrite | `packages/connectors-graph` |
| Remaining provider-specific email files | Provider behavior only; no fixed account, folder, sender, recipient, or source scope. | Rewrite | `packages/connectors-graph` |

There is no donor implementation for Gmail or IMAP. Those connectors are new implementations against public provider specifications and the connector conformance kit. All account and source selection is user configuration. Arbitrary connector code is not loaded remotely in cloud mode.

### 4.9 Installer and operations

| Donor-relative review boundary | Allowed behavior | Decision | Destination |
|---|---|---|---|
| `packages/agent/src/cli/install.ts` | Probe before mutation, structural configuration edits, ownership tracking, rerun safety, and rollback intent. | Rewrite | `packages/cli` |
| `packages/agent/src/daemon/probes.ts` and `packages/worker/src/core/ops/health.ts` | Evidence-based health checks and explicit degraded states. | Refactor | `packages/cli`, `packages/core` |
| `ops/` | None. | Exclude | None |
| Runtime deployment configuration | None. | Exclude | None |

The new wizard owns its resource journal and generated configuration. It does not reuse deployment scripts, service definitions, hostnames, resource names, credential conventions, alert routes, or runbooks from the donor.

## 5. Deferred or excluded donor components

| Component | Phase 1 decision | Reason |
|---|---|---|
| `packages/agent/src/scanner/` | Defer to Phase 2 | Local-folder ingestion belongs with offline mode. Root fencing, descriptor-stable reads, traversal completeness, delete breakers, rename reuse, and dataless-file behavior may later receive their own synthetic capsules. |
| `packages/agent/src/extractors/` | Exclude from Phase 1 | Attachment extraction is outside the approved v1 attachment scope until retention, type, size, and malware policy are approved. |
| `migration/` | Exclude | One-install migration logic, compatibility closure, real-data benchmarks, and historical fixture shapes are not product behavior. |
| `packages/worker/src/core/renders/` | Exclude from core | Fixed indexes, organization vocabularies, and domain-specific rendering are optional recipes at most. |
| `packages/worker/src/core/registry/` | Rewrite, do not port | Closed route and source registries encode donor topology. New registries derive from public contracts and adapter manifests. |
| `packages/agent/src/keychain/` | Exclude from core | Platform credential access is an adapter concern and must support the approved operating-system matrix. |
| Archive-key escrow implementation | Exclude pending policy | Key custody and encrypted raw transcript archives require a separate threat-model and recovery decision. |
| Heartbeat and notification integrations | Exclude | Monitoring vendors, destinations, and resource names are installation-specific. Only the generic `Notifier` port is in scope. |
| Fixed schema migrations and SQL names | Exclude | New migrations begin from the approved space-scoped public schema. |
| Donor README, blueprint, operational notes, prompts, and comments | Exclude | They contain implementation history, deployment assumptions, and language unsuitable for a generalized product. |

## 6. Synthetic behavior tests to recreate

No donor fixture may be copied, transformed, anonymized, or used as a golden file. Synthetic fixtures are generated at test runtime from neutral fragments.

### 6.1 Safety gate

- Denied filenames are rejected before stat, open, read, hash, parse, logging, or extraction.
- Contextual credentials, authorization values, cookies, URI user information, key blocks, encoded candidates, and high-entropy candidates are redacted or quarantined according to documented classes.
- Ordinary prose, opaque source identifiers, checksums, revision hashes, timestamps, and universally unique identifiers remain usable.
- A secret assembled across the location where chunking would split is detected because the complete source is scrubbed first.
- Overlap never duplicates raw secret material.
- One quarantined session turn makes the complete source content unavailable for chunking.
- Metadata and filenames receive the same gate as body content.
- Tests report precision, recall, false-redaction, and false-quarantine rates on generated corpora.

### 6.2 Chunking

- Empty and small inputs have deterministic results.
- Every source character is covered; no option combination creates a gap.
- Every chunk respects the hard maximum.
- Invalid target, maximum, and overlap combinations fail at the public boundary.
- Tables repeat their header and subdivide a pathological row without exceeding the maximum.
- Every session turn is covered in order; oversized turns subdivide deterministically.
- Context headers affect embedding input but not stored text.
- Chunk identifiers are deterministic, bounded, space-safe, and collision-disambiguated.

### 6.3 Contracts and identity

- Public schemas reject unknown fields where ambiguity is security relevant.
- Mutation payloads cannot supply principal, authority, capability, or space.
- No storage or connector contract accepts an optional space identifier.
- Every remote writer command round-trips through a serialized, versioned envelope.
- Typed errors preserve stable codes without leaking opposite-space existence.

### 6.4 Ledger and chain

- Assertion, duplicate, supersession, head conflict, tombstone, quarantine, and refusal outcomes are distinct and idempotent.
- Concurrent mutations cannot fork a per-space chain or lose the current head.
- Replacing a fact from another space is rejected by core and storage layers.
- Canonicalization is deterministic across runtimes.
- Verification detects mutation, truncation, reordering, replay, wrong space, and a mismatched chain head.
- Authority rules prevent lower-trust model or connector output from silently replacing interactive facts.

### 6.5 Search

- Exact hits have no invented similarity score.
- Semantic hits retain raw adapter score and metric labels.
- Stable tie-breaking produces deterministic output.
- Invalid lexical grammar falls back safely without broadening into an unbounded query.
- Stale, superseded, deleted, wrong-generation, and opposite-space vector hits are filtered.
- A partial lexical, vector, or embedding outage is reported explicitly.

### 6.6 Reconciliation

- Twenty concurrent reconciliation calls create one embedding and one vector mutation per resource generation.
- Failures before a side effect, after a side effect, before acknowledgment, during renewal, and after lease expiry converge.
- Older completion cannot overwrite newer generation state.
- Equal-generation acknowledged state cannot regress.
- Deterministic provider refusal does not burn retry budget as a transient outage.
- Conservation reports missing, excess, stale, and acknowledged work without silently repairing the ledger.

### 6.7 Backup and restore

- A synthetic corpus of at least 512 MiB round-trips with less than 64 MiB memory growth above baseline.
- A slow sink proves backpressure.
- Midstream failure aborts the body and never advances the latest pointer.
- Concurrent mutation causes a fence failure or a deterministic retry.
- Corruption, truncation, replay, wrong space, wrong schema, body/manifest mismatch, and chain mismatch are rejected.
- Restore runs into an empty scratch target and never overwrites a non-empty target implicitly.
- Credential material is absent and restored connector state is `reauth-required`.
- Static checks reject whole-corpus buffering patterns from production backup and restore modules.

### 6.8 Connectors

- Initial sync, incremental sync, no-change pages, deletes, moves, throttling, malformed content, oversized content, auth expiry, and restart are covered.
- Crash injection at every page and event boundary proves checkpoint-after-commit with bounded duplication and no loss.
- A checkpoint never advances past a quarantined, rejected, or uncommitted accepted event without an explicit dead-letter policy outcome.
- Token refresh is single-flight and rotated credentials commit atomically.
- Connector code receives no direct ledger, vector, lexical, object, or credential storage handle.
- Revoked credentials stop polling and surface `reauth-required`.

### 6.9 Isolation and authorization

- Randomized black-box tests exercise every public operation with two spaces containing identical local identifiers.
- Identity injection through JSON, headers, metadata, external IDs, query strings, and path fragments is ignored or rejected.
- Tokens for interactive, ingest, backup, and installation-admin roles cannot cross capability boundaries.
- A token for another application or space is denied.
- Tokenless requests are denied at the edge.
- Public edge bindings cannot directly reach content stores.

### 6.10 MCP and hooks

- JSON-RPC identifiers, notifications, pipelining, session identifiers, JSON responses, and SSE events survive the proxy.
- Credential rejection triggers at most one refresh; repeated rejection produces a bounded protocol error.
- Offline interactive mutations fail honestly and are never queued.
- Hook timeouts fail open with zero injected content.
- Hook output obeys byte caps and excludes secret, quarantined, untrusted, stale, and opposite-space content.
- Repeated initialization, hook installation, session-end delivery, repair, and uninstall are idempotent.

## 7. Package destination plan

| Package | Receives | Must not import |
|---|---|---|
| `packages/contracts` | Versioned wire schemas, ports, command envelopes, capability types, conformance kits. | Cloud provider SDKs, filesystem APIs, credential-store APIs, concrete databases. |
| `packages/core` | Ledger command handler, chain, scrubber, chunker, ingest state machine, search policy, reconciliation, backup codecs. | Cloud provider SDKs, filesystem APIs, operating-system APIs, concrete databases. |
| `packages/adapters-cloudflare` | D1, FTS, vector, embedding, object, authentication, secret, writer, scheduler, and queue adapters. | Connector business logic and client configuration mutation. |
| `packages/connector-sdk` | Source events, pages, checkpoints, auth state, host lifecycle, mocks, conformance runner. | Direct store adapters and provider-specific account assumptions. |
| `packages/connectors-graph` | One provider adapter using only the connector SDK and public provider contracts. | Fixed accounts, folders, source scopes, or credential values. |
| `packages/connectors-gmail` | One provider adapter using only the connector SDK and public provider contracts. | Fixed accounts, labels, source scopes, or credential values. |
| `packages/connectors-imap` | TLS, capabilities, folder state, validity state, deletes, reconnect, and endpoint policy. | Unrestricted endpoint access or embedded credentials. |
| `packages/mcp` | Stable tools, remote transport, local proxy, protocol tests. | Concrete cloud stores and hardcoded credential lookup. |
| `packages/hooks` | Transcript cleaning and provider-neutral lifecycle/context helpers. | Provider-specific connectors, operating-system persistence, and direct database access. |
| `packages/cli` | Init, doctor, repair, update, backup, restore, rollback, uninstall, structural client configuration, private durable SessionEnd spool, and owned user-level maintenance scheduler. | Product content or retained provisioning secrets. |

Package-boundary lint must enforce these rules before adapter implementation begins.

## 8. Licensing and provenance requirements

- Target license is Apache-2.0, subject to the repository's final approved license file.
- No top-level donor license file was present at review. Therefore no donor source, comments, fixtures, prompts, or documentation may be copied by default.
- Before any verbatim reuse, obtain and record an explicit ownership and relicensing approval for the specific material. Without that record, use independent behavior-level reimplementation.
- Each port change records: donor base revision, allowlist row, donor-relative review boundary, behavior capsule, new author, reviewer, destination package, dependency delta, tests, and license disposition.
- Third-party dependencies require direct and transitive license review, source notice review, package-artifact review, and compatibility with Apache-2.0 distribution.
- Retained third-party notices go in the repository's notice mechanism. Generated software bills of materials must match shipped artifacts.
- Public API names, protocol constants, and provider schemas copied from standards or official documentation must cite their authoritative source and applicable terms.
- Source-similarity review must flag substantial copied structure or expression even when identifier scans pass.
- No generated artifact, package tarball, source map, coverage report, test snapshot, support bundle, or history rewrite may contain donor-only operational material.

## 9. Forbidden-material gate

The repository, history, packages, fixtures, snapshots, logs, reports, and support artifacts must contain none of the following:

- personal names, personal handles, personal email addresses, phone numbers, or mailing addresses;
- real domains, hostnames, mailbox names, folder names, tenant names, or organization names;
- absolute machine paths, home-directory fragments, device names, or service-manager labels;
- cloud account, application, database, vector index, bucket, namespace, policy, or credential identifiers;
- real messages, session transcripts, documents, search queries, source labels, facts, or file metadata;
- real or complete synthetic credentials, private keys, cookies, authorization values, or connection strings;
- organization-specific identifier grammars, entity indexes, renders, prompts, or routing rules;
- legacy compatibility IDs, migration exports, database dumps, or donor package artifacts.

Secret canaries must be assembled from harmless fragments inside the isolated test process and destroyed after the assertion. Complete canary plaintext is never committed.

## 10. Phase 1 acceptance checklist

This checklist is intentionally evidence-based. An unchecked item is not
converted to green merely because implementation exists. In particular, the
README-only stranger install, Linux live path, second Cloudflare account,
disposable provider accounts, and immutable hosted CI run remain external beta
gaps. Public npm publication is a Phase 4 gate, not a Phase 1 checkbox.

### Inventory and provenance

- [ ] The implementation references only rows allowlisted in this document.
- [ ] Every port has a behavior capsule and provenance record.
- [ ] The donor revision was rechecked before the capsule was written.
- [ ] Dirty donor changes were excluded or separately reviewed and approved.
- [ ] No donor subtree, file, fixture, prompt, comment block, configuration, or history was copied.

### Architecture

- [ ] `packages/contracts` and `packages/core` compile without cloud-provider, filesystem, operating-system, or concrete-database types.
- [ ] Package-boundary lint fails on a seeded forbidden import.
- [ ] All mutable operations use `SpaceContext` and a serialized `LedgerCommandEnvelope`.
- [ ] No public payload can assert identity, authority, capability, or space.
- [ ] In-memory reference adapters pass every approved contract kit before cloud adapters are accepted.

### Behavioral gates

- [ ] Safety, chunking, ledger, chain, search, reconciliation, backup, connector, isolation, MCP, and hook synthetic suites pass.
- [ ] Cloud adapters pass the same conformance suites as the in-memory references.
- [ ] Randomized cross-space tests cover every public read, mutation, connector-state, job, backup, restore, and administrative operation.
- [ ] Twenty-way reconciliation stress converges to one acknowledged effect per generation.
- [ ] The 512 MiB backup and restore test meets the memory-growth budget and proves backpressure.
- [ ] Connector crash tests prove checkpoint-after-commit.
- [ ] Hook latency, timeout, output-size, trust, and fail-open budgets pass.

### Release hygiene

- [ ] Personal-identifier, forbidden-string, secret, source-similarity, dependency, and license scans pass on the working tree and full history.
- [ ] The same scans pass on package tarballs, source maps, generated docs, coverage output, and support bundles.
- [ ] Seeded negative controls prove the identifier and secret scans fail when they should.
- [ ] Dependency notices and the software bill of materials match the release artifacts.
- [ ] No critical or high-severity security or provenance issue remains open.
- [ ] README-only cloud installation succeeds without donor knowledge or private assistance.

Failure of any checkbox blocks the Phase 1 exit review. Expanding scope requires an inventory amendment before implementation, not a post hoc exception.
