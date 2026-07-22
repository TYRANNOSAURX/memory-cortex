# `memory-cortex`

Node 22 command-line installer and durable runtime for Memory Cortex. It can
compose a direct-stdio local installation or provision and proxy a self-hosted
Cloudflare deployment.

## Use before public package release

The CLI is not yet published to the public npm registry. From the repository
root, install the locked workspace, build the bundled-JavaScript source tarball,
and invoke that exact tarball:

```sh
corepack pnpm install --frozen-lockfile
mkdir -p dist-pack
corepack pnpm --filter memory-cortex pack --pack-destination ./dist-pack
CLI_TARBALL="$PWD/dist-pack/memory-cortex-1.0.0.tgz"
npx --yes --package "$CLI_TARBALL" memory-cortex init
```

The tarball has no external JavaScript runtime dependencies. Semantic local
profiles install the matching `sqlite-vec-*` native package through npm
`optionalDependencies`; that platform asset is not embedded in the tarball.
`exact-only` does not load the native extension.

For the commands below, either use a globally installed copy of that tarball
or replace `memory-cortex` with
`npx --yes --package "$CLI_TARBALL" memory-cortex`. Do not run bare
`npx memory-cortex` until a public release exists.

## Commands

```text
memory-cortex init
memory-cortex init cloud --config ./memory-cortex.json [--yes|--confirm HASH]
memory-cortex plan --config ./memory-cortex.json
memory-cortex apply --config ./memory-cortex.json [--yes|--confirm HASH]
memory-cortex verify --config ./memory-cortex.json [--yes|--confirm HASH]
memory-cortex resume --config ./memory-cortex.json [--yes|--confirm HASH]
memory-cortex repair --config ./memory-cortex.json [--yes|--confirm HASH]
memory-cortex update --config ./memory-cortex.json [--yes|--confirm HASH]
memory-cortex backup --config ./memory-cortex.json --space space-1
memory-cortex restore --config ./memory-cortex.json --space space-1
memory-cortex rollback --config ./memory-cortex.json [--yes|--confirm HASH]
memory-cortex uninstall --config ./memory-cortex.json [--yes|--confirm HASH]
memory-cortex doctor --config ./memory-cortex.json
memory-cortex connector sync --install-id INSTALL_ID
memory-cortex maintenance run --install-id INSTALL_ID
memory-cortex migrate preflight --export /absolute/export.ndjson.gz --sidecar /absolute/export.manifest.json --realm source-a
memory-cortex migrate apply --export /absolute/export.ndjson.gz --sidecar /absolute/export.manifest.json --realm source-a --approve-preflight-digest DIGEST --target-install INSTALL_ID --target-space SPACE --output /absolute/private/output
memory-cortex legacy-readonly-bridge [--inherit-env NAME] -- /absolute/upstream-command [arg ...]

memory-cortex init local --install-id INSTALL_ID --profile PROFILE --space NAME --yes
memory-cortex init local --install-id INSTALL_ID --reenter-provider-auth --yes
memory-cortex verify local --install-id INSTALL_ID
memory-cortex doctor local --install-id INSTALL_ID
memory-cortex repair local --install-id INSTALL_ID
memory-cortex update local --install-id INSTALL_ID
memory-cortex backup local --install-id INSTALL_ID --to /absolute/snapshot
memory-cortex restore local --from /absolute/snapshot --to /absolute/new-root
memory-cortex restore local --from /absolute/snapshot --to /absolute/new-root --activate
memory-cortex restore local --from /absolute/snapshot --to /absolute/new-root --activate --approve DIGEST --yes
memory-cortex folder local preview|add|status|sync|changes|approve|pause|resume|disconnect ...
memory-cortex uninstall local --install-id INSTALL_ID --yes
```

`migrate preflight` is a read-only compatibility gate for legacy Cortex v4
`cortex-ledger-export` v2 and canonical-snapshot v1 archives. `migrate apply`
reruns that gate and, only with the exact approved digest, translates canonical
fact history through public ledger commands into an isolated, empty, quiescent
single-space local target. It writes value-free mapping/report artifacts but
does not migrate derived runtime tables, register clients, or perform a cutover.
Keep realms in separate installations and retain independent source-authenticity
evidence. See
[`docs/MIGRATING-FROM-CORTEX-V4.md`](../../docs/MIGRATING-FROM-CORTEX-V4.md).

During a bounded cutover window, `legacy-readonly-bridge` can supervise an
explicitly supplied legacy stdio MCP command while advertising and forwarding
only `get`, `search`, `recall`, `list`, `query_provenance`, `pending`, and
`health`. It accepts no credentials, uses no shell, and emits only fixed
content-free diagnostics. See
[`docs/LEGACY-READONLY-BRIDGE.md`](../../docs/LEGACY-READONLY-BRIDGE.md).

## Local mode

The default local profile is `ollama-local`. The implemented profile set is:

