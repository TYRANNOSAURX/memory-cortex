# Local mode operator guide

Local mode runs the Memory Cortex ledger, search projections, objects, MCP
server, Claude Code hooks, folder connectors, maintenance queue, and backups on
one machine. The Ollama profile needs no network after Ollama and its models
have been installed.

This guide describes the source candidate. It is not a claim of a published or
supported npm release; see [the Phase 2 acceptance record](PHASE2-ACCEPTANCE.md)
for the exact qualification state.

## 1. Data flow by profile

| Profile | Content leaving the machine | Local provider prerequisite | Session mining |
| --- | --- | --- | --- |
| `exact-only` | None | None | Disabled |
| `ollama-local` | None; model calls are fenced to loopback | Ollama plus the configured models | Enabled |
| `codex-hybrid` | Scrubbed extraction input is processed by Codex | Ollama embedding model, Codex CLI login | Enabled |
| `openai-compatible` | Search queries plus scrubbed source chunks/extraction text reach the configured endpoints; nothing leaves when both are loopback | Compatible embedding and chat-completions models | Enabled |

Exact/lexical search remains available if a semantic provider is temporarily
unavailable. Memory Cortex does not silently fail over to a different provider
or model.

Canonical facts, stored source chunks, and lexical index bodies remain
complete. Only provider-bound embedding input is deterministically capped at
4,096 UTF-8 bytes on a Unicode scalar boundary. The same product-layer bound
applies to fact projection, source projection, and semantic queries; adapters
must not silently truncate provider input. Local maintenance can revive the
dead cohort created before this repair in bounded passes. It persists the
repair cutoff and a per-resource audit record, prioritizes those revived rows
within the same reconciliation pass, and never enrolls future dead rows.

## 2. Install from the source artifact

Use Node `22.13` through `22.x`:

```sh
corepack pnpm install --frozen-lockfile
mkdir -p dist-pack
corepack pnpm --filter memory-cortex pack --pack-destination ./dist-pack
export CLI_TARBALL="$PWD/dist-pack/memory-cortex-1.0.0.tgz"
```

The examples below use `memory-cortex` for readability. Substitute the full
`npx --yes --package ...` invocation until a public package exists.

### Exact-only

```sh
memory-cortex init local \
  --install-id personal \
  --profile exact-only \
  --space Personal \
  --client codex \
  --client claude-code \
  --yes
```

Omit `--client` to detect Codex and Claude Code. If neither is found, the CLI
prints generic MCP registrations. Repeat `--space` for additional isolated
spaces. The generated MCP process for each registration is bound to one opaque
space key such as `space-1`. The default data root is
`~/.memory-cortex/data/INSTALL_ID`; choose another new private directory with
`--data-dir /absolute/path`.

### Fully local Ollama

Install Ollama using its platform instructions, run the service, and download:

```sh
ollama pull embeddinggemma:latest
ollama pull qwen3.5:4b
```

EmbeddingGemma requires Ollama 0.11.10 or newer; use `ollama --version` before
debugging a failed model load.

The defaults are:

- endpoint `http://127.0.0.1:11434/`;
- embedding model `embeddinggemma:latest`, 768 configured dimensions; and
- extraction model `qwen3.5:4b`.

Install:

```sh
memory-cortex init local \
  --install-id personal \
  --profile ollama-local \
  --space Personal \
  --yes
```

Override the defaults only when the endpoint and model dimensions are known:

```sh
memory-cortex init local \
  --install-id personal \
  --profile ollama-local \
  --ollama-url http://127.0.0.1:11434/ \
  --embedding-model embeddinggemma:latest \
  --embedding-dimensions 768 \
  --extraction-model qwen3.5:4b \
  --space Personal \
  --yes
```

The Ollama adapter rejects non-loopback endpoints in this profile. It calls
`/api/embed` and `/api/generate`, bounds request and response sizes, disables
redirect following, and treats every model field as untrusted.

### Codex hybrid

Codex hybrid keeps storage and embeddings local but performs extraction through
the user's existing Codex CLI login:

```sh
ollama pull embeddinggemma:latest
codex login status

memory-cortex init local \
  --install-id personal \
  --profile codex-hybrid \
  --embedding-model embeddinggemma:latest \
  --embedding-dimensions 768 \
  --extraction-model gpt-5.4-mini \
  --reasoning-effort low \
  --space Personal \
  --yes
```

