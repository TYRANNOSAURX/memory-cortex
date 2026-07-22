# Deployment operating model

The safest way to use a public Memory Cortex repository is to maintain one
public codebase and keep every live installation outside it. Do not maintain a
secret branch containing credentials or production data.

## The separation model

```mermaid
flowchart TB
  Public["Public source repository"] --> Build["Reviewed versioned build"]
  Build --> Candidate["Synthetic candidate installation"]
  Candidate --> Gate{"Release and recovery gates pass"}
  Gate -->|No| Public
  Gate -->|Yes| Runtime["Installed durable runtime"]
  Runtime --> Personal["Private installation A"]
  Runtime --> Work["Private installation B"]
  Vault["OS credential vault"] --> Personal
  Vault --> Work
  PrivateData["Owner-only data roots"] --> Personal
  PrivateData --> Work
  Backups["Private verified backups"] --> Personal
  Backups --> Work
  Public -. "never contains" .-> Vault
  Public -. "never contains" .-> PrivateData
  Public -. "never contains" .-> Backups
```

The public checkout can be deleted and cloned again without deleting an
installation. A production MCP registration or scheduler must point to an
installed durable runtime, not a temporary package-manager cache or disposable
build directory.

## What belongs where

| Asset | Correct home | Git status |
| --- | --- | --- |
| Portable source, tests, diagrams, synthetic examples | Public repository | Tracked |
| Installed CLI or application engine | Versioned application/runtime directory | Not tracked |
| Installation configuration | Owner-only Memory Cortex state directory | Not tracked |
| SQLite ledgers and vector indexes | Owner-only installation data root | Not tracked |
| Cloud resource IDs and non-secret receipts | Owner-only installation state | Not tracked |
| Provider and connector credentials | macOS Keychain, Linux Secret Service, or provider encrypted secrets | Never tracked |
| Backups and migration evidence | Private backup storage | Never tracked |
| Proprietary connector source | Separate private package repository | Never copied into public core |

A typical local installation uses non-secret configuration and data beneath a
private state root selected by the installer. Exact paths are platform and
installation specific. Use `memory-cortex doctor` and the installer receipts
instead of hand-editing state.

## Cloudflare credential boundary

Memory Cortex treats the broad Cloudflare provisioning token differently from
long-lived runtime credentials.

| Credential | Lifetime | Storage rule |
| --- | --- | --- |
| Cloudflare provisioning API token | One installer operation | Masked TTY to process-local memory only; never accepted in argv, environment variables, config, journals, or logs |
| Cloudflare Access service credentials | Runtime | macOS Keychain or Linux Secret Service on the client host |
| Worker-to-provider secrets | Runtime | Cloudflare encrypted Worker secrets or envelope-encrypted secret storage |
| Local model-provider credentials | Runtime | macOS Keychain or Linux Secret Service |
| GitHub Actions token | One workflow job | GitHub-provided least-privilege token; the default CI does not deploy Cloudflare resources |

The provisioning token should be narrowly scoped, entered only when a cloud
lifecycle operation requires it, and revoked or rotated after provisioning.
Resource identifiers are not authentication secrets, but they still belong in
private installation receipts rather than public examples.

### Cloudflare publication checklist

- Do not add `CLOUDFLARE_API_TOKEN` or equivalent values to repository secrets
  unless a separately reviewed deployment workflow genuinely requires them.
- Do not use `.env`, Wrangler state, shell history, or committed configuration
  as a credential store.
- Keep `.wrangler/`, dotenv files, SQLite files, logs, snapshots, and build
  output ignored and outside release tarballs.
- Scan the current tree, complete Git history, package tarballs, SBOM, and
  generated application bundle before changing repository visibility.
- Review workflow logs for accidental command echoing even when a scanner is
  clean.
- Revoke any credential that ever reached a commit, tag, artifact, issue,
  Actions log, or chat transcript. Removing the current file is not enough.

## Updating live installations from public source

```mermaid
sequenceDiagram
  participant R as Public repository
  participant C as Candidate build
  participant B as Verified backup
  participant L as Live installation

  R->>C: Build exact revision
  C->>C: CI, secret scan, package smoke
  L->>B: Create and verify snapshot
  C->>C: Rehearse update with synthetic or restored test data
  C->>L: Run supported update through durable runtime
  L->>L: Rebuild projections and verify clients
  L-->>R: Record sanitized release evidence
```

Recommended sequence:

1. Pull a reviewed revision without changing the live installation.
2. Run the complete repository gate and build versioned artifacts.
3. Install into a synthetic candidate root and run MCP, hook, backup, restore,
   and uninstall acceptance.
4. Create and verify a fresh live backup.
5. Run the supported `update` path through the installed durable engine.
6. Verify every installation, client registration, scheduler, space, and index.
7. Keep the previous artifact and backup for the documented rollback window.

Never point production directly at a developer checkout and then assume a Git
pull is an upgrade mechanism.

## Private integrations without a private fork

Keep organization-specific source connectors in a separate private package
that depends on `@memory-cortex/connector-sdk`. Run the SDK conformance suite,
pin the reviewed package version, and register it explicitly with the trusted
connector host.

This avoids two diverging copies of the core. Private deployment automation can
also live in a separate operations repository, but it should contain only
non-secret policy and references. Secret values still belong in the vault or
deployment provider.

## Operational rule

Public source is replaceable. Live state is durable. Credentials are neither
source nor state and must stay in their dedicated secret systems.
