# ADR-0005: Native macOS control plane

Status: accepted for the Phase 5 source candidate

## Context

Memory Cortex already exposes its memory plane through MCP and direct local
stdio. A native macOS companion adds two different jobs: a menu-bar glance at
what the system can actually prove, and a full application for inspecting and
governing memory. Letting Swift read SQLite would create a second, unsafe
application core. Binding a local HTTP port would add an unnecessary network
attack surface. Reusing MCP directly would also be a poor fit because the UI
needs bounded operational summaries and guarded write previews that are not
public agent tools.

The visual concepts show an aspirational live pipeline. The current core does
not expose a live processor event stream, an active-MCP-session count, or an
atomic cross-entity merge command. The app must not infer or fabricate any of
those values.

## Decision

The macOS application supervises a private, versioned Node helper over stdio.
The helper is part of the CLI distribution and is started as:

```text
memory-cortex app-bridge --protocol 1 --install-id INSTALL_ID
```

The transport is newline-delimited JSON. It does not open a socket, publish a
Mach service, or accept inbound connections. Requests and responses carry a
protocol version and correlation ID. The helper exits on EOF, rejects malformed
or oversized frames, serializes writes, bounds result sizes, and emits only
sanitized errors. The Swift supervisor caps a frame at 1 MiB, allows at most 64
pending requests, applies a 15-second request timeout, and uses a bounded
TERM/pipe-close/400-millisecond/SIGKILL shutdown sequence. Production launches
the helper by fixed in-bundle paths with an explicit child-environment
allowlist; it never resolves the engine through `PATH`.

The handshake is `hello`, followed by `spaces.open`. `spaces.open` returns an
opaque, process-local space session. Every scoped method requires that handle.
The UI never sends a raw space ID in a read or mutation body, and switching the
displayed space does not change any Codex or MCP registration.

The Phase 5 method surface is:

- `system.summary` and `activity.recent`;
- `memory.list`, `memory.search`, and `memory.detail`;
- `review.pending`;
- `memory.promote`, `memory.correct`, and `memory.retract`; and
- `hygiene.propose`, `hygiene.preview`, and `hygiene.commit`.

The helper composes the existing local runtime and delegates every mutation to
`LedgerApplicationService`. Corrections supersede the selected current fact,
promotions use the existing promotion path, and removals append a tombstone.
History and provenance remain intact. Optimistic revision checks reject stale
UI decisions. Protocol 1 stores the corrected value and bounded fact fields,
but not a free-text correction rationale. Retraction reasons are persisted.

Hygiene is proposal-driven. Exact and possible duplicate suggestions are
review aids, not truth. Phase 5 may preview a merge, but it must return a stable
`unsupported` result for merge commit until the core has a single atomic,
provenance-preserving merge command. It may commit only actions already
expressible as one safe append-only command. Privacy erasure remains outside
the hygiene flow. Protocol 1 has no hard-purge method.

The app distinguishes three runtime states:

1. **live**: directly observed by the helper at request time;
2. **recent ledger activity**: reconstructed from durable ledger history; and
3. **unavailable**: not observable through the current runtime.

It never labels recent ledger history as a live processor, never displays a
made-up active-session count, and never turns a configured scheduler into proof
that a job is currently running.

## Application lifecycle

`MenuBarExtra` and the main `WindowGroup` are peers. Closing the main window
does not quit the app. Quitting the UI terminates only its supervised bridge;
it does not remove MCP registrations or unload the independent maintenance
scheduler. Launch at login uses the native macOS login-item API and reports the
actual registration state.

Privacy lock is a presentation and app-state boundary, not storage encryption
or erasure. Locking clears memory values, search text, activity, review state,
provenance, and hygiene previews from Swift state and the accessibility tree.
Unlock requires device-owner authentication when enabled. The separately
registered MCP processes and maintenance scheduler continue independently.

Notifications are opt-in. The app establishes a baseline without notifying,
then performs a low-frequency check only while connected and unlocked. It may
notify on a proven review-queue increase or a healthy-to-degraded/unavailable
transition; notification text contains no memory value or provenance.

## Security consequences

- Swift imports no database, ledger, connector, credential, or vector adapter.
- The helper inherits the current user's permissions and never elevates.
- Secrets and raw provider credentials are absent from bridge DTOs and logs.
- Local filesystem paths are reduced to user-safe source labels unless a view
  explicitly needs a source reference already present in provenance.
- Mutations require a live opaque space session and are scoped by the runtime
  composition, not by caller-supplied identity.
- Protocol changes require a new negotiated version. Unknown methods and
  fields fail closed.
- The local app bundle is ad-hoc signed for source testing. Ad-hoc signing is
  not proof of publisher identity, notarization, Gatekeeper distribution
  readiness, or an update channel.

## Rejected alternatives

- **Direct SQLite access from Swift:** duplicates invariants and bypasses the
  writer, capability, projection, and provenance paths.
- **Loopback HTTP server:** adds listener discovery, origin, authentication,
  and lifecycle problems without a cross-machine requirement.
- **Decorative processing animation:** visually persuasive but operationally
  false.
- **Automatic semantic merge:** can silently change meaning and has no atomic
  core command in the current ledger protocol.
- **Hard delete in Clean Up:** conflicts with append-only truth and belongs in
  a separately designed privacy-erasure protocol.