- `exact-only`: SQLite/FTS5 manual memory without model calls;
- `ollama-local`: sqlite-vec plus loopback Ollama embeddings and extraction;
- `codex-hybrid`: loopback Ollama embeddings plus the user's existing Codex
  CLI login for extraction; and
- `openai-compatible` (alias `bring-your-own`): independent compatible
  embedding and chat-completions endpoints.

Remote compatible endpoints require HTTPS and masked API-key input into macOS
Keychain or Linux Secret Service. Loopback HTTP can be unauthenticated or use
the explicit `--embedding-auth`/`--extraction-auth` flags. Config files contain
only opaque credential references. Provider keys must be 8 through 8,191 bytes
of printable, non-space ASCII; the same validation applies before storage,
reuse, and request-header construction.

Local install writes private SQLite/filesystem state, copies the invoked CLI
and matching sqlite-vec asset into an owned durable runtime, registers one
direct-stdio MCP process per space, installs Claude Code hooks where selected,
and creates a launchd/systemd maintenance task when model extraction or folders
need it. No Cloudflare code or account is involved.

`doctor local` includes a required `local-provider-auth` check with fixed
`provider-auth-ready` / `provider-auth-unavailable` results. It retrieves and
validates each configured OpenAI-compatible credential reference; `verify
local` fails when that check is unavailable. The check proves vault access and
key shape, not online provider acceptance. Outside diagnostics, a command that
requires key bytes maps raw native-vault failure to the fixed
`credential-unavailable` error.

An existing `openai-compatible` install can rotate keys or recover from a
provider rejecting shape-valid credentials through masked re-entry:

```sh
memory-cortex init local \
  --install-id INSTALL_ID \
  --reenter-provider-auth \
  --yes
```

The flag retains the immutable provider configuration, prompts for all
configured provider keys, performs the normal repair/smoke path, and
reports `providerCredentialsReentered: true`. It is rejected for a new install
and for other profiles; an ordinary rerun provisions only missing or malformed
credentials.

Folder access is two-step: `folder local preview` reports canonical roots,
effective policy and `bindingDigest`; `folder local add` must repeat the exact
proposal with `--approve DIGEST`. Source loss or excessive delete/rewrite work
pauses before mutation and requires a fresh one-shot change approval.
`changes` returns its sanitized proposal and digest; `approve --approve DIGEST`
consumes that exact proposal once and retries synchronization. Source drift
returns a replacement digest instead of applying stale approval.
`disconnect --yes` performs canonical deletes and permanently retires the
connector ID across the entire local installation, including every other
space; it is never a config-only removal.

Local backup creates and opens a strict `manifest.sqlite`, then reports
`created-and-verified`. It uses the same durable per-install lifecycle lease as
folder add and retirement, so captured recovery metadata cannot race the
canonical connector state. Ordinary restore publishes an inactive new root.
An initial `--activate` lost-install command publishes nothing and returns the
exact verified snapshot identity, recovered config, target, and approval
digest. Repeating it with `--approve DIGEST --yes` re-verifies the snapshot and
recomputes that complete binding before comparison, then rebuilds all derived
projections, repairs client and scheduler registration, and refuses any
existing install or destination. Credential values and Ollama model files are
never in the snapshot. If activation is interrupted, repeat the same approved
command after fixing the reported prerequisite. A private activation journal
and content-bound target ownership marker resume only that exact recovery;
there is no separate local resume command. While recovery remains `activating`,
each retry requires fresh entry of every configured provider key. A
replay after `complete` reuses valid stored credentials.

`uninstall local` removes the owned durable runtime, scheduler and client
integration but preserves the data root and non-secret config. A shared Claude
instruction block is retained while another securely receipted, live Claude
installation remains. It is not a hard-erasure command. See
[`docs/LOCAL-MODE.md`](../../docs/LOCAL-MODE.md) for full commands, storage,
privacy, model footprints and troubleshooting.

For a one-time import of unfinished SessionEnd work from a read-only Cortex v4
spool snapshot, use `session-requeue preflight` followed by digest-approved
`session-requeue apply`. The command is target-install and target-space bound,
prints no transcript paths or text, and keeps missing or unsafe inputs as exact
exclusion counts. See
[`docs/SESSION-SPOOL-REQUEUE.md`](../../docs/SESSION-SPOOL-REQUEUE.md).

## Cloud mode

`memory-cortex init` starts a resumable TTY wizard. It writes only validated,
non-secret answers to `~/.memory-cortex/init-wizard.json` while in progress and
atomically promotes the result to `<install-id>.config.json`. The cloud
deployable profile set is exactly `cloud-native`, `codex-hybrid`, and
`exact-only`. Choose one profile, one or more spaces and clients, and optional
Gmail, Microsoft Graph, or IMAP connectors.

The Cloudflare provisioning token is read from a masked TTY and kept in a
process-local vault. It is never accepted in command arguments, environment
variables, config files, journals, or logs. Long-lived Access credentials are
stored through macOS Keychain or Linux Secret Service.

