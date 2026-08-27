# Phase 1 cloud beta acceptance record

Status: **implementation and source-candidate validation complete; external
beta acceptance remains open**

This record separates implementation evidence from live-provider evidence and
from validation that still requires independent infrastructure. A passing unit
suite is not presented as a live deployment, and one operator's deployment is
not presented as a stranger install.

The Phase 1 deliverable is a **source-release candidate** for the Cloudflare
profiles `cloud-native`, `codex-hybrid`, and `exact-only`. It is not the Phase 2
fully local product, a bring-your-own inference release, or a public npm
release. Public registry publication remains a Phase 4 deliverable.

## Evidence labels

- **Green, code/local** means the named deterministic suite passed in the
  current development worktree under Node 22. It does not prove a provider
  deployment.
- **Green, live** means the packaged CLI exercised a real provider path and the
  observed result is listed here.
- **Pending** means the implementation exists but the required closeout run is
  incomplete. Pending is not accepted.
- **External/open** means the repository cannot close the gate without a clean
  machine, independent account, hosted service, or disposable provider
  fixture that was not available for this closeout.

## Code and local evidence

The following results were observed in the final source-candidate worktree.
The final Node 22 gate recorded 695 passing tests across the standard,
real-workerd, and contract invocations, with five documented opt-in skips. The
acceptance claim remains tied to the reproducible commands and exact artifact,
not only to that count.

| Gate | Evidence | State |
| --- | --- | --- |
| Portable ledger behavior | Core, conformance, and in-memory suites cover serialized writes, replay, collisions, supersession, retraction, provenance, and space-derived resource identities | **Green, code/local** |
| Cloud adapters and runtime | Unit and real-workerd suites cover D1, Durable Objects, Access, deployment bundles, replay, retry, rollback, dedupe, and parallel writes | **Green, code/local** |
| Space identity | The same canonical space namespace algorithm is pinned by core, in-memory, conformance, backup, and cloud tests; legacy revision input is transition-only | **Green, code/local** |
| Backup validation | Restore treats backup input as untrusted and rejects foreign-space resource IDs, broken references, bad chains, and repackaged snapshots before scratch writes | **Green, code/local** |
| Large streaming backup | Generated append-only ledger, gzip stream, object stream, row count, hashes, chain, and scratch restore stay inside the acceptance bounds | **Green, code/local:** 8,192 records produced 514.84 MiB logical and 2.4 MiB stored; peak RSS growth was 40.67 MiB, maximum pending writes was one, and all 8,192 records restored |
| Installer and packaged CLI | Resumable planning/apply/update/repair/rollback/uninstall behavior, masked-token handling, client registration, hooks, isolation smoke, cleanup, and package contents are covered | **Green, code/local** |
| Synchronous SessionEnd | Claude waits up to five seconds for the hook; its 500 ms fail-open processing deadline writes only scrubbed normalized text to a private durable spool before returning, while leases, bounded retry, dead letter, duplicate completion, scheduler repair, and uninstall are covered | **Green, code/local and live on the one-account macOS cloud-native and Codex-hybrid paths** |
| Inference adapters | Workers AI and Codex CLI adapters enforce bounded schema, exact evidence, provenance, lower authority, fixed failure classes, and no silent provider fallback | **Green, code/local and live:** Workers AI extraction/embedding and local Codex extraction were both observed |
| Connectors | Graph, Gmail, and IMAP implementations plus deterministic fetch, cursor, failure, restart, and opt-in live-harness tests exist | **Green, code/local; provider mailboxes still external/open** |
| Release artifact notices | The executable build generates third-party notices and a CycloneDX SBOM from the components actually bundled; package smoke and license audit validate them | **Green, code/local** |
| Full release policy | Lint, boundary lint, typecheck, build, all unit/workerd/contract/package suites, zero-trace, dependency/license audit, formatting, secret scan, and live Codex filesystem isolation | **Green, code/local:** the combined Node 22 release gate passed on the source candidate |

Reproduce the complete local gate from the repository root with Node 22:

```sh
node --version
corepack pnpm install --frozen-lockfile
corepack pnpm run ci
corepack pnpm scan:secrets
corepack pnpm --filter @memory-cortex/adapters-codex-cli test:live-isolation
node --expose-gc scripts/acceptance/backup-512mb.mjs
```

`node --version` must report `v22.13.0` or newer within the Node 22 line. The
Codex live-isolation command uses the operator's existing Codex login; it must
not be replaced with an API key.

The large-backup harness never retains the logical corpus in memory. It fails
if the corpus is no larger than 512 MiB, a row or chain link is lost, more than
one write is pending, or peak RSS growth reaches 64 MiB.

### Exact packaged artifact

The final live closeout used this exact source-built package:

- `memory-cortex-0.1.0.tgz`: 677,852 bytes, SHA-256
  `dbe4557fd8e05afd9f17b6057d967fd0d93fe39ac50760bf09ef67d8224a3e99`;
