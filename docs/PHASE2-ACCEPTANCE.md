# Phase 2 local-mode acceptance record

> **Historical evidence:** This record preserves the policy and commands used
> at the Phase 2 checkpoint. The former neutral/unsigned commit rule has been
> superseded by [CONTRIBUTING.md](../CONTRIBUTING.md); public contributor
> identities and signed commits are now allowed.

Record date: 2026-07-19
Baseline: Phase 1 source-candidate commit
`848bcb372592b2cb541761dfb9b6d3d9fca4b692`
Qualified candidate: Phase 2 implementation commit
`d6800db2e4d819af147b963176ff26d0d141b417`
Status: Phase 2 source complete; external beta qualification remains open

## Acceptance statement

Phase 2 promised:

1. SQLite/FTS5, local vector, local object, local authentication and
   in-process writer adapters composed without changing portable core behavior;
2. a local install requiring no cloud account;
3. fully offline operation on a laptop with Ollama; and
4. the same MCP behavior as cloud mode.

The qualified Phase 2 candidate implements those paths. Automated local
evidence covers the whole offline data flow under a non-loopback network fence
and the shared MCP/adapter contracts. Platform and model-provider claims remain
limited to the live rows in this record; configured CI or a deterministic test
provider is not silently promoted into clean-machine Ollama evidence.

## Delivered implementation

| Area | Delivered |
| --- | --- |
| Persistence | Owner-only `cortex.sqlite` for ledger, FTS5, work, hook and connector state; streamed filesystem object store; WAL/FULL SQLite durability |
| Serialization | One in-process writer per space plus a durable per-install lifecycle lock spanning config/runtime/client/scheduler mutations, folder add/retirement and backup recovery-metadata capture |
| Semantic search | sqlite-vec exact cosine adapter with arbitrary metadata filters, immediate deletion, shadow generations and atomic activation |
| Inference | Fully local Ollama, local-storage/Ollama-embedding Codex hybrid, optional OpenAI-compatible endpoints, and model-free exact-only |
| Credentials | macOS Keychain and Linux Secret Service with callback-scoped bytes, absolute helper paths, bounded process-group termination, required vault/key-shape doctor verification, masked provider-key re-entry and no plaintext fallback |
| MCP | Direct stdio composition using the same MCP engine, catalog, schemas and tool host as cloud mode |
| Hooks | Local bounded prompt retrieval, scrubbed SessionEnd spool, leases, retries, dead letters and retention inside `cortex.sqlite` |
| Folders | Root-fenced preview/consent, protected reads, incremental pages, source-loss and destructive-change breakers, pause/resume/sync and install-global durable connector-ID retirement scoped to current canonical projection heads |
| Backup | Online SQLite capture, streamed cataloged objects, strict SQLite manifest, bounded recovery metadata, verify-on-create/open and non-destructive restore |
| Recovery | Inactive restore plus no-write lost-install preview/exact approval, all-space projection rebuild, client/scheduler repair and conflict refusal |
| Packaging | Bundled-JavaScript CLI plus npm-selected sqlite-vec native optional dependency; durable runtime copies the resolved matching asset; packed-artifact smoke path |

## Phase-close evidence

The commands below are the reproducible source of truth. A green workspace test
run alone does not prove an external provider or another operating system.