Codex is not used for embeddings. Each extraction runs ephemerally in a private
sandbox, sends bounded input over stdin, permits no workspace reads, and
creates no persistent Codex session. It reuses Codex CLI's existing login and
does not request an OpenAI API key. The scrubbed Memory Cortex SessionEnd spool
still follows the retention policy in Section 6. The remote Codex service is a
data processor, so this profile is not offline.

### OpenAI-compatible / bring your own

The canonical profile name is `openai-compatible`; `bring-your-own` is a CLI
alias. Embedding and extraction endpoints are configured independently:

```sh
memory-cortex init local \
  --install-id personal \
  --profile openai-compatible \
  --embedding-url https://models.example/v1/ \
  --embedding-model text-embedding-model \
  --embedding-dimensions 1536 \
  --extraction-url https://models.example/v1/ \
  --extraction-model instruction-model \
  --space Personal \
  --yes
```

Remote endpoints must use HTTPS. They automatically require two independent
masked API-key prompts, even if the same provider serves both models. Secret
bytes are stored in macOS Keychain or Linux Secret Service. Only deterministic,
opaque credential references enter the local configuration.

To rotate keys, or replace a syntactically valid key rejected by the provider,
rerun the existing install through a masked TTY:

```sh
memory-cortex init local \
  --install-id personal \
  --reenter-provider-auth \
  --yes
```

This flag is valid only for an existing `openai-compatible` installation. It
keeps the immutable provider configuration, freshly prompts for every
configured provider key, performs the normal repair and provider smoke
probes, and reports `providerCredentialsReentered: true` after a healthy
repair. It is not accepted for a new install or another profile. An ordinary
init rerun continues to provision only missing or malformed credentials.

Provider keys must be 8 through 8,191 bytes of printable, non-space ASCII. The
same validator runs at masked input, credential reuse, and request time;
invalid bytes fail closed instead of reaching an authorization header.

Loopback HTTP is allowed for a compatible local server. It is unauthenticated
by default; add `--embedding-auth` and/or `--extraction-auth` when that local
server requires a key. Credentials are supplied to the adapter through a
callback-scoped byte buffer and zeroed after the request.

## 3. Installation lifecycle

All lifecycle mutations are serialized with one durable, per-install SQLite
lease. Configuration publication, durable runtime replacement, MCP client
registration, and scheduler mutation participate in that same critical
section. Concurrent lifecycle commands therefore fail or wait safely instead
of interleaving partial installations. Folder add and retirement also use this
lease. `backup local` holds it while capturing the canonical database and
recovery descriptor, preventing the descriptor's connector configuration from
racing a folder add or permanent retirement.

```sh
memory-cortex verify local --install-id personal
memory-cortex doctor local --install-id personal
memory-cortex repair local --install-id personal
memory-cortex update local --install-id personal
memory-cortex uninstall local --install-id personal --yes
```

- `verify` requires all configured checks to be healthy. A missing or malformed
  configured OpenAI-compatible key makes verification fail.
- `doctor` returns the same fixed-code checks without changing the install. Its
  required `local-provider-auth` check reports `provider-auth-ready` or
  `provider-auth-unavailable` after retrieving and validating every configured
  compatible-provider credential reference. This proves vault availability and key
  shape only; it does not make a network call or prove that the provider still
  accepts a shape-valid key.
- `repair` re-publishes the owned runtime, probes every space, and repairs
  client and scheduler registration.
- `update` currently follows the same safe repair path using the executable
  from the invoked package artifact.
- `uninstall` removes only owned runtime files, client registrations, hooks,
  and scheduler state. It deliberately preserves the config and data root so
  the operation is reversible. The shared Claude instruction block remains
  until the last securely receipted, live Claude installation is removed. It
  is not a privacy purge.

The Phase 2 source candidate has no in-place local rollback command. Create and
verify a snapshot before changing artifacts; recovery restores to a new root
rather than overwriting the active installation.

Rerunning `init local` for the same install is accepted only when every
explicitly supplied option agrees with the existing immutable configuration.

## 4. Local folder workflow