- bundled `dist/bin.js`: SHA-256
  `52d8b495c916b74de09a4f66e63205235a8f98dd78e07f02e164f71ac814859a`.

The package was installed into an empty staging prefix before the live canary;
package smoke also verified its executable, Worker bundles, migration, license,
third-party notices, and CycloneDX SBOM.

## Live Cloudflare evidence

Live evidence below came from one macOS host and one Cloudflare account using a
packed source tarball, a custom hostname, two spaces, and synthetic canaries.
No private hostname, account identifier, service credential, or canary value is
part of this record.

| Live gate | Observed evidence | State |
| --- | --- | --- |
| `exact-only` deployment and edge authorization | Packaged CLI provisioned the custom-hostname composition; the tokenless public request returned `403`; `doctor` reported all 6 checks healthy; `verify` passed | **Green, live** |
| `exact-only` space isolation | Two-space black-box probes hid foreign `get`, provenance, review/promotion, exact-search, and pending data while own-space projections remained available | **Green, live** |
| `exact-only` backup and restore | Both spaces created verified backups; scratch restore verified both backups and reported `activeDataModified: false` | **Green, live** |
| `exact-only` update and repair | Update converged in one packaged command after deployment propagation; repair and its backup smoke checks passed | **Green, live** |
| `exact-only` full lifecycle | Rollback, resumable reprovision, uninstall, dedicated R2 teardown, client restoration, credential removal, and scheduler removal completed; an inert rolled-back audit journal with `resources: 0` is retained intentionally | **Green, live** |
| `cloud-native` semantic path | Workers AI extraction and embeddings, session-miner submission, target-space-only pending visibility, MCP promotion/readback, foreign-space denial, backup/restore, update/repair, and teardown were exercised | **Green, live on the one-account macOS path** |
| `cloud-native` patched closeout lifecycle | The packaged synchronous SessionEnd spool, bounded Vectorize deletion/tombstone handling, rollback/resume, and uninstall completed with zero owned resources or local credential residue | **Green, live on the one-account macOS path** |
| `codex-hybrid` | The exact packaged artifact completed a fresh two-space deployment. Initial post-provision verification returned `verification-failed` while provider state converged; one packaged `repair` pass reached ready without duplicate resources, `verify` passed, and `doctor` reported 8/8 healthy. Local Codex extraction completed through the synchronous SessionEnd hook (0.10 seconds observed) and launchd maintenance; own-space semantic retrieval appeared in 18.8 seconds and foreign-space access remained hidden. Both backup/scratch restores preserved active data. Uninstall left zero active owned cloud resources, credentials, scheduler/runtime/spool state, MCP entries, or hook mutations; only the inert `resources: 0` audit journal remained by design | **Green, live on one macOS host and one Cloudflare account** |
| Gmail, Microsoft Graph, and IMAP | Initial and incremental sync, move/delete, expired authorization, throttle, malformed content, restart, scheduler, and cleanup against disposable accounts | **External/open:** no disposable provider accounts were used |

### Reproduce a clean cloud-profile canary

Build the bundled-JavaScript tarball from the source tree. Use a fresh operating
system profile for each of the three Phase 1 profiles, a different installation
ID and custom hostname for each run, and at least two spaces.

```sh
corepack pnpm install --frozen-lockfile
mkdir -p dist-pack
corepack pnpm --filter memory-cortex pack --pack-destination ./dist-pack
CLI_TARBALL="$PWD/dist-pack/memory-cortex-0.1.0.tgz"

time npx --yes --package "$CLI_TARBALL" memory-cortex init
CONFIG="$HOME/.memory-cortex/<install-id>.config.json"
SPACE_1=space-1
SPACE_2=space-2

npx --yes --package "$CLI_TARBALL" memory-cortex doctor --config "$CONFIG"
npx --yes --package "$CLI_TARBALL" memory-cortex verify --config "$CONFIG" --yes
npx --yes --package "$CLI_TARBALL" memory-cortex backup --config "$CONFIG" --space "$SPACE_1"
npx --yes --package "$CLI_TARBALL" memory-cortex restore --config "$CONFIG" --space "$SPACE_1"
npx --yes --package "$CLI_TARBALL" memory-cortex backup --config "$CONFIG" --space "$SPACE_2"
npx --yes --package "$CLI_TARBALL" memory-cortex restore --config "$CONFIG" --space "$SPACE_2"
npx --yes --package "$CLI_TARBALL" memory-cortex update --config "$CONFIG" --yes
npx --yes --package "$CLI_TARBALL" memory-cortex repair --config "$CONFIG" --yes
npx --yes --package "$CLI_TARBALL" memory-cortex rollback --config "$CONFIG" --yes
npx --yes --package "$CLI_TARBALL" memory-cortex resume --config "$CONFIG" --yes
npx --yes --package "$CLI_TARBALL" memory-cortex verify --config "$CONFIG" --yes
npx --yes --package "$CLI_TARBALL" memory-cortex uninstall --config "$CONFIG" --yes
```

