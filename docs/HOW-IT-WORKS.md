# How Memory Cortex works

This guide explains the product lifecycle without requiring knowledge of the
package graph. See [ARCHITECTURE.md](../ARCHITECTURE.md) for code boundaries and
the [threat model](THREAT-MODEL.md) for adversarial detail.

## 1. Sources become reviewable memory

```mermaid
flowchart LR
  Source["Approved source or agent session"] --> Normalize["Normalize complete source"]
  Normalize --> Gate{"Secret and policy gate"}
  Gate -->|Suspect| Quarantine["Quarantine sanitized metadata"]
  Gate -->|Accepted| Chunk["Chunk with source identity"]
  Chunk --> Exact["Exact index"]
  Chunk --> Embed["Embedding adapter"]
  Embed --> Semantic["Semantic index"]
  Chunk --> Extract["Fact extraction adapter"]
  Extract --> Evidence{"Evidence validation"}
  Evidence -->|Refused| Audit["Sanitized refusal record"]
  Evidence -->|Accepted| Review["Lower-authority review queue"]
  Review -->|Promote| Ledger["Append-only fact ledger"]
  Manual["Deliberate user memory"] --> Ledger
  Ledger --> Exact
  Ledger --> Semantic
```

The secret gate receives the complete normalized source. It runs before the
source is chunked, embedded, sent to an extraction model, or written into a
search index. Provider output is untrusted and must match exact source evidence
before it can become a review candidate.

## 2. An agent receives only its space

```mermaid
flowchart TB
  ClientA["MCP client A"] --> ServerA["MCP process bound to Space A"]
  ClientB["MCP client B"] --> ServerB["MCP process bound to Space B"]
  ServerA --> CoreA["Space-scoped application services"]
  ServerB --> CoreB["Space-scoped application services"]
  CoreA --> StoreA["Space A ledger and projections"]
  CoreB --> StoreB["Space B ledger and projections"]
  ServerA -. "cannot select B in tool arguments" .-> Blocked["Denied"]
  ServerB -. "cannot select A in tool arguments" .-> Blocked
```

The installer creates one MCP registration per space. Authentication or local
process composition establishes the space before tool handling begins. A tool
payload cannot choose another space.

## 3. Claude Code can retrieve and learn automatically

```mermaid
sequenceDiagram
  participant U as User
  participant C as Claude Code
  participant H as Memory hooks
  participant M as Memory Cortex
  participant Q as Review queue

  U->>C: Submit a prompt
  C->>H: UserPromptSubmit
  H->>M: Retrieve trusted relevant context
  M-->>H: Space-bound facts and provenance
  H-->>C: Bounded context injection
  C-->>U: Respond with current context
  C->>H: SessionEnd
  H->>M: Queue scrubbed session source
  M->>M: Extract and validate candidates asynchronously
  M->>Q: Add lower-authority candidates
```

Prompt retrieval is bounded and fail-open: a memory outage must not prevent the
agent from answering. Session mining is asynchronous. Claude Desktop, Codex,
Cursor, and generic MCP clients use the tool surface but do not receive Claude
Code lifecycle hooks.

## 4. Corrections preserve history

```mermaid
stateDiagram-v2
  [*] --> Candidate: extracted with evidence
  Candidate --> Active: promoted
  Candidate --> Rejected: rejected
  Active --> Superseded: corrected by a new fact
  Superseded --> Active: new head remains current
  Active --> Retracted: tombstone appended
  Rejected --> [*]
  Retracted --> [*]
```

The current view can change, but the history is not silently overwritten.
Optimistic revisions prevent a stale editor from replacing a newer head.

## 5. Local and cloud modes share behavior

```mermaid
flowchart LR
  Agent["Claude or MCP agent"] --> MCP["Space-bound MCP host"]
  Hooks["Claude Code hooks"] --> Core["Portable core"]
  MCP --> Core
  Core --> Ports["Versioned ports"]
  Ports --> Local["Local composition"]
  Ports --> Cloud["Cloudflare composition"]
  Local --> LocalStores["SQLite, FTS5, sqlite-vec, filesystem"]
  Local --> LocalModels["Ollama, Codex CLI, compatible endpoints"]
  Cloud --> CloudStores["D1, Vectorize, R2, Durable Objects"]
  Cloud --> CloudModels["Workers AI or Codex hybrid"]
```

The compositions differ at the adapter boundary. Ledger behavior, provenance,
space rules, MCP schemas, backup framing, and conformance expectations remain
portable.

## 6. Backups are recovery inputs, not credential bundles

```mermaid
flowchart LR
  Live["Live canonical state"] --> Snapshot["Streamed verified snapshot"]
  Snapshot --> Inspect["Read-only verify and preview"]
  Inspect --> Digest["Snapshot + config + target approval digest"]
  Digest --> Approve{"Operator approves exact digest"}
  Approve -->|No| Stop["No mutation"]
  Approve -->|Yes| Restore["Restore into an empty target"]
  Restore --> Rebuild["Rebuild derived projections"]
  Rebuild --> Probe["Health and isolation probes"]
  Probe --> Activate["Publish recovered installation"]
```

Snapshots contain private memory and must be protected. They do not contain
Keychain, Secret Service, or model files. Activation fails closed until every
space has rebuilt current projections and passed the required probes.

## Next steps

- [Try the source build](DEMO.md)
- [Choose a deployment operating model](DEPLOYMENT-OPERATING-MODEL.md)
- [Connect an MCP client](MCP-CLIENTS.md)
- [Review security boundaries](THREAT-MODEL.md)