The filesystem connector is the offline-native local source in Phase 2. The
Gmail, Microsoft Graph, and IMAP connector packages currently compose through
the cloud installer, not the local CLI.

### Preview and approve

```sh
memory-cortex folder local preview \
  --install-id personal \
  --space space-1 \
  --connector notes \
  --root /absolute/path/to/notes \
  --extension .md \
  --extension .txt
```

Preview resolves and validates the canonical roots and reports the effective
policy, exclusions, bounded inventory counts, samples, and a binding digest.
It does not grant permission to scan.

Add the connector by repeating the identical proposal and supplying that
digest:

```sh
memory-cortex folder local add \
  --install-id personal \
  --space space-1 \
  --connector notes \
  --root /absolute/path/to/notes \
  --extension .md \
  --extension .txt \
  --approve BINDING_DIGEST
```

The initial synchronization completes before `add` succeeds. The approval is
bound to:

- the immutable space and connector identity;
- canonical roots and source label;
- extension, path, and filename policy;
- file, aggregate, page, and preview limits;
- delete and rewrite circuit-breaker thresholds.

Those roots and policy values are immutable for an installed connector in the
Phase 2 CLI. To change one, disconnect the old connector and preview/add the
replacement under a new connector ID; the retired ID cannot be reused. The
schedule is separate and can be changed with `resume --interval-minutes`.
Inventory changes inside the approved policy need no new consent.

Useful proposal flags include:

| Flag | Default | Meaning |
| --- | ---: | --- |
| `--extension` | Conservative text allowlist | Repeatable accepted file type |
| `--deny-path` / `--deny-file` | Built-in denials plus supplied values | Repeatable extra exclusion |
| `--max-file-bytes` | 2,000,000 | Per-file read limit |
| `--max-files` | 50,000 | Files in one inventory |
| `--max-total-bytes` | 1,000,000,000 | Aggregate inventory bytes |
| `--max-events-per-page` | 100 | Crash-safe checkpoint page |
| `--max-preview-samples` | 20 | Paths shown in explicit preview |
| `--circuit-breaker-minimum-files` | 20 | Prior files required before fractional breakers apply |
| `--max-delete-fraction` | 0.25 | Destructive delete threshold |
| `--max-rewrite-fraction` | 0.50 | Same-path rewrite threshold |
| `--allow-empty` | off | Permit a deliberately empty initial root |
| `--interval-minutes` | 15 | Scheduled synchronization interval |
| `--disabled` | off | Add without enabling the schedule |

The filesystem root, duplicate/nested roots, symlinks, special files, and paths
outside the approved roots are rejected. Built-in exclusions cover VCS data,
dependency trees, Memory Cortex state, `.env*`, common package-manager
credentials, `.netrc`, and common SSH private-key filenames. Only the exported
text-extension allowlist is accepted.

### Operate a connector

```sh
memory-cortex folder local status --install-id personal
memory-cortex folder local status --install-id personal --connector notes
memory-cortex folder local sync --install-id personal --connector notes
memory-cortex folder local changes --install-id personal --connector notes --max-path-samples 20
memory-cortex folder local approve --install-id personal --connector notes --approve CHANGE_DIGEST
memory-cortex folder local pause --install-id personal --connector notes
memory-cortex folder local resume --install-id personal --connector notes
memory-cortex folder local resume --install-id personal --connector notes --interval-minutes 5
```

Checkpoint state advances only after each ledger page is durable. A crash can
replay an idempotent page but cannot skip acknowledged content.

A missing prior root, device replacement, unexpectedly empty populated root,
or excessive delete/rewrite proposal pauses before destructive events are
committed. `changes` returns the sanitized, content-bound proposal: counts,
fractions, reasons, digests, and only when explicitly requested, bounded
relative-path samples. Review it, then pass its `approvalDigest` to `approve`.
That command consumes the exact one-shot approval and retries synchronization.
It returns a replacement digest rather than mutating if the source changed
after preview. Replays are rejected, and the flow cannot raise the configured
safety threshold.

### Disconnect and retirement

```sh
memory-cortex folder local disconnect \
  --install-id personal \
  --connector notes \
  --yes
```

