# Historical public source audit

- Audit date: 2026-07-19
- Candidate: unpublished one-commit snapshot root
- Decision: **NO-GO for repository visibility change**

This record applies only to the unpublished July 19 snapshot. It is preserved
as historical evidence and is not proof for the current development tree or a
future public repository. Every count and scan result below must be regenerated
for the exact final snapshot before publication.

The reviewed source has no confirmed credential exposure, dependency
vulnerability, or static-analysis security finding. The private development
lineage does contain reconstructable private source identifiers, so it must
never become reachable from the public repository. A new one-commit snapshot
root has been generated and passes the external private-denylist scan in a
fresh single-branch clone. Publication remains blocked until that clean root is
the only public lineage and the external GitHub controls close.

## Evidence collected

| Gate | Result |
| --- | --- |
| Full workspace CI, local | Passed on Node `22.23.1` and pnpm `10.32.1` |
| GitHub-hosted CI | Blocked before step 1 by the account's payment or Actions spending-limit gate; rerun required after that external gate is cleared |
| TypeScript tests | 1,177 passed, 9 skipped |
| Cloudflare workerd tests | 39 passed |
| Contract tests | 22 passed |
| Native Swift tests | 36 passed |
| 512 MiB streamed backup gate | Passed; 21.95 MiB peak RSS growth against a 64 MiB budget |
| Markdown links | 92 files checked; all resolved |
| Gitleaks, baseline private development lineage | 36 commits, 7.13 MB scanned, 0 leaks |
| Gitleaks, clean snapshot root | 1 commit, 6.94 MB scanned, 0 leaks |
| Gitleaks, source directory | 125.34 MB scanned, 0 leaks |
| TruffleHog, baseline private development lineage | 2,591 chunks, 0 verified and 0 unverified secrets |
| TruffleHog, clean snapshot root | 1,214 chunks, 0 verified and 0 unverified secrets |
| Semgrep JavaScript/TypeScript | 74 rules over 401 files, 0 findings |
| Dependency audit | No known vulnerabilities at the configured threshold |
| Distributed-component licenses | 19 expressions allowed and noticed |
| Reproducible package artifacts | CLI and connector SDK packed twice with byte-identical output |

The generic zero-trace gate passes. The required external maintainer denylist
correctly fails on normalized fragments in the private development lineage and
passes on the one-commit snapshot root. This is a useful distinction: secret
scanners answer whether known credential patterns are present, while the
private denylist enforces the stronger clean-room privacy contract.

## Credential-specific finding

No Cloudflare API token, Access secret, account credential, private key, JWT,
or model-provider key was detected in the source, reachable history, reviewed
media metadata, generated package contents, SBOMs, or application strings.

The implementation also keeps credential classes separate:

- temporary Cloudflare provisioning tokens use masked TTY input and
  process-local memory;
- long-lived client credentials use macOS Keychain or Linux Secret Service;
- worker and provider secrets use Cloudflare encrypted secret facilities; and
- credentials are excluded from config, journals, diagnostics, and backups.

These controls reduce publication risk but do not replace scanning. A token
that ever reaches a commit, artifact, issue, workflow log, or chat must be
revoked or rotated even if the current tree is later cleaned.

## Publication blockers

### P1: keep the private lineage unreachable

At least one source line in the private development lineage reconstructs
entries from the private maintainer denylist by joining string fragments. The
prior literal scanner missed this. The current normalized scanner catches it.
The prepared snapshot root contains none of those fragments.

Required resolution:

1. publish the reviewed snapshot root into a brand-new canonical public
   repository;
2. keep the current private repository private as the active engineering
   archive;
3. verify that no old branch, tag, pull-request ref, note, release artifact, or
   cache is reachable from the public repository; and
4. clone the public URL into a fresh directory and rerun the generic and
   private-denylist gates against every reachable ref.

A force-push of the default branch alone is insufficient when other remote or
pull-request refs may retain the old objects. The safest path is a new public
repository created directly from the clean snapshot root.

### P1: canonical public identity

The final repository owner and slug are not frozen. Nonexistent placeholder
URLs were removed from package and issue metadata rather than published as
broken security or support routes. The canonical URL must be chosen before npm
metadata, trusted publishing, or public-clone evidence can pass.

### P1: GitHub controls

Before visibility changes, maintainers must enable and verify:

- private vulnerability reporting;
- protected default-branch rules and required checks;
- force-push and branch-deletion prevention;
- secret scanning and push protection where available; and
- the intended Issues, Discussions, Wiki, and Projects posture.

GitHub-hosted CI must also be rerun successfully. On the audit date GitHub
refused to start every job because the account reported a failed payment or an
Actions spending-limit issue. No workflow step executed in that run, so it is
an external publication blocker rather than evidence of a source failure.

### Separate binary and package gates

The current macOS source build is ad-hoc signed and is not a public binary.
Developer ID signing, hardened runtime, notarization, stapling, Gatekeeper on a
clean Mac, update-channel design, and signed checksums remain required.

npm registry ownership, canonical repository metadata, trusted-publisher
configuration, provenance, and clean public installation remain unproven.

## Release-surface verdicts

| Release surface | Verdict | Reason |
| --- | --- | --- |
| Public source visibility | **NO-GO** | Clean root is not yet the sole public lineage; external GitHub gates remain |
| npm CLI | **NO-GO** | Registry, canonical metadata, provenance, and public install unproven |
| npm connector SDK | **NO-GO** | Same publication gates as the CLI |
| macOS binary | **NO-GO** | Not Developer ID-signed or notarized |
| Cloud quickstart support | **NO-GO** | Independent-account qualification remains open |
| General availability | **NO-GO** | Source preview is not a support commitment |

## Decision rule

The repository may become a public **source preview** only after the history,
canonical-identity, GitHub-control, fresh-clone, and live-install separation
gates pass. That decision does not publish npm packages, distribute the current
Mac application, or declare general availability.

Use the [publication checklist](PUBLICATION-CHECKLIST.md) for the ordered close
out and [release process](RELEASING.md) for package-specific gates.
