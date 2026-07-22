# Phase 4.5 go/no-go

Date: 2026-07-19

## Decision

- **Frozen v1 source candidate: GO.** Commit
  `b81460b14543d1cd49948af05ed6c567e12a5003` is the clean implementation
  candidate. Its complete repository CI, security review, package gates, and
  same-host two-pass release-candidate drill passed.
- **Public v1.0.0 publication: NO-GO.** The remaining launch gates require
  independent machines, accounts, live providers and clients, historical RC
  artifacts, registry/repository administration, and external human review.
  They cannot be replaced by local mocks or source inspection.

No npm package, public repository history, tag, or GitHub release was published
as part of this decision.

## Phase disposition

| Phase | Source/build disposition | Remaining acceptance evidence |
| --- | --- | --- |
| 0: specification | Complete | Product decisions and boundaries are recorded in the repository documentation. |
| 1: cloud mode | Source candidate complete | Two fresh independent Cloudflare account/zone runs, real TLS/auth deployment, and outsider quickstart remain open. |
| 2: local mode | Source candidate complete | Twice-run immutable macOS ARM64 and Linux x64 qualification, real Ollama models, and Codex-hybrid execution remain open. |
| 3: ecosystem | Source candidate complete | Every opted-in live connector sandbox, live MCP client, deployed dashboard, human screen-reader review, and third-party connector-author quickstart remain open. |
| 4.1: security and supply chain | Reviewed-source gate passed; 0 open critical/high findings | Final public-host, trusted-publisher, external-human, and live-boundary evidence remains open. |
| 4.2: release candidate | Clean frozen commit passed both bounded same-host passes | Immutable clean-machine, live service/client, independent cloud, and real prior-RC cells remain open. |
| 4.3: version freeze | Complete in source | Registry ownership and published provenance are unproven. |
| 4.4: launch materials | Complete in source | Public-host settings and uninvolved-reader validation are unproven. |
| 4.5: publication | **NO-GO** | Every hard gate below must close before publication. |

## Green source evidence

- The full repository gate passed on the exact implementation tree: 101 test
  files passed, 5 skipped; 1,075 tests passed, 9 skipped. The skips are
  explicitly live-provider/environment cells and are not counted as release
  evidence.
- Real local Cloudflare runtime tests passed: 22 D1/workerd tests and 17 cloud
  runtime/workerd tests.
- The security review closed both high findings. The final reviewed-source
  count is 0 critical and 0 high, with two medium residuals restricted to and
  disclosed in example trust boundaries.
- Zero-trace, history/current-tree secret scanners, Semgrep, dependency audit,
  license audit, SBOM validation, package allowlists, and reproducible package
  gates passed on the implementation candidate.
- The public CLI and connector SDK each packed byte-identically twice. The
  reviewed package digests are recorded in the
  [Phase 4.1 report](PHASE-4.1-SECURITY-SUPPLY-CHAIN.md).
- The clean frozen commit passed the Phase 4.2 lifecycle twice from separate
  temporary roots on the same host. Both 512 MiB restores streamed 4,097 files
  without whole-corpus buffering and stayed below the 64 MiB RSS budget at
  30.09 MiB and 29.08 MiB growth.
- Corrupted backup and partial-install drills failed closed before target
  publication, cross-space probes remained isolated, the secret canary was
  absent, and owned-runtime uninstall preserved documented user data/config.

## Hard publication no-go gates

1. Run the complete package/lifecycle matrix twice from immutable fresh macOS
   ARM64 environments and twice from immutable fresh Linux x64 environments.
2. Run the supported Ollama profiles with real downloaded models and the Codex
   hybrid profile with an existing login on supported clean platforms. Observe
   the documented offline/online boundaries directly.
3. Run the cloud matrix twice in a fresh independent Cloudflare account and
   zone with the required D1, Vectorize, R2, Access, Worker, and DNS scopes.
4. Run every launch connector sandbox twice: Microsoft Graph, Gmail, IMAP,
   Slack, Notion, CalDAV, and JMAP. Exercise pagination, throttling,
   reauthorization, permission loss, redirect policy, cursor recovery,
   provider outage, and authoritative deletes where supported.
5. Execute the packaged MCP integration twice through Codex, Claude Code,
   Claude Desktop, Cursor, and a generic stdio client. Keep hook support
   explicitly Claude Code-only.
6. Archive a real RC-1 binary, database seed, core backup, and local snapshot;
   then prove a later RC upgrade and rollback against those exact artifacts.
7. Repeat final full-history/current-tree zero-trace, private-denylist,
   Gitleaks, and TruffleHog scans against the publication commit and retained
   artifacts.
8. Verify npm package/scope ownership, least-privilege OIDC trusted-publisher
   configuration, provenance generation, and equality of registry-downloaded
   tarballs to the reviewed bytes.
9. Create the intended public GitHub repository; enable protected branches,
   required checks, private vulnerability reporting, and least-privilege
   release automation; then create the signed annotated tag and release only
   after the other gates pass.
10. Complete an independent adversarial review, a human screen-reader review,
    an uninvolved local/cloud quickstart, and a third-party connector build
    using only public documentation.
11. Obtain and record explicit maintainer approval for publication.
12. After publication, repeat clean install, verify, backup/restore, and
    uninstall using only the public artifacts. Any byte or provenance mismatch
    is a stop condition.

The locally documented credential index contains no launch credentials for
Slack, Notion, CalDAV, JMAP, npm publication, or GitHub release administration;
the available Cloudflare token does not carry the required D1, Vectorize, or
Access scopes. Those checks explain the unrun cells; they do not waive them.

## Publication sequence after a future GO

Follow [the release runbook](../RELEASING.md). In short: close and retain every
matrix cell, verify registry/repository controls, record maintainer approval,
publish the reviewed SDK and CLI tarballs with provenance, compare downloaded
bytes, push the reviewed public history, create the signed annotated tag and
GitHub release, then rerun the public-artifact quickstart and recovery drills.

Until that evidence exists, `v1.0.0` is a locally frozen source candidate, not
a supported public release.