Disconnect first disables scheduling and fences synchronization/reapproval. It
then writes canonical source deletions through the append-only ledger, waits
for exact and vector projections to converge, records permanent retirement,
and removes the active connector config. A crash at any point resumes the same
retirement ID; it does not create a second deletion sequence.

Those deletions remove Memory Cortex's current source documents. Disconnect
never deletes or edits files in the approved source roots.

Success reports `status: "retired"`, zero current documents, a retired durable
fence, retained immutable history, and `connectorIdentityReusable: false`.
Convergence considers only canonical current connector/document heads:
obsolete dead projection work does not trap retirement, while a failed or dead
current delete still blocks completion and preserves the fence for retry.

The connector ID can never be reused anywhere in that local installation,
including in a different space. Current searchable content is removed, but
sanitized immutable ledger history remains. Snapshot restore respects the
retirement fence and cannot resurrect active content.

## 5. Storage and permissions

Default locations for install ID `personal` are:

```text
~/.memory-cortex/
  personal.local.json              Non-secret install configuration (0600)
  personal.restore-activation-<64-hex-approval-digest>.json
                                   Private resumable activation journal (0600)
  data/personal/                   Private data root (0700)
    cortex.sqlite                  Ledger, exact projections, work, hooks, connector state (0600)
    cortex.sqlite-wal / -shm       SQLite runtime files when present (0600)
    vectors.sqlite                 Derived semantic projection, semantic profiles only (0600)
    objects/                       Streamed immutable objects (private tree)
    .restore-activation-owner.json Activated-restore ownership marker, when applicable
    .projection-reconcile-required.json
                                   Restore fence, present until rebuild succeeds
  local-runtime/personal/          Owned durable CLI and sqlite-vec asset
```

The config contains model identifiers, endpoint URLs, display names, opaque
space IDs, folder roots and policy, schedules, client names, and credential
references. It never contains provider key bytes.

A restore-activation journal contains the canonical snapshot and target paths,
install ID, content-binding hashes and retry status. The target ownership marker
contains only the activation ID and snapshot/binding hashes. Neither contains
credential bytes, but both are private operational metadata.

Keychain or Secret Service is outside this tree and outside snapshots. There
is no plaintext credential-file fallback. The runtime refuses symlinked,
shared, incorrectly owned, or overly permissive state paths instead of trying
to continue.

Local SQLite and object content is **not application-level encrypted**. It is
sanitized but still private user context. Enable full-disk encryption, lock the
OS account, and do not put the live data root in a broadly synchronized folder.

## 6. Hooks and retention

Claude Code hooks are fail-open and bounded. Local state is stored in
`cortex.sqlite`; no separate plaintext transcript queue exists.

- Transcript reads are fenced to approved Claude project roots, use
  `O_NOFOLLOW`, verify the opened descriptor before and after reading, and
  scrub before SQLite persistence.
- SessionEnd accepts at most 2 MiB of normalized source text and at most 16
  pending transcripts per local store. It clears content immediately after
  completion or dead-lettering.
- Background maintenance processes at most 25 spool items per pass with a
  15-minute lease and five-attempt cap.
- Default retention is 7 days for context cache, 30 days for prompt
  idempotency and completed metadata, and 90 days for dead-letter metadata.
- Exact-only mode neither spools nor mines SessionEnd content.

Automatic Memory Cortex hook installation currently applies only to Claude
Code. Codex CLI has its own lifecycle-hook surface, but this release does not
register it. Codex, Claude Desktop, and other MCP clients can use the MCP
server; MCP alone does not provide automatic recall or session capture.

## 7. Backup, verification, and restore

### Create

The destination must be an absolute path that does not already exist:

```sh
memory-cortex backup local \
  --install-id personal \
  --to /absolute/path/memory-cortex-snapshot
```

Creation uses an online SQLite snapshot, streamed file copies and hashing,
private sibling staging, and atomic publication. It returns only after opening
and verifying the strict SQLite manifest. The CLI holds the installation's
durable lifecycle lease through canonical capture and recovery-metadata
binding, so the snapshot cannot describe a folder connector from before or
after a concurrent add or retirement while containing the opposite canonical
state.

A snapshot contains:

- `manifest.sqlite`, including hashes, sizes, schema, and bounded manifest-bound
  recovery metadata;
