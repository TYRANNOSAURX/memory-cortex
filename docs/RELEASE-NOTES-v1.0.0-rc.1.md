# Memory Cortex v1.0.0-rc.1 release notes (draft)

Status: **unpublished release-candidate draft**. No npm publication, Git tag,
GitHub release, or public support commitment is implied.

Memory Cortex gives MCP agents durable, provenance-rich memory in either a
fully local runtime or an operator-owned Cloudflare deployment. The v1
candidate focuses on a one-operator installation with multiple strongly
isolated spaces.

## Highlights

- Local exact-only memory needs no model or network. Ollama adds fully local
  embeddings and extraction; Codex hybrid reuses an existing Codex CLI login
  for extraction while keeping storage and embeddings local.
- Cloud mode provisions operator-owned Workers, Durable Objects, D1, R2,
  Vectorize, Workers AI, and Cloudflare Access resources.
- MCP tools expose memory reads, exact/semantic search, interactive mutations,
  provenance, pending-review workflow, promotion, and health.
- Claude Code prompt hooks retrieve bounded trusted context and queue scrubbed
  SessionEnd text without blocking the agent. Other MCP clients receive tools,
  not implied lifecycle hooks.
- Source connectors use a public v1 SDK with strict manifests, deterministic
  pages, commit-before-checkpoint semantics, safe deletion rules, stable
  errors, OAuth helpers, mock host, and conformance suite.
- Backups are integrity checked and streamed. Local restore targets a new root;
  cloud restore is a scratch verification drill in v1.
- An optional dashboard presents read-only health, search/provenance, source,
  and backup information through a same-origin authenticated API.

## Install paths

The public-package command will be:

```sh
npx --yes memory-cortex init
```

Until publication, build and invoke the exact tarball described in the root
README. Do not run the bare command above against an unverified registry name.

## Compatibility

- Node.js: `>=22.13.0 <23`.
- Qualified targets for v1 are macOS and Linux after their clean-machine RC
  cells pass. Windows remains unsupported.
- MCP protocol versions: `2025-11-25` and `2025-06-18`.
- Connector manifest: v1.
- Connector SDK range for v1 connectors: `>=1.0.0 <2.0.0`.
- Core backup format: v1. Local physical snapshot format: v2.

Review [UPGRADING.md](UPGRADING.md) before replacing a candidate. Create and
verify a backup, retain the prior binary, and never downgrade an in-place
database whose schema is newer than that binary supports.

## Security and privacy boundaries

- Authentication creates an immutable space context; request bodies cannot
  choose identity, role, or space.
- Complete connector and mined-session sources are scrubbed before chunking,
  persistence, embeddings, or model extraction. Suspect input is quarantined.
- Provider output cannot assign provenance or interactive authority.
- Credentials are absent from config, ledger, indexes, diagnostics, and backup.
- Third-party connector packages are trusted in-process code. The v1 SDK is not
  a sandbox.
- Local SQLite, objects, and snapshots are not application-level encrypted;
  operators should use full-disk encryption and protect backup media.
- Retraction and connector disconnect preserve sanitized append-only history.
  Uninstall is not hard erasure.

## Known limitations

- Cloud active-data restore is deferred; the command verifies a backup in
  scratch storage without replacing active data.
- Provider application registration and OAuth consent are operator-owned
  prerequisites.
- Dashboard installation is optional and cannot mutate Memory Cortex data.
- Model rankings differ across providers. Exact and semantic results stay
  separately labeled; no cross-provider score equivalence is promised.
- Provider prices, quotas, APIs, and policies can change independently.

## Candidate gates still open

Registry ownership/provenance, public publication, clean-machine matrix runs,
real prior-RC upgrade evidence, live cloud/provider sandboxes, final independent
security review, independent quickstart review, and explicit maintainer go are
still unproven. See [RELEASING.md](RELEASING.md).
