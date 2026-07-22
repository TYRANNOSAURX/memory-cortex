# Memory Cortex Master Roadmap

Status: approved roadmap; Phase 1 cloud and Phase 2 local source candidates are
assembled, and the Phase 5 native companion has passed its local Apple-silicon
source acceptance; Phase 6.1 usability work is in progress; named external
beta and public-release gates remain open
Planning confidence: Phase 1 architecture and one-account macOS cloud paths
have live evidence; Phase 2 has local macOS and deterministic offline evidence,
while clean-machine/Linux outsider evidence remains tracked separately;
estimates for Phases 3 and 4 remain plus or minus 30 percent

## 1. Program objective

Deliver a public, self-hosted v1.0 of Memory Cortex that:

- runs in a user's Cloudflare account or entirely locally;
- exposes the same memory behavior through MCP in both modes;
- automatically preserves and retrieves context through Claude Code hooks;
- supports isolated spaces and connector plugins;
- prevents detected secrets from entering any index or durable content path;
- preserves an append-only, provenance-rich, verifiable ledger;
- backs up and restores large corpora with bounded memory; and
- can be installed and understood without insider knowledge.

The program is phase-gated. At the end of each phase, work stops for approval against the documented acceptance criteria. Approval to begin one phase does not authorize later phases.

## 2. Planning corrections

The requested Phase 1 is a cloud beta, not a small MVP. It combines a portable core, six cloud adapters, isolated spaces, four email protocols, OAuth, MCP, four hooks, provisioning, backup and restore, and outsider onboarding.

The roadmap therefore makes these ordering corrections:

1. Freeze ports and conformance suites before adapters.
2. Put spaces into every schema and key from the first migration.
3. Build the connector SDK contract in Phase 1, before connectors.
4. Build streaming backup and restore before connector breadth and the installer.
5. Build the cloud installer only after adapter and connector APIs stabilize.
6. Define cloud and local parity tests in Phase 1, even though local adapters arrive in Phase 2.
7. Move the local-folder connector into Phase 2 so offline mode has an offline-native source.
8. Treat per-prompt retrieval as new work with latency and injection gates.
9. Run zero-trace, secret, dependency, and license checks from the first ported file.

## 3. Estimate and release train

Estimated full program: **240 to 370 engineer-days**, or about 12 to 18 solo engineer-months. With two to three parallel implementers after contracts freeze, a realistic elapsed range is 6 to 10 months. Provider approval, outsider testing, and security review can extend calendar time.

| Release | Scope | Gate |
|---|---|---|
| v0.1 cloud preview | Portable core, cloud adapters, one synthetic or manual connector, MCP vertical slice | Internal behavior and isolation suites green |
| v0.3 cloud beta | Required cloud connectors, automated provisioning, outsider install | Phase 1 acceptance |
| v0.5 local beta | Local adapters, Ollama, offline proof, cloud/local parity | Phase 2 acceptance |
| v0.9 release candidate | Stable connector SDK, ecosystem connectors, complete security review | Phase 3 acceptance plus release-candidate matrix |
| v1.0 | Published packages, public repository, launch documentation, independent installs | Phase 4 acceptance |

## 4. Continuous workstreams

These run in every phase instead of being deferred to launch.

### Security and privacy

- Threat model updates for every new external boundary.
- Secret canary tests across stores, logs, alerts, backups, packages, and support artifacts.
- Personal-identifier denylist scan across working tree and full history.
- Dependency, license, and software-bill-of-materials maintenance.
- Cross-space black-box tests for every new public operation.

### Quality

- Shared adapter conformance suites.
- Failure-first tests for retries, crashes, stale leases, provider outages, and partial commits.
- Synthetic-only fixtures and examples.
- Performance budgets for hooks, search, ingest, export, and restore.

### Documentation

- README claims track implemented behavior.
- Architecture decisions record changes to approved invariants.
- Every preview has upgrade, rollback, and known-limitations notes.

### Release engineering

- Reproducible package builds and lockfiles.
- Automated prerelease publication to a non-public channel until approved.
- Compatibility matrix for Node, operating systems, architectures, MCP clients, and provider APIs.

## 5. Phase 0: product spec and master plan

### Deliverables

- `docs/PRODUCT-SPEC.md`
- `docs/ROADMAP.md`
- README draft
- New repository with fresh history and no product code

### Decisions to approve

- Apache-2.0 or another license.
- Final product and package names.
- Repository publication timing.
- Local mode as a v1.0 requirement.
- Single-user installation with N spaces for v1.
- One credential per space and role.
- Cloud and local embedding defaults.
- Required v1 email connectors.
- Bring-your-own OAuth applications versus a hosted broker.
- Supported operating systems.
- Attachment scope and retention.
- Optional recipes and dashboard scope.
- Raw transcript archive default.
- Hard erasure policy versus immutable history.

### Phase 0 exit criteria

- Product spec and roadmap approved.
- Every required port has an owner and a conformance-test plan.
- The connector checkpoint model and scrub-before-chunk order are approved.
- Space identity and token mapping are approved.
- The ten-minute metric has a precise start, stop, and prerequisite definition.
- The source porting policy is approved, including an allowlist and synthetic-fixture rule.
- The reviewed donor revision and any separately reviewed working-tree fixes are recorded in a private engineering note, not copied into published artifacts.
- No implementation begins before approval.

Effort: **3 to 5 engineer-days**, including review and revisions.

Checkpoint: stop and request approval.

## 6. Phase 1: cloud beta

Phase 1 target: a stranger with the documented Cloudflare and provider prerequisites can install a working, isolated cloud deployment from the README, then use it through MCP and Claude Code.

Current checkpoint: the implementation through milestone 1.12 is present and
the combined source-candidate gate has passed. Packaged `exact-only`,
`cloud-native`, and `codex-hybrid` paths have live evidence from one macOS host
and one Cloudflare account. Second-account portability, Linux live
qualification, disposable connector accounts, hosted immutable CI evidence,
and stranger install remain open. Public npm publication is still Phase 4.

Known beta limitation: an immediate reinstall after full uninstall should use
a fresh installation ID while Cloudflare Vectorize deletion tombstones
converge.

### 1.1 Repository foundation and clean-room port inventory

Deliverables:

