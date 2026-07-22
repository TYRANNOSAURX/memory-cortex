# Memory Cortex for macOS

This SwiftUI package builds the local Apple-silicon companion described in
[`docs/ADR-0005-native-macos-control-plane.md`](../../../docs/ADR-0005-native-macos-control-plane.md).
The production app launches only the engine embedded inside its own signed app
bundle. It does not search `PATH`, read SQLite from Swift, or open a listener.

## Supported local build

- macOS 14 or newer;
- Apple silicon (`arm64`) only;
- Xcode/Swift 6.1 or newer;
- pnpm 10.32.1 and the workspace dependencies installed; and
- network access on the first build to download the pinned official Node.js
  archive.

The build pins Node.js **22.23.1** for macOS arm64. Its official archive
SHA-256 is:

```text
ef28d8fab2c0e4314522d4bb1b7173270aa3937e93b92cb7de79c112ac1fa953
```

The checksum is compared before extraction, and the embedded Node executable
must retain the Node.js Foundation Developer ID team `HX7739G8FX`.

## Build, verify, run, and install

From this directory:

```bash
./script/build-app.sh
./script/verify-app.sh
./script/install-app.sh
```

Building and verifying are isolated from live installations. Launching the
source app is not: it discovers the current account's durable installations
and can mutate them through the real bridge. The run helper therefore requires
an explicit flag, never kills an already-running installed app, and refuses to
launch while another Memory Cortex GUI is running:

```bash
./script/run-app.sh --use-live-installations
```

The repeatable artifact is `dist/Memory Cortex.app`. Installation defaults to
`~/Applications`; use `--destination /Applications` for a system-wide target
when the current account can write there. Existing applications are never
replaced silently:

```bash
./script/install-app.sh --replace
```

The app expects an existing local Memory Cortex installation. It discovers
private, valid installations under `~/.memory-cortex`, presents them by their
friendly space name in Settings and the menu-bar popover, and otherwise tries
`default`. If the selected installation is absent or invalid, the menu bar and
main window stay available in an honest disconnected state so another
installation can be selected; the app does not substitute demo activity.

## What the app controls

- **Home** shows proven system summary and recent durable ledger activity.
- **Memories** browses/searches current facts, opens provenance and history,
  and offers guarded correction or retraction.
- **Decisions** promotes lower-authority candidates through the existing
  writer. Durable reject and snooze outcomes remain product follow-up work.
- **Clean Up** scans up to 500 current memories for exact-value matches within
  the same entity and field name. It compares the pair, lets the user choose
  which memory remains current, builds an append-only retraction preview, and
  requires a separate destructive confirmation before committing through the
  governed writer. **These are different** and **Remind me in 30 days** are
  saved in local app preferences for that installation; they do not mutate the
  ledger and can be restored from the hidden-suggestions control.
- **Sources**, **System**, and **Privacy** remain routable secondary surfaces,
  but are hidden from primary navigation. Source configuration stays
  informational until real controls exist; system and privacy controls live in
  Settings. Unsupported live processor progress, active MCP-session counts,
  verified backup state, and hard privacy purge are shown as unavailable rather
  than inferred.
- **Settings** controls appearance, refresh frequency, launch at login, generic
  notifications, privacy lock, and the opt-in technical-details layer.
  Installation identifiers and runtime internals stay hidden by default.

Protocol 1 stores the corrected fact value (and supported bounded fields), but
does not store a free-text correction note. Retraction reasons are persisted.

The app is not an LLM host. It does not embed a model or invoke one to generate
display state. Exact-only, Ollama, Codex-hybrid, and OpenAI-compatible model
choices remain properties of the selected CLI installation; the app reports
only the profile and capabilities returned by that runtime.

Closing the main window leaves the `MenuBarExtra` running. Quit terminates the
app and its private helper; it does not unregister MCP clients or stop the
separately installed maintenance scheduler. Launch at login uses `SMAppService`
and displays the registration state reported by macOS.

The app holds an owner-only, non-blocking process lock for its lifetime. A
second direct executable launch posts an activation request to the existing
process and exits during application startup, before presenting another scene
or starting another helper. The existing process owns the menu bar item and
canonical main window.

Privacy lock clears memory values, search text, provenance, recent activity,
review candidates, and hygiene previews from Swift state and the accessibility
tree. It is not database encryption or erasure. Notifications are off by
default and, when enabled, contain generic queue-growth or health-transition
copy only while the app is connected and unlocked.

## Bundle layout

```text
Memory Cortex.app/Contents/
  Info.plist
  MacOS/MemoryCortex
  Resources/
    MemoryCortex.icns
    Engine/
      node                         # Node.js 22.23.1 arm64
      cli/
        bin.js                     # Memory Cortex CLI 1.0.0
        assets/
        node_modules/sqlite-vec-darwin-arm64/
    Legal/
      MemoryCortex-LICENSE.txt
      Node-LICENSE.txt
      THIRD_PARTY_NOTICES.txt
    SBOM/
      app-bundle.cdx.json
      cli.sbom.cdx.json
```

The bundle SBOM records hashes for Node, the CLI, and the sqlite-vec extension.
The outer code signature seals the native executable and all bundled
resources; embedding the executable's post-sign hash inside that same sealed
bundle would be circular. The nested CLI SBOM retains the full JavaScript
package dependency graph.

## Signing scope

`build-app.sh` produces a **local ad-hoc signed** app for source-candidate
testing. It preserves the official Node.js Foundation signature, verifies all
nested code, and signs the Swift executable and outer bundle ad hoc. This is
not a Developer ID release, is not notarized, and is not suitable for public
distribution.

A future release operator must use a real `Developer ID Application` identity,
the hardened runtime, Apple's notarization service, stapling, Gatekeeper
assessment, and a clean-machine launch test. The sqlite-vec dylib and app must
be signed in the correct inner-to-outer order while leaving the verified Node
signature intact. None of those distribution steps are claimed by this local
workflow.

Public npm publication and public binary distribution remain an explicit
**NO-GO** under the repository's Phase 4.5 release decision. This source build
does not change that decision.

## Installation selection

The app discovers only owner-private, regular local configuration files and
rejects symlinks, mismatched filenames, loose permissions, oversized files,
and malformed configurations. The user chooses a friendly installation label;
the underlying identifier is read-only technical detail. A selection is stored
under `installID` in app preferences and applied by reconnecting the bundled
engine immediately. Installation state and memory data remain outside the
application bundle in the user's normal Memory Cortex data directories.

The selected installation remains the authority for spaces, sources,
credentials, models, MCP registrations, maintenance, and durable data. Swift
does not modify those systems directly. Every app mutation goes over the
private versioned stdio bridge and through the canonical append-only writer
with an optimistic revision precondition.

See [`docs/PHASE5-ACCEPTANCE.md`](../../../docs/PHASE5-ACCEPTANCE.md) for the
completed local source-acceptance evidence and the remaining public-release
limits. The next product phase is the
[autonomous operator experience](../../../docs/AUTONOMOUS-UX.md): native
first-run setup, self-repair, source controls, durable decision policies, and
uninvolved-user usability acceptance. The screen-by-screen control work is
tracked in the
[usability simplification backlog](../../../docs/USABILITY-SIMPLIFICATION.md).