- the canonical `cortex.sqlite` image;
- only object files referenced by the captured canonical catalog; and
- a captured vector database when present, for verification evidence only.

It contains no Keychain or Secret Service values. The recovery descriptor can
contain folder roots and endpoint URLs, so the snapshot is still sensitive.
Manifest hashes detect corruption and inconsistent modification; they do not
cryptographically prove who created the snapshot. Keep backups in trusted,
access-controlled storage.

### Restore without activation

```sh
memory-cortex restore local \
  --from /absolute/path/memory-cortex-snapshot \
  --to /absolute/path/restored-data
```

The target must not exist. Restore verifies manifest schema, canonical JSON,
descriptor hash, every file hash and size, exact object-catalog membership,
private permissions, and SQLite integrity before atomically publishing the new
root. It never overwrites the active root.

`vectors.sqlite` is deliberately not restored. Vectors are derived and could
be stale relative to the canonical ledger after a crash. The target receives a
projection-reconciliation marker, and normal activation must rebuild all
configured spaces before reads or writes are exposed.

### Lost-install activation

Use activation when the original non-secret config and durable runtime are
gone but a trusted snapshot remains:

```sh
memory-cortex restore local \
  --from /absolute/path/memory-cortex-snapshot \
  --to /absolute/path/recovered-data \
  --activate
```

That preview does not create the target. It prints the exact verified snapshot
identity (format/version, snapshot ID, creation time, canonical and recovery
hashes, file/byte counts, and reconciliation policy), install ID, profile,
target, spaces and opaque IDs, clients, transcript roots, folder
sources/roots/schedules, model endpoints, credential-reentry requirements, and
`activation.approveWith`. Review it, then repeat:

```sh
memory-cortex restore local \
  --from /absolute/path/memory-cortex-snapshot \
  --to /absolute/path/recovered-data \
  --activate \
  --approve ACTIVATION_DIGEST \
  --yes
```

The second invocation reopens and re-verifies the snapshot, reconstructs the
configuration, and recomputes the complete binding before it compares the
approval digest. The approved activation:

1. verifies and extracts the manifest-bound recovery descriptor;
2. checks that the digest still binds the exact verified snapshot identity,
   recovered configuration, and target;
3. acquires the install lifecycle lock and records a private, content-bound
   activation journal;
4. restores into a new private data root with a matching ownership marker, or
   resumes only that exact owned root after interruption;
5. validates the recovered config and changes only its data-root path;
6. refuses any conflicting or unowned existing install or destination;
7. prompts for every required provider credential instead of restoring one;
8. installs the durable runtime and sqlite-vec asset when required;
9. reconciles every space and clears the projection fence only after
   convergence;
10. runs runtime and cross-space probes;
11. repairs MCP client and maintenance-scheduler registrations; and
12. marks the activation journal complete.

Provider credentials and Ollama model files are not backed up. Before
activation on a new machine, install the configured local models. A remote
OpenAI-compatible profile needs its keys provisioned again through the normal
masked credential flow.

If activation fails after the data was safely restored, it preserves the
restored root, ownership marker, config and private activation journal. Fix the
reported prerequisite, then repeat the exact approved restore command with the
same snapshot, target and full digest; there is no separate `resume local`
command. The CLI validates the journal and ownership marker and resumes safely
after interruption during restore, config publication, credential entry,
runtime setup, client registration, or scheduler repair. Success reports
`activationResumed: true` and `activationState: "complete"`; replay after
completion also returns `status: "activated"`.

While the journal remains `activating`, every retry prompts for fresh values
for all configured provider keys. The first attempt clears stale
pre-recovery values once; later retries replace the values from the failed
attempt because a syntactically valid key may still have failed provider health
checks. Only an idempotent replay of a `complete` activation reuses the valid
stored credentials without prompting. Running the preview form again first is
safe and reports `resumableActivation: true`. A changed snapshot, digest,
recovered config, target, journal, ownership marker, or unrelated pre-existing
artifact fails closed rather than being adopted.

`--activate` must not be used on an untrusted snapshot. Strict schema, path,
hash, catalog and ledger checks make malformed input fail closed, but the local
manifest is not signed with an external key. An attacker who can replace and
recompute an entire snapshot is outside its authenticity guarantee.

