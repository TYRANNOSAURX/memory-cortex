# Architecture

Memory Cortex is organized as portable application code surrounded by runtime adapters. Cloud and local deployments must implement the same contracts and pass the same conformance suites.

## Dependency direction

The connector-authoring SDK is a public leaf package. Arrows below point from a
package to its allowed workspace dependencies:

```text
connector-sdk    -> no workspace package
contracts        -> connector-sdk
core             -> contracts
connectors       -> connector-sdk
connector-host   -> connector-sdk + contracts + core
composition root -> core + connector-host + connectors + adapters
```

- `connector-sdk` defines the standalone public connector authoring contract,
  compatibility rules, OAuth helpers, mock host, and conformance runner. It
  depends only on `zod` at runtime.
- `contracts` defines the remaining wire schemas, ports, commands, and reusable
  conformance kits. During the v1 transition it re-exports the connector
  contract from `connector-sdk`; the SDK never imports `contracts`.
- `core` implements product behavior using contracts. It may depend on `contracts` and runtime-neutral libraries only.
- Adapters implement ports for a concrete provider or operating environment.
- Composition roots assemble core services with adapters. Runtime SDK types stop at this boundary.
- Connectors depend only on the public connector SDK and their provider
  libraries, never on product contracts, core, the production host, or storage
  adapters.
- `connector-host` is private production code. It combines the public SDK
  contract with core ingest, bounds, diagnostics, and checkpoint behavior.

CI rejects runtime-specific imports from `packages/core` and `packages/contracts`. Those packages may not import Node built-ins, Cloudflare SDKs, filesystem APIs, operating-system credential APIs, or concrete database packages.

## Trust boundaries

Authentication establishes immutable space and capability context before an operation reaches the core. Public payloads do not select their own identity or space. Every storage handle is space-scoped, and every adapter must pass randomized cross-space isolation tests.

All source content is untrusted. A complete normalized source passes the secret and quarantine gate before chunking or persistence. Connector content and model output cannot become trusted context without an explicit promotion path.

All ledger mutations cross a serializable, versioned command boundary. Runtime adapters cannot receive transaction closures from core code.

Third-party connector packages execute as trusted, same-user JavaScript in the
current host. The SDK test harness is behavioral validation, not a security
sandbox or malware review. The present boundary and the future subprocess
option are recorded in
[ADR-0004](docs/ADR-0004-connector-trust-boundary.md).

## Package rules

Every package must:

1. use ESM and strict TypeScript;
2. expose intentional entry points through `exports`;
3. define its own build, typecheck, and test scripts;
4. keep tests and fixtures synthetic;
5. pass the workspace unit, contract, zero-trace, secret, dependency, and license gates; and
6. document any new external boundary in the threat model before release.

The base compiler configuration intentionally supplies no Node or provider types. Runtime packages opt into the minimum types they require in their own configuration.

## Runtime compositions

```mermaid
flowchart LR
  Client["Claude or MCP client"] --> Protocol["MCP tool host"]
  MacApp["Native macOS companion"] --> AppBridge["Private versioned stdio bridge"]
  Hooks["Claude Code hooks"] --> Core["Portable core"]
  Connector["Connector host"] --> Core
  Protocol --> Core
  AppBridge --> Local
  Core --> Ports["Versioned ports"]
  Ports --> Cloud["Cloudflare composition"]
  Ports --> Local["Local composition"]
  Cloud --> CloudData["D1, Durable Objects, Vectorize, Workers AI, R2, Access"]
  Local --> LocalData["SQLite, FTS5, sqlite-vec, filesystem, process auth and writer"]
  Local --> Models["Ollama, Codex CLI, or OpenAI-compatible adapters"]
```

Cloud requests authenticate before composition and reach the core through a
space-bound edge/core envelope. Local MCP opens no listener: the durable CLI
runs the same tool host directly over stdio and constructs a process-local,
single-space identity out of band.

The native macOS companion is a separate local control plane. Swift never
opens canonical storage. It supervises the bundled CLI over bounded NDJSON
stdio, negotiates one private protocol version, and receives a process-local
opaque session for each selected space. Reads come from space-bound core
inspection services; promotions, corrections, and retractions still cross the
same `LedgerApplicationService` and `SingleWriter` boundary as MCP. The bridge
opens no network listener and is not a public agent API. See
[ADR-0005](docs/ADR-0005-native-macos-control-plane.md).

Both compositions use `@memory-cortex/runtime-common` for projection and
extraction orchestration. Provider-specific SDKs and Node built-ins remain in
adapters and composition roots. Phase 2 introduced no changes under
`packages/core` or `packages/contracts` relative to the Phase 1 source
candidate. Phase 3.1 then inverted the connector contract dependency so the
public SDK remains standalone; that change is qualified separately from the
Phase 2 candidate.

## Package map

### Portable behavior

| Package                         | Responsibility                                                                                  |
| ------------------------------- | ----------------------------------------------------------------------------------------------- |
| `@memory-cortex/contracts`      | Wire schemas, ports, space context, commands, backup and MCP contracts                          |
| `@memory-cortex/core`           | Ledger application behavior, secret gate, ingest, search, provenance, backup framing            |
| `@memory-cortex/runtime-common` | Provider-neutral projection reconciliation, extraction submission, work convergence             |
| `@memory-cortex/mcp`            | Transport-neutral MCP engine, direct stdio transport, remote stdio proxy                        |
| `@memory-cortex/connector-sdk`  | Public connector contract, compatibility rules, OAuth helpers, mock host and conformance runner |
| `@memory-cortex/connector-host` | Private production limits, diagnostics, checkpoint orchestration and core-ingest bridge         |
| `@memory-cortex/conformance`    | Reusable adapter and composition behavior suites                                                |