Before starting, initialize Cloudflare Zero Trust in the account identified by
`cloud.accountId`. `cloud.accessDomain` is mandatory and must be a custom
hostname in a DNS zone owned by that same account. The installer disables and
verifies both `workers.dev` and preview URLs for the public edge and private
core Workers, so there is no fallback hostname.

The temporary provisioning token needs account-scoped edit permissions for
Workers Scripts, D1, R2, Access Apps and Policies, Access Service Tokens, and
Workers AI plus Vectorize for semantic profiles. It must also authorize the
Worker custom-domain mutation `PUT /accounts/{account_id}/workers/domains`.
The installer checks endpoint access first; the first actual mutation is the
authoritative write-permission check and is protected by the resumable
ownership journal. Read-only endpoint access is never reported as proof of a
write permission.

The strict JSON config has this shape for `cloud-native`:

```json
{
  "format": "memory-cortex/cli-config",
  "version": 1,
  "installId": "personal",
  "profile": "cloud-native",
  "spaceDisplayNames": ["Personal"],
  "connectors": [],
  "clients": ["codex", "claude-code"],
  "cloud": {
    "accountId": "00000000000000000000000000000000",
    "accessDomain": "memory.example.com",
    "accessIssuer": "https://example.cloudflareaccess.com/",
    "embeddingModel": "@cf/baai/bge-m3",
    "endpoint": "https://memory.example.com/mcp",
    "extractionModel": "@cf/meta/llama-3.2-3b-instruct",
    "resourcePrefix": "memory-cortex",
    "vectorDimensions": 1024
  }
}
```

`cloud-native` uses Workers AI for extraction and embeddings. `codex-hybrid`
uses a local Codex model slug such as `gpt-5.4-mini` for extraction and Workers
AI for embeddings. `exact-only` is lexical-only: it omits `embeddingModel`,
`extractionModel`, and `vectorDimensions`, and its plan creates neither
Vectorize nor Workers AI resources.

`backup` invokes the remote `create` action and returns a verified receipt for
a new immutable space backup. Phase 1 `restore` invokes `verify-latest`: it
streams the latest backup into scratch D1, verifies its chain and row count,
reports `reauth-required` for connector credentials, and never replaces or
modifies active data. There is no active-data restore command in Phase 1.

Each configured space receives opaque, distinct Access credentials by role.
Codex and Claude Code receive one MCP entry per opaque space key, so duplicate
display names do not collide. Claude hooks are installed structurally using a
command plus argument array, never a shell command string. `generic-mcp` does
not assume a client-specific config format: successful install/update output
prints one complete manual stdio registration per space. Session retrieval
uses the interactive credential. SessionEnd reads and normalizes the local
transcript under a hard 500 ms fail-open deadline, stores only scrubbed text in
an owned private spool, and returns before extraction or submission begins.
Background maintenance processes that spool with the session-miner credential.

## Connector authorization and sync

Gmail and Microsoft Graph use bring-your-own **public client IDs** and an
SDK-backed PKCE authorization-code flow. Register this loopback redirect URI in
each provider application before running the installer:

```text
http://127.0.0.1:53682/oauth/callback
```

Google requests only `gmail.readonly`; Microsoft requests `Mail.Read` plus
`offline_access`. The browser receives a fixed local `/start` URL, so OAuth
codes, state, verifiers, and tokens never appear in process arguments. Tokens
and IMAP passwords/app-passwords are stored only through macOS Keychain or
Linux Secret Service. Config and resumable auth state contain references, not
credential values.

For each connector, add a strict `connectorConfigs` entry with a unique
`connectorInstanceId` and target `spaceKey`. The interactive wizard generates
these entries. Successful semantic-profile installation and any installation
with connectors creates an owned user-level launchd or systemd timer that runs
the fixed `maintenance run` command every 15 minutes. Maintenance drains the
SessionEnd spool, runs configured connectors, and then gives every space one
bounded projection-reconciliation pass. Its additive version-1 result reports
only claims that reached durable ready state, one-shot product-repair revivals,
and the post-pass index status,
so a degraded index is never presented as repaired. Connector sync uses the
committed provider connectors, a hardened monotonic cursor store, and the
space-scoped ingest credential to submit scrubbed ledger envelopes to
`/connectors/v1/ledger`. Revoked credentials stop polling and persist
`reauth-required`; the next repair can replace them atomically. `verify`,
`repair`, and `uninstall` check or remove the owned scheduler, spool, connector
state, and credential references when present.

Rollback and uninstall delete only resources whose ownership receipts still
match. A completed rollback intentionally retains a non-secret audit journal
whose resource list is empty, so the teardown remains inspectable without
leaving an active service. If Cloudflare deletion is still converging, the
command fails retryably and retains the receipt for the next run.

The packed executable includes generated `THIRD_PARTY_NOTICES.txt` and
`sbom.cdx.json` files describing its bundled and platform-optional runtime
dependencies.
