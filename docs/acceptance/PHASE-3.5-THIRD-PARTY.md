# Phase 3.5 third-party connector acceptance

Date: 2026-07-19

## Evaluator posture and isolation

I acted as an uninvolved connector author. I worked only in this repository and
read only the permitted public connector SDK documentation, public SDK
exports/types/source needed to understand the contract, the connector template,
and root build configuration needed to run commands. I did not inspect any
donor connector implementation, any private/internal Memory Cortex package,
prior phase notes, or existing connector source. An initial filename listing
showed that other connector package directories exist, but I did not open or
read them.

No private help was requested or received. The implementation uses only these
Memory Cortex imports:

- `@memory-cortex/connector-sdk`
- `@memory-cortex/connector-sdk/testing` (synthetic tests only)

Protocol behavior was checked against the [RSS 2.0
specification](https://www.rssboard.org/rss-specification), [RFC
4287](https://www.rfc-editor.org/rfc/rfc4287.html) (Atom), [RFC
5005](https://www.rfc-editor.org/rfc/rfc5005.html) (feed paging/archive links),
and [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html) (HTTP validators and
`Retry-After`).

## Deliverable

`examples/third-party-rss-connector` is a dependency-free RSS 2.0 and Atom 1.0
connector package with:

- a strict, closed settings parser and public manifest;
- bounded HTTPS fetches, manual/revalidated redirects, operation timeouts,
  cumulative response limits, XML depth/node/attribute limits, DTD/entity
  rejection, entry/page limits, output limits, and bounded cursor retention;
- RSS `guid` / Atom `id` / link identity preference plus an explicitly labeled
  deterministic content fallback;
- deterministic host-hashed external IDs, revisions, page IDs, ordering, and
  checkpoints;
- conditional `ETag`/`Last-Modified` requests for single-page feeds;
- bounded Atom/RSS `rel="next"` traversal, completed before one SDK page is
  yielded;
- retry, throttling, `Retry-After`, permission, authentication, provider
  availability, hostile-link, invalid-response, oversized-response, and
  cancellation mappings;
- in-flight abort plus cancellation-aware backoff;
- an intentionally non-destructive manifest with no `deletes` capability;
- synthetic public conformance and provider-path tests; and
- an opt-in `RSS_LIVE=1 RSS_LIVE_URL=...` harness that is skipped ordinarily.

## Authoritative deletion decision

The connector never emits deletes. RSS/Atom documents are commonly rolling
views and neither RSS 2.0 nor Atom makes absence from the current feed an
authoritative tombstone. A disappeared entry remains materialized. Empty
feeds, partial pagination, permission loss, authentication failure, parsing
failure, throttling, and provider errors also produce no deletion signal. A
future delete-capable version would need an explicit provider extension with
documented tombstone semantics; it must not reuse rolling-feed absence.

## Documentation gaps, questions, and ambiguities

1. **Replay versus mutable snapshot feeds.** The SDK clearly requires replay
   for the same cursor and provider state, but a public rolling feed can change
   between apply and checkpoint after a crash. A connector cannot reproduce a
   vanished response across a fresh process without storing response content
   somewhere, and the public author context intentionally offers no object
   store. I interpreted the contract as deterministic for unchanged provider
   state, matching the wording and conformance runner. This unavoidable live
   source race deserves an explicit snapshot-source note.
2. **Remote pagination versus SDK pages.** The docs explain SDK page replay but
   do not recommend how snapshot protocols with remote `rel="next"` chains
   should map to checkpoints. Committing an HTTP validator on the first SDK
   page could hide remaining remote pages. I chose to finish a bounded remote
   chain and emit one bounded SDK page.
3. **Conditional requests on paged feeds.** A root-page `304` does not prove
   archive pages are unchanged. No SDK guidance covers this. I enable HTTP
   validators only after a single-page scan and rescan multi-page feeds.
4. **No timestamp in RSS items.** `SourceDoc.timestamp` and checkpoint
   `observedAt` are mandatory, while RSS dates are optional. The docs prohibit
   local wall-clock replay data but do not prescribe a missing-source-time
   policy. I use entry time, feed time, HTTP time, then the fixed Unix epoch.
5. **Missing stable provider identity.** RSS `guid` is optional. The SDK says
   IDs must be stable but cannot create a stable provider ID where none exists.
   The connector falls back to link, then a content digest and labels that case
   `derived-content`; an edit can appear as a new document.
6. **Cursor/output budgets.** The mock host publishes defaults, but the SDK
   does not export a production host page/cursor budget or an author helper to
   measure a page. I conservatively cap canonical event output and retained
   revisions. A documented portable budget would reduce guesswork.
7. **Cancellation-aware sleep.** `ConnectorClock.sleep` has no cancellation
   parameter. I race it against `cancellation.wait()`. The losing sleep cannot
   be cancelled, although it has no side effect beyond its timer.
8. **Network address validation.** The security guide requires guarding
   private and metadata targets, but the standard Fetch API exposes neither
   DNS resolution nor the connected peer address. The package rejects literal
   IPs, localhost/local names, non-HTTPS URLs, credentials, fragments,
   non-default ports, and non-allowlisted continuation hosts. DNS rebinding or
   a public hostname resolving privately still requires host egress controls.
   A public resolver/transport policy hook would make the guidance achievable
   portably.
9. **Redirect metadata shape.** The SDK specifies the policy but no transport
   abstraction or redirect helper. I defined an injected transport with manual
   redirects so synthetic tests use the same classification path.
10. **401 on an unauthenticated connector.** The fixed error vocabulary has
    `authentication-failed`, while manifest auth is `none`. I map HTTP 401 to
    `authentication-failed` because it is the closest machine policy; 403 maps
    to `permission-denied`. Clarification on public-source 401 would help.
11. **No safe diagnostics channel.** Provider errors must remain content-free,
    correctly, but there is no optional redacted operator diagnostic interface
    in `ConnectorAuthorContext`. This connector therefore discards raw fetch
    and parser causes at the boundary.
12. **Feed paging scope.** RFC 5005 has richer subscription/archive semantics
    than a simple next-link walk. This connector supports bounded `rel="next"`
    traversal only; it does not claim a reconstructed complete archive.
13. **Strict XML versus ecosystem tolerance.** A no-dependency implementation
    can securely support well-formed RSS 2.0 and Atom, but it will reject broken
    XML that tolerant feed readers may accept. The SDK does not recommend a
    reviewed XML dependency or parser profile. This package favors bounded,
    well-formed input over silent repair.

## False starts and corrections

- The machine's default Node was `v26.0.0`, outside the SDK's declared
  `>=22.13.0 <23` engine. All actual gates were rerun with
  `/opt/homebrew/opt/node@22/bin` (`v22.x`).
- A combined temporary-directory cleanup command using `rm -rf` was rejected by
  the command safety policy. I switched to a new `mktemp` directory; no project
  file was affected.
- The first typecheck found one TypeScript narrowing issue in a canonical JSON
  helper. I added an explicit readonly-record narrowing.
- The first test run had one incorrect assertion: it assumed mock-host document
  order followed subjects, while the public mock host orders external IDs. The
  test now sorts the compared subjects and still proves rolling-feed absence
  does not delete either document.
- The first lint run exposed Node globals (`TextEncoder`, `setTimeout`) that the
  root ESLint globals do not declare and one multiline property-access parse
  ambiguity. I replaced them with explicit `node:util`/`node:timers` imports
  and a named iterable.
- One intermediate format check correctly failed after a later bounds edit; I
  reran the package formatter before the final gates.

## Validation results

All final connector gates ran under Node `v22.23.1` and npm `10.9.8`:

| Gate | Exact result |
| --- | --- |
| Public SDK build | `pnpm --filter @memory-cortex/connector-sdk build` passed |
| Public SDK tarball setup | SDK `1.0.0` packed, installed into the connector with `npm install --package-lock=false --ignore-scripts --no-save`; 90 packages added, audit reported 0 vulnerabilities |
| SDK resolution check | Connector resolved `@memory-cortex/connector-sdk 1.0.0` as an installed tarball, not a workspace symlink |
| `npm run typecheck` | Passed, exit 0 |
| `npm run lint` | Passed with 0 warnings/errors, exit 0 |
| `npm run format:check` | Passed: all matched files use Prettier style, exit 0 |
| `npm test` | Passed, exit 0: 10 tests, 9 passed, 0 failed, 1 skipped (the opt-in live test) |
| Public conformance | Passed inside the synthetic suite, including replay, incremental sync, cancellation, authentication failure, throttling, and cursor recovery; delete check correctly skipped because the manifest declares no deletes |
| `npm pack --dry-run` | Passed, exit 0: 10 files, 20.6 kB packed / 91.6 kB unpacked |
| Lockfile check | No connector `package-lock.json` created; repository `pnpm-lock.yaml` was not edited by this work (it was already modified on entry) |
| Live provider | Intentionally not run: no explicit `RSS_LIVE_URL` was supplied; ordinary test output recorded the harness as skipped |

The final tarball contains only `README.md`, `package.json`, and compiled
`dist` JavaScript/declarations/maps. Tests, local `node_modules`, source, and
fixtures are excluded.

## Repository hygiene

No lockfile, existing SDK document, existing package, or donor implementation
was edited. The repository was already dirty before this exercise; those
pre-existing changes were left untouched. No commit was created.
