# macOS companion design specification

Status: approved Phase 5 implementation target

Reference concepts:

- [`macos-today-concept.png`](macos-today-concept.png)
- [`macos-menubar-live-concept.png`](macos-menubar-live-concept.png)
- [`macos-memory-inspector-concept.png`](macos-memory-inspector-concept.png)
- [`macos-data-hygiene-concept.png`](macos-data-hygiene-concept.png)
- [`macos-app-icon.png`](macos-app-icon.png)

The concepts define hierarchy, density, typography, and interaction intent.
They do not authorize fictional telemetry. When the current runtime cannot
prove a concept value, the implementation substitutes an explicit unavailable
or recent-ledger-only state.

## Product journey

The menu-bar popover answers three questions in a few seconds: is the local
runtime reachable, what changed recently, and does anything need the user. It
contains no destructive control. Opening Memory Cortex moves into a full
application with seven destinations:

1. **Today** — health, honest activity visibility, needs-attention counts, and
   recent durable changes.
2. **Memories** — search and browse current memories, select one, and inspect
   the complete provenance chain.
3. **Review** — promote lower-authority current facts after a human decision.
4. **Clean Up** — inspect duplicate/conflict/staleness proposals, preview the
   exact effect, and commit only supported append-only actions.
5. **Sources** — explain configured sources and their observed availability.
6. **System** — runtime, index, ledger, scheduler, and bridge diagnostics.
7. **Privacy** — explain storage boundaries, retained history, and unavailable
   erasure capabilities without pretending to perform them.

Settings owns installation selection, appearance, refresh cadence,
notifications, and the native launch-at-login toggle.

## Visual language

The companion extends the existing dashboard tokens into native SwiftUI:

- true-white/light canvas and adaptive dark canvas;
- graphite primary text and cool-gray secondary text;
- deep teal `#087b7b` for selection, progress, and primary actions;
- green only for observed healthy/success states, amber for review or degraded
  states, and red only for unavailable or failed states;
- 8 pt radii, one-pixel hairlines, restrained materials, and no ornamental
  shadows;
- system sans typography for prose and system monospaced typography for IDs,
  hashes, revisions, and timestamps;
- 4, 8, 12, 16, 24, 32, and 40 pt spacing; and
- SF Symbols for functional iconography.

Animation represents a state transition only. Progress rings and spinners are
shown only while real work is in flight. Reduced Motion removes nonessential
transitions.

## Window and navigation

The main window opens at a useful desktop size and supports regular macOS
resizing. A `NavigationSplitView` provides a stable sidebar and detail region.
Memories and hygiene add a middle list/queue column where useful; they do not
compress provenance into a modal. The selected space is prominent, but the
picker changes only the app's opaque bridge session.

The menu-bar extra uses window style, supports keyboard traversal, and offers
Open Memory Cortex, Settings, refresh, and Quit. Closing the main window leaves
the menu-bar app running.

## Screen contracts

### Today and menu bar

Show the current space, bridge reachability, index status, chain head summary,
pending-review count, hygiene proposal count, and recent ledger events. A
visibility label must say `Live`, `Recent ledger activity`, or `Unavailable`.
Never show a percentage unless the helper supplies a bounded numerator and
denominator from the same operation.

### Memory Inspector

The list supports bounded search and authority filtering. Selection reveals
the current value, authority, confidence, entity/path/attribute, timestamps,
fact/revision IDs, tombstone/current state, source reference, and ordered
provenance ancestors. Long technical values are selectable and wrap safely.

Correct opens an explicit sheet with the current value, replacement value, and
preservation notice. Protocol 1 explicitly says that it does not persist a
free-text correction note. Remove from active memory is labeled as an
append-only retraction, records its required reason through the ledger command,
and requires confirmation. Promote appears only for a current promotable fact.
Every mutation reloads the selected fact and surfaces conflict rather than
overwriting a newer head.

### Review

Pending candidates display source authority, evidence metadata, confidence,
and exact intended promotion effect. Bulk promotion is absent. A reviewer acts
on one fact at a time.

### Data Hygiene

Proposals are categorized and include evidence explaining why they were
raised. Preview is always separate from commit. A proposal may be deferred or
dismissed without mutating truth. Merge remains preview-only until the core
supports one atomic, provenance-preserving command; its disabled state explains
why. Safe index/cache maintenance and destructive privacy erasure are visually
and behaviorally separate from memory hygiene.

### Sources, System, and Privacy

These views are explanation-rich, read-only surfaces in Phase 5 unless the
helper advertises a specific mutation capability. They display `Unavailable`
instead of placeholder counts. Provider credentials, credential references,
raw secret-screen matches, and unbounded source bodies are never rendered.

## Accessibility and resilience

- Every icon-only control has a label and help text.
- Status is never color-only; it includes text and a symbol.
- Keyboard focus follows visual order, lists support arrow navigation, Escape
  dismisses sheets/popovers, and Command-comma opens Settings.
- Text remains legible under large accessibility sizes; technical values wrap
  or scroll within their own bounded region.
- Empty, loading, disconnected, incompatible-protocol, unavailable, and stale
  mutation states are first-class screens, not alerts layered over fake data.
- The app restores no sensitive query or memory value to `UserDefaults`.

## Visual acceptance

Compare an implementation capture and its matching reference in one combined
view at the same window size. Inspect navigation geometry, hierarchy, density,
alignment, typography, status semantics, disabled states, sheets, focus,
light/dark appearance, and at least Today, the menu bar, Memory Inspector, and
Clean Up. Record blocking findings and the final result in the app project's
`design-qa.md`.
