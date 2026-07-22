# Memory Cortex architecture diagrams

These diagrams describe the supported boundaries without using deployment
secrets, private identifiers, or production data.

## 1. The memory journey

```mermaid
flowchart LR
  Evidence["Approved source or agent session"] --> SecretGate{"Secret and policy gate"}
  SecretGate -->|"Suspected secret"| Quarantine["Sanitized quarantine record"]
  SecretGate -->|"Accepted"| Extract["Chunk, index, and optionally extract facts"]
  Extract --> Authority{"Authority level"}
  Authority -->|"Interactive user"| Ledger["Append-only fact ledger"]
  Authority -->|"Connector or session"| Decisions["Human Decisions queue"]
  Decisions -->|"Approve"| Ledger
  Ledger --> Projections["Exact and semantic projections"]
  Projections --> BoundServer["One MCP server bound to one space"]
  BoundServer --> Agents["Codex, Claude Code, and other MCP clients"]
  Ledger --> App["macOS companion"]
```

The source content is screened before persistence or model extraction.
Lower-authority facts pause for a decision; interactive user writes can become
current immediately. Corrections and retractions append new versions instead
of rewriting history.

## 2. Public source and private live state

```mermaid
flowchart TB
  Repo["Public source repository\ncode, tests, diagrams, synthetic examples"] --> Build["Reviewed versioned artifacts"]
  Build --> Candidate["Synthetic candidate installation"]
  Candidate --> Gate{"CI, scans, backup, restore, and isolation pass?"}
  Gate -->|"No"| Repo
  Gate -->|"Yes"| Runtime["Durable installed runtime"]
  Runtime --> Personal["Private installation: Personal"]
  Runtime --> Work["Private installation: Work"]
  Vault["OS credential vault"] --> Personal
  Vault --> Work
  Data["Owner-only ledgers and indexes"] --> Personal
  Data --> Work
  Backups["Private verified backups"] --> Personal
  Backups --> Work
  Repo -. "never contains" .-> Vault
  Repo -. "never contains" .-> Data
  Repo -. "never contains" .-> Backups
```

The repository can be deleted and cloned again without deleting a live
installation. Production MCP registrations point to the durable runtime, not a
developer checkout. Cloudflare tokens, model-provider credentials, ledgers,
receipts, and backups never belong in Git.

## 3. Space isolation

```mermaid
flowchart LR
  Client["MCP client"] --> PersonalServer["memory-cortex-main-space-1"]
  Client --> WorkServer["memory-cortex-main-space-2"]
  PersonalServer --> PersonalContext["Immutable Personal space context"]
  WorkServer --> WorkContext["Immutable Work space context"]
  PersonalContext --> PersonalLedger["Personal facts and projections"]
  WorkContext --> WorkLedger["Work facts and projections"]
  ToolCall["Tool arguments"] -. "cannot contain space, principal, authority, or credential" .-> PersonalServer
  ToolCall -. "cannot switch context" .-> WorkServer
  PersonalLedger ~~~ Boundary["Isolation boundary"]
  Boundary ~~~ WorkLedger
```

Each configured space is a separate MCP server process with an ambient,
immutable context. The tool schema has no space selector, so prompt content
cannot redirect a call into a different space. Separate installations provide
an even stronger operational and confidentiality boundary.

## 4. Local runtime and native app

```mermaid
flowchart TB
  Checkout["Reviewed source checkout"] --> Pack["Packed CLI artifact"]
  Pack --> Installer["Local lifecycle installer"]
  Installer --> DurableCLI["Versioned durable CLI runtime"]
  DurableCLI --> Registrations["Codex and Claude MCP registrations"]
  DurableCLI --> Scheduler["Owned hooks and scheduler"]
  DurableCLI --> Ledgers["Private local installations"]
  Checkout --> AppBuild["Verified macOS application build"]
  AppBuild --> AppBundle["Memory Cortex.app with bundled GUI bridge"]
  AppBundle --> Ledgers
  AppBundle --> MenuBar["Single menu-bar process and canonical window"]
  Registrations --> Agents["Agent clients"]
```

The app bundle and durable CLI are two artifacts. They must come from the same
reviewed release, but replacing the application alone does not update MCP
registrations, hooks, or schedulers.

## 5. Safe update sequence

```mermaid
sequenceDiagram
  participant R as Reviewed revision
  participant C as Candidate build
  participant L as Live installation
  participant B as Verified backup
  participant A as Native app
  participant M as MCP clients

  R->>C: Build CLI package and app from one revision
  C->>C: Run tests, scans, package smoke, and synthetic lifecycle
  L->>B: Create and verify a fresh snapshot
  C->>L: Run supported update through durable CLI
  C->>A: Verify and replace application bundle
  L->>L: Rebuild projections and verify chain state
  M->>L: Restart and negotiate MCP
  L-->>C: Record sanitized release evidence
```

Never use `git pull` as the live update mechanism. Keep the previous artifact
and verified snapshot for the documented rollback window.

## 6. Correction and retraction history

```mermaid
flowchart LR
  V1["Fact v1\ncurrent"] --> Correct["Correct"]
  Correct --> V2["Fact v2\ncurrent"]
  V1 --> History1["Retained in provenance history"]
  V2 --> Retract["Stop agents using this memory"]
  Retract --> Tombstone["Retraction tombstone\ncurrent state"]
  V2 --> History2["Retained in provenance history"]
```

Retraction is not hard deletion. It changes what agents may use while keeping
the prior value and evidence available for audit and recovery.

## Related documents

- [Architecture](../ARCHITECTURE.md)
- [How it works](HOW-IT-WORKS.md)
- [Deployment operating model](DEPLOYMENT-OPERATING-MODEL.md)
- [Threat model](THREAT-MODEL.md)
- [Native control-plane decision](ADR-0005-native-macos-control-plane.md)