- `LICENSE` if approved, `ARCHITECTURE.md`, `CONTRIBUTING.md`, `SECURITY.md`, `.env.example`, `CODE_OF_CONDUCT.md`, and the package workspace.
- CI for typecheck, unit tests, contract tests, personal-identifier scan, gitleaks, dependency audit, and license audit.
- Package boundary lint that forbids runtime-specific imports from core and contracts.
- Private port inventory mapping each reusable behavior to a reviewed source location and synthetic replacement tests.
- Runtime synthetic-fixture generator and explicit ban on real-data fixtures or committed complete secret canaries.

Acceptance:

- Fresh history contains no disallowed identifier, secret, real address, machine path, account ID, database ID, or mailbox.
- Core skeleton compiles without Cloudflare or operating-system types.
- CI fails on a seeded identifier or secret.
- Only allowlisted behavior is ported; no source tree copy is present.

Dependencies: Phase 0 approval.
Risks: accidental fixture leakage; dependency license incompatibility; package-name availability.
Effort: **5 to 8 days**.

### 1.2 Contracts and conformance harness

Deliverables:

- Versioned schemas for facts, provenance, spaces, source events, search, errors, backups, work leases, and MCP tools.
- Ports: `LedgerStore`, `SingleWriter`, `VectorStore`, `LexicalStore`, `Embedder`, `FactExtractor`, `ObjectStore`, `AuthProvider`, `SecretStore`, `ConnectorStateStore`, `WorkQueue`, `Scheduler`, `Clock`, `IdGenerator`, `Hasher`, `Compressor`, and `Notifier`.
- Immutable `LedgerCommandEnvelope` protocol with idempotency and optimistic preconditions.
- Space-scoped handle pattern and capability matrix.
- Contract kits for each adapter and connector.
- Cloud/local parity matrix defined before either composition root is considered complete.

Acceptance:

- No contract takes an optional space ID.
- MCP and connector payloads cannot assert identity, authority, or space.
- A fake remote `SingleWriter` proves every command is serializable and versioned.
- An in-memory adapter passes ledger, vector, lexical, object, secret, and connector-state contract suites.
- Failure semantics are typed and documented.

Dependencies: 1.1.
Risks: overfitting interfaces to one provider; closure-style transactions that cannot cross the Durable Object boundary.
Effort: **7 to 10 days**.

### 1.3 Portable core

Deliverables:

- Append-only fact ledger service with per-space chain, supersession, tombstones, optimistic head checks, dedupe, audit, and authority classes.
- Full-source outbound preparation API, secret scrubber, quarantine policy, and chunkers.
- Connector-agnostic ingest orchestration and checkpoint-after-commit state machine.
- Desired-work generation and monotonic reconciliation state.
- Honest lexical/vector search merge and provenance retrieval.
- Trusted-context selection and promotion workflow.
- Core backup encoder and restore decoder over streams.

Acceptance:

- Concurrent commands cannot fork a chain or lose a head.
- Cross-space replacement is rejected at application and storage-contract layers.
- Chunking raw content is unavailable from the ingest API.
- Seeded secrets never reach a fake store.
- Exact and semantic search remain separate and correctly labeled.
- Core behavior tests run with no Cloudflare or Node filesystem dependency.

Dependencies: 1.2.
Risks: dedupe suppressing legitimate facts; append-only history conflicting with later hard erasure; model-derived content entering trusted context.
Effort: **12 to 18 days**.

### 1.4 Cloudflare prerequisite spike

Deliverables:

- Live proof of API-token permission discovery and idempotent creation for D1, Vectorize, R2, Access applications, Access policies, and service tokens.
- Live proof of a protected Worker endpoint on the supported hostname model.
- Workers AI embedding probe recording model identity and dimensions.
- Decision record for Zero Trust organization and hostname prerequisites.
- Exact least-privilege token template.

Acceptance:

- A clean test account can be provisioned and torn down without dashboard-only hidden steps, or every unavoidable manual prerequisite is documented.
- Tokenless requests are denied.
- A service token for another application or space is denied.
- Provisioning token is not retained by runtime resources.

Dependencies: 1.2; may run in parallel with 1.3.
Risks: plan or account restrictions; Access on a default Worker hostname; API changes; excessive token scopes.
Effort: **3 to 5 days**.

### 1.5 Cloud adapters and composition root

Deliverables:

- D1 ledger and lexical adapters.
- Vectorize adapter with namespace scoping and generation reporting.
- Workers AI embedder.
- R2 streaming and multipart object adapter.
- Cloud envelope-encrypted secret store.
- Access authentication adapter with full JWT validation.
- Public edge Worker and internal core Worker separated by service binding.
- Per-space Durable Object command executor and scheduled-work adapter.
- Infrastructure configuration generated from non-secret install state.

Acceptance:

- All adapter contracts pass in workerd or Miniflare and selected live smoke tests.
- Public edge has no direct state binding.
- Access validation checks signature, issuer, exact audience, allowed algorithm, expiry, not-before, and enrolled principal.
- Client-supplied identity headers cannot alter server context.
- Each space uses a distinct writer instance, vector namespace, R2 prefix, and chain head.
- Cloud behavior matches the in-memory reference suite.

Dependencies: 1.3 and 1.4.
Risks: D1 transaction constraints; service-binding identity; R2 multipart cleanup; Vectorize eventual consistency.
Effort: **15 to 22 days**.

### 1.6 Space isolation and authorization hardening

Deliverables:

- Space registry and display-name lifecycle.
- One space and capability class per credential.
- Separate interactive, ingest, backup, and installation-admin roles.
- Composite D1 keys and foreign keys containing `space_id`.
- Space-scoped rate, mutation, polling, and embedding budgets.
- Randomized black-box isolation suite across every public operation and backend.

Acceptance:

- Identical IDs can exist in two spaces without collision.
- No token can get, search, update, retract, open, render, inspect jobs, read connector state, or restore another space.
- Injected `space_id` values in JSON, headers, metadata, external IDs, and path strings are ignored or rejected.
- Error shape and timing do not confirm opposite-space object existence.
- Installation admin cannot use an operational endpoint as a cross-space content search.

Dependencies: 1.5.
Risks: one missed unscoped query; composite-key migration complexity; excessive service-token count.
Effort: **7 to 11 days**.

