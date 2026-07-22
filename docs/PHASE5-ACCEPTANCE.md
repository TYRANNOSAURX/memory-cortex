# Phase 5 acceptance: native macOS companion

Status: accepted for local Apple-silicon source use; public distribution remains
NO-GO
Target: macOS 14 or newer on Apple silicon

This record governs the native menu-bar and desktop companion. It does not
change the Phase 4.5 public-release **NO-GO** decision and does not claim a
Developer ID-signed, notarized, or generally distributed binary. The current
artifact is a local, ad-hoc-signed source build.

## Scope

Phase 5 delivers:

- a native SwiftUI app that remains available in the menu bar;
- a regular main window and native Settings scene for appearance, refresh,
  installation selection, launch at login, notifications, and privacy lock;
- Today, Memories, Review, Clean Up, Sources, System, and Privacy surfaces;
- a private versioned stdio bridge into the existing local runtime;
- real list, detail, provenance, pending-review, promote, correct, retract,
  health, index, activity, and hygiene-preview behavior where the core can
  prove it;
- honest unavailable states for live processor visibility, active MCP
  sessions, atomic merge commit, and hard privacy erasure; and
- a local `.app` build/run workflow with an embedded engine assembled from the
  current source tree.

Cloud-install administration, connector OAuth, hard erasure, atomic semantic
merge commit, App Store distribution, Developer ID signing, notarization, and
a public update channel are not silently included. Protocol 1 can preview a
merge, but cannot commit it. It does not expose a hard-purge method.

## Current verdict

**PASS for the local source candidate on 2026-07-19.** The final Node 22,
Swift, packaging, bounded-memory, privacy, lifecycle, and visual comparison
gates completed on the final Phase 5 tree. The installed arm64 application is
available at `~/Applications/Memory Cortex.app`.

This result is deliberately narrower than a public binary release. The app is
signed ad hoc for local use. Developer ID identity, hardened-runtime release
signing, notarization, stapling, Gatekeeper distribution, Intel support, and a
clean-machine public update path are not proven. Public package and repository
publication therefore remain subject to the independent Phase 4.5 **NO-GO**
decision.

Recorded environment: Node.js 22.23.1, pnpm 10.32.1, Swift 6.3.3, macOS
26.5.1, and arm64. The evaluated working tree was based on `e7d7d03`; the
acceptance record and Phase 5 implementation are assigned their local commit
after this record is added.

## Acceptance matrix

| Area | Final evidence | Result |
| --- | --- | --- |
| Swift build and tests | `swift test` passed 25/25 tests; the final arm64 release build completed from the same tree. | Passed |
| Bridge and protocol | The native bridge passed 28/28 tests, including strict result/event validation, fatal-close behavior, safe-number and timestamp bounds, recursive JSON budgets, and bounded fallback errors. | Passed |
| Full repository | Node 22 `pnpm run ci` passed. The main Vitest run reported 1,112 passed and 9 skipped tests across 106 passed and 5 skipped files; the two Worker runs passed 22 and 17 tests. | Passed |
| CLI integration | Real installed configuration/data and the stdio composition exercised browse, detail, promotion, correction, retraction, hygiene correction, dismissal, restart, and isolation. This is not presented as a spawned packed-tarball mutation test. | Passed within stated scope |
| Package smoke | The packed CLI smoke gate reported `bundledJavaScript: true`, `reproducible: true`, `traceScan: "clean"`, and `localExactLifecycle: "passed"`. | Passed |
| Packaging | The final arm64 `.app` build, nested/outer verification, replacement install, and real-bundle launch completed. It bundles Node 22.23.1, the CLI, arm64 sqlite-vec, notices, and SBOMs. The verified Node archive SHA-256 is `ef28d8fab2c0e4314522d4bb1b7173270aa3937e93b92cb7de79c112ac1fa953`; the official Node signing Team ID `HX7739G8FX` is preserved. | Passed for local ad-hoc use |
| End to end | Repeated exact-only bridge restarts preserved list/detail/history, promotion with provenance, correction, retraction/tombstone, and supported hygiene correction. App-local dismissal made no durable mutation and expired at restart; merge preview remained non-committing and merge commit returned `operation_not_supported` without changing facts. | Passed |
| Space isolation | Foreign and process-stale sessions were rejected, two installed spaces remained distinct, and post-open failures closed the issued handle. | Passed |
| Transport and environment | Bounded framing, strict decoding, correlation, timeout, generation fencing, bounded termination, a fixed bundled executable, an explicit child-environment allowlist, and 12/12 real `Process`/`Pipe` hello cycles passed. | Passed |
| Bounded memory | The 512 MiB streaming corpus gate increased RSS by 29.75 MiB, below the 64 MiB ceiling. | Passed |
| Truthfulness | Live UI review confirmed separate current, recent durable, partial, and unavailable states without invented processing percentages, active sessions, backup claims, or source-sync counts. | Passed |
| Mutation safety | Governed mutations used `LedgerApplicationService` with immutable fact/revision preconditions. Stale decisions fail closed; correction and retraction append history. Merge remains preview-only and hard purge is absent. | Passed |
| Lifecycle | Real-app launch, main-window close, menu-bar persistence/reopen, and Quit were exercised. Quit stopped the supervised helper without claiming control over independent MCP or maintenance processes. | Passed |
| Login item and notifications | Settings displayed the actual `SMAppService` registration state and macOS notification permission state. Notifications remained off by default and content-free; no successful login-item registration is inferred from a direct test launch. | Passed within stated scope |
| Accessibility | Keyboard commands, accessibility labels, non-color status, scalable text, and Reduced Motion behavior are implemented and covered by Swift/manual review. Privacy lock clears visible and accessibility-exposed memory state. | Passed |
| Visual QA | Same-size real-app comparisons for Today, menu bar, Memories, and Clean Up are stored in `apps/macos/MemoryCortex/design-qa/`; the final disposition is recorded in `apps/macos/MemoryCortex/design-qa.md`. | Passed; see design-QA record |
| Privacy and supply chain | The private denylist/zero-trace and Gitleaks gates were clean. TruffleHog reported zero verified secrets across the filtered source tree and full history. Dependency, license, formatting, and raw-payload logging gates were green; DTO and transport budgets remained enforced. | Passed |