Enter the temporary Cloudflare provisioning token only through the CLI's
masked TTY prompt. Do not put it in an argument, environment variable, shell
history, config, fixture, or evidence artifact. `restore` is the Phase 1
scratch-verification action; it must leave active data unchanged.

Use a fresh installation ID for a new deployment immediately after a completed
uninstall. Cloudflare documents that
[deleted Vectorize index names are reusable](https://developers.cloudflare.com/vectorize/platform/changelog/),
but the live closeout observed a short interval in which metadata endpoints
still reported the prior deletion generation. `resume` is for an interrupted
or rolled-back installation before full uninstall. This beta limitation avoids
presenting provider tombstone timing as stronger than the evidence. Immediate
post-uninstall reuse of the same installation ID is not claimed as a qualified
beta path.

The installer itself runs the black-box isolation and backup drills. For
`cloud-native` and `codex-hybrid`, the acceptance operator must additionally
submit a synthetic Claude session through the installed SessionEnd hook, then
verify that the resulting lower-authority candidate appears only in its target
space and can be promoted through MCP. Provider-specific connector commands
and required disposable-fixture variables are documented in the Graph, Gmail,
and IMAP package READMEs.

## External validation gaps

These gaps are explicit; none is silently waived by the green evidence above.

| Required validation | Current state | Closeout evidence required |
| --- | --- | --- |
| Stranger README-only install in under ten minutes | **External/open** | A person without repository knowledge starts from the packed source artifact on a clean supported machine and records the timer through first MCP write/retrieval and active Claude Code hooks |
| Independent-account portability | **External/open** | A second Cloudflare account completes the profile and lifecycle canaries with no shared account resources; broader timing samples remain a later release-quality gate |
| Linux support | **External/open** | Live install, Secret Service storage, systemd timer, update/repair, rollback/resume, uninstall, and residue audit on a clean Linux host |
| Disposable Microsoft Graph mailbox | **External/open** | Opt-in live harness passes initial/incremental sync, move/delete, expired auth, throttle, malformed response, restart, and cleanup |
| Disposable Gmail mailbox | **External/open** | Opt-in live harness passes initial/incremental sync, label removal/delete, expired auth, throttle, malformed response, restart, and cleanup |
| Disposable IMAP mailbox | **External/open** | Opt-in live harness passes strict TLS, initial/incremental sync, flag/update/expunge, restart, optional UIDVALIDITY reset, and cleanup |
| Hosted CI and security artifacts | **External/open** | Hosted Node 22 workflow publishes immutable results for CI, secret/history scans, and the release artifact |
| Public npm package and tagged public release | **Outside Phase 1 by design** | Phase 4 publishes the versioned package and release; Phase 1 remains installable from its packed source tarball |

The one-account macOS canaries prove that the `exact-only`, `cloud-native`, and
`codex-hybrid` compositions work on that path. They do not satisfy the
independent-account, Linux, connector, stranger-install, or hosted-CI gates.

### Operator security note

During an earlier operator automation run, a prompt-timing race in the external
test harness echoed the Cloudflare provisioning token once into a local Codex
transcript. The CLI's own masked TTY path did not write it. The exact literal
was scrubbed, the edited JSONL was parsed successfully, and a recent-tree scan
found zero remaining copies. Token rotation still requires explicit approval
in the Cloudflare dashboard because the scoped token cannot rotate itself; that
operational follow-up remains open and is not represented as completed.

## Ten-minute metric

The timer starts when the stranger invokes the packed
`memory-cortex init` command on a clean supported machine after installing Node
22. It stops when:

1. the selected profile's Workers and Cloudflare resources verify healthy;
2. one isolated space exists;
3. an MCP write and retrieval succeed through the installed local proxy; and
4. Claude Code hooks are registered and a synthetic manual/session source is
   retrieved.

Creating a Google or Microsoft OAuth application is a documented provider
prerequisite and is timed separately. Authorization against an already-created
application is part of connector setup timing. The `<10 min` Phase 1 acceptance
claim remains open until a stranger run records this result.

## Phase close rule

Phase 1 can close only after:

1. the final local commands above pass on the release candidate (**complete**);
2. all three cloud profiles complete their composed live canaries and full
   cleanup lifecycle (**complete on one macOS host and one account**);
3. no critical or high-severity defect remains open;
4. the README-only stranger install meets the ten-minute metric; and
5. every remaining external gap is either completed or explicitly accepted by
   the project owner as a documented beta limitation.

Until then, the accurate label is **Phase 1 cloud beta source candidate**. Do
not begin Phase 2 from this record without an explicit checkpoint decision.
