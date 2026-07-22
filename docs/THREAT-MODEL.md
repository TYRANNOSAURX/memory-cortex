# Threat model

Status: Phase 1 cloud and Phase 2 local source-candidate model; Phase 5 native
companion accepted for local Apple-silicon source use. External platform,
outsider, publication, Developer ID, and notarization evidence remains
explicit in the phase acceptance records.

## Assets

- durable facts, source manifests, provenance and append-only audit history;
- lexical documents, embeddings and current search projections;
- connector, model-provider, and per-space client credentials;
- local configuration, folder approvals, checkpoints, schedules and retirement
  state;
- hook context, scrubbed pending session text, retries and dead letters;
- object content, backups, manifests and lost-install recovery metadata;
- native-app inspection state, opaque space sessions and pending governed
  mutation decisions; and
- temporary installation credentials used only while provisioning cloud mode.

## Trust boundaries

1. **Cloud client to public edge.** MCP payloads and headers are
   attacker-controlled. Authentication creates server-owned identity,
   capability and space before dispatch.
2. **Cloud edge to internal core.** The edge signs an integrity-bound, expiring
   request envelope. The core verifies HMAC, body hash and nonce replay before
   resolving the subject in D1.
3. **Local client to direct stdio.** Local mode opens no listener. The durable
   process receives newline-delimited MCP on stdin and is constructed for one
   immutable space and role. Possession of the ability to launch that process
   as the same OS user is the local authorization boundary.
4. **Native app to private local bridge.** The Swift app launches only its
   bundled Node executable and CLI, exchanges bounded versioned NDJSON over
   inherited pipes, and receives process-local opaque space sessions. The
   bridge exposes bounded/redacted inspection DTOs and delegates writes to the
   normal core application service. It opens no socket, returns no credential
   material, and exits on EOF or fatal framing error. Production uses fixed
   in-bundle paths and an explicit child-environment allowlist, not `PATH` or a
   wholesale copy of the parent environment.
5. **Core to space writer.** Every mutation is a versioned serializable command.
   A Durable Object in cloud or in-process queue locally owns one space's chain
   head.
6. **Core to provider adapters.** Adapters receive a required `SpaceContext`
   and cannot infer or choose another namespace. Ollama is loopback-fenced;
   Codex and remote OpenAI-compatible services are external data processors.
7. **Connector to host.** Connector output, remote responses, local filenames,
   document text, and embedded instructions are untrusted. Connectors receive
   no direct store or credential capability.
8. **Source to durable content or model.** A complete normalized source passes
   scrub/quarantine before content storage, chunking, embedding, extraction or
   hook spooling. Quarantine retains sanitized metadata only. Interactive
   semantic search text is a query, not connector output, and is sent to the
   selected embedder.
9. **Local filesystem connector to user paths.** Explicit preview and consent
   bind canonical roots and effective policy. No-follow descriptor reads,
   containment and file-identity checks protect the time-of-check/use boundary.
10. **Runtime to credential store.** Cloud ciphertext or OS Keychain/Secret
   Service holds secret bytes. Config, cursors, diagnostics and snapshots hold
   opaque references only. There is no local plaintext-file fallback.
11. **SessionEnd to background maintenance.** The hook is fail-open and
    persists only bounded, scrubbed normalized text. Opaque work IDs, leases,
    retries, dead letters and terminal clearing protect asynchronous mining.
12. **Backup and restore.** Destinations, manifests, files and recovery metadata
    are untrusted input. Cloud uses streamed per-space framing and a scratch
    target. Local uses a strict SQLite manifest, exact object catalog and new
    root; active local replacement requires explicit activation and all-space
    projection rebuild.
13. **Local lifecycle to client/scheduler/folder/snapshot state.** Config
    publication, durable runtime install, MCP/hook registration,
    launchd/systemd mutation, folder add/retirement and backup recovery-metadata
    capture are one ownership boundary serialized by a durable per-install
    lease.
14. **Installer to cloud provider APIs.** Provisioning credentials are masked,
    process-local operator input, never journaled, and discarded after use.

## Primary abuse cases and controls