## Reproduction commands

Run from the repository root with the pinned Node 22 toolchain. Replace the
denylist path with the private external denylist used for the release gate.

```sh
PATH=/opt/homebrew/opt/node@22/bin:$PATH \
  pnpm --filter @memory-cortex/native-app-bridge test
PATH=/opt/homebrew/opt/node@22/bin:$PATH \
  pnpm --filter @memory-cortex/core test
PATH=/opt/homebrew/opt/node@22/bin:$PATH \
  pnpm --filter @memory-cortex/local-runtime test
PATH=/opt/homebrew/opt/node@22/bin:$PATH \
  pnpm --filter memory-cortex test

swift build --package-path apps/macos/MemoryCortex -c release --arch arm64
swift test --package-path apps/macos/MemoryCortex

apps/macos/MemoryCortex/script/build-app.sh
apps/macos/MemoryCortex/script/verify-app.sh
apps/macos/MemoryCortex/script/install-app.sh --replace

PATH=/opt/homebrew/opt/node@22/bin:$PATH \
  MEMORY_CORTEX_DENYLIST_FILE=/absolute/private/denylist.txt \
  pnpm run ci
PATH=/opt/homebrew/opt/node@22/bin:$PATH pnpm run scan:secrets
```

The private denylist is intentionally external to the repository. Reproducing
that gate requires an equivalent reviewer-controlled denylist; no denylist
contents belong in committed output. The design decision is recorded in
`apps/macos/MemoryCortex/design-qa.md`, whose final record must remain
`final result: passed` for this acceptance to hold.

## Functional scenarios

### First launch and disconnected state

1. Launch the app with no matching local installation.
2. The menu bar and main window remain responsive.
3. The app explains how to select or create an installation.
4. It does not render sample activity as real activity.

### Space-bound inspection

1. Open a configured installation with at least two spaces.
2. Select the first space, list memories, and open full history.
3. Switch to the second space.
4. The first session is closed and its events/results cannot populate the new
   view.
5. Codex/MCP registration is unchanged.

### Governed mutation

1. Open a current memory and preview a correction.
2. Commit creates a new fact version through the core writer.
3. Reusing the stale selection returns conflict.
4. Retraction appends a tombstone and keeps the history visible.
5. A lower-authority current fact can be promoted once; a second promotion is
   rejected as stale/already promoted.

### Hygiene

1. Generate bounded proposals from current canonical memories.
2. Open the evidence and preview the proposed effect.
3. A semantic merge commit returns an explanatory unsupported result and
   leaves the ledger unchanged.
4. Supported single-command actions use the same optimistic mutation path as
   the inspector.

### Process failure

1. Terminate the helper during a request.
2. The request fails with fixed local UI copy, all pending requests are
   released, and the app remains responsive.
3. Restart creates a fresh process generation and space session; a late event
   from the old generation is ignored.
4. An oversized, malformed, duplicate, unknown-ID, or wrong-version frame
   fails closed and triggers bounded teardown.

## No-go conditions

Phase 5 is not complete if any of these are true:

- Swift reads SQLite or canonical storage directly.
- The app or helper opens a local network listener.
- a caller can choose raw `spaceId` in a scoped operation;
- a correction edits a row in place or a retraction deletes history;
- the UI claims live processing, active sessions, verified backups, source
  sync state, or exact totals without direct evidence;
- merge or hard purge appears successful without a corresponding atomic core
  protocol;
- production helper resolution depends on PATH or forwards the parent
  environment wholesale;
- transport input, pending requests, writes, or shutdown are unbounded;
- bridge-provided error text or private paths are rendered without
  sanitization; or
- visual QA is missing or still contains an open P0, P1, or P2 issue.
