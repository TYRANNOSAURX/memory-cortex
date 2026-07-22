# Phase 3.2 additional connector acceptance

Date: 2026-07-19

Result: **source acceptance passed; live provider acceptance remains open**.

Phase 3.2 adds production-oriented Slack, Notion, CalDAV, and JMAP connector
packages plus a standalone local-folder authoring example. Every implementation
uses only the public connector SDK at the Memory Cortex boundary. None imports
core, runtime, ledger, index, checkpoint, or storage-adapter internals.

## Evidence

| Connector | Synthetic result | Destructive and failure behavior | Live result |
| --- | --- | --- | --- |
| Slack | 25 passed, 1 live skipped | Complete-snapshot or explicit-event deletes only; permission loss, incomplete pagination, throttling, refresh, reauthorization, cancellation, replay, and mass-delete approval covered | Not run; disposable workspace fixture and explicit acknowledgement were not supplied |
| Notion | 18 passed, 1 live skipped | Only provider `in_trash` state is authoritative; permission loss, incomplete pagination, throttling, reauthorization, cancellation, replay, and delete approval covered | Not run; disposable workspace fixture and explicit acknowledgement were not supplied |
| CalDAV | 12 passed, 1 live skipped | Only authenticated `sync-collection` 404/410 members delete; permission loss never becomes absence; scoped authentication probe, one refresh, throttling, cancellation, replay, and delete approval covered | Not run; collection URL and authorization were not supplied |
| JMAP | 17 passed, 1 live skipped | Explicit destroyed IDs or successfully fetched authoritative mailbox state delete; `notFound` and method permission errors do not; scoped Session probe, one refresh, throttling, cancellation, replay, and delete approval covered | Not run; disposable account fixture and explicit acknowledgement were not supplied |
| Local folder example | 8 passed | Delete only after a complete bounded scan; permission, limit, cursor, or I/O failure aborts; static symlink and traversal attacks fail closed | Local packed-SDK install and conformance passed |

All counts above are from a Node `v22.23.1` rerun on 2026-07-19. The four
provider suites ran together with:

```sh
pnpm --filter @memory-cortex/connectors-slack \
  --filter @memory-cortex/connectors-notion \
  --filter @memory-cortex/connectors-caldav \
  --filter @memory-cortex/connectors-jmap test
```

The local-folder package was copied outside the workspace, installed against a
freshly packed `@memory-cortex/connector-sdk@1.0.0` tarball, and passed
typecheck, all eight tests including public conformance, and `npm pack
--dry-run`. This proves the example does not rely on a workspace link or a
Memory Cortex installation.

## Authentication correction found during review

An adversarial Phase 4 review found that the first CalDAV and JMAP candidates
reported `ready` without testing provider credentials. The reviewed versions
now perform bounded, scope-relevant authentication probes before returning
ready. They refresh once after 401, then return the fixed reauthorization state
after repeated credential failure. HTTP 403 remains permission denied, and
cancellation is checked before network I/O. Direct tests cover these paths.

## Public SDK and trust boundary

- Production connector packages depend only on
  `@memory-cortex/connector-sdk` from the Memory Cortex workspace.
- Their public-boundary imports are covered by the repository boundary lint.
- The local-folder example and independent RSS proof install the packed public
  SDK rather than workspace internals.
- Connectors execute as trusted in-process code. Phase 3.2 does not claim an OS
  sandbox or a subprocess isolation boundary.

## Deliberate safety limits

The local-folder example is for a trusted, owner-controlled tree. It rejects
static symlinks, cursor traversal, and resolved paths outside the allow-root,
and it opens final files with `O_NOFOLLOW`. Portable Node filesystem APIs do not
provide a race-free directory-descriptor traversal, so an untrusted process
that can concurrently rename intermediate directories can still create a
time-of-check/time-of-use race. The README requires OS isolation for an
adversarial tree.

Provider live tests are opt-in and destructive by design. Their exact
environment gates are documented in each connector README. The local
credential index was checked before closing this record and documents no
Slack, Notion, CalDAV, or JMAP disposable provider credentials. Skipped live
tests therefore remain **unproven**, not passed.

## Acceptance decision

The code, public-SDK boundary, synthetic provider behavior, destructive safety,
and local example satisfy Phase 3.2 source acceptance. The roadmap's stronger
requirement that every provider connector pass a live sandbox remains open and
is a Phase 4.2 no-go cell until real disposable provider accounts are supplied
and the recorded harnesses pass.
