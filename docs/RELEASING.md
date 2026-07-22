# Release process

This is the maintainer runbook for Phase 4. It prepares and verifies a release;
it does not authorize publication. `npm publish`, a public repository, a Git
tag, and a GitHub release occur only after a maintainer records an explicit
go decision. The current decision is recorded in
[Phase 4.5 go/no-go](acceptance/PHASE-4.5-GO-NO-GO.md).

## Release invariants

- Build from a clean, reviewed commit on the protected release branch.
- Use Node.js `>=22.13.0 <23` and pnpm `10.32.1` from the lockfile.
- Publish only `memory-cortex` and `@memory-cortex/connector-sdk`. Workspace
  implementation packages remain private unless a later release plan says
  otherwise.
- Package files come from their declared `files` allowlists. The CLI includes
  its Apache license, notices, CycloneDX SBOM, and bundled-runtime hashes.
- Both public packages use version `1.0.0` for the v1 release and declare public
  access plus npm provenance.
- Public contributor identities and signed commits are allowed. Zero-trace
  protects private source identifiers, credentials, machine paths, and
  reconstructable fragments in content and reachable history.
- Do not place npm tokens, provider credentials, source content, or release
  secrets in a command argument, file, log, issue, or release body.

## Phase 4.3 package freeze

Before the package freeze, update these version surfaces in one reviewed
change:

1. `packages/cli/package.json` version to `1.0.0`, remove `private` if present,
   and set `publishConfig.access=public` and `publishConfig.provenance=true`.
2. `packages/connector-sdk/package.json` version to `1.0.0` and confirm the
   same publish configuration.
3. Choose the final public repository namespace and add complete `homepage`,
   `repository`, and `bugs` metadata to both public packages. Source-preview
   packages intentionally omit unresolved placeholder URLs.
4. Regenerate any CLI-embedded package metadata, SBOM, notice, and public SDK
   API snapshots through their existing build commands.
5. Update source-tarball examples that include a literal prerelease filename.
6. Update `CHANGELOG.md`, the release-notes draft, `SECURITY.md` supported
   versions, and migration notes from the frozen commit.
7. Regenerate and commit the lockfile only if metadata/dependency changes
   require it. A version-only package edit should be checked for lockfile
   importer drift.

Do not publish a package name merely because `npm view` returns no current
package. Registry ownership and organization access must be verified by the
release operator while authenticated to the intended npm organization.

## Source and package gates

Run from a clean checkout with the private project denylist supplied out of
tree:

```sh
export PATH=/opt/homebrew/opt/node@22/bin:$PATH
corepack enable
corepack pnpm install --frozen-lockfile
corepack pnpm run ci

MEMORY_CORTEX_RELEASE_VERSION=1.0.0 \
MEMORY_CORTEX_RELEASE_REPOSITORY=https://github.com/OWNER/REPOSITORY \
  node scripts/acceptance/release-package-artifacts.mjs
```

Also run the history scanners using their installed tools:

```sh
MEMORY_CORTEX_DENYLIST_FILE=/absolute/private/denylist.txt \
  corepack pnpm zero-trace
corepack pnpm scan:secrets
```

The release-package gate packs the CLI and SDK twice, checks public metadata,
enforces file allowlists, rejects workspace runtime dependencies and lifecycle
install scripts, and requires byte-identical tarballs. It deliberately reports
registry ownership, npm provenance attestation, and publication as external or
not performed. Existing package-specific gates still prove the CLI lifecycle,
SBOM/notices/native hash, public SDK API snapshot, outside-workspace install,
connector template, and trace scan.

Archive the exact two tarballs and record SHA-256, npm integrity, SBOM, notices,
source commit, Node version, pnpm version, OS, and architecture in the release
evidence. Compare the archived bytes to the bytes later uploaded by the
registry; a source rebuild with merely equivalent output is insufficient.

## Phase 4.2 clean-environment matrix

Run the bounded same-host source drill before dispatching the external matrix:

```sh
corepack pnpm test:phase42-rc
```

That runner deliberately reports `phase42Decision: "no-go"` unless the
external cells below have separate recorded evidence. A successful local run
must not be promoted into clean-machine, cloud, live-provider, or prior-RC
evidence.

Every hard launch gate must pass twice from immutable clean environments. The
minimum v1 matrix is:

| Path | Required environment evidence |
| --- | --- |
| Local exact-only | Fresh supported macOS ARM64 and Linux x64; package install, init, MCP write/read, doctor, verify, update, backup, restore, uninstall, residue audit |
| Local Ollama | Fresh supported platform with the documented models already downloaded; network-disabled write, retrieval, folder ingest, mining, backup, restore, rebuild, update, uninstall |
| Local Codex hybrid | Fresh supported platform with an existing Codex login; prove scrubbed extraction path and disclose that it is online |
| Cloud | Fresh independent Cloudflare account/zone with exact prerequisites; exact-only and semantic profile, cross-space isolation, backup/scratch restore, update/rollback, connector revocation, uninstall |
| MCP clients | Claude Code, Codex, Claude Desktop, Cursor, and generic stdio smoke; hooks claimed only for Claude Code |
| Connector sandboxes | Pagination, throttle, reauth, permission loss, redirect policy, cursor recovery, authoritative deletes, and provider outage for every launch connector |

Include corrupted backup, partial install, network/provider outage, rollback,
rapid reconciler calls, secret canary, identical-ID cross-space probes, and a
large restore. Record skipped cells as no-go, not as implicit success.

RC-1 must archive its binary, database seed, core backup, and local snapshot.
RC-2 or later must perform upgrade and rollback against that real earlier RC.
The checked-in format fixture is not prior-release evidence.

## Security and community gates

Before go/no-go:

- no critical or high finding is open;
- independent adversarial review covers spaces, authentication, connector
  endpoints, installer/client mutation, MCP, backup/restore, dashboard, and
  local services;
- dependency and license audits pass and the reviewed SBOM matches the package;
- private vulnerability reporting, issue templates, contribution policy,
  support boundaries, and code of conduct are enabled and reviewed;
- least-privilege npm/GitHub release credentials are short-lived or OIDC-based;
- repository branch protection and required checks are active; and
- an uninvolved reader completes both quickstarts without private help.

## Publication order

Only after the signed-off go record:

1. Confirm the npm scope/package ownership and OIDC trusted-publisher settings.
2. Publish the reviewed SDK tarball, then the CLI tarball, using provenance.
3. Verify registry metadata, provenance, tarball checksum, exports, and
   `npx --yes memory-cortex init` from a clean machine.
4. Push the reviewed public history.
5. Create and verify a signed annotated tag `v1.0.0`.
6. Create the GitHub release from the reviewed notes and attach checksums, SBOM,
   notices, evidence index, and migration notes.
7. Repeat clean install/verify/uninstall using only public artifacts.
8. Monitor security reports, installer failures, provider drift, and package
   integrity without collecting product telemetry.

If any uploaded byte, provenance record, version, or checksum differs from the
reviewed artifact, stop. Deprecate the bad package version if necessary; never
silently replace an immutable registry artifact.

## Current unproven gates

As of this draft, the following are not release evidence:

- npm package-name ownership and trusted-publisher configuration;
- npm publication or provenance attestation;
- a public repository, protected branch, tag, or GitHub release;
- two clean-machine runs on each supported OS/architecture;
- a real prior-RC upgrade and rollback;
- fresh independent Cloudflare and live connector-provider sandboxes;
- final independent adversarial and community documentation reviews; and
- explicit maintainer approval to publish.

Any one of these remaining open keeps Phase 4.5 at **no-go**.