### 1.7 Reconciler concurrency hardening

Deliverables:

- One canonical work-key function for operation, space, collection, resource, and generation.
- Atomic compare-and-set claim and generation-bound lease.
- Monotonic equal-generation transition rules.
- Content-addressed embedding cache where safe.
- Retry, throttling, lease renewal, dead-letter, and newer-generation behavior.
- Conservation metrics comparing desired and acknowledged work.

Acceptance:

- Twenty concurrent reconciler calls cause one embed and one vector mutation per resource generation.
- Crash before side effect, after side effect, and before acknowledgement converges deterministically.
- A newer generation cannot be overwritten by an older completion.
- Expired leases recover without suppressing work or burning attempts on deterministic provider refusal.
- Rapid repeated schedules are safe and idempotent.

Dependencies: 1.3 and 1.5.
Risks: at-least-once provider effects; duplicate embedding cost; stale state regression.
Effort: **6 to 10 days**.

### 1.8 Streaming backup and restore

Deliverables:

- Keyset-paged ledger scan into incremental NDJSON, hashing, compression, and object writes.
- Unique immutable body objects, committed sidecars, and latest pointers.
- Abandoned-upload cleanup.
- Streamed decompression, row validation, chain verification, and scratch restore.
- Off-account destination interface and credential-exclusion test.
- Backup and restore commands plus `doctor` evidence.

Acceptance:

- At least a 512 MB synthetic corpus round-trips with less than 64 MB memory growth above baseline.
- Production export and restore contain no whole-body `arrayBuffer`, whole-file read, or full-corpus concatenation.
- Slow sinks demonstrate backpressure.
- Midstream failure never advertises a partial backup.
- Mutation during capture aborts or retries rather than publishing an inconsistent manifest.
- Corruption, truncation, replay, wrong space, and manifest/body mismatch are rejected.
- Restored connector credentials are absent and connector state is `reauth-required`.

Dependencies: 1.3, 1.5, and 1.6.
Risks: Worker stream and multipart semantics; snapshot fences across mutable tables; backup encryption and key custody.
Effort: **8 to 12 days**.

### 1.9 Connector SDK and host runtime

Deliverables:

- Public `SourceConnector`, `SourcePage`, `SourceEvent`, checkpoint, auth-state, and manifest contracts.
- Host-owned polling, normalization, scrub, ingest, delete, checkpoint, backoff, and dead-letter flow.
- `SecretStore` integration with refresh single-flight and atomic token rotation.
- OAuth authorization-code plus PKCE helper for providers that support it.
- SSRF controls for user-supplied IMAP or JMAP endpoints in cloud mode.
- Connector conformance kit and mock host.

Acceptance:

- Crash at every page boundary proves no loss and bounded duplication.
- Cursor commits only after accepted events commit.
- Refresh tokens never appear in ledger plaintext, config, logs, backup, exceptions, or connector-returned state.
- Deletes and moves converge without orphaned chunks.
- Connector code has no direct storage capability.
- Revoked or expired credentials stop polling and report `reauth-required`.

Dependencies: 1.2, 1.3, 1.5, and 1.6.
Risks: credential rotation races; provider pagination differences; cloud endpoint SSRF.
Effort: **9 to 14 days**.

### 1.10 Cloud vertical slice, MCP, and hooks

Deliverables:

- Stable MCP tool handlers over portable services.
- Remote streamable HTTP endpoint and local stdio proxy.
- Workers AI fact extractor and local Codex CLI fact-extractor sidecar.
- Independent extractor and embedder configuration with `cloud-native`, `codex-hybrid`, and `exact-only` cloud profiles.
- One registration per space with only an opaque credential reference in client configuration.
- Claude Code `SessionStart`, `UserPromptSubmit`, `SessionEnd`, and `PreCompact`
  hooks. SessionEnd synchronously performs only bounded transcript cleaning
  and durable local spooling; owned background maintenance performs extraction
  and remote submission.
- Bounded trusted-context cache and promotion flow.
- Generic MCP protocol smoke client.
- Drop-in instruction block generator.
- Manual per-space stdio registration output for generic MCP clients whose
  configuration format is unknown.

Acceptance:

- Manual or synthetic source flows through scrub, ledger, vector, lexical, MCP search, and provenance.
- Workers AI and Codex CLI extraction outputs pass the same schema, evidence, authority, and secret gates.
- Codex CLI unavailability leaves work pending without changing provider or blocking exact search.
- Cloud and local transport harnesses produce the same tool results apart from documented operational metadata.
- Proxy preserves JSON-RPC IDs, notifications, pipelining, session IDs, JSON, and SSE.
- Hooks always fail open, meet latency budgets, and never emit a token, raw prompt secret, quarantined source, untrusted connector instruction, or opposite-space content.
- Offline interactive writes fail honestly and are not queued.
- Init reruns do not duplicate hooks or instruction blocks; uninstall preserves unrelated settings.

Dependencies: 1.5 through 1.9.
Risks: prompt-submit latency; prompt injection; client config drift; cross-platform credential reads.
Effort: **10 to 15 days**.

### 1.11 Email connectors

Each connector can be implemented in parallel after 1.9 freezes.

#### Microsoft Graph

- User-configured tenant, account, folders, and least-privilege scopes.
- Incremental state, deletes, moves, throttling, token refresh, and consent handling.

Effort: **8 to 12 days**.

#### Gmail API

- OAuth, history cursor, label/folder mapping, deletes, throttling, and token refresh.

Effort: **8 to 12 days**.

#### IMAP

- TLS requirements, UIDVALIDITY, per-folder state, expunge/delete, reconnect, and server capability handling.

Effort: **7 to 11 days**.

#### JMAP, if Phase 1 retains it

- Capability discovery, account/session state, changes, deletes, and endpoint controls.

Effort: **5 to 8 days**.

Shared acceptance:

- Connector conformance suite green.
- Live sandbox tests cover initial sync, incremental sync, delete/move, throttling, expired auth, oversized content, malformed content, and restart after failure.
- User selects all accounts and source scope; no mailbox or domain is hardcoded.
- Inbound messages remain lower-authority and never auto-inject by default.

