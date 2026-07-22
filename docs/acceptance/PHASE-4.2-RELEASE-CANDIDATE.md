# Phase 4.2 release-candidate acceptance

Date: 2026-07-19

Decision: **NO-GO**.

The available local and source hard gates passed twice. They ran from separate
temporary package-install, home, state, data, backup, and restore roots on one
Darwin ARM64 host. This is useful source-candidate evidence, but it is not the
required twice-run immutable clean-machine matrix. Linux, real local model
profiles, an independent Cloudflare account, live provider sandboxes, live MCP
clients, and a real earlier RC remain unproven.

The runner is
[`scripts/acceptance/phase42-release-candidate.mjs`](../../scripts/acceptance/phase42-release-candidate.mjs).
It exits successfully when its bounded local/source assertions pass while
returning `phase42Decision: "no-go"` until the external matrix is complete.

## Candidate identity

| Field | Observed value |
| --- | --- |
| Frozen source commit | `b81460b14543d1cd49948af05ed6c567e12a5003` |
| Source tree | Clean; frozen commit exercised directly |
| Package | `memory-cortex@1.0.0` |
| Ephemeral tarball | `memory-cortex-1.0.0.tgz` |
| Tarball SHA-256 | `e43550587e4b842102fa531d2fa84b651a546a90bff13560412a5d04f6115e84` |
| RC-1 archive retained | No |
| Node | `v22.23.1` |
| Platform | `darwin` / `arm64` |
| Environment class | Fresh temporary roots on one host; not immutable |

The SHA-256 binds the exact ephemeral tarball exercised from the clean frozen
commit. The tarball was not retained with a database seed, core backup, and
local snapshot, so this run still does not constitute the required RC-1
evidence archive.

## Two-pass local package lifecycle

Each pass installed the packed CLI into a new npm prefix and used a new home,
state directory, data root, snapshot, restore root, and durable runtime.
Runtime processes had `fetch`, `net.connect`, `net.createConnection`,
`tls.connect`, and HTTP/HTTPS `request`/`get` blocked. Package installation was
not network-blocked, and this Node API boundary is not kernel network
isolation.

| Drill | Pass 1 | Pass 2 |
| --- | --- | --- |
| Package install | Passed | Passed |
| Exact-only init, two spaces, generic stdio MCP | Passed | Passed |
| MCP write/read | Passed | Passed |
| Doctor | Healthy | Healthy |
| Verify | Passed before and after recovery | Passed before and after recovery |
| Update | Passed | Passed |
| Backup | 1 file, 155,648 bytes | 1 file, 155,648 bytes |
| Inactive restore | 1 file, 155,648 bytes | 1 file, 155,648 bytes |
| Corrupted backup | Rejected before target publication; `operation-failed` | Rejected before target publication; `operation-failed` |
| Partial final runtime | Rejected fail-closed; `client-config-conflict`; unowned sentinel preserved | Rejected fail-closed; `client-config-conflict`; unowned sentinel preserved |
| Identical entity/path/attribute across two spaces | Passed; each space returned only its own marker | Passed; each space returned only its own marker |
| Same-build backup activation rollback | Passed; pre-update facts returned and post-update fact absent | Passed; pre-update facts returned and post-update fact absent |
| Real prior-RC rollback | **Unproven** | **Unproven** |
| Runtime network-outage boundary | Passed at named Node APIs | Passed at named Node APIs |
| Uninstall residue | Owned runtime removed; documented data/config preserved | Owned runtime removed; documented data/config preserved |

The corruption result is safe but intentionally recorded exactly: the public
CLI returned the sanitized generic `operation-failed` code rather than a more
specific corruption code. No target root was published.

The rollback drill proves current same-build backup activation mechanics. It
does not satisfy the requirement to upgrade from and roll back to a real,
archived earlier RC binary and database.

## Two-pass source hard gates

