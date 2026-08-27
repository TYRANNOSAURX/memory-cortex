# Changelog

All notable changes are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the published
packages follow semantic versioning.

## Unreleased

### Changed

- Claude Code hooks now use its preserved three-field command shape, migrate
  exact legacy entries, sweep receipt-corroborated stripped entries, and
  converge drift without blocking app-bridge or MCP proxy startup.
- `SessionEnd` hooks now run synchronously with the same five-second timeout as
  the other Claude Code hook events so the durable spool write finishes before
  Claude continues.
- Ollama embed requests now pin `num_thread` to Linux loopback's
  `availableParallelism()` (capped at 256), honor an explicit `numThreads`
  override on every target, and omit the option otherwise.
- Release-candidate evidence and package metadata remain under review.

## 1.0.0 - unreleased source candidate

This heading is a release-notes target, not evidence of an npm publication,
Git tag, GitHub release, or supported public version.

### Added

- Cloudflare and fully local deployment modes behind the same provider-neutral
  contracts and MCP tool surface.
- Per-space append-only facts, provenance, hash chains, exact and semantic
  search, review queues, promotion, and health operations.
- Scrub-before-chunk connector and mined-session ingest with quarantine.
- Streaming cloud and local backup verification, plus non-destructive local
  restore and lost-install activation.
- Local exact-only, Ollama, Codex-hybrid, and OpenAI-compatible profiles.
- Gmail, Microsoft Graph, IMAP, filesystem, Slack, Notion, CalDAV, and JMAP
  connector implementations with conformance and opt-in live harnesses.
- Public `@memory-cortex/connector-sdk` v1 contract, template, mock host,
  compatibility policy, and standalone package acceptance.
- Claude Code, Codex, Claude Desktop, Cursor, and generic MCP registration
  guidance, with automatic hooks limited to Claude Code.
- Optional same-origin, read-only operational dashboard.

### Security

- Ambient server-owned space context; public operations cannot select a space.
- Credentials remain in Cloudflare secrets or native OS credential stores and
  are excluded from configuration, ledgers, diagnostics, and backups.
- Package trace scans, secret scans, dependency/license checks, SBOM generation,
  and artifact allowlists are release gates.

### Known limitations

- The current connector trust boundary is trusted in-process code, not an OS
  sandbox.
- Cloud restore verifies into scratch storage and does not replace active data.
- Uninstall is not hard erasure; append-only history and operator-owned data may
  remain as documented.
- Windows is not in the supported v1 matrix.
- Registry ownership, npm provenance, clean-machine release-candidate runs,
  real prior-RC upgrade evidence, and public publication are not yet proven.
