# Native App Control Protocol v1

Status: private application protocol. It is not MCP, a public SDK, or a network
service.

## Process and framing

The macOS app launches the Node executable and CLI payload bundled inside the
signed app, using this logical command shape exactly:

```text
memory-cortex app-bridge --protocol 1 --install-id <install-id>
```

That bundled command reads the selected installed local configuration and data
root. It does not execute the CLI installer's durable `bin.js`. The app owns the
child process. Requests travel on stdin; responses and events travel on stdout;
fixed, content-free diagnostics travel on stderr. Each stdin or stdout line is
one UTF-8 JSON value followed by `\n`. Frames are processed in arrival order and
one request completes before the next begins. The maximum input or output frame
is 1 MiB. Input JSON is additionally bounded to 24 levels, 10,000 nodes, and
128 KiB per string.

The bridge does not open a TCP port. Ending stdin ends the protocol and closes
every open runtime. Output backpressure is honored.

For `exact-only`, no vector extension or model provider is opened. For semantic
profiles, the bundled command resolves the architecture-specific sqlite-vec
extension from the install's verified, owned durable-runtime assets, then opens
the configured embedding/extraction providers using opaque OS credential-store
references. A missing owned vector asset or incomplete semantic provider config
fails startup with a fixed, content-free diagnostic. The bridge never silently
downgrades a semantic install to exact-only and never loads an arbitrary
extension path supplied over the protocol.

## Envelopes

A request has exactly these fields, with `spaceSession` omitted for global
methods:

```json
{
  "id": "req-1",
  "version": 1,
  "method": "memory.list",
  "spaceSession": "<opaque-token>",
  "params": { "limit": 40 }
}
```

A correlated request produces exactly one response, containing exactly one of
`result` or `error`:

```json
{"id":"req-1","version":1,"result":{}}
{"id":"req-1","version":1,"error":{"code":"invalid_request","message":"The request is invalid","retryable":false}}
```

Request IDs are caller-selected strings matching `[A-Za-z0-9._:-]{1,128}`.
Unknown fields are rejected. A raw frame that cannot provide a trustworthy
request ID cannot be correlated: the bridge emits one `protocol.fatal` event
with `invalid_frame` and closes the channel. It never fabricates an ID.

## Negotiation and space sessions

1. The first successful method must be global `hello` with
   `{"supportedVersions":[1]}`. Repeating the same handshake is safe.
2. `hello` returns protocol and bridge versions, the installed profile, display
   names paired with opaque `spaceHandle` values, capabilities, and limitations.
3. The app opens a space with global `spaces.open {spaceHandle}`.
4. The result contains an opaque, process-local `spaceSession`. Every scoped
   method must carry it. Opening the same space again reuses its live session.
5. `spaces.close {}` closes that space runtime and invalidates its token.

Raw internal `spaceId` values never cross the wire. A session resolves once to
one immutable `SpaceContext`; callers cannot substitute a space in method
parameters. At most 16 spaces are advertised or open.

The `hello` capability list is intentionally exact:

```text
spaces.sessions
system.summary
activity.recent
memories.read
memories.versioned-write
review.pending
hygiene.preview
hygiene.atomic-single-fact
```

Version 1 also advertises `live-processing-unavailable` and
`atomic-merge-unavailable`.

## Methods

All fields shown as optional may be omitted, not set to an arbitrary null.
List/search/activity limits are 1–100. Cursors are opaque.

| Method            | Scope  | Parameters                                                                        | Result                                                             |
| ----------------- | ------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `hello`           | global | `supportedVersions: [1]`                                                          | protocol selection, spaces, capabilities, limitations              |
| `spaces.open`     | global | `spaceHandle`                                                                     | `spaceSession`, display name                                       |
| `spaces.close`    | space  | none                                                                              | `closed: true`                                                     |
| `system.summary`  | space  | none                                                                              | health, index state, ledger head/counts, observation limits        |
| `activity.recent` | space  | optional `limit`                                                                  | recent canonical ledger events and window completeness             |
| `memory.list`     | space  | optional `cursor`, `limit`, `filters`                                             | bounded memory summaries, page facets, next cursor, head revision  |
| `memory.search`   | space  | `query`; optional `limit`, filters, `includeProvenance`                           | bounded ledger-verified fact results, warnings, head revision      |
| `memory.detail`   | space  | `factId`                                                                          | selected/current value, history, redacted provenance, completeness |
| `review.pending`  | space  | optional `cursor`, `limit`                                                        | lower-authority candidates and head revision                       |
| `memory.promote`  | space  | current `factId`, `expectedRevision`                                              | versioned mutation result                                          |
| `memory.correct`  | space  | current `factId`, `expectedRevision`, typed `value`; optional confidence/validity | versioned mutation result                                          |
| `memory.retract`  | space  | current `factId`, `expectedRevision`, `reason`                                    | versioned mutation result                                          |
| `hygiene.propose` | space  | scan, correct, retract, or merge proposal input                                   | stored proposal or scan results                                    |
| `hygiene.preview` | space  | `proposalId`                                                                      | before/after preview, staleness, confirmation token                |
| `hygiene.commit`  | space  | `proposalId`, `confirmationToken`                                                 | correction/retraction mutation result; merge is refused            |

