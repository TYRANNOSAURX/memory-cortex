# Memory Cortex macOS design QA

Date: 2026-07-19

Artifact reviewed: the installed Apple-silicon app at
`~/Applications/Memory Cortex.app`. The final Today, Sources, System, Privacy,
and Settings checks used the real default Personal Codex-hybrid installation;
populated mutation states retain the earlier synthetic QA evidence.

## Comparison evidence

- `design-qa/comparison-today.png` pairs the Today concept and final Today
  window on equal 1200 x 850 canvases.
- `design-qa/comparison-memories.png` pairs the Memory Inspector concept and
  final three-pane inspector on equal 1200 x 850 canvases.
- `design-qa/comparison-cleanup.png` pairs the data-hygiene concept and final
  cleanup review on equal 1200 x 850 canvases.
- `design-qa/comparison-menubar.png` pairs the menu-bar concept and a real
  running MenuBarExtra capture on equal 600 x 900 canvases.
- `design-qa/actual-review-final-v2.png` records the final approval queue and
  its plain-language autonomy explanation.

## Review

The final app preserves the reference system's graphite, deep-teal, cool-gray,
hairline, restrained-status, and information-first visual language. The
sidebar, native toolbar, dense Today dashboard, three-pane inspector, bounded
cleanup comparison, and compact menu-bar companion form one coherent macOS
experience.

The visible information is backed by the selected ledger. Where the concepts
showed live processor progress, active sessions, backup status, or a semantic
merge, the final app shows the supported durable state or a clear unavailable
state. Those differences are intentional product corrections, not missing
decoration.

The final visual pass checked window bounds, selection states, typography,
spacing, padding, borders, radii, icon alignment, disabled actions, text
wrapping, and accessibility labels. The Phase 6 pass replaced visible storage
and engine terms with plain labels, verified the simple/technical disclosure
toggle in both states, and recaptured the Today comparison from the final
installed build. No remaining clipped content, overlapping controls, broken
layout, or unexplained primary action was observed at the reviewed viewport.

The app was also exercised through Home, Memories, Review, Clean Up, Sources,
System, Privacy, and Settings; the main window was closed and reopened while
the menu-bar process remained alive. Final accessibility output confirms that
the menu-bar and window copy use the same plain-language status model as the
visible screens. An isolated missing-installation pass also confirmed that
simple mode keeps Recovery visible, offers the recommended installation,
provides a complete model-free one-time setup command, and returns to the
healthy default installation after restart.

Open P0 issues: none.

Open P1 issues: none.

Open P2 issues: none.

final result: passed
