# Phase 4.1 security and supply-chain acceptance

> **Historical evidence:** This record preserves the policy and commands used
> at the Phase 4.1 checkpoint. The former signed-history rejection has been
> superseded by the current public contribution and zero-trace policy.

Date: 2026-07-19

Status: **reviewed-source gate passed; public release remains no-go**. No
critical or high-severity finding is open in the reviewed source candidate.
The source-built CLI and connector SDK artifacts are reproducible and passed
their package policy checks. No package has been published, so registry
ownership, npm provenance, and equality of published bytes remain external
release gates rather than implied successes.

## Review scope and method

This adversarial pass concentrated on the Phase 3 additions and their contact
with the existing high-risk boundaries: connector authentication, endpoint
pinning, redirects and destructive behavior; connector instance provenance;
dashboard ambient-space authorization and browser controls; D1 migrations;
local filesystem reads; third-party network fetches; installer/package
contents; MCP-facing package lifecycle; backup/upgrade claims; secret and
identity residue; dependencies, licenses, SBOM, and release metadata.

The review combined source inspection, negative tests, real local workerd/D1
execution, static analysis, full-history scanners, current-tree and built-file
scanners, and reproducible tarball construction. Synthetic tests and source
review are not described as live provider, independent-account, published
registry, or external-human evidence.

## Findings and disposition

