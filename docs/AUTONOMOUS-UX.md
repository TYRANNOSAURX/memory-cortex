# Autonomous operator experience

Status: approved next-phase product direction; the first plain-language and
progressive-disclosure changes are present in the native app, while lifecycle,
source-control, and policy automation require additional bridge capabilities.

The granular control-conversion and user-study todo is maintained in the
[usability simplification backlog](USABILITY-SIMPLIFICATION.md).

## Product rule

Memory Cortex handles deterministic, reversible routine work on its own. It
interrupts the user only when a decision changes trust, permissions, data
transmission, active truth, or destructive scope.

When a decision is required, the user sees:

1. the recommended choice;
2. why Memory Cortex stopped;
3. what each choice changes;
4. whether the choice can be reversed; and
5. the safest choice when the user is unsure.

The default experience uses toggles, segmented controls, menus, folder pickers,
and short decision cards. Raw identifiers, revisions, hashes, provider codes,
paths, and protocol details are read-only and hidden behind **Show technical
details**. Raw JSON is never the normal editing interface.

The editor always chooses the narrowest control that can express a safe valid
answer:

| Information shape | Default control |
|---|---|
| Yes/no state | Toggle |
| One choice from a known set | Pop-up menu or segmented control |
| Several choices from a known set | Checkboxes or token list |
| Date or time | Native date/time picker |
| Bounded number | Stepper, slider, or validated number field |
| Person, source, folder, or memory space | Searchable picker |
| Ordered list | Add, remove, and reorder controls |
| Structured object | Schema-generated form with grouped fields |
| Genuinely free-form text | Plain text field or editor with a readable preview |

If a structured value has no trustworthy schema, the app keeps it read-only
and explains what is missing. It does not fall back to asking the user to edit
JSON, entity keys, or provider payloads.

## Autonomy boundary

| Memory Cortex handles automatically | Memory Cortex asks first | Memory Cortex never does silently |
|---|---|---|
| Capture approved sources, scrub content, index, retrieve, checkpoint, retry transient failures, resume interrupted work, refresh projections, run bounded health checks, and apply deterministic reversible repairs | Promote an untrusted suggestion, correct or retract active memory, expand folder or account access, send content to a newly selected provider, approve a destructive source delta, activate a restore, or resolve an ambiguous conflict | Lower the secret gate, cross a space boundary, erase ledger history or backups, broaden permissions, change provider transmission, or convert untrusted content into active memory |

An automatic action must be bounded, idempotent, observable, and either
reversible or safely repeatable. If any of those properties is missing, the
action becomes a guided decision.

## Four-layer experience

### 1. Ambient operation

The menu bar shows one of three useful states:

- **Working normally** — no action needed;
- **Needs your decision** — a bounded review count and the reason category; or
- **Needs access** — authentication or permission is required.

Routine processing does not generate a stream of notifications. Notifications
are grouped, contain no memory values, and appear only when a user decision is
new or observed health deteriorates.

### 2. Quick controls

Every common preference is a direct control with a short consequence statement:

- launch at login: toggle;
- privacy lock: toggle;
- notifications: toggle;
- active memory space: menu;
- memory source: add button, enable toggle, and pause/resume toggle;
- source schedule: menu such as Automatic, Hourly, Daily, or Manual;
- local folder scope: native folder picker plus a readable inclusion summary;
- model boundary: recommended profile menu with Local, Local + Codex, and
  Advanced provider choices;
- technical details: one global toggle, off by default.

Changing a control must show its practical effect next to the control. A user
should not need to understand MCP, NDJSON, a ledger revision, a connector ID,
or a launchd label to make the choice.

### 3. Guided decisions

A guided decision has one primary action and one safe alternative. It does not
use a checklist merely to make the user prove they read the screen.

Decision card order:

1. **Recommendation** — the action Memory Cortex believes is safest;
2. **Why this needs you** — the missing judgment or permission;
3. **What changes** — affected memories, sources, permissions, or destinations;
4. **Can I undo it?** — the exact recovery path;
5. primary action and a safe action such as **Keep unchanged**, **Leave
   unapproved**, or **Keep source paused**.

Confirmation is reserved for a consequential commit. The preview itself does
not need an extra acknowledgment checkbox. Stale previews fail closed and
refresh automatically.

### 4. Technical details

Technical details are opt-in and read-only unless a field is genuinely a user
choice. This layer may expose:

- installation and connector identifiers;
- entity and attribute keys;
- revisions, sequence numbers, hashes, and protocol versions;
- bounded diagnostic codes and log locations;
- runtime binaries, model identifiers, index generations, and transport state.

The normal screen remains usable when this layer is off. Support instructions
can ask the user to turn it on temporarily.

## Screen model

| Screen | Default experience | Technical details |
|---|---|---|
| Today | What changed, what needs a decision, and what Cortex handled | Projection freshness and bounded telemetry limits |
| Memories | Search, source menu, readable value, schema-aware correction controls, and **Stop using** | Entity/attribute keys, confidence, fact revision, full path |
| Review | Recommendation, reason, intended effect, source evidence, safe default | Extraction confidence, candidate ID, head revision |
| Clean Up | Why a suggestion appeared, before/result comparison, retained history, one guarded action | Proposal ID, confirmation token state, check code, fact IDs |
| Sources | Connect, pause, resume, schedule, permissions, last successful sync, and guided breaker review | Connector instance, cursor/checkpoint, provider error code |
| System | Working normally, repairing, needs access, or needs a decision; reversible repair runs automatically | Component codes, index generations, hashes, bridge/runtime versions |
| Privacy | Lock toggle, model-boundary choice, retention explanation | Transport and authority details |
| Settings | Appearance, launch, notifications, simple/technical view | Installation selection and runtime paths |

## Core journeys

The journeys in this section are target Phase 6 behavior. The implemented
checkpoint is stated in the delivery slices and roadmap summary; first-run
lifecycle control and automatic recovery are not yet implied.

### Target first run

The app discovers a healthy installation and opens it. If none exists, it
offers a recommended setup based on locally available prerequisites. For a Mac
with an authenticated Codex CLI and Ollama, **Local storage + Codex** is
preselected and explained in one sentence. The app performs init, verify,
doctor, scheduler convergence, and client registration. The user is asked only
for the memory-space name and any permission or provider choice that cannot be
derived safely.

If setup fails, the screen states:

- what happened;
- what Memory Cortex already tried;
- whether any data changed; and
- the single next decision, if one remains.

### Target routine use

Capture, retrieval, source polling, retries, health checks, and reversible
repair continue without user work. Today and the menu bar remain quiet when no
decision is pending. Opening the app is for visibility and control, not a daily
maintenance ritual.

### Target review

Suggestions remain untrusted until promoted. The card must include bounded
source evidence and any conflicting current memory. Confidence is labeled as
an extraction signal, not proof of truth. **Leave unapproved** is the safe
default. A future policy may allow narrowly scoped user rules, but a confidence
threshold alone never authorizes automatic trust elevation.

### Target cleanup

The system may detect and preview exact duplicates automatically. It may not
perform an unsupported merge or ambiguous correction. Every proposal shows
the current values and the proposed result. Dismissal or snooze is durable and
bound to the reviewed fact revisions so the same unchanged proposal does not
reappear.

### Target sources

Source setup moves from digest copy/paste and CLI repetition into the app. The
app carries approval digests internally. A delete/rewrite circuit breaker
keeps the source paused and shows affected counts, bounded samples, the reason
for the pause, the recommended action, and the effect of each choice.

### Target recovery

Memory Cortex automatically attempts bounded reversible repair, reconnect, and
scheduler convergence. It asks the user only for missing authentication,
changed permissions, unavailable local models, a new provider boundary, a
restore target, or destructive approval. Diagnostic codes remain available in
technical details and logs, not as the primary instruction.