Dependencies: 1.9.
Risks: provider app registration and organization consent; OAuth review; provider rate limits; nonstandard IMAP behavior.
Effort: **23 to 35 days total with parallel work**, plus JMAP if retained.

### 1.12 Cloud init wizard and doctor

Deliverables:

- Probe-first interactive wizard with non-secret journal.
- Redacted plan, confirmation, apply, verify, resume, repair, rollback, update, and uninstall.
- Idempotent resource ownership tags and collision handling.
- Structural merges for supported MCP and Claude Code configuration.
- Masked provisioning input, permission preflight, and token disposal.
- Space creation, connector launch, MCP registration, hooks, and smoke tests.
- `doctor` diagnostics and redacted support bundle.

Acceptance:

- Fresh install, interrupted install, rerun, repair, rollback, existing-resource collision, OAuth cancellation, unavailable credential store, and partial client configuration all behave predictably.
- Hooks and MCP entries are registered only after backend, secret-canary, and isolation smoke tests pass.
- Uninstall removes only owned entries and resources selected by the user.
- No seeded token appears in config, journal, process list fixture, logs, shell-history fixture, diagnostic output, or backup.

Dependencies: stable 1.5 through 1.11.
Risks: config format drift; platform credential-store behavior; Cloudflare API changes; destructive resource adoption.
Effort: **12 to 18 days**.

### 1.13 Stranger cloud beta gate

Deliverables:

- Clean-profile install script and test checklist.
- A second independent Cloudflare-account install, followed by broader samples
  before general availability.
- Recorded p50 and p90 setup times, separated into cloud provisioning, provider prerequisites, and connector authorization.
- Full secret, isolation, backup, restore, disconnect, uninstall, and repair evidence.
- Cloud preview documentation and known limitations.

Acceptance:

- README-only install succeeds with no private help.
- Within ten minutes of `npx` start: cloud resources are healthy, one space exists, an MCP write and retrieval succeed, and Claude Code hooks are active through the built-in session/manual source. Third-party OAuth setup is timed and reported separately.
- Space isolation, secret canaries, reconciler stress, and backup round-trip are green.
- No critical or high-severity defect remains open.

Dependencies: all Phase 1 milestones.
Risks: hidden prerequisite knowledge; provider consent delays; unsupported machine configuration.
Effort: **7 to 10 days**.

### Phase 1 summary

Estimated effort: **125 to 190 engineer-days**, depending on JMAP, operating-system breadth, OAuth prerequisites, and the amount of donor logic that survives clean-room tests.

Phase 1 exit criteria:

- Cloud adapter suites and black-box isolation pass.
- Required connectors pass conformance and live sandbox tests.
- Backup and restore are memory-bounded.
- Rapid reconciler calls are idempotent.
- README-only outsider install succeeds.
- All zero-trace and secret scans pass.

Implementation completion is not the same as beta acceptance. The combined
local gate and all three packaged cloud-profile canaries have passed on one
macOS host and one Cloudflare account. External beta acceptance remains open
until the documented independent-account, Linux, connector, hosted-CI, and
stranger-install gaps are completed or explicitly accepted.

Checkpoint: stop, report evidence against every criterion, and request Phase 2 approval.

## 7. Phase 2: local mode

Phase 2 target: fully offline memory on a supported laptop with behavior equivalent to cloud mode and no core changes.

Current checkpoint: the local adapters, composition, CLI lifecycle, model
profiles, folder workflow, bounded snapshot/recovery path, and offline/parity
harnesses are implemented. Exact phase-close results and the distinction
between source completion and external platform/outsider beta acceptance live
in [`docs/PHASE2-ACCEPTANCE.md`](PHASE2-ACCEPTANCE.md).

### 2.1 Local persistence and runtime adapters

Deliverables:

- SQLite/libsql ledger and FTS5 lexical adapters.
- In-process per-space `SingleWriter` queue.
- Filesystem streaming object store.
- Platform credential stores for supported systems.
- Local scheduler and work-queue adapter.
- Direct stdio auth mode; bearer auth for any optional listener.

Acceptance:

- Shared ledger, lexical, object, secret, scheduling, and writer suites pass unchanged.
- `auth=none` cannot bind a network listener.
- State and config permissions are restricted to the current OS user.
- Process crash and database recovery do not fork the chain or lose acknowledged work.

Dependencies: Phase 1 contracts and portable core.
Risks: native library packaging; filesystem atomicity across platforms; credential-store availability.
Effort: **11 to 16 days**.

### 2.2 Local vector and model plane

Deliverables:

- Benchmark sqlite-vec and LanceDB against installation size, architecture support, filtering, deletion visibility, cosine semantics, performance, and maintenance.
- Selected local vector adapter and migration strategy.
- Ollama embedder and fact extractor.
- Codex CLI fact extraction can be paired with a local embedder without claiming that Codex provides embeddings.
- Optional OpenAI-compatible provider adapter.
- Model identity, dimensions, metric, generation, and rebuild metadata.

Acceptance:

- Search response structure and filter semantics match cloud mode.
- Model changes create a new generation and never mix incompatible vectors.
- Fully offline embedding and extraction work after model installation.
- Package installation succeeds on the approved OS and architecture matrix.

Dependencies: 2.1.
Risks: native binary availability; local model size and quality; score comparability across models.
Effort: **9 to 14 days**.

### 2.3 Local folder connector

Deliverables:

- Root-fenced filesystem connector with filename denial before open.
- Incremental scan, content hash, symlink and traversal defense, rename detection, delete circuit breaker, and crash-safe checkpoint.
- Text extraction allowlist and size limits.
- Explicit source preview and consent before first scan.

Acceptance:

- Connector cannot escape configured roots.
- Unmounted or empty roots cannot trigger mass delete.
- A scan proposing a large unexpected rewrite pauses for confirmation.
- Denied files are never opened.
- Rename reuses derived state where safe without stale path filters.

Dependencies: 2.1 and the Phase 1 connector SDK.
Risks: platform filesystem differences; cloud-placeholder files; extractor vulnerabilities.
Effort: **6 to 9 days**.

### 2.4 Local init, hooks, and doctor

Deliverables:

