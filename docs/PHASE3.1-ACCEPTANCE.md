# Phase 3.1 stable connector SDK acceptance record

Record date: 2026-07-19  
Baseline: Phase 2 acceptance commit
`fb62dabf85a4dc1312285d7930483cbeea8f7169`  
Prior qualified implementation: Phase 2 implementation commit
`d6800db2e4d819af147b963176ff26d0d141b417`  
Qualified candidate: Phase 3.1 implementation commit
`7ddb3a1ee74b38294e1a8193488f36121d119411`  
Status: Phase 3.1 source complete; registry publication and the remaining Phase
3 gates are open

## Acceptance statement

Phase 3.1 promised a semantically versioned connector-authoring package whose
public surface is sufficient to build and test a connector without installing
Memory Cortex. The qualified candidate delivers that source package, a
standalone template and conformance kit, a documented compatibility policy,
and a private production host separated from the author-facing API.

The SDK package is versioned `1.0.0`, but that version identifies the connector
contract, not a public Memory Cortex v1 product release. Neither the SDK nor the
CLI was published to a registry. Phase 4 still owns package-name verification,
npm provenance, the public repository, tags, release artifacts, and the final
publication decision.

## Delivered implementation

| Area | Delivered |
| --- | --- |
| Public package | `@memory-cortex/connector-sdk` `1.0.0`, Apache-2.0, Node `>=22.13.0 <23`, one runtime dependency (`zod`), and explicit `.`, `./oauth2`, and `./testing` exports |
| Author contract | Versioned manifests, connector definitions, configuration parsing, source events/pages/checkpoints, fixed provider failures, scoped credentials, and compatibility errors |
| OAuth helpers | PKCE authorization and revisioned access/refresh credential management with opaque secret references, bounded provider responses, rotation cleanup, and fail-closed reauthorization semantics |
| Test kit | Standalone mock host, deterministic conformance runner, cancellation and source-failure scenarios, initial/incremental/delete coverage, and crash-after-apply checkpoint replay from a fresh connector instance |
| Template | A separately buildable, testable, and packable notes connector that imports public SDK entries only and runs without a Memory Cortex installation |
| Production boundary | Host-only deadlines, retry/backoff, resource budgets, diagnostics, durable ingest, and checkpoint orchestration moved to private `@memory-cortex/connector-host` |
| Built-in connectors | Filesystem, Gmail, Microsoft Graph, and IMAP migrated to the public contract; bounded paging, cancellation, source-specific delete safeguards, and fixed provider-error translation hardened |
| Runtime integration | Cloud/local connector composition uses the private host; CLI authorization, credential ownership, reauthorization, cleanup, and non-durable ledger refusal paths fail closed |
| Compatibility evidence | Runtime export snapshot plus declaration-file SHA-256 snapshot; manifest version `1` and SDK range `>=1.0.0 <2.0.0` |
| Documentation | SDK overview, authoring guide, compatibility policy, security/trusted-code disclosure, troubleshooting, public template, and connector trust-boundary ADR |

## Phase-close evidence

The final qualification was run on Node `22.23.1`. The implementation commit
was cloned with `--no-local` into a fresh temporary directory, checked out by
its full hash, and installed using `corepack pnpm install --offline
--frozen-lockfile` before the complete gate was repeated.

| Gate | Command or inspection | Recorded result |
| --- | --- | --- |
| Fresh source install | Offline frozen install from detached commit `7ddb3a1ee74b38294e1a8193488f36121d119411` | Passed; all 211 cached dependencies reused and zero downloaded |
| Full repository gate | `pnpm run ci` in the clean clone | Passed end to end: lint, boundaries, build, typecheck, tests, runtime checks, contracts, local acceptance, SDK/package acceptance, zero-trace, audits, and formatting |
| Unit/integration tests | `pnpm test` | 85 test files passed, 3 skipped; 980 tests passed, 5 skipped |
| Cloud regression | `pnpm test:workerd && pnpm test:cloud-runtime` | Passed: 21 adapter and 17 cloud-runtime workerd tests plus migration and deployment-bundle checks |
| Shared contracts | `pnpm test:contracts` | Passed; 21 of 21 tests |
| Standalone SDK package | `pnpm test:connector-sdk-package` | Passed: SDK tarball installed outside the workspace; public entries and type snapshots matched; template built, tested, packed, and installed; no internal imports; trace scan clean |
| Product package | `pnpm test:package` | Passed on Node 22.23.1: reproducible package, bundled JavaScript, platform optional native runtime, clean trace scan, and local exact lifecycle |
| Offline local regression | `pnpm test:local-offline` | Passed in loopback-only mode: MCP, hooks, session mining, folders, backup/restore, and no persisted secret canary |
| Bounded backup regression | `pnpm test:local-backup-memory` | Passed: 512 MiB logical corpus, 4,096 small objects, 4,097 snapshot files, RSS growth 29.78 MiB under the 64 MiB budget, and no whole-corpus buffering |
| Policy and supply chain | `pnpm zero-trace:test && pnpm zero-trace && pnpm audit:dependencies && pnpm audit:licenses` | Passed: seeded zero-trace failures detected; candidate clean; no known dependency vulnerabilities; 19 distributed component license expressions allowed and noticed |
| Secrets | `pnpm scan:secrets` in the clean clone | Passed: Gitleaks scanned all 29 reachable commits and the source filesystem with no leaks |
| Independent secret scanner | TruffleHog `3.95.9` filesystem scan of the clean clone, verified results only, with scan errors fatal | Passed: 1,030 chunks and 6,588,816 bytes scanned; zero verified secrets |
| Security review | Adversarial read-only review after cancellation, replay, auth, deletion, manifest, cursor, and MIME hardening | No remaining substantive Phase 3.1 P1/P2 blocker found; the final PKCE ordering change also received a narrow clean review |
| Repository state | `git diff --check`, clean-clone `git status --porcelain`, and exact `git rev-parse HEAD` | Passed; no whitespace error, no clean-clone drift, and exact candidate hash confirmed |