### Browse filters

`memory.list.filters` supports authority, provenance kind, value type, exact
entity, path prefix, attribute, and status (`all`, `current`, `retracted`, or
`superseded`). Facets describe the returned page and say `scope: "page"`; they
are not represented as global totals.

### Detail and provenance

Summary previews are at most 512 characters. A detail value is returned only
when its encoded typed value fits within 128 KiB; otherwise `value` is null and
`valueTruncated` is true. History is capped at 256 versions and reports
`historyComplete`. Provenance reports generic source labels, kind, timestamps,
and fact ancestry, with `provenanceComplete`. Raw source IDs, external
references, connector credentials, filesystem paths, and database handles are
not exposed.

Search projections can also contain source chunks that are useful to MCP search
but are not memories and cannot be opened by `memory.detail`. The app bridge
verifies every bounded search candidate with the canonical space-bound ledger,
drops non-fact documents, and deduplicates only after verification. If a source
chunk, verification bound, or result limit causes an omission, `partial` is true
and a fixed warning code explains it. Therefore every returned `documentId` is
a fact ID that `memory.detail` can open.

### Activity and observation truth

`activity.recent` reads canonical append-only ledger entries. It reports assert,
correct, promote, and retract events with their actual ledger sequence and
timestamp. `windowStartSequence` and `earlierEventsMayExist` prevent a bounded
window from masquerading as complete history.

Version 1 does not claim to observe live extraction stages, progress
percentages, or active MCP sessions. `system.summary.observation` is fixed to:

```json
{
  "mode": "recent-ledger-only",
  "liveProcessingAvailable": false,
  "activeMcpSessions": null
}
```

An applied mutation made through this bridge emits `memory.changed` immediately
after its correlated response. Mutations from other processes become visible on
the next summary, activity, browse, or search request; version 1 has no
background database polling or listener.

## Mutation safety

Direct promote, correct, and retract calls require both the current `factId` and
the ledger `expectedRevision` returned by a read. A stale head returns
`stale_precondition`; the caller must refresh instead of silently overwriting.
All successful writes create new ledger facts or tombstones. Existing facts are
never updated in place.

Correction accepts a replacement value, confidence, and validity timestamp. It
does not accept a reason because the current ledger command cannot persist a
correction reason honestly. Retraction requires a persisted reason.

Mutation results contain:

```text
operation, status, previousFactId, currentFactId, headRevision, chainSequence
```

`chainSequence` is non-null only for a newly applied command. A
`memory.changed` event is emitted only for an applied command.

## Hygiene workflow

Hygiene is always proposal → preview → explicit commit:

- `scan` examines at most 500 current memories and implements only exact-value
  duplicate detection. Its result explicitly lists semantic duplicates,
  staleness, and contradictions as unsupported policy-dependent checks.
- Correction and retraction proposals can be previewed and committed as one
  append-only ledger command.
- Proposals are process-local, bounded to 100 per open space, and bound to the
  ledger revision at creation. Preview exposes whether the proposal is stale.
- Commit requires the opaque confirmation token and fails with
  `stale_precondition` if any relevant fact or the ledger head changed.
- Merge can be proposed and previewed, but version 1 always returns
  `operation_not_supported` on commit. A safe merge requires a future atomic
  compound ledger command; two separately committed mutations would allow a
  half-applied merge and are deliberately not used.

## Events and terminal failures

Events are not correlated responses:

```json
{"version":1,"event":"memory.changed","spaceSession":"<opaque-token>","payload":{"operation":"correct","status":"applied","previousFactId":"...","currentFactId":"...","headRevision":"...","chainSequence":10}}
{"version":1,"event":"protocol.fatal","payload":{"code":"invalid_frame"}}
```

Within one request, its response is written before any resulting event. The
fatal event has no request ID by design and terminates the transport.

Correlated error codes are:

```text
conflict                     handshake_required
internal                     invalid_request
method_not_found             not_found
operation_not_supported      session_required
session_unavailable          stale_precondition
temporarily_unavailable
```

Error messages are fixed and content-free. Process diagnostics are also fixed
codes such as `app_bridge_invalid_frame`; they never include request data or
memory content.

## Contract fixtures

Strict TypeScript validators live in `src/schemas.ts`. Cross-language golden
fixtures for every request family, result family, mutation event, fatal event,
and error envelope live in `test/fixtures/protocol-v1/`. Native clients must
decode these fixtures in CI. Changing a v1 fixture shape is a protocol change,
not a presentation-layer refactor.
