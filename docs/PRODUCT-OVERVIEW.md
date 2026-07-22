# Product overview

Memory Cortex is a long-term memory layer for Claude and other MCP agents. It
turns deliberate user memories, approved sources, and agent sessions into
durable, searchable facts with provenance and review controls.

The product can run entirely on a laptop or in an operator-owned Cloudflare
account. Agents use the same space-bound MCP contract in either mode.

## The problem it solves

Agent conversations are useful but temporary. Important decisions, names,
preferences, constraints, and project context become scattered across chats,
documents, mailboxes, and local notes. Copying everything into a prompt is
expensive, noisy, and difficult to audit.

Memory Cortex adds a controlled layer between source material and an agent:

- relevant context can be retrieved when it is needed;
- every durable fact keeps its source and history;
- suggested facts remain reviewable before they gain interactive authority;
- spaces prevent unrelated contexts from mixing; and
- suspected secrets are quarantined before indexing or model extraction.

## Product facts

These numbers describe the current source candidate. They are inventory, not
adoption or performance claims.

| Surface | Current source candidate |
| --- | --- |
| Deployment modes | Local and self-hosted Cloudflare |
| Local model profiles | Exact-only, Ollama, Codex hybrid, and OpenAI-compatible |
| MCP tools | 14 memory, provenance, health, and search operations |
| Built-in connector packages | 8: local files, Gmail, Microsoft Graph, IMAP, JMAP, Slack, Notion, and CalDAV |
| Documented MCP clients | Claude Code, Codex, Claude Desktop, Cursor, and generic stdio clients |
| Native companion | macOS menu bar and SwiftUI application source |
| Isolation unit | Any number of immutable, named spaces per installation |
| License | Apache-2.0 |

Connector source exists at different qualification levels. Read the
[connector acceptance record](acceptance/PHASE-3.2-CONNECTORS.md) before
describing a provider integration as production-qualified.

## Four product pillars

### Automatic when the client supports it

Claude Code lifecycle hooks can retrieve trusted context before a response and
queue scrubbed session material after a session. Other MCP clients use the same
tools explicitly without pretending they support hooks they do not run.

### Inspectable by default

Memory is not a hidden prompt blob. Users can search facts, inspect provenance,
review lower-authority candidates, promote them, correct them through a new
append-only version, or retract them with a preserved tombstone.

### Portable across runtimes

The portable core depends on versioned ports. Local SQLite, FTS5, sqlite-vec,
and filesystem adapters implement the same contracts as D1, Vectorize, R2,
Workers AI, Cloudflare Access, and a Durable Object writer.

### Defensive around private context

Space identity is established outside tool arguments. Complete connector and
session sources cross a mandatory secret gate before chunking, persistence,
embedding, or extraction. Credentials stay in an operating-system vault or the
deployment provider's encrypted secret store.

## Who it is for

| Audience | Useful outcome |
| --- | --- |
| Individual agent users | Keep preferences, decisions, and ongoing context available across sessions without one enormous prompt file. |
| Technical teams | Give project or role-specific agents isolated memory with reviewable provenance. |
| Privacy-conscious operators | Run storage and models locally after setup, with no listening application port. |
| Cloud self-hosters | Deploy the same behavior into an operator-owned Cloudflare account. |
| Connector authors | Build a new source integration against the standalone SDK and conformance kit. |
| Security reviewers | Trace identity, source evidence, mutation history, backups, and trust boundaries through explicit contracts. |

## Example use cases

### Personal continuity

An agent remembers a user's durable preferences and prior decisions while
keeping uncertain session-derived candidates in a review queue.

### Project memory

Separate spaces keep client, project, research, or environment context from
crossing boundaries. Each MCP registration is bound to one space before the
agent can call a tool.

### Source-backed assistance

Approved local folders or provider connectors supply documents and messages.
Search results retain source identity and provenance instead of presenting
model-generated recollections as source facts.

### Local-first agent infrastructure

SQLite, FTS5, sqlite-vec, filesystem objects, Ollama, and direct stdio MCP can
run locally. Exact-only mode removes the model requirement entirely.

### Private extensions

An organization can keep a proprietary connector in a separate private package
while using the public connector SDK. The core repository does not need a
private branch or embedded credentials.

## What makes it different

Memory Cortex combines capabilities that are often separate:

1. agent-facing MCP tools and Claude Code lifecycle hooks;
2. a provenance-rich append-only fact ledger;
3. exact and semantic search kept distinct in responses;
4. mandatory scrub-before-index ingest;
5. cloud and local implementations behind one contract;
6. review, promotion, correction, and retraction workflows; and
7. streamed, integrity-checked backups with fail-closed recovery.

## What is not claimed

- It is not a password manager or a safe place to deliberately store secrets.
- Secret detection reduces risk but cannot recognize every future credential format.
- Third-party connectors are trusted same-user code, not sandboxed plugins.
- Append-only correction and retraction are not hard erasure.
- Automatic lifecycle hooks are currently a Claude Code capability.
- The source candidate is not yet a supported npm or notarized macOS release.
- A source test or synthetic provider harness is not evidence that every live provider account has been qualified.

## Reusable product language

**One sentence**

> Durable, inspectable memory for MCP agents - self-hosted in the cloud or
> running locally, with provenance, isolation, and secret-safe ingest.

**Short description**

> Memory Cortex gives agents context that survives the chat without turning
> private source material into an opaque prompt dump. It stores facts with
> provenance, isolates them into spaces, screens sources before indexing, and
> exposes the same MCP tools in local and Cloudflare deployments.

**Feature themes**

- Remember across sessions.
- Know where every fact came from.
- Keep contexts physically and logically separated.
- Review what automation inferred.
- Choose local, hybrid, or self-hosted cloud operation.
- Replace integrations without rewriting the memory core.

For implementation detail, continue with
[How Memory Cortex works](HOW-IT-WORKS.md).