| Gate | Command or inspection | Recorded result |
| --- | --- | --- |
| Core boundary | `git diff --name-only 848bcb372592b2cb541761dfb9b6d3d9fca4b692 d6800db2e4d819af147b963176ff26d0d141b417 -- packages/core packages/contracts` | No changed files; Phase 2 extends adapters and composition without modifying portable core or shared contracts |
| Formatting and lint | `pnpm lint && pnpm lint:boundaries && pnpm format:check` | Passed with zero warnings and no formatting drift |
| Type/build/unit | `pnpm typecheck && pnpm build && pnpm test` | Passed; 82 test files passed, 3 skipped; 860 tests passed, 5 skipped |
| Shared contracts | `pnpm test:contracts` | Passed; 21 of 21 tests |
| Cloud regression | `pnpm test:workerd && pnpm test:cloud-runtime` | Passed; 21 adapter and 17 cloud-runtime workerd tests, plus migration and deployment checks |
| Packed artifact | `pnpm test:package` | Passed on Node 22.23.1: bundled JavaScript; platform-selected native runtime; reproducible pack; clean trace scan; local exact lifecycle passed |
| Offline local flow | `pnpm test:local-offline` after build | Passed in fully local, loopback-only mode: MCP, hooks, session mining, folders and backup/restore; 2 snapshot files, 18 provider requests and no secret canary |
| 512 MiB bounded local snapshot | `pnpm test:local-backup-memory` | Passed: 512 MiB logical corpus, 4,096 small objects, 4,097 snapshot files and 538,460,160 bytes; baseline RSS 50.7 MiB, peak 80.59 MiB and growth 29.89 MiB under the 64 MiB budget; create growth 19.97 MiB, restore growth 9.89 MiB; SQLite-streamed with whole-corpus buffering false |
| Policy and supply chain | `test "$(git config --local --get commit.gpgsign)" = false && test -s "$MEMORY_CORTEX_DENYLIST_FILE" && pnpm zero-trace:test && pnpm zero-trace && pnpm audit:dependencies && pnpm audit:licenses` | Passed: signing disabled; every reachable commit unsigned with neutral identity; only `main` referenced; zero-trace regression and private full-history denylist scans clean; no dependency vulnerabilities; 19 distributed components allowed/noticed |
| Full-history secrets | `pnpm scan:secrets` plus release-candidate TruffleHog scans | Passed: Gitleaks found no leaks in Git history or the working tree; TruffleHog returned zero results from Git history and the source filesystem with scan errors configured to fail closed |

All source-controlled phase-close gates passed for qualified candidate
`d6800db2e4d819af147b963176ff26d0d141b417`. These results establish source
completion only; they do not substitute for external machine or provider
qualification.

## Offline acceptance coverage

[`scripts/acceptance/local-offline-smoke.mjs`](../scripts/acceptance/local-offline-smoke.mjs)
installs a deterministic Ollama-protocol provider on loopback and replaces
global `fetch` with a fence that rejects every non-loopback destination. It
then proves, in one fresh private root:

1. semantic local composition with SQLite/FTS5/sqlite-vec;
2. direct stdio MCP remember and search;
3. Claude SessionEnd scrub and durable spool;
4. asynchronous model extraction and lower-authority commit;
5. an approved local-folder initial ingest;
6. quarantine of a secret-bearing source;
7. prompt-time injection of interactive/promoted trusted memory, while
   connector and session-miner facts remain searchable or pending but excluded
   from trusted context;
8. snapshot creation, verification and restore;
9. vector discard and full projection rebuild; and
10. post-restore search plus absence of the runtime-generated secret canary
    from the source data root, snapshot and restored root.

This is deterministic end-to-end offline evidence, but the fake provider does
not prove that a particular Ollama version can download or run the default
models on every supported machine. That separate live gate appears below.

## Parity evidence

- Local and cloud import the same `@memory-cortex/core` services,
  `@memory-cortex/mcp` engine/catalog/tool host, and
  `@memory-cortex/runtime-common` projection/extraction orchestration.
- Adapter conformance suites exercise ledger, lexical, vector, objects,
  credentials, work and checkpoint behavior against the same contract shapes.
- MCP protocol tests cover the same initialization versions, `tools/list`,
  every `tools/call` schema, provenance construction and fixed errors.
- Randomized local isolation probes write the same identifiers in multiple
  spaces and require own-space results plus foreign-space absence.
- [The parity matrix](PARITY-MATRIX.md) records intentional provider and
  lifecycle differences; it does not call different backup containers or
  model scores identical.

## Backup and recovery evidence

- The local manifest is SQLite, so file rows are inserted, verified and
  restored through iterators rather than a whole-corpus JSON array.
- File copy and hash windows are at most 64 KiB. Recovery metadata is canonical
  JSON capped at 128 KiB and covered by its own SHA-256 in the strict manifest.
- CLI snapshot creation holds the same durable install lease as folder add and
  retirement, binding recovery metadata and canonical data to one serialized
  connector state.
- Only objects named by the captured canonical catalog are eligible. Symlinks,
  traversal, unexpected files, non-private modes, catalog drift, checksum
  mismatch and SQLite integrity failure are rejected.
- Restore always targets a nonexistent directory. It verifies a captured
  vector database but never restores it, writes a reconciliation fence, and
  exposes neither MCP nor maintenance until all spaces rebuild.
- Lost-install activation recovers only integrity-checked non-secret install
  metadata after displaying the exact verified snapshot identity, target,
  spaces, clients, folders and providers. Approval binds all of that state and
  the second invocation re-verifies and recomputes the binding before any
  mutation. Provider credentials and Ollama model files remain deliberately
  out of band.