- Local path in `npx memory-cortex init`.
- Data-directory and space setup.
- Ollama detection and explicit model setup.
- Direct stdio MCP registration.
- Claude Code hooks and local scheduler install where supported.
- Upgrade, backup, restore, doctor, and uninstall.

Acceptance:

- Fresh README-only install succeeds on each supported platform.
- Rerun, repair, update, and uninstall preserve unrelated client configuration.
  Phase 2 recovery uses verified backup/restore into a new root; it does not
  expose an in-place local rollback command.
- Final acceptance disables network and proves writes, folder ingest, session mining, search, MCP, hooks, backup, and restore.

Dependencies: 2.1 through 2.3.
Risks: service-manager differences; local model pull time; client configuration formats.
Effort: **8 to 12 days**.

### 2.5 Cloud/local parity matrix

Deliverables:

- One behavior suite executed against both composition roots.
- Contract report for ledger, spaces, search, connectors, MCP, hooks, backup, restore, and failure semantics.
- Performance characterization and documented adapter differences.
- Import-boundary check proving no core file changed to add local mode except approved generic bug fixes.

Acceptance:

- All required behavior passes unchanged in both modes.
- Exact score differences caused by different models are labeled and documented.
- No cloud dependency is contacted during offline tests.
- Large backup, reconciler concurrency, secret canary, and isolation tests pass locally.

Dependencies: 2.1 through 2.4.
Risks: hidden cloud assumptions in core; unsupported vector filters; local timing races.
Effort: **10 to 15 days**.

### 2.6 Local outsider beta

Deliverables:

- Independent clean-machine installs.
- Offline demonstration and troubleshooting evidence.
- Local privacy, storage, performance, and model-footprint documentation.

Acceptance:

- README-only installation and first useful retrieval succeed without private help.
- No critical or high-severity local defect remains open.

Dependencies: all Phase 2 milestones.
Risks: outsider hardware and model-download variance; documentation that assumes prior local-AI knowledge.
Effort: **4 to 6 days**.

### Phase 2 summary

Estimated effort: **48 to 72 engineer-days**.

Phase 2 exit criteria:

- Local mode works with network disabled.
- Cloud/local parity suite passes unchanged.
- Local installer passes approved platforms.
- Secret, isolation, reconciliation, and large-backup gates pass.
- Personal-identifier, gitleaks, and trufflehog phase-close scans pass.

As with Phase 1, implementation completion is not an excuse to blur external
evidence. A configured Linux or macOS hosted job is not a completed run, and a
deterministic loopback provider is not by itself a live default-model Ollama
qualification. Those rows remain explicit in the Phase 2 acceptance record.

Checkpoint: stop, report evidence, and request Phase 3 approval.

## 8. Phase 3: ecosystem and polish

### 3.1 Stable connector SDK

Status (2026-07-19): **source candidate complete**. The standalone SDK,
template, mock host, conformance runner, compatibility policy, public export
snapshot, and trusted-code disclosure are implemented and exercised from
packed tarballs without a Memory Cortex installation. Registry publication is
deliberately deferred to Phase 4; see the
[Phase 3.1 acceptance record](PHASE3.1-ACCEPTANCE.md).

Deliverables:

- Publishable SDK source package with semantic versioning and compatibility
  policy; Phase 4 owns registry publication and provenance.
- Connector template, mock host, conformance runner, auth helpers, checkpoint examples, delete examples, and troubleshooting.
- Trusted-code disclosure and optional future subprocess-boundary design.

Acceptance:

- An implementation uses only public exports.
- Compatibility errors are clear and versioned.
- Connector tests run without a real Memory Cortex installation.

Dependencies: Phase 1 connector runtime and Phase 2 parity.
Risks: premature API stabilization; compatibility policy that freezes an unsafe or incomplete contract.
Effort: **5 to 8 days**.

### 3.2 Additional connectors

Deliverables:

- Slack connector.
- Notion connector.
- Calendar connector.
- JMAP connector if deferred.
- Local-folder connector authoring example.

Acceptance:

- Each connector passes the public SDK suite and live sandbox tests.
- No connector imports internal packages or storage adapters.
- Deletes, permissions loss, throttling, and reauthorization are covered.

Dependencies: 3.1.
Risks: provider approval and scopes; source-specific delete semantics; rate limits.
Effort: **20 to 31 days**, parallelizable.

### 3.3 MCP client coverage

Deliverables:

- Claude Desktop, Cursor, and generic MCP registration guides where supported.
- Client-specific smoke tests.
- Clear capability table distinguishing MCP tools from Claude Code hooks.

Acceptance:

- Every documented client passes an automated or reproducible protocol smoke test.
- Unsupported hook behavior is stated, not implied.

Dependencies: stable Phase 1 MCP schemas.
Risks: client configuration and transport behavior changing independently of the project.
Effort: **4 to 6 days**.

### 3.4 Optional web dashboard

Deliverables if approved:

- Read-only space, source, health, backup, and search playground views.
- Public API client with no direct database binding.
- Auth, CSRF, content-security-policy, and audit design.
- Mutation features only after a separate review.

Acceptance:

- Dashboard receives the same space-scoped authorization as MCP.
- No content or credential is exposed in browser telemetry.
- Dashboard failure cannot affect ingest or MCP memory.

Dependencies: stable public APIs.
Risks: web attack surface; accidental multi-user scope; schedule distraction.
Effort: **12 to 20 days**, excluded from the base estimate and not a v1 gate.

### 3.5 Third-party connector proof

Deliverables:

- One uninvolved developer implements and packages a new connector from public docs.
- Recorded questions, failures, and documentation fixes.

Acceptance:

- The connector passes conformance without private explanation or internal imports.
- Any required insider guidance is treated as a documentation defect and fixed.

Dependencies: 3.1.
Risks: reviewer availability; an external author choosing a connector too similar to existing examples.
Effort: **5 to 8 days**.

### 3.6 Upgrade and performance polish

Deliverables:

- Expand-migrate-contract database policy.
- Adapter and protocol version negotiation.
- Upgrade, rollback, backup compatibility, and model-generation rehearsals.
- Load tests, capacity guidance, and cost calculator.

Acceptance:

- Preview-to-preview upgrade retains facts, provenance, spaces, chain integrity, connector checkpoints, and backups.
- Mixed client versions fail or warn according to the documented policy.
- Capacity limits and degraded modes are visible.

