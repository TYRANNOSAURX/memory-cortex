# Security policy

Memory Cortex handles durable user context and must be treated as a security-sensitive system.

## Reporting a vulnerability

Use GitHub's **Security** tab and choose **Report a vulnerability**. Do not
disclose a suspected vulnerability in an issue, discussion, pull request, or
test fixture. Private vulnerability reporting must be enabled and verified
before repository visibility changes; if the private form is unavailable, do
not post the report publicly.

Include the affected revision, deployment mode, reproduction steps using synthetic data, expected impact, and any known mitigation. Do not include real credentials, source content, account identifiers, or database exports.

Maintainers will acknowledge a complete report, assess severity, coordinate a fix and disclosure window, and credit the reporter when requested. Response timing depends on severity and available maintainers; no service-level guarantee is implied.

## Supported versions

The project has not published a supported package or binary release. Security
fixes currently apply to the default source-preview branch. A supported-version
table will be added when the first supported release is published.

## Security invariants

- Authentication establishes identity, authority, and space; request payloads do not.
- Every durable key and backend operation is space-scoped.
- Complete normalized connector and mined-session sources are scrubbed before
  chunking or persistence. Interactive memory mutations are deliberate writes,
  not a secret-vault path.
- Ledger history is append-only and provenance-rich.
- Backups are streaming and integrity checked. Cloud restore remains a Phase 1
  scratch verification; local restore writes only to an empty target and
  requires a no-write `--activate` preview plus exact
  snapshot/configuration/target-bound `--approve DIGEST --yes`, fresh snapshot
  verification at approval time, and all-space projection reconciliation before
  a recovered installation can serve MCP. Interrupted activation resumes only
  through a private journal and content-bound target ownership marker matching
  the same snapshot, configuration, target and approval.
- Local backup shares the durable per-install lifecycle lease with folder add
  and retirement, preventing recovery metadata from racing the canonical
  connector state captured in the snapshot.
- Runtime resources do not retain installation credentials.
- Local config and data are owner-only and reject links, shared ownership, and
  unsafe modes. Provider keys live only in Keychain or Secret Service and are
  excluded from backups. Native credential helpers use absolute system paths,
  no shell, and a 60-second process-group timeout.
- Local doctor requires vault access and valid key shape for every configured
  compatible-provider credential. It does not claim online provider
  acceptance; revoked or otherwise wrong but shape-valid keys are replaced only
  through the explicit masked `--reenter-provider-auth` flow.
- Folder disconnect removes current projections through canonical ledger
  deletes and permanently retires the connector ID across the entire local
  installation, not just its former space. Sanitized append-only history
  remains; uninstall and disconnect are not hard-erasure operations.
- Secrets, real user data, and complete secret canaries are prohibited in the repository and build artifacts.
- Public contributor identities and signed commits are allowed. A private
  project-specific denylist is scanned against the current tree, normalized
  source fragments, and every reachable revision; the denylist is never
  committed or packaged.

Changes that weaken an invariant require an explicit architecture and threat-model review.

Local SQLite, objects, and snapshots are not application-level encrypted.
Operators should enable full-disk encryption and treat both the live data root
and backups as sensitive even after the mandatory scrubber has run. Secret
detection reduces risk but cannot recognize every possible future format.

## Credential handling

Memory Cortex is not a credential vault. Do not deliberately save passwords,
tokens, private keys, recovery codes, or session cookies as memories.

- A Cloudflare provisioning token is accepted only through a masked TTY. It is
  rejected in command arguments, environment variables, configuration,
  journals, and logs; the process-local copy is discarded after the operation.
- Long-lived Cloudflare Access, model-provider, and connector credentials are
  stored in macOS Keychain, Linux Secret Service, or Cloudflare's encrypted
  secret facilities according to deployment mode.
- Configuration and backups contain references and non-secret recovery
  metadata, not operating-system credential-vault values.
- Resource identifiers are not authentication secrets, but installation
  receipts still belong outside the public source repository.
- Any credential that reaches Git history, an artifact, workflow log, issue,
  or chat must be revoked or rotated. Removing the current file is not enough.

JavaScript connectors currently execute as trusted same-user code inside the
connector host. The SDK conformance runner validates behavior and compatibility;
it is not a sandbox, signature authority, or malware review. Install only
reviewed connectors and grant the least provider scope they need.

See the [deployment operating model](docs/DEPLOYMENT-OPERATING-MODEL.md) and
[threat model](docs/THREAT-MODEL.md) for the complete boundary.