## Language rules

- Lead with the effect: **Agents will stop using this memory**.
- Use the product term after the plain term when needed: **Saved history
  (append-only ledger)**.
- Replace authority with **Added by** or **Source** in the default interface.
- Use **Automatic repair** only after an actual repair attempt has a recorded
  outcome. Otherwise use **Repair needed** or **Repair check**.
- Replace installation ID with **Memory installation** and hide its value.
- Replace commit with **Apply**, **Save**, **Approve**, or **Restore**.
- Never ask a user to copy an opaque digest or edit JSON in the normal flow.
- Never show an error code without the plain-language state and next action.
- Do not repeat a warning through a checkbox and a confirmation dialog. One
  clear guarded decision is enough.

## Required protocol additions

The simple control layer cannot be a decorative shell over CLI instructions.
It requires bounded bridge methods for:

- installation discovery, plan, init, verify, doctor, repair, and progress;
- source list, status, preview, apply, pause, resume, sync, disconnect, and
  authorization handoff;
- durable proposal dismiss/snooze;
- review evidence, conflicting-current-memory context, and explicit rejection;
- bounded field schemas, allowed choices, validation rules, and typed
  correction values for schema-generated editors;
- background hygiene counts and decision reasons in the system summary; and
- repair attempts and user-action requirements as structured states.

Lifecycle and source mutations remain outside the content session token and
use a separate narrowly scoped control capability. Secrets remain in the OS
credential store and never cross into Swift values.

## Delivery slices

### 6.1 Plain-language and control foundation

- Simple mode is the default; technical details are opt-in.
- Replace implementation terms in primary labels.
- Remove redundant acknowledgment checkboxes.
- Add recommendation, reason, effect, reversibility, and safe-default copy to
  review and cleanup.
- Render the actual cleanup result, not only the inputs.
- Replace generic structured-value editing with schema-aware toggles, menus,
  pickers, and bounded forms. Keep unsupported structured values read-only.
- Complete the screen-by-screen raw-surface inventory and prioritized control
  conversion in the
  [usability simplification backlog](USABILITY-SIMPLIFICATION.md).

### 6.2 Autonomous lifecycle

- Discover or create the recommended installation from the app.
- Run verify, doctor, bounded repair, and scheduler convergence automatically.
- Replace offline CLI instructions with a guided setup or a single repair
  action.

### 6.3 Source control plane

- Add, authorize, schedule, pause, resume, sync, and disconnect sources with
  native controls.
- Convert folder and destructive-delta digest workflows into internal guarded
  approvals.

### 6.4 Decision policies

- Add durable dismiss/snooze and narrowly scoped user preferences.
- Aggregate low-frequency notifications.
- Keep trust elevation and destructive scope human-controlled.

### 6.5 Usability acceptance

- Run first-time and recovery tasks with uninvolved users.
- Complete accessibility review with a human screen-reader user.
- Use instrumented task completion, error recovery, and interruption counts to
  remove remaining cognitive load.

## Acceptance criteria

Phase 6 is complete only when:

1. a supported Mac user can reach a healthy recommended local installation
   without opening Terminal;
2. normal source setup and operation use native controls, not JSON or digest
   copy/paste;
3. schema-backed memory changes use the matching toggle, menu, picker, or
   bounded form, while unsupported structured values remain read-only;
4. the default interface exposes no raw ID, hash, revision, protocol, launchd,
   or transport value;
5. every interruption states recommendation, reason, effect, reversibility,
   and safest default;
6. deterministic reversible repair happens without a user checklist;
7. review never auto-promotes untrusted content from confidence alone;
8. cleanup always renders both the current state and proposed result;
9. dismissed unchanged decisions do not repeatedly return;
10. every consequential action has one primary action, one safe alternative,
   stale-state protection, and an audit record; and
11. the complete Swift, bridge, isolation, privacy-lock, lifecycle, security,
    accessibility, and visual-comparison gates pass.