Dependencies: all prior phases.
Risks: migration damage; incompatible backup format; performance tuning that changes result semantics.
Effort: **6 to 10 days**.

### Phase 3 summary

Estimated effort: **40 to 63 engineer-days without the dashboard**, or **52 to 83 days with it**.

Phase 3 exit criteria:

- Public connector SDK is sufficient for a third party.
- Required ecosystem connectors pass conformance.
- Client coverage and limitations are accurate.
- Upgrade rehearsal passes.
- Personal-identifier, gitleaks, and trufflehog phase-close scans pass.

Checkpoint: stop, report evidence, and request Phase 4 approval.

## 9. Phase 4: public launch

### 4.1 Security and supply-chain review

Deliverables:

- Closed threat-model findings.
- gitleaks and trufflehog across full history.
- Personal-identifier and real-fixture scan across history, packages, examples, and build artifacts.
- Dependency and license audit, SBOM, npm provenance, and least-privilege token templates.
- Responsible disclosure process and supported-version policy.
- Independent adversarial review of spaces, auth, connector endpoints, installer, MCP, backup, and local services.

Acceptance:

- No critical or high-severity finding is open.
- Zero-trace and secret scans are clean.
- Published artifacts match reviewed source.

Dependencies: Phases 1 through 3 complete.
Risks: late architectural findings; transitive dependency or license issues with no drop-in replacement.
Effort: **6 to 10 days**.

### 4.2 Release-candidate matrix

Deliverables:

- Fresh cloud and local installs on every supported OS and architecture.
- Upgrades from supported previews.
- Connector revocation, provider outage, network outage, corrupted backup, partial install, and rollback drills.
- Reconciler rapid-call stress, secret canary, cross-space isolation, and large restore evidence.

Acceptance:

- All hard launch gates pass twice from clean environments.
- Release-candidate defects are triaged with explicit go or no-go status.

Dependencies: 4.1 and stable release candidate.
Risks: nondeterministic provider sandboxes; platform-specific defects discovered after package freeze.
Effort: **7 to 12 days**.

### 4.3 Packaging and versioned release

Deliverables:

- Verified npm package names and ownership.
- Versioned packages, lockfile, reproducible build, signed tag, changelog, migration notes, and examples.
- GitHub release with checksums, SBOM, and provenance.
- Public repository history containing only intentional clean-room commits.

Acceptance:

- `npx memory-cortex init` installs the release candidate from the public registry.
- Package contents contain only declared files.
- Version and schema compatibility checks work.

Dependencies: 4.1 and 4.2.
Risks: package-name conflict; registry account or provenance configuration failure; accidental extra files in packages.
Effort: **4 to 6 days**.

### 4.4 Launch documentation

Deliverables:

- Cloud and local quickstarts.
- Exact OAuth and Cloudflare prerequisites.
- Architecture, security model, privacy lifecycle, connector guide, and support boundaries.
- Example configurations with synthetic values.
- Troubleshooting and `doctor` guide.
- Sixty-second demo script and reproducible demo data.
- Performance, storage, model, and cost disclosures.

Acceptance:

- Independent readers complete both quickstarts without private help.
- Every claim maps to a test or clearly labeled limitation.
- No hidden prerequisite remains.

Dependencies: release candidate stable.
Risks: documentation drifting from the final installer; demo path hiding real prerequisites.
Effort: **4 to 7 days**.

### 4.5 Go or no-go and publication

Deliverables:

- Final release checklist and evidence links.
- Final clean-history scan.
- Final restore drill and independent install.
- v1.0 npm publication, public repository, and tagged release.

Acceptance:

- Every launch gate below is green.
- Maintainer explicitly approves publication.

Dependencies: all milestones.
Risks: last-minute scan or restore failure; publication made irreversible before evidence is reviewed.
Effort: **2 to 3 days**.

### Phase 4 summary

Estimated effort: **23 to 38 engineer-days**.

Checkpoint: v1.0 is public only after explicit go approval.

## 10. Phase 5: native macOS companion

Phase 5 is a post-source-candidate product surface. It does not waive the
Phase 4 publication gates or turn a local ad-hoc-signed app into a public
binary.
Its purpose is to make the existing local memory plane observable and
governable from a first-class macOS application.

### 5.1 Private application bridge

Deliverables:

- A versioned, bounded NDJSON protocol over supervised stdio.
- Opaque process-local space sessions established after version negotiation.
- Bounded app DTOs for system summary, recent ledger activity, current-memory
  browse, search, detail/history, pending review, and hygiene proposals.
- Append-only promote, correct, and retract operations through the existing
  core writer.
- Preview-confirm-commit for supported single-fact hygiene actions, a fixed
  unsupported result for atomic merge commit, and no hard-purge method.

Acceptance:

- The helper opens no listener and Swift imports no storage adapter.
- Every scoped call requires a server-minted session.
- Frames, queues, result sizes, timeouts, and shutdown are bounded.
- Golden cross-language fixtures prove exact request and response shapes.
- Malformed, oversized, stale, foreign-session, and wrong-version traffic
  fails closed without exposing raw diagnostics.

Dependencies: stable Phase 2 local composition and append-only core.
Risks: a second application core; protocol drift; output disclosure; UI writes
bypassing optimistic preconditions.

### 5.2 Native menu-bar and desktop application

Deliverables:

- A SwiftUI `MenuBarExtra`, regular main window, and Settings scene.
- Today, Memories, Review, Clean Up, Sources, System, and Privacy destinations.
- Native search, selection, correction, retraction, promotion, hygiene preview,
  space switching, privacy lock, keyboard commands, and resilient empty/error
  states.
- Native launch-at-login registration with the displayed state read back from
  macOS.

Acceptance:

- Closing the main window leaves the menu-bar app available.
- Quitting terminates the supervised helper but does not stop registered MCP
  clients or the independent maintenance scheduler.
- The UI distinguishes live observation, recent durable activity, and
  unavailable telemetry; it never invents processing percentages or sessions.
- Privacy lock removes memory content from the visible and accessibility trees
  and clears space-scoped state on lock/switch.
- Keyboard, VoiceOver labels, high-contrast status text, large text, and Reduced
  Motion are covered by tests or manual evidence.

