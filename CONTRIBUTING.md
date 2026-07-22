# Contributing

Memory Cortex welcomes focused, reviewable contributions that preserve the
product's privacy, isolation, provenance, and recovery guarantees.

## Prerequisites

- Node.js 22
- pnpm through Corepack
- Gitleaks for the local secret-history gate

## Setup

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm run ci
pnpm scan:secrets
```

`pnpm run ci` runs formatting, lint, package-boundary checks, typechecking,
builds, unit and contract tests, the 512 MiB bounded-memory local snapshot gate,
the offline local flow, cloud runtime gates, packed-artifact smoke, zero-trace
negative tests, dependency audit, and packaged-artifact license/SBOM audit.
`pnpm scan:secrets` scans the complete Git history. For a targeted rerun after
a build, invoke the offline local acceptance directly:

```sh
node scripts/acceptance/local-offline-smoke.mjs
```

That harness fences all non-loopback `fetch` calls and proves MCP, hooks,
session mining, folders, quarantine, backup, restore and vector rebuild in one
fresh local runtime. The same workspace and macOS ARM64 package gates are
configured in hosted CI; an immutable hosted run remains a public-repository
acceptance gate.

## Public history and private-source hygiene

Use your normal public Git identity. Signed commits are welcome. Contributor
names, public email choices, and commit signatures are normal public project
metadata and are not treated as application secrets.

The zero-trace policy instead protects credentials, real source content,
private infrastructure, machine paths, donor-only identifiers, and
reconstructable fragments in tracked content and every reachable revision.
Before handing off a release candidate, run both the negative fixtures and the
real-history scan:

```sh
pnpm zero-trace:test
pnpm zero-trace
```

Maintainers also keep project-specific identifiers in a non-empty,
newline-delimited file outside the repository and artifacts. The file must stay
local and uncommitted. Publication requires both the fail-closed publication
flag and an absolute path to that file:

```sh
MEMORY_CORTEX_PUBLICATION=1 \
  MEMORY_CORTEX_DENYLIST_FILE=/absolute/path/to/local-publication-denylist.txt \
  pnpm zero-trace
```

When that variable is set, zero-trace applies each fixed-string entry to the
working tree and every commit reachable from any ref. It also normalizes source
lines so a private identifier cannot evade the gate by being reconstructed from
quoted or punctuation-separated fragments. Contributors who do not possess
the private maintainer list still run the generic patterns; that does not
substitute for the maintainer's final release scan.

Maintainers may squash a pull request when a compact public history is useful,
but squashing is not a privacy control. Final publication scans cover the
complete history that will actually be reachable after merge.

## Change requirements

- Follow the dependency direction in `ARCHITECTURE.md`.
- Add failure-first tests for behavior changes.
- Use synthetic fixtures only. Never adapt real messages, documents, credentials, account identifiers, or machine paths into tests.
- Never commit a complete secret canary. Negative tests must construct canaries at runtime from separate fragments.
- Add or update adapter conformance tests when changing a port.
- Preserve the cloud/local parity matrix. A provider-specific exception must
  be explicit and must not change the shared MCP contract.
- Local lifecycle mutations must participate in the per-install durable lock;
  config, runtime, client and scheduler state may not be mutated independently.
- Backups and restores must stream. Do not add an array or JSON manifest that
  grows with corpus or object count.
- Folder onboarding and replacement policy require preview/consent; the bound
  policy of an installed Phase 2 connector is immutable. Destructive content
  changes require one-shot approval; disconnect must use durable retirement
  rather than config deletion. A retired connector ID is install-global and
  can never be reused in another space in the same installation.
- Update documentation in the same change when behavior or a public contract changes.
- Keep commits focused and use imperative commit subjects.

## Pull requests

A pull request should explain the problem, the chosen boundary, test evidence, security or privacy impact, and rollback considerations. Mark incompatible contract changes explicitly and include the corresponding version transition.

By submitting a contribution, you agree that it is licensed under Apache-2.0 and that you have the right to submit it.

## Security reports

Do not open a public issue for a suspected vulnerability. Follow `SECURITY.md`.