## 8. Privacy and security boundaries

### Guarantees enforced by the implementation

- Local MCP is direct stdio. `auth=none` is process-local and cannot be used to
  expose a network listener.
- Space identity, authority, and capabilities are created by the local host,
  never accepted from tool arguments.
- All ledger writes cross one serialized queue and hash-chain command path.
- A complete normalized source passes the scrub/quarantine gate before model
  calls, chunking, indexing, objects, or transcript spooling. Interactive
  semantic search queries are provider input, not connector output; a remote
  embedder receives the query needed to embed it.
- Model identity and vector dimensions must match configured generation
  metadata; incompatible vectors are never mixed.
- OS credentials are callback-scoped and not serialized, logged, or backed up.
  Native credential helpers are invoked by absolute system path and have a
  60-second timeout that terminates their process group.
- Diagnostics use fixed codes and omit provider bodies, source content, paths,
  and credentials except where an explicit folder preview intentionally shows
  approved roots and samples.

### Limits the operator must understand

- Secret detection is defense in depth, not proof that an unknown future
  secret format cannot pass.
- Interactive MCP memory mutations are explicit operator/agent writes, not
  connector output. They do not turn Memory Cortex into a credential store; do
  not direct an agent to remember secrets.
- Sanitized memory is still sensitive. Memory Cortex does not encrypt the
  local databases or backups itself.
- The local operator and installed connector/model packages are trusted code.
- Ollama processes content locally, but a remote-compatible endpoint and Codex
  service process the bounded input sent to them. A remote-compatible embedder
  sees semantic search queries as well as scrubbed indexed text.
- The append-only ledger intentionally retains sanitized historical evidence.
  Folder disconnect removes current search projections, not historical audit
  records. `uninstall` does not erase data.
- Full machine compromise, malicious code running as the same OS user, and a
  compromised model executable are outside this boundary.

## 9. Model and storage footprint