| Abuse case | Required controls | Release evidence |
| --- | --- | --- |
| Select another space in a payload | Strict schemas, ambient context, composite keys and opaque namespaces | Randomized black-box isolation with equal identifiers in two spaces |
| Replay or race ledger writes | Idempotency key, optimistic head, one writer per space, append-only audit | Concurrent command and crash-boundary suites |
| Race install, uninstall, restore, folder state, backup or maintenance | Durable lifecycle lease shared by lifecycle mutation, folder add/retirement and backup recovery-metadata capture; config compare-and-swap; runtime ownership receipts; config reload inside lock | Concurrent lifecycle, snapshot-versus-folder-state, stale-maintenance and recovery tests |
| Persist a credential from source text | Full-source scrub and quarantine before any content or model path | Runtime-generated canary scans across stores, backup and restore |
| Exfiltrate a provider/connector key | Opaque references, callback-scoped byte buffers, zeroing, redacted errors, credential-free backup | Config/log/exception/snapshot tests |
| Hijack or hang a native credential helper | Absolute `/usr/bin` executables, no shell, detached process group, 60-second timeout and group kill | Credential process-path, timeout and descendant-kill tests |
| Expose local MCP without auth | Direct stdio only; local `none` auth has no network composition | Local package/offline architecture tests |
| Cross a native-app space or process boundary | Handshake before scope, opaque high-entropy process-local sessions, session required on every scoped method, runtime-bound services, old-generation event rejection | Cross-space, restart, wrong-session and stale-event bridge/app tests |
| Turn the native app into an alternate writer | Swift has no storage adapter; direct mutations require an immutable fact ID plus optimistic head revision; helper delegates to `LedgerApplicationService`; merge commit is unsupported and hard purge has no protocol method | Protocol fixtures, stale-write tests and real-ledger end-to-end mutation tests |
| Replay a stale user confirmation against newer UI state | Correction, retraction, promotion, and hygiene confirmation capture immutable fact/revision/proposal evidence; selection, space, or head drift rejects the operation | Swift event-during-sheet tests, stale-proposal tests, and real-ledger conflicts |
| Exhaust or confuse the native helper | Fixed executable path, minimal child environment, 1 MiB frame, 64-pending-request and bounded result/write limits, strict correlated response union, 15-second request timeout, generation fence and bounded TERM/pipe-close/400 ms/SIGKILL shutdown | Transport fuzz/size/empty-line/EOF tests, cross-language fixtures, and Swift process-supervisor tests |
| Display private helper diagnostics or secrets | Fixed local UI errors, bounded redacted DTOs, no raw stderr/payload logging, privacy lock replaces content and clears space-scoped state | DTO fixture tests, privacy-lock tests and zero-trace scans |
| Leak memory content through native notifications | Notifications are opt-in, establish a silent baseline, run only while connected and unlocked, and contain generic queue-growth or health-transition copy without fact values or provenance | Notification lifecycle and privacy-lock tests plus manual permission evidence |
| Redirect an Ollama call remotely | Loopback URL validation and manual redirects | Adapter URL/redirect tests |
| Use a hostile compatible endpoint | HTTPS required remotely, bounded request/response, no redirect, fixed errors, strict output schema | OpenAI-compatible negative transport/schema tests |
| Let model output forge trust | Host-authored model identity/provenance, exact evidence checks, lower authority and explicit promotion | Shared candidate-schema and ingest tests |
| Read outside an approved folder | Absolute non-root paths, canonical preview, symlink denial, `O_NOFOLLOW`, descriptor containment and race checks | Traversal, symlink, root replacement and source-race tests |
| Turn an unmount into mass deletion | Source identity and prior-population checks, delete/rewrite circuit breakers, content-bound one-shot approval | Source-loss, drift, replay and threshold tests |
| Resurrect or permanently trap a disconnected source | Durable retirement fence, install-global permanent connector-ID burn, canonical deletes before config removal, convergence scoped to current canonical heads | Crash-retry, cross-space reuse, historical-dead/current-dead, search-removal and restore-no-resurrection tests |
| Inject instructions through email/files | Connector authority, quoted/cited retrieval, explicit promotion | Trusted-context selection tests |
| Hide stale or partial search state | Separate exact/semantic sets, model/generation metadata, explicit partial status | Parity, outage and generation tests |
| Mix incompatible vectors | Identity/dimension/metric validation and atomic shadow-generation activation | Vector adapter conformance and rebuild tests |
| Duplicate or suppress derived work | Canonical work key, atomic lease, monotonic acknowledgement and generation fence | Reconciler concurrency/failure suites |
| Publish or restore a corrupt backup | Private staging, streaming hashes, strict manifest, SQLite integrity, exact object catalog, empty-target rule | Corruption, truncation, traversal, catalog-drift and 512 MiB gates |
| Activate malformed, replaced, partially modified or foreign retry state from backup | Canonical bounded recovery JSON, manifest SHA-256, strict config validation, no-write operator preview, exact verified-snapshot/config/target approval digest, fresh verification and digest recomputation on approval, private activation journal, content-bound target ownership marker, conflict refusal and lifecycle lock | Recovery metadata tamper, snapshot-replacement drift, interrupted credential re-entry, owned resume and foreign-target/config-conflict tests |
| Serve stale restored vectors | Never restore vector cache; persistent reconciliation marker fences all entrypoints | Interrupted/concurrent all-space restore tests |
| Forge cloud identity | Exact JWT algorithm, signature, issuer, audience, time, enrollment and capability checks | Negative JWT matrix and Access smoke test |
| SSRF through a cloud connector | HTTPS policy, DNS/IP validation, private/special-network denial and redirect revalidation | DNS-rebinding and redirect suites |
| Leak private source identity or secrets through source control | Synthetic fixtures; normal public contributor metadata; generic plus private external denylist scans over the tree, normalized source fragments, and every reachable revision | Zero-trace current/historical identifier, secret and reconstructed-fragment negative tests, Gitleaks and TruffleHog phase gates |