Dependencies: 5.1 wire freeze.
Risks: lifecycle races; stale cross-space state; aspirational mock data leaking
into production; UI claims exceeding runtime evidence.

### 5.3 Local application packaging

Deliverables:

- A source build script that stages `Memory Cortex.app` with the current CLI,
  its required local native component, notices, and a pinned verified Node 22
  runtime.
- A generated application icon, Info.plist, local code-signing verification,
  and a repeatable run/verify command.
- Explicit documentation for local use, installation selection, signing,
  notarization, and unsupported architectures.

Acceptance:

- The app launches from Finder without PATH lookup or parent-environment
  forwarding.
- The nested engine and outer bundle pass local code-sign verification.
- A two-space exact-only installation completes real browse, detail, correct,
  retract, promotion rejection, hygiene preview, restart, and isolation tests.
- Signed Developer ID distribution and notarization remain labeled unproven
  until performed with a real identity and Apple service.

Dependencies: 5.1 and 5.2.
Risks: native runtime architecture; nested-code signing; oversized bundle;
confusing a local ad-hoc signature with public distribution readiness.

### 5.4 Visual and adversarial acceptance

Deliverables:

- Same-size comparison captures for Today, the menu bar, Memory Inspector, and
  Clean Up against the approved reference concepts.
- An app-package design-QA record with no open P0, P1, or P2 finding.
- An independent trust-boundary and packaging review.
- The completed [Phase 5 acceptance record](PHASE5-ACCEPTANCE.md).

Acceptance:

- The real app, not a web facsimile, is captured against a real local ledger.
- Visual hierarchy, density, functional states, and native behavior match the
  design specification without substituting fictional telemetry.
- Swift, bridge, core, full repository, zero-trace, secret, dependency, and
  license gates pass.

Dependencies: 5.1 through 5.3.
Risks: attractive mock-only surfaces; inaccessible density; visual acceptance
masking protocol or provenance failures.

### Phase 5 summary

Current checkpoint: **accepted for local Apple-silicon source use.** The final
Node 22 full-tree gate, 25-test Swift suite and release build, 28-test bridge
suite, package reproducibility smoke, 512 MiB bounded-memory corpus, private
privacy/supply-chain gates, arm64 build/verify/install workflow, real-app
lifecycle checks, and same-size visual comparisons are recorded in
[the Phase 5 record](PHASE5-ACCEPTANCE.md). The installed app remains locally
ad-hoc signed: Developer ID signing and notarization are not proven. Phase 4.5
public publication remains an explicit **NO-GO**.

## 11. Phase 6: autonomous operator experience

Phase 6 turns the technically complete companion into an autonomous,
plain-language control plane. The product handles deterministic, reversible
routine work by default. It asks the user only when a decision changes trust,
permissions, provider transmission, active truth, restore scope, or destructive
impact. The complete interaction contract is in
[the autonomous operator experience](AUTONOMOUS-UX.md), with the granular
screen inventory, priorities, and outsider-study gate in the
[usability simplification backlog](USABILITY-SIMPLIFICATION.md).

### 6.1 Plain-language controls and progressive disclosure

Deliverables:

- A simple default interface with one opt-in **Show technical details** toggle.
- Source-oriented labels instead of authority and protocol terminology.
- Decision cards with recommendation, reason, effect, reversibility, and the
  safest default.
- Schema-aware editors that choose toggles, menus, pickers, steppers, token
  lists, or bounded forms from an explicit field schema. Free-form text remains
  only for genuinely free-form values; raw JSON is never the fallback editor.
- A screen-by-screen raw-surface audit that replaces every ordinary typed path,
  enum, schedule expression, identifier, digest, or structured payload with a
  bounded native control or a read-only explanation.
- Cleanup previews that show the proposed result as well as current values.
- One guarded confirmation instead of checkbox-plus-dialog reading tests.

Acceptance:

- The default interface exposes no raw ID, revision, hash, protocol, launchd,
  transport, or provider code.
- A structured value without a trusted schema remains read-only and explains
  why; the app never asks the user to repair it as raw JSON.
- Every visible input has an explicit schema, consequence statement, validation
  rule, and fail-closed state.
- Review and cleanup remain fail-closed and retain optimistic preconditions.
- Technical details remain available read-only for support and expert use.

### 6.2 Autonomous installation and recovery

Deliverables:

- Bounded lifecycle bridge capabilities for discover, plan, init, verify,
  doctor, repair, and progress.
- Recommended profile selection based on observed local prerequisites.
- Automatic bounded repair, reconnect, and scheduler convergence.
- A first-run flow that asks only for a memory-space name and genuine privacy,
  provider, credential, or permission choices.

Acceptance:

- A supported Mac reaches a healthy recommended installation without Terminal.
- A deterministic reversible repair never becomes a user checklist.
- Failures state what happened, what Cortex tried, whether data changed, and
  the one remaining decision.
- Lifecycle control uses a separate narrow capability and never exposes
  credentials to Swift.

### 6.3 Native source controls

Deliverables:

- Source list, connect, authorization handoff, schedule menu, pause, resume,
  sync, and disconnect controls.
- Native folder selection and readable scope summaries.
- Internal handling of approval digests and stale approvals.
- Guided delete/rewrite circuit-breaker decisions with a paused safe default.

Acceptance:

- Normal source operation requires no JSON editing, opaque digest copy/paste,
  or repeated CLI commands.
- Permission expansion and destructive deltas always ask first.
- The source remains paused when the user is unsure or the preview becomes
  stale.

### 6.4 Durable decision policies and quiet operation

Deliverables:

- Revision-bound dismiss and snooze for unchanged review and cleanup items.
- Background hygiene counts and structured action reasons in system summaries.
- Grouped, content-free notifications only for new decisions or deteriorating
  observed health.
- Narrow user policies for repeatable low-risk choices without confidence-only
  trust promotion.

Acceptance:

- Unchanged dismissed decisions do not repeatedly return.
- A quiet healthy system does not ask the user to poll dashboards.
- Untrusted content is never promoted automatically from model confidence.
- Every automatic action remains bounded, idempotent, observable, and
  reversible or safely repeatable.

### 6.5 Usability and accessibility acceptance

Deliverables:

- Uninvolved-user first-run, review, cleanup, source-breaker, and recovery
  studies.
- Human screen-reader review and keyboard-only task completion.
- Instrumented completion, recovery, and interruption counts.
- Same-size visual comparisons for every changed primary flow.

Acceptance:

- Every consequential screen has one primary action and one safe alternative.
- Every interruption explains recommendation, reason, effect, reversibility,
  and safest default in plain language.
- The full Swift, bridge, lifecycle, isolation, privacy, security, and visual
  gates pass.

### Phase 6 summary

Current checkpoint: **in progress.** Phase 6.1 has begun in the native source
with plain labels, hidden-by-default technical details, improved empty review
state, decision guidance, proposed cleanup outcomes, and simplified guarded
actions. Autonomous lifecycle, native source management, durable decision
policies, and uninvolved-user acceptance remain required; they are not implied
by the Phase 5 local-source acceptance.

## 12. Hard seams and mandatory proof

### Durable Object to local writer

Risk: a transaction callback cannot cross RPC, and serializing only SQL leaves read-compute-write races open.

Proof:

- immutable typed commands;
- same core handler inside Durable Object and local queue;
- per-space serialization;
- optimistic preconditions;
- chain-fork stress tests.

### Vectorize to local vector engine

Risk: providers differ in metrics, dimensions, filtering, deletion visibility, and consistency.

Proof:

- adapter contract defines conversions and generation metadata;
- same result schema and filter behavior;
- model changes rebuild by generation;
- differences are labeled, not normalized away.

### OAuth connector authorization

Risk: a Cloudflare token cannot create third-party provider applications or grant consent. A shared broker would contradict pure self-hosting.

Proof:

- approval of bring-your-own app or broker strategy;
- timer excludes documented provider prerequisites unless a broker exists;
- refresh-token and rotation tests;
- least-privilege scope introspection;
- reauthorization and disconnect flows.

### Streaming backup and restore

Risk: superficially streaming code may still collect all rows or call `arrayBuffer()` at the end.

Proof:

- ports accept chunks, not complete bodies;
- 512 MB round-trip with measured memory ceiling;
- slow-sink backpressure;
- mutation fence;
- corrupted and partial object rejection.

### Rapid reconciler calls

Risk: alternate dedupe keys and non-atomic state changes can duplicate embedding cost or regress acknowledged work.

Proof:

- one canonical work key;
- atomic generation lease;
- monotonic state transitions;
- twenty-way concurrent test and crash injection.

### Spaces

Risk: one unscoped query, object prefix, cache, or error path breaks the isolation promise.

Proof:

- ambient space context;
- composite storage constraints;
- no MCP space argument;
- identical-ID adversarial suite in both runtimes.

### Automatic prompt retrieval

Risk: latency, prompt leakage, or connector prompt injection can harm every interaction.

Proof:

- prompt scrub before remote query;
- fail-open hard timeout;
- trusted facts only by default;
- strict byte budget and citations;
- malicious-source propagation test.

## 13. Risk register

| Risk | Probability | Impact | Mitigation | Decision or gate |
|---|---:|---:|---|---|
| OAuth prerequisite makes ten-minute claim misleading | High | High | Split timer; BYO app docs; no broker assumption | Phase 0 decision, 1.13 measurement |
| Cross-space leak | Medium | Critical | Scoped handles, composite keys, black-box tests | Every phase |
| Scrubber false positives halt useful ingest | Medium | High | Published benchmark and quarantine metrics | 1.3 and every release |
| Scrubber misses unknown secret | Medium | Critical | Deterministic rules, heuristic benchmark, canaries, honest claim | Every release |
| Backup still materializes corpus | Medium | Critical | Streaming-only port and 512 MB test | 1.8 |
| Reconciler duplicates or suppresses work | High without redesign | High | Canonical generation key and atomic lease | 1.7 |
| Local vector native package fails on a platform | Medium | High | Phase 2 bake-off and restricted launch matrix | 2.2 |
| Provider API or rate-limit change | Medium | Medium | Connector conformance, backoff, health, versioned adapters | Continuous |
| Malicious connector package | Medium | High | Trusted-code disclosure; no storage ports; future subprocess option | 3.1 |
| Append-only chain conflicts with hard erasure | High | High | Approve explicit purge model before implementation | Phase 0 decision |
| Cloudflare prerequisite or plan change | Medium | High | Live prerequisite spike and doctor probes | 1.4 |
| Clean-room port leaks private fixtures | Medium | Critical | Allowlist, synthetic replacements, continuous history scan | 1.1 onward |
| Installer corrupts client configuration | Medium | High | Structural merge, lock, backup, ownership marker, uninstall tests | 1.12 and 2.4 |
| Local hook blocks agent session | Low | High | Hard timeout, cache-only fast path, fail open | 1.10 and 2.4 |
| Dashboard expands launch scope | Medium | Medium | Not a v1 gate; read-only first | Phase 0 decision |

## 14. Hard launch gates

v1.0 cannot ship unless all are true:

- Zero personal identifiers and zero prohibited secret literals in source, history, packages, fixtures, logs, and release artifacts. Generated secret stimuli exist only as ephemeral test input and have zero occurrences in outputs or persisted artifacts.
- Black-box cross-space isolation across every public operation and backend.
- Seeded canaries yield zero stored or indexed plaintext hits.
- Concurrent writer and reconciler stress produces no chain fork, lost work, duplicate generation effect, or status regression.
- Large export and restore remain memory-bounded end to end.
- Connector crash-at-every-boundary tests prove cursor correctness.
- Cloud and local behavior suites pass unchanged.
- Fully offline local test passes with network disabled.
- Fresh-machine README-only installs succeed on every supported platform.
- At least one external connector author succeeds without insider help.
- No critical or high security finding remains open.
- Restore, upgrade, rollback, credential revocation, and uninstall evidence is attached to the release.

## 15. Phase report template

Every checkpoint report must include:

1. Delivered milestones and commit IDs.
2. Acceptance criteria with pass, fail, or deferred status and evidence.
3. Test and scan summaries.
4. Security and privacy changes.
5. Performance and resource measurements.
6. Open defects and risk-register changes.
7. Decisions needed before the next phase.
8. Explicit request to proceed.

No later phase begins until approval is recorded.