The default Ollama downloads are approximately 622 MB for
[EmbeddingGemma](https://ollama.com/library/embeddinggemma) and 3.4 GB for
[Qwen 3.5 4B](https://registry.ollama.com/library/qwen3.5), as published on
2026-07-19 and before Ollama runtime overhead. Registry tags and quantizations
can change; inspect `ollama list` for the local truth. Model files are managed
by Ollama and are not included in Memory Cortex backups.

The sqlite-vec runtime binary is about 188 KiB on the measured macOS ARM64
host. At 20,000 records and 384 dimensions, the reproducible bakeoff recorded a
42.8 MB sqlite-vec data set, 2.12 ms mean and 2.36 ms p95 filtered exact-cosine
queries. These are architecture-decision measurements, not a minimum-hardware
guarantee. See [ADR-0002](ADR-0002-local-vector-store.md).

Vector search is exact and brute-force in the Phase 2 beta. Re-run the bakeoff
if a space exceeds 250,000 active vectors or p95 exceeds 100 ms on the target
machine. Canonical database and object growth depends primarily on ingested
text and immutable history.

The local 512 MiB backup acceptance gate requires create plus restore to remain
under 64 MiB RSS growth and includes thousands of small cataloged objects. See
[the acceptance record](PHASE2-ACCEPTANCE.md) for the observed run, not just
the budget.

## 10. Troubleshooting

Commands emit one JSON object. Failures have `ok: false` and a fixed `code`.
Start with:

```sh
memory-cortex doctor local --install-id personal
memory-cortex verify local --install-id personal
```

| Code or symptom | Meaning and safe response |
| --- | --- |
| `confirmation-required` | Repeat the destructive/install command with the documented `--yes` only after reviewing it. |
| `input-invalid` | A noninteractive option or masked provider key failed validation. Provider keys must use 8 through 8,191 printable, non-space ASCII bytes. |
| `credential-unavailable` | Keychain/Secret Service or its native helper is unavailable, or a command cannot acquire a required provider key; a helper that exceeds 60 seconds is terminated and reported here. For an existing compatible-provider install, rerun `init local --install-id ID --reenter-provider-auth --yes` in an interactive TTY. `doctor` represents missing/malformed key bytes through its shape-only `local-provider-auth` / `provider-auth-unavailable` check; `verify` then fails closed. |
| `deployment-unavailable` | Node/platform/native sqlite-vec, the owned durable runtime, or a configured model/provider smoke probe is unavailable. Confirm Node 22 and local model services, then run `repair local`. If a remote provider rejects a shape-valid key, use `init local --install-id ID --reenter-provider-auth --yes` in a masked TTY. |
| `state-permissions` | A config/data path is linked, shared, mis-owned, or not private. Correct ownership and mode; do not bypass the check. |
| `state-busy` | Another lifecycle command holds the durable install lease. Let it finish, then retry. |
| `state-invalid` | Config, lifecycle, or restore-activation state failed strict validation. Stop, preserve the artifacts and report the failure; do not hand-edit or delete state to force progress. A trusted snapshot remains portable to a clean installation environment. |
| `state-write-failed` | Private state could not be durably published. Restore disk space and safe ownership/permissions, then repeat the exact command. |
| `client-config-conflict` | An existing config/client entry or recovery destination conflicts with the requested ownership. Inspect it; never overwrite it manually. |
| `verification-failed` | One or more doctor checks are degraded. Read the fixed-code doctor report, restore the prerequisite, then run `repair local`. |
| `folder-consent-required` | Run `folder local preview`, inspect it, then repeat the exact proposal with its digest. |
| `folder-consent-drift` | Canonical roots or bound policy changed after preview. Generate a new preview; do not reuse the digest. |
| `folder-change-approval-required` | A scan predicts excessive deletes or rewrites. Inspect the reported preview and use its one-shot approval command. |
| `folder-change-approval-drift` | The source changed after the change preview. Run `folder local changes` again and review the replacement digest. |
| `folder-change-approval-reused` | That digest already authorized one attempt and cannot be replayed. Inspect current status/changes before proceeding. |
| `folder-not-found` | The requested active connector ID is not configured. Inspect `folder local status` before retrying. |
| `folder-identity-retired` | That connector ID is permanently burned for the entire local installation. Preview the replacement under a new ID; do not delete or edit the retirement record. |
| `restore-consent-required` | Run the same restore with `--activate` but without `--yes`, review `activation`, and copy `activation.approveWith`. |
| `restore-consent-drift` | The verified snapshot identity, recovered config, or target does not match the supplied digest. Generate and review a fresh activation preview. |
| `snapshot-recovery-unavailable` | The snapshot predates recovery metadata or is not a local install snapshot. It can still be restored inactive, but cannot reconstruct a lost install automatically. |
| `connector-unhealthy` | A root disappeared, changed identity, raced a protected read, exceeded limits, needs destructive-change review, or has a failed current projection head. For disconnect, repair/retry the current delete; obsolete historical dead work is ignored. |
| `operation-failed` | A lower-level operation failed behind a redacted boundary. Preserve the JSON code, run `doctor`, and retry only after restoring the named prerequisite; do not hand-edit state. |
| Ollama connection failure | Confirm `ollama list`, that the configured models exist, and that Ollama is listening on the configured loopback URL. The adapter never falls back remotely. |
| Semantic dimension mismatch | The configured `--embedding-dimensions` does not match the model response. Serve the matching model or create a fresh install with the correct dimension; the source candidate does not support hand-editing an installed model profile. Never edit SQLite. |
| Restore remains unavailable | A reconciliation marker is still present because a provider/model or projection rebuild failed. Restore that exact prerequisite and rerun activation/repair; MCP fails closed until convergence. |

Do not fix local state by hand-editing JSON or SQLite. The atomic config,
retirement, restore, and lifecycle protocols rely on ownership markers and
compare-and-swap state. If a command fails, preserve its fixed code and run
`doctor` before changing anything.

## 11. Unqualified and deferred areas

- A completed Linux clean-machine/local-model live install is still an external
  Phase 2 beta gate until recorded in the acceptance document. Linux code and
  hosted CI configuration are not the same evidence.
- Windows is not an approved Phase 2 beta platform.
- Model download time is excluded from offline runtime acceptance.
- A web dashboard, Slack/Notion/calendar connectors, and third-party connector
  authoring polish belong to Phase 3.
- Public npm installation, a supported version policy, and v1 release artifacts
  belong to Phase 4.