The five skipped tests are live-provider or environment-qualified paths. They
are not represented as Gmail, Microsoft Graph, IMAP, Linux, or outsider live
evidence.

## Public-boundary proof

[`scripts/acceptance/connector-sdk-package.mjs`](../scripts/acceptance/connector-sdk-package.mjs)
performs the author-facing proof from packed artifacts rather than workspace
imports:

1. builds and packs the SDK with the normal npm package format;
2. copies the example connector outside the repository and installs only the
   packed SDK plus declared public dependencies;
3. builds, tests, and packs that externalized connector;
4. installs the SDK and connector tarballs into a second empty consumer;
5. imports all three public SDK entry points and the connector at runtime;
6. compares runtime exports and declaration hashes with the committed API
   snapshots;
7. rejects private host artifacts, workspace protocols, and internal Memory
   Cortex imports; and
8. scans both package trees for private traces.

That evidence satisfies the Phase 3.1 requirement that an implementation use
only public exports and run its connector tests without a real Memory Cortex
installation. It does not substitute for the uninvolved-developer exercise in
Phase 3.5.

## Security and failure semantics

- Installed connectors are trusted in-process code. The SDK gives them no
  storage or writer ports, but it is not a malicious-code sandbox. The threat
  model and possible future subprocess boundary are documented explicitly.
- Manifest, settings, authentication state, stored cursors, and emitted pages
  are copied through iterative character/node/depth bounds before recursive
  contract parsing. Cycles, sparse containers, hostile getters, and broad or
  deep structures fail with fixed codes.
- The production host owns acceptance time, cancellation, timeouts, retry
  budgets, and final pre-submit checks. Provider timestamps remain source
  metadata and cannot become trusted audit time.
- One durable transition has one idempotency key. Exact replays converge;
  changed content for the same transition conflicts instead of mutating a
  second time; checkpoints move only after a durable result.
- OAuth state records every owned secret reference. Corrupt or incomplete
  ownership journals block cleanup, transient refresh failures do not launch
  PKCE, revoked grants do, and verifier cleanup is serialized after credential
  installation settles.
- Gmail, Microsoft Graph, and IMAP mass deletes require an exact, runtime-only
  page-bound approval above their configured threshold. Approval is never
  persisted or inferred from an earlier page.
- IMAP cancellation reaches connection, paging, body iteration, and bounded
  MIME cleanup. Gmail excludes attachment and nested-message bodies; Graph
  validates opaque continuation semantics before reuse.

## Known limitations and open gates

1. The SDK tarball is a reviewed source candidate, not a registry publication.
   Public npm release and provenance remain Phase 4 work.
2. The author model is trusted in-process JavaScript. Optional process
   isolation is a future design, not a Phase 3.1 claim.
3. Live Gmail, Microsoft Graph, and IMAP sandbox qualification was not rerun in
   this record; synthetic and contract tests passed while live harnesses stayed
   skipped.
4. A genuinely uninvolved developer has not yet authored a connector from the
   docs. That is the explicit Phase 3.5 proof.
5. Slack, Notion, Calendar, and conditional JMAP work remain Phase 3.2.
6. Claude Desktop, Cursor, and generic MCP client coverage remain Phase 3.3.
7. Upgrade, rollback, protocol negotiation, capacity, and performance polish
   remain Phase 3.6.
8. The optional Phase 3.4 dashboard remains outside the base v1 gate unless
   separately approved.
9. Phase 1 and Phase 2 external beta gaps remain unchanged. This record does
   not convert configured CI, one development host, or deterministic providers
   into outsider or cross-platform evidence.

## Checkpoint decision

Phase 3.1 is **source complete** at qualified candidate
`7ddb3a1ee74b38294e1a8193488f36121d119411`. Its three acceptance criteria are
met by the public package contract, fixed/versioned compatibility errors, and
the packed external connector proof.

Do not begin Phase 3.2 or any later milestone from this record without the
requested checkpoint approval. No package or repository has been published.