| Gate | Pass 1 | Pass 2 |
| --- | --- | --- |
| Rapid reconciler | Two targeted tests passed: 20 concurrent calls yield one effect per generation; rapid schedules converge to newest generation | Same two tests passed |
| Fully local semantic path | Loopback-only; MCP, hooks, session mining, folders, backup/restore passed | Same |
| Secret canary | Absent from durable state, backup, and restored state; 18 loopback model requests | Absent from durable state, backup, and restored state; 18 loopback model requests |
| MCP client/config smoke | Protocol `2025-11-25`; 14 tools; generic MCP, Claude Desktop config, and Cursor config passed; Claude Code hooks remained a separate capability | Same |
| Source-format upgrade/rollback | 2 spaces, 2 facts; chain heads, provenance, connector checkpoints retained; persisted migration catalog validated | Same |
| 512 MiB restore | 4,097 files; 30.09 MiB RSS growth; budget less than 64 MiB; no whole-corpus buffering | 4,097 files; 29.08 MiB RSS growth; budget less than 64 MiB; no whole-corpus buffering |

The loopback provider is deterministic test infrastructure. It is not evidence
for real Ollama model binaries, Codex login/inference, Workers AI, or a live
provider outage.

## Required matrix status

| Required path | Evidence from this run | Phase 4.2 status |
| --- | --- | --- |
| Local exact-only, macOS ARM64 | Two packed-package runs from fresh temporary roots on one host | **NO-GO**: two immutable clean machines/runs not observed |
| Local exact-only, Linux x64 | None | **NO-GO** |
| Local Ollama | Deterministic loopback source smoke only | **NO-GO**: real downloaded models and clean supported platforms unobserved |
| Local Codex hybrid | None | **NO-GO**: existing login and scrubbed online extraction unobserved |
| Cloud exact-only and semantic | None | **NO-GO**: independent account/zone, isolation, restore, update/rollback, revocation, and uninstall unobserved |
| MCP clients | Config/protocol smoke only | **NO-GO**: live Codex, Claude Desktop, Cursor, and Claude Code clean-environment execution unobserved |
| Connector sandboxes | None in this runner | **NO-GO**: live pagination, throttle, reauth, permission loss, redirect, cursor, deletes, and outage matrix unobserved |
| Prior-RC upgrade/rollback | Source-format fixture and same-build backup activation only | **NO-GO** |
| RC-1 evidence archive | Ephemeral tarball hash only | **NO-GO**: binary, database seed, core backup, and local snapshot not archived |

## Exact missing no-go cells

1. Two immutable fresh macOS ARM64 clean-machine runs.
2. Two immutable fresh Linux x64 clean-machine runs.
3. Local Ollama runs with the documented real models already downloaded on
   every supported launch platform.
4. Local Codex hybrid runs using an existing Codex login, with the online
   boundary and scrubbed extraction path observed directly.
5. Two fresh independent Cloudflare account/zone runs covering exact-only and
   semantic profiles, isolation, backup/scratch restore, update/rollback,
   connector revocation, and uninstall.
6. Two live sandbox runs for every launch connector, including pagination,
   throttle, reauthorization, permission loss, redirect policy, cursor
   recovery, authoritative deletes where supported, and provider outage.
7. Live execution through Codex, Claude Code, Claude Desktop, Cursor, and a
   generic stdio client; hook claims remain Claude Code-only.
8. A real RC-1 archive containing the exact binary, database seed, core
   backup, and local snapshot.
9. Upgrade and rollback of RC-2 or later against those actual RC-1 artifacts.

## Defect triage and conclusion

No reproducible data-integrity, isolation, reconciler, secret-canary, bounded
restore, lifecycle, corruption-publication, or partial-install failure was
observed in the bounded two-pass evidence.

The generic corruption error is a diagnostic-specificity observation, not a
failed rejection: corruption was detected and no target was published. Every
missing environment and prior-RC evidence cell above remains a hard release
gap. Phase 4.2 and publication therefore remain **NO-GO**.

## Command

```sh
export PATH=/opt/homebrew/opt/node@22/bin:$PATH
node scripts/acceptance/phase42-release-candidate.mjs
```

Observed top-level result:

```json
{
  "result": "local-source-evidence-passed",
  "phase42Decision": "no-go",
  "candidate": {
    "sourceCommit": "b81460b14543d1cd49948af05ed6c567e12a5003",
    "sourceTreeClean": true,
    "package": "memory-cortex",
    "version": "1.0.0",
    "sha256": "e43550587e4b842102fa531d2fa84b651a546a90bff13560412a5d04f6115e84",
    "archivedAsRc1Evidence": false
  },
  "environment": {
    "node": "v22.23.1",
    "platform": "darwin",
    "architecture": "arm64",
    "cleanEnvironmentKind": "fresh-temporary-roots-on-one-host",
    "immutable": false
  }
}
```