### Cloud composition

| Package                              | Responsibility                                                      |
| ------------------------------------ | ------------------------------------------------------------------- |
| `@memory-cortex/adapters-cloudflare` | D1, Vectorize, Workers AI, R2 and provider integrations             |
| `@memory-cortex/cloud-runtime`       | Access-bound edge/core Worker composition and Durable Object writer |
| `@memory-cortex/connectors-gmail`    | Gmail read-only connector                                           |
| `@memory-cortex/connectors-graph`    | Microsoft Graph mail connector                                      |
| `@memory-cortex/connectors-imap`     | Strict TLS IMAP connector                                           |
| `@memory-cortex/hooks`               | Bounded cloud-proxy Claude Code hooks and SessionEnd spool          |

### Local composition

| Package                                     | Responsibility                                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `@memory-cortex/adapters-local`             | Private SQLite ledger/FTS/work/connector state plus streamed filesystem objects and in-process writer |
| `@memory-cortex/adapters-local-vector`      | Exact cosine sqlite-vec store with space, metadata and model-generation isolation                     |
| `@memory-cortex/adapters-os-credentials`    | macOS Keychain and Linux Secret Service adapters; no plaintext fallback                               |
| `@memory-cortex/adapters-ollama`            | Loopback-fenced Ollama embeddings and structured fact extraction                                      |
| `@memory-cortex/adapters-codex-cli`         | Ephemeral, sandboxed Codex CLI fact extraction; never embeddings                                      |
| `@memory-cortex/adapters-openai-compatible` | Optional `/v1/embeddings` and `/v1/chat/completions` model plane                                      |
| `@memory-cortex/adapters-model-common`      | Provider-neutral prompts, bounded candidate schema and evidence validation                            |
| `@memory-cortex/local-runtime`              | Direct-stdio, space-bound local composition root and restore reconciliation                           |
| `@memory-cortex/local-hooks`                | SQLite-backed local hook cache, prompt retrieval and scrubbed session mining                          |
| `@memory-cortex/connectors-filesystem`      | Root-fenced local file discovery and crash-safe source events                                         |
| `@memory-cortex/local-connector-runtime`    | Consent, schedules, checkpoints, destructive-change approval and retirement state                     |
| `@memory-cortex/local-backup`               | Streamed strict-manifest snapshots, verification, non-destructive restore and recovery metadata       |
| `@memory-cortex/native-app-bridge`          | Private bounded stdio inspection and governed-mutation protocol for the native companion              |

### Product shell and references

| Package                          | Responsibility                                                                                |
| -------------------------------- | --------------------------------------------------------------------------------------------- |
| `memory-cortex` (`packages/cli`) | Cloud and local init, lifecycle, backup/restore, client/hook registration and durable runtime |
| `@memory-cortex/installer`       | Provider-neutral resumable install plan and ownership journal                                 |
| `@memory-cortex/adapters-memory` | Deterministic in-memory reference adapters for behavior tests                                 |

The SwiftPM application at `apps/macos/MemoryCortex` supplies the native menu
bar, window, settings, privacy lock, and governance surfaces. Its production
bundle contains the pinned local Node engine and compiled CLI; it does not
resolve an executable through `PATH` or import a storage adapter.

The package map records implementation boundaries, not an npm publication
promise. The source candidate is packed as one bundled-JavaScript CLI artifact;
npm selects the matching sqlite-vec native optional dependency for semantic
local profiles. Public package publication remains a Phase 4 gate.

## Local durability and recovery

The canonical local database is `cortex.sqlite`; semantic vectors live in the
derived `vectors.sqlite`; immutable content-addressed objects live below
`objects/`. All paths are owner-only and no-follow checked. One per-install
SQLite lifecycle lease serializes config, durable-runtime, client and scheduler
mutations. Folder add/retirement and local backup use that same lease, so a
snapshot's recovery metadata cannot race the canonical connector state it
describes. One in-process writer per space serializes ledger commands.

Local backup captures the canonical SQLite image online, streams only cataloged
objects, and records a strict SQLite manifest. The vector database is verified
in the snapshot but discarded on restore. A projection marker fences all normal
entrypoints until every configured space has rebuilt current projections.
Activated lost-install recovery uses manifest-bound, bounded, non-secret
configuration metadata from the manifest. A no-write preview binds the exact
verified snapshot identity, recovered configuration, and target to an operator
approval digest before any restore. The approval invocation re-verifies the
snapshot and recomputes that binding before comparison. Credentials remain
non-recoverable and are re-entered through the OS credential store.

## Decisions that require an architecture record

Create an architecture decision record before changing:

- space identity or credential mapping;
- the ledger command protocol;
- append-only history or hard-erasure behavior;
- scrub-before-chunk ordering;
- adapter capability or parity requirements;
- backup framing or streaming guarantees;
- the private native-app protocol or its supervised-process boundary; or
- a public connector or MCP contract.