| ID | Severity | Finding | Disposition and evidence |
| --- | --- | --- | --- |
| MC-4.1-01 | High | CalDAV and JMAP `authenticate()` initially returned `ready` without proving that the configured credential could access the configured source. | **Fixed.** CalDAV now performs a bounded, pinned `sync-collection` REPORT probe; JMAP performs bounded Session discovery and validates the configured account and capabilities. Both refresh once on 401, then return `reauth-required`; 403 remains `permission-denied`, cancellation occurs before I/O, and the probe does not advance connector state. Direct tests and public conformance now exercise the real connectors. |
| MC-4.1-02 | High | D1 migration SQL and its marker were separate effects, allowing an interruption or lost response to leave schema and catalog state inconsistent. | **Fixed.** Trusted catalog SQL is split into prepared statements and applied with all version markers in one D1 `batch()` transaction. Failed statements roll back schema and markers. A simulated post-commit response loss is recoverable only when the persisted version, step IDs, and checksums exactly match the requested plan; drift fails closed. Real workerd tests prove rollback and recovery. Plans are capped at 40 statements and each statement at 100,000 UTF-8 bytes. Cloudflare documents `batch()` transaction rollback in the [D1 Worker binding API](https://developers.cloudflare.com/d1/worker-api/d1-database/) and the statement ceiling in [D1 limits](https://developers.cloudflare.com/d1/platform/limits/). |
| MC-4.1-03 | Medium | New synthetic tests contained literal email-shaped and URL-userinfo strings, causing the deliberately strict zero-trace policy gate to fail. These were synthetic, not real identities or credentials. | **Fixed without weakening the scanner.** The stimuli are constructed at runtime. Connector behavior is unchanged; the seeded negative scanner test and full zero-trace scan both pass. |
| MC-4.1-04 | Medium in the documented example boundary; high if exposed to an adversarial writer | The standalone local-folder example rejects static symlinks and traversal and uses `O_NOFOLLOW` for the final file, but ordinary portable Node path APIs cannot make intermediate directory traversal race-free against concurrent rename/symlink replacement. | **Accepted restricted boundary, not claimed solved.** The example README now limits use to an owner-controlled, non-adversarial tree and requires OS isolation/permissions when another process can mutate it. It is not a sandbox. A production claim for adversarial trees requires directory-descriptor/openat-style traversal or a native isolation boundary. |
| MC-4.1-05 | Medium in the documented example boundary; high if presented as network-level SSRF protection | The third-party RSS example rejects literal IPs, local names, credentials, fragments, non-HTTPS targets, non-default ports, and non-allowlisted continuation hosts, but standard Fetch does not expose DNS resolution or the connected peer address. DNS rebinding or a public hostname resolving privately remains possible. | **Accepted restricted boundary, already disclosed.** The README and Phase 3.5 record require egress controls. The example does not claim network-level SSRF safety and must not be deployed with access to private/metadata networks without an address-validating transport or network policy. |

Open counts at this gate: **critical 0, high 0, medium 2 restricted and
documented, low 0**. The two medium residuals are outside their documented
trusted/example operating boundaries; expanding either boundary reopens the
finding.

## Exact verification evidence

Final security-sensitive code tests were qualified with Node `v22.23.1` where
the runtime version matters.

| Gate | Result |
| --- | --- |
| D1 adapter typecheck/unit | Passed; 8 files, 62 tests |
| Real workerd/D1 suite | Passed; 3 files, 22 tests, including migration rollback and response-loss recovery |
| CalDAV | Passed; 12 tests, 1 opt-in live test skipped |
| JMAP | Passed; 17 tests, 1 opt-in live test skipped |
| Notion | Passed; 18 tests, 1 opt-in live test skipped |
| Slack | Passed; 25 tests, 1 opt-in live test skipped |
| Dashboard | Typecheck/build passed; 14 tests passed. Tests cover ambient space, capabilities, exact origin, CSRF, request/response bounds, fixed errors, mutation denial, CSP guidance, forbidden storage imports, and absence of browser persistence/telemetry. |
| Targeted lint/format | ESLint passed with zero warnings; Prettier check passed for every Phase 4.1-touched source, test, and document |
| Zero-trace regression | `pnpm zero-trace:test` passed; seeded identifier, secret, signed-history, and historical-denylist failures were detected |
| Zero-trace current tree/history | `pnpm zero-trace` passed: clean |
| Gitleaks | Full Git history: 30 commits / 5.14 MB, no leaks. Current tree: 15.97 MB, no leaks. Selected built artifacts: 16.10 MB, no leaks. |
| TruffleHog 3.95.9 | Full Git history: 1,865 chunks / 5,127,434 bytes, 0 verified or unverified secrets. Final pre-freeze source tree: 1,127 chunks / 7,526,002 bytes, 0. Selected built artifacts: 767 chunks / 7,287,226 bytes, 0. Scans used `--no-verification` and included verified, unknown, and unverified results, so a fake/offline token could not disappear merely because an API rejected it. |
| Semgrep Community | 84 TypeScript/Node/OWASP rules across 148 Phase 3/security-boundary targets, 0 findings |
| Dependency audit | `pnpm audit --audit-level high`: no known vulnerabilities found |
| License/SBOM audit | Passed; 19 distributed component license expressions allowed and present in notices; CycloneDX 1.5 graph/native hashes validated by package policy |
| Installed package smoke | Passed under Node `v22.23.1`: bundled CLI, platform native optional dependency, trace scan, reproducible rebuild, and local init/verify/uninstall lifecycle |

The artifact gate packed each public artifact twice and required byte identity,
public metadata, file allowlists, no lifecycle install scripts, no workspace
runtime dependencies, legal files, and the intended export map:

| Reviewed artifact | SHA-256 | Files | Packed bytes | Result |
| --- | --- | ---: | ---: | --- |
| `memory-cortex-1.0.0.tgz` | `ef2cfd98511050d052e364f55be6e7e6307ec322c67c88d2c801a53451b6b3d8` | 9 | 825,013 | Reproducible |
| `memory-cortex-connector-sdk-1.0.0.tgz` | `da062779844ff77a7ae405e0abfa4f3e1fc596cf7cbeff606690f5c289a76793` | 54 | 66,233 | Reproducible |

The built-artifact identity scan found one email address only in a required
third-party copyright attribution inside `THIRD_PARTY_NOTICES.txt`; it is not
a project identity, credential, fixture, or runtime value. Package policy
separately validates the notice inventory.

## Supply-chain and disclosure posture

- Public packages declare Apache-2.0, exact release metadata, Node
  `>=22.13.0 <23`, public access, and npm provenance intent.
- The CLI carries the license, third-party notices, CycloneDX SBOM, bundled
  runtime graph, binary hash, and optional native binary hash.
- CI has top-level `contents: read` only and checks out complete history for
  the secret job. There is intentionally no release workflow or long-lived npm
  token template before trusted-publisher ownership is verified.
- Cloud provisioning permissions and provider connector read scopes are
  documented as least-privilege sets. Temporary cloud credentials are masked,
  process-local, and excluded from arguments, environment, config, journals,
  logs, and runtime resources.
- `SECURITY.md` defines private-beta reporting and current supported scope. The
  issue-template security link points to GitHub private advisories, but the
  repository owner must enable and test private vulnerability reporting before
  public distribution. No released-version support table is claimed while no
  release exists.

## External and unproven gates

These are not source findings and were not silently converted into passes:

1. An out-of-tree private project-specific denylist was supplied in the local
   pre-freeze run and current-tree/history scanning passed. It must be repeated
   against the final frozen commit and its result retained; the denylist itself
   remains private and outside the repository.
2. npm scope/package ownership, OIDC trusted-publisher configuration,
   provenance attestation, publication, and comparison of registry-downloaded
   bytes to the reviewed tarballs are unproven.
3. The public GitHub repository, protected branch/required checks, hosted
   immutable CI artifacts, enabled private vulnerability reporting, signed
   release tag, and GitHub release do not yet exist as evidence.
4. Two clean runs on every supported OS/architecture, including Linux Secret
   Service and native-package qualification, belong to Phase 4.2 and are open.
5. A fresh independent Cloudflare account, live Slack/Notion/CalDAV/JMAP and
   existing Graph/Gmail/IMAP provider sandboxes, and the dashboard behind its
   real TLS/authentication proxy remain unproven. Every skipped live connector
   test is a no-go matrix cell, not a pass.
6. Upgrade/rollback against a real archived earlier RC is unproven; the
   checked-in compatibility fixture is not historical-binary evidence.
7. A genuinely external human adversarial review, human screen-reader review,
   uninvolved quickstart attempt, and community documentation review remain
   open. This pass is an independent agent review inside the build effort, not
   a substitute for those external checks.
8. Explicit maintainer approval to publish has not been given.

## Decision

Phase 4.1's local reviewed-source criteria are satisfied: the two high findings
were closed, no critical/high finding remains open, source/history/build secret
scans are clean, dependency/license/SBOM gates pass, and source-built public
artifacts are reproducible. Public launch remains **no-go** until the external
gates above and the Phase 4.2 release-candidate matrix are completed. A later
change to authentication, migration execution, filesystem/network trust
boundaries, package contents, or lockfile invalidates this record and requires
the relevant gates to be rerun.