- Interrupted activation retains a private activation journal plus a
  content-bound target ownership marker. Repeating the same approved command
  resumes only that exact recovery. An `activating` retry requires fresh entry
  of every configured provider key; only replay after the journal is
  `complete` reuses valid stored credentials.

## Platform evidence

| Platform | Package/native test | Local lifecycle | Default Ollama models | Qualification |
| --- | --- | --- | --- | --- |
| macOS ARM64 | Local source and sqlite-vec tests executed on the development host | Fresh isolated test roots exercised by CLI and acceptance suites | Not run live; no Ollama models are installed on the development host | Current live development platform; not yet an outsider clean-machine install |
| Linux x64 | Ubuntu workflow configured with Node 22; sqlite-vec and Secret Service paths have automated tests | Workflow runs the workspace CI and packed smoke when hosted | Not run live in this record | Configured, not live-qualified |
| Windows | sqlite-vec publishes x64 support, but no approved credential/lifecycle matrix | Not accepted | Not accepted | Outside Phase 2 beta |

The GitHub macOS ARM64 job is also configured. Until the repository is pushed
and an immutable hosted run exists, that configuration is not a completed CI
result.

## Security and privacy evidence

- Full-source secret screening precedes connector/mined-session content
  persistence and provider calls; quarantine retains sanitized audit metadata
  only. Interactive memory mutations remain deliberate writes.
- The folder connector denies known credential filenames before open, never
  follows symlinks, verifies canonical containment and file identity around
  bounded reads, and stores relative metadata without canonical root paths.
- Local config/data paths are owner-only and reject symlink, ownership,
  hard-link and permission drift.
- Remote OpenAI-compatible endpoints require HTTPS plus OS-held credentials;
  loopback HTTP must be an explicit local endpoint.
- Runtime/provider errors are collapsed to fixed codes and never include model
  response bodies or key bytes.
- Keychain/Secret Service subprocesses use absolute system paths, no shell, and
  a 60-second timeout that kills the detached process group; tests cover a
  hanging helper with a descendant process.
- Doctor has a required `local-provider-auth` check and validates configured
  OpenAI-compatible vault references and key shape as `provider-auth-ready` or
  `provider-auth-unavailable`; it does not claim online provider acceptance.
  `verify local` fails when unavailable, raw vault-access failures use the fixed
  `credential-unavailable` error, and explicit masked re-entry replaces every
  configured provider key before the normal repair/smoke path.
- Snapshot recovery metadata is bounded and manifest-bound but may contain
  source paths and endpoint URLs; documentation treats the backup as sensitive.
- Lost-install approval binds the exact verified snapshot identity, recovered
  config, and destination. The approval invocation re-verifies and recomputes
  the binding; descriptor/config drift and valid snapshot replacement fail
  closed before target mutation.
- Local manifest hashes prove internal consistency, not origin authenticity;
  lost-install activation is documented for trusted snapshots only.
- Disconnect permanently retires the connector ID across the entire local
  installation and removes current projections while preserving sanitized
  append-only audit history. Obsolete dead work cannot trap retirement, but a
  dead current delete still blocks it.
- The repository-local Git configuration disables commit signing. Zero-trace
  rejects every signed commit reachable from any ref because a signing key can
  identify a contributor even when visible author and committer fields are
  neutral. The private external denylist is also enforced against the current
  tree and every reachable revision.

## Open external beta gates

These gaps do not make the implemented source path fictional, but they prevent
a broader support claim:

1. one README-only install by a person who did not build the product;
2. one immutable hosted Linux x64 CI/package result with the expected native
   sqlite-vec asset;
3. one clean macOS machine install from the exact packed tarball; and
4. one recorded live default-model Ollama run after both default models are
   installed.

Public npm publication, a supported-version table, Windows coverage, and a
public repository release are Phase 4 work, not Phase 2 acceptance.

## Checkpoint decision

Phase 2 is **source complete** at qualified candidate
`d6800db2e4d819af147b963176ff26d0d141b417`: every source-controlled phase-close
gate above passed. It is **not external beta accepted**: README-only outsider
installation, immutable hosted Linux x64, clean macOS packed-tarball
installation and live default-model Ollama evidence remain open.

Do not begin Phase 3 from this record without the requested checkpoint
approval.
