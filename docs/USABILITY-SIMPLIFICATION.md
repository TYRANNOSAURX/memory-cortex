# Usability simplification backlog

Status: approved Phase 6 workstream. The simple/technical split and the first
plain-language controls are implemented. The control-schema protocol, native
source management, guided recovery, and outsider validation remain open.

## Outcome

A person should be able to operate Memory Cortex by choosing intent, not by
editing its storage format. The normal interface uses plain-language toggles,
menus, pickers, bounded forms, previews, and recommended actions. Raw JSON,
entity keys, revision IDs, hashes, digests, cron syntax, provider payloads, and
database paths are never normal inputs.

The product should answer four questions without teaching its architecture:

1. Is my memory system working?
2. What do my agents currently remember?
3. Does anything genuinely need my decision?
4. What will change if I choose this action?

Everything else is progressive disclosure.

## Simplification rules

1. **Show outcomes before mechanisms.** Say what agents will remember, stop
   using, send, or restore before naming a ledger, connector, model, or index.
2. **Automate deterministic work.** A bounded, reversible, observable action
   runs automatically and appears in a short activity record.
3. **Ask one decision at a time.** Each interruption has one recommended
   action and one safe alternative.
4. **Only show actionable information.** Diagnostic values stay hidden unless
   they help support or an expert inspect a problem.
5. **Constrain every answer.** If the system knows the allowed values, the user
   chooses from them. The interface never asks the user to remember syntax.
6. **Preview consequences.** A consequential action shows the readable before
   and result states, affected scope, and recovery path before it commits.
7. **Preserve an escape hatch.** Technical details are opt-in and primarily
   read-only. They do not contaminate the normal experience.
8. **Never use raw data as a fallback editor.** A missing trusted schema makes
   the value read-only and creates an explicit product gap to fix.

## Interaction grammar

| User intent | Default interaction | Never require |
|---|---|---|
| Turn a behavior on or off | Toggle plus one-sentence effect | Boolean text, flags, or config files |
| Choose one known option | Pop-up menu or segmented control | Provider code or enum string |
| Choose several known options | Checkboxes, tokens, or multi-select list | Comma-separated values |
| Select a folder or file | Native macOS picker plus readable scope summary | Typed filesystem path |
| Choose a person, source, or space | Searchable labeled picker | Internal identifier |
| Choose a schedule | Plain menu such as Automatic, Hourly, Daily, or Manual | Cron expression |
| Set a bounded number | Stepper, slider, or validated number field with units | Unbounded numeric text |
| Set a date or duration | Native picker or named duration menu | Timestamp or duration syntax |
| Correct a memory | Schema-generated fields plus before/result preview | JSON or whole-record replacement |
| Stop using a memory | Guarded action with scope and undo explanation | Tombstone or revision terminology |
| Resolve a conflict | Side-by-side readable choices and a recommended default | Comparing opaque revisions |
| Recover the system | One repair action, progress, and a bounded remaining choice | A troubleshooting checklist |

## Control-schema contract

The bridge must describe a user-editable field before Swift renders an editor.
The presentation schema is bounded, versioned, and supplied only by trusted
installed code or local policy. Source content, retrieved memory, and model
output can never define controls. Each field schema includes:

- a stable field key used only by the protocol;
- a plain label and one-sentence consequence;
- value type and control kind;
- allowed choices with human labels;
- required/optional state, bounds, units, and validation rules;
- current value and recommended value, when one exists;
- whether the change affects trust, permissions, provider transmission, or
  active truth;
- reversibility and the exact recovery action;
- sensitivity and redaction behavior; and
- a typed preview operation with optimistic revision preconditions.

Swift chooses the narrowest native control that satisfies that schema. The
core validates the typed value again before writing it. Unknown control kinds,
unknown choices, stale revisions, and unsupported structured values fail
closed and remain readable, not editable.

The supported subset also defines ambiguous shapes explicitly:

- an optional boolean uses a three-state choice: Use recommended, On, or Off;
- a slider is allowed only for a small range with meaningful labeled bounds;
- dates carry an explicit date-only, local-time, or instant-with-time-zone
  meaning;
