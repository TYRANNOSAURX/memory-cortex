# CalDAV connector

`@memory-cortex/connectors-caldav` reads calendar objects from one explicitly
approved CalDAV collection through the public Memory Cortex connector SDK.
It implements the WebDAV collection-sync report from RFC 6578 and requests
iCalendar data as defined by RFC 4791.

This package is a source candidate, not a public registry release.

## Security and scope

- The transport is pinned to the exact configured collection URL. Redirects,
  credentials in URLs, cross-origin member links, query-bearing member links,
  and non-HTTPS remote endpoints are rejected. Loopback HTTP is allowed for a
  local sandbox.
- Authorization is supplied by the host at request time and is never stored in
  connector settings, cursors, documents, errors, or test output.
- XML DTDs and entity declarations are rejected. Responses, resource counts,
  iCalendar bodies, content lines, and retry delays are bounded.
- Attachments and binary calendar properties are not fetched or indexed.
- A delete is emitted only for a `404` or `410` member response in an
  authenticated `DAV:sync-collection` result. A missing item, a failed report,
  or `401`/`403` permission loss never implies deletion.
- Delete batches at or above the configured circuit-breaker threshold require
  an exact, runtime-only approval bound to the page and event digest.

The account credential needs read access to the selected calendar collection
and support for `DAV:sync-collection`. The connector intentionally does not
discover arbitrary home sets or calendars from a broad account credential.

## Normalization

Each CalDAV resource becomes one source document. `VEVENT` and `VTODO`
components are rendered as bounded plain text containing summary, description,
location, dates, status, organizer, attendees, URL, categories, and recurrence
fields. The document identity is a connector-scoped hash of the member path;
ETags provide change revisions. Floating or TZID-only dates remain visible in
the body but do not become a fabricated UTC timestamp. `LAST-MODIFIED`,
`DTSTAMP`, and UTC/all-day `DTSTART` values are used in that order when valid.

## Deterministic tests

```sh
corepack pnpm --filter @memory-cortex/connectors-caldav typecheck
corepack pnpm --filter @memory-cortex/connectors-caldav test
```

The synthetic suite covers initial and incremental sync, crash replay,
authoritative deletion, permission loss, authentication refresh, throttling,
cancellation, hostile XML/member links, response bounds, cursor recovery, and
the public SDK conformance runner.

## Opt-in live sandbox

Create a disposable calendar collection containing only synthetic events. Pass
an already-formed HTTP `Authorization` header through the environment; do not
write it to a repository file or shell history.

```sh
export MEMORY_CORTEX_CALDAV_LIVE=1
export MEMORY_CORTEX_CALDAV_COLLECTION_URL='https://calendar.example.test/dav/calendars/test/main/'
export MEMORY_CORTEX_CALDAV_AUTHORIZATION='Bearer REDACTED'
corepack pnpm --filter @memory-cortex/connectors-caldav test -- caldav-live
```

The live harness is read-only. It proves initial and incremental collection
sync without logging source content or authorization. Provider-specific
revocation, permission-removal, throttling, and delete drills require a
disposable controlled account and must be recorded separately; a skipped live
test is not live-provider evidence.

Primary protocol references:

- [RFC 4791: Calendaring Extensions to WebDAV](https://www.rfc-editor.org/rfc/rfc4791)
- [RFC 6578: Collection Synchronization for WebDAV](https://www.rfc-editor.org/rfc/rfc6578)