## Local privacy posture

Local state is owner-only, but Memory Cortex does not provide application-level
encryption of `cortex.sqlite`, `vectors.sqlite`, object files or snapshots.
Sanitized memory is still sensitive. Full-disk encryption, OS account security
and private backup storage are operator responsibilities.

The same-user local process, installed model executable, native sqlite-vec
binary, bundled native-app engine and connector packages are trusted code. A
hostile process already running as that user or a full machine compromise is
outside this boundary. The app's privacy lock is a presentation and volatile
app-state control. It is not database encryption, process isolation, or
erasure, and independent MCP processes and scheduled maintenance continue.

Folder disconnect removes current exact/vector projections, permanently burns
the connector ID throughout the installation, and preserves sanitized
immutable ledger evidence. Uninstall preserves config and data. The operator
must not confuse either lifecycle operation with hard erasure.

## Residual risks

### All modes

- A novel secret format can evade deterministic detection. The scrubber is a
  mandatory risk reduction, not a proof of universal secret recognition.
- Provider/model compromise can produce hostile output. Strict parsing,
  evidence checks and lower authority constrain but do not make it trusted.
- Hard erasure and continuous hash-chain verification conflict. Any future
  destructive space purge needs an explicit segment-transition design.

### Cloud

- Provider outages and eventual vector visibility can produce explicitly
  partial search results.
- OAuth app setup, organization consent and Cloudflare plan/API drift remain
  user/provider boundaries.
- A second Cloudflare account and Linux cloud lifecycle have not yet received
  the same live evidence as the recorded macOS account.

### Local

- Linux clean-machine, Secret Service and hosted native-package evidence remain
  open until recorded in the Phase 2 acceptance document.
- Default Ollama model footprint and latency vary by hardware and mutable
  registry tags.
- Brute-force sqlite-vec search must be re-evaluated at the documented scale or
  latency trigger.
- Local folder roots and endpoint URLs can appear in explicit preview,
  configuration and integrity-bound recovery metadata. They are not credential
  values, but they are privacy-sensitive.
- Local snapshot hashes detect corruption but are not an external signature or
  MAC. Lost-install activation assumes the operator trusts the snapshot's
  storage and provenance; an attacker who can replace and recompute the entire
  snapshot is outside its authenticity guarantee.
- The Phase 5 local app bundle is an Apple-silicon source candidate. Ad-hoc
  signing permits local seal verification but does not prove publisher
  identity or public trust. Developer ID signing, hardened-runtime validation,
  notarization, stapling, Gatekeeper assessment, clean-machine launch, and a
  public update channel remain separate release gates.
- Protocol 1 preserves append-only history and therefore cannot satisfy hard
  erasure. It exposes no hard-purge command; a future erasure protocol must
  coordinate the ledger, indexes, objects, connector credentials, caches, and
  recoverable backup keys.

Update this document whenever a network, credential, storage, model,
filesystem, restore, or client-configuration boundary changes.