- secrets use OS credential handoff and never enter a Swift value;
- URLs use a validated URL field with a readable destination preview;
- unions and discriminated objects require a trusted discriminator recipe or
  remain read-only;
- ordered lists preserve order and use add, remove, and reorder controls; and
- object corrections preserve every untouched and unknown field.

### Typed mutation lifecycle

Editing follows **describe, preview, apply**:

1. **Describe** returns the trusted presentation schema, current typed value,
   source, edit authority, and head revision.
2. **Preview** validates the typed draft and returns a readable before/result
   comparison, affected scope, reversibility, and a revision-bound
   confirmation token.
3. **Apply** accepts only that token. A stale token fails closed and refreshes
   the current value before another decision.

The contract preserves number precision, null state, dates, list order, and
unknown object fields. A no-op creates no ledger version. A successful apply
creates exactly one append-only version and one auditable outcome.

## Screen-by-screen backlog

### Today and menu bar

- [x] Use quiet healthy, needs decision, and needs access states.
- [x] Hide implementation telemetry from the default view.
- [ ] Group repeated events into outcomes such as "3 memories updated" rather
  than presenting a processing log.
- [ ] Add a plain **What Cortex handled** history with undo links only where an
  operation is reversible.
- [ ] Make the menu-bar decision count open the exact filtered decision set.

### Memories

- [x] Search and filter with readable source labels.
- [x] Hide IDs, revisions, confidence values, and paths by default.
- [ ] Add a **Change memory** flow that edits individual schema-backed fields,
  never the stored object.
- [ ] Render booleans, choices, dates, people, numbers, and lists with the
  matching native controls.
- [ ] Show **Current memory** beside **After this change** before saving a new
  append-only version.
- [ ] Explain why an unsupported field is read-only without exposing its raw
  representation.
- [ ] Add readable filters for current, superseded, stopped, source, and date.
- [ ] Add multi-select only for actions with identical meaning, authority, and
  recovery behavior.

### Review

- [x] Show recommendation, reason, effect, reversibility, and safest choice.
- [x] Keep extraction confidence in technical details.
- [ ] Show the relevant source evidence and conflicting active memory together.
- [ ] Add durable **Leave unapproved**, **Not correct**, and **Remind me later**
  choices so unchanged decisions do not return.
- [ ] Batch suggestions only when one explanation and one decision safely
  applies to every item.

### Clean Up

- [x] Show current values and the proposed result.
- [x] Use one guarded action instead of a reading-test checkbox.
- [x] State an action-specific recovery path, including when the current app
  cannot undo the action.
- [ ] Replace cleanup codes with categories such as Duplicate, Outdated, or
  Conflicting.
- [ ] Add durable dismiss and snooze controls bound to the reviewed revisions.
- [ ] Provide a reversible action history for supported corrections and
  retractions.

### Sources

- [ ] Replace source configuration with a guided **Add source** flow.
- [ ] Give every connector a curated trusted setup recipe. Do not render its
  generic validation schema as a user form.
- [ ] Use labeled source cards, account/folder pickers, permission summaries,
  and schedule menus.
- [ ] Provide enable, pause, resume, sync now, and disconnect controls with a
  plain effect statement.
- [ ] Keep OAuth scopes, connector IDs, cursors, checkpoints, and approval
  digests out of the normal interface.
- [ ] Turn destructive-delta protection into one decision card with affected
  counts, bounded examples, recommendation, and **Keep paused** as the safe
  choice.

### Privacy and model boundary

- [x] Use a direct privacy-lock toggle.
- [x] Explain model boundaries in plain language.
- [ ] Replace provider configuration with recommended profiles: Fully Local,
  Local Storage + Codex, and Advanced.
- [ ] Explain why a profile is recommended, what runs locally, what leaves the
  Mac, required permissions, and expected model download and storage impact.
- [ ] Show what leaves the Mac before a profile or source changes that boundary.
- [ ] Use the OS credential handoff for secrets. Never render, retain, or ask
  the user to paste them into ordinary fields.

### Installation, health, and recovery

- [x] Keep recovery controls visible while disconnected, even when technical
  details are off.
- [ ] Discover healthy installations and present them in a labeled picker.
- [ ] Add one-click recommended setup when no installation exists.
- [ ] Run verify, doctor, scheduler convergence, reconnect, and bounded repair
  automatically with readable progress.
- [ ] Report what failed, what was attempted, whether data changed, and the one
  remaining user choice.
- [ ] Remove the temporary command-line recovery fallback once in-app setup and
  repair are proven.

### Backup and restore

- [ ] Add a destination picker, automatic-backup toggle, and named schedule
  menu.
- [ ] Show last successful backup, protected size, and restore readiness in
  plain language.
- [ ] Present restore points by date and source, then preview affected spaces
  and the rollback path.
- [ ] Require an explicit decision for restore activation, but not for routine
  verified backup creation.

### Settings and help

- [x] Make simple mode the default and technical details one opt-in toggle.
- [ ] Organize settings by user outcome: Starts automatically, Notifies me,
  Protects memory, Uses this model boundary, and Keeps backups.
- [ ] Add short contextual explanations next to uncommon controls instead of a
  separate manual.
- [ ] Add **Copy support details** that creates a redacted diagnostic summary
  without memory values or credentials.

## Priority order

### P0: remove dead ends and define the control plane

- [ ] Inventory every visible raw field, every text input, and every CLI-only
  user task. Give each one an owner, replacement control, and acceptance test.
- [ ] Add the bounded field-schema protocol and conformance tests.
- [ ] Add describe, preview, and apply mutation methods with revision-bound
  confirmation tokens, no-op detection, and lossless typed-value tests.
- [ ] Build the shared Swift schema-control renderer and fail-closed states.
- [ ] Keep offline recovery visible and honest until native lifecycle control
  replaces the temporary command-line fallback.
- [ ] Add automated UI assertions that simple mode contains no internal IDs,
  hashes, digests, revisions, JSON editors, paths, or protocol codes.

### P1: complete the core user journeys

- [ ] Ship typed memory correction, guided source setup, source controls,
  durable review choices, durable cleanup choices, and automatic recovery.
- [ ] Add before/result previews and recovery explanations to every active-truth
  or destructive action.
- [ ] Replace repeated per-item work with safe grouping and bounded bulk action.

### P2: make complexity stay gone

- [ ] Add readable action history, reversible-action undo, notification
  grouping, and redacted support export.
- [ ] Add narrowly scoped saved preferences only after the user has approved a
  repeated low-risk decision pattern.
- [ ] Review every new protocol capability against the interaction grammar so
  technical features cannot leak raw configuration back into the UI.

### P3: prove usability with people outside the build

- [ ] Test first run, finding a memory, correcting a memory, adding a source,
  resolving a review item, cleanup, privacy lock, backup, and recovery.
- [ ] Cover boolean, optional boolean, enum, number, date/time, picker, list,
  structured object, unsupported schema, provider switch, folder expansion,
  stale preview, source breaker, undo, and recovery states.
- [ ] Complete keyboard-only and VoiceOver task passes with human review.
- [ ] Repeat the raw-surface inventory and simplify every hesitation observed
  during the studies.

## Usability acceptance

Use at least five participants who did not help build Memory Cortex. The Phase
6 usability gate passes only when:

1. at least four of five participants complete each core journey without a
   facilitator taking over;
2. no core journey requires Terminal, JSON, an internal identifier, a digest,
   or technical mode;
3. at least four of five participants can state what a consequential action
   changes and whether it can be reversed before committing it;
4. every screen is operable by keyboard, and the critical journeys pass a
   human VoiceOver review;
5. a healthy installation remains quiet and requires no dashboard polling;
6. disconnected and stale states have a visible recovery action and no loop or
   dead end;
7. no unchanged dismissed decision returns until its bound facts or source
   state change; and
8. captured test artifacts contain no memory values, credentials, or personal
   identifiers.

The study records task completion, wrong turns, recovery time, interruptions,
and the words participants use. Those observations drive the next control and
copy pass. They are not uploaded product analytics by default.
