# RSS and Atom feed connector

This clean-room example is a useful third-party connector built only against
the public `@memory-cortex/connector-sdk` entry points. It reads RSS 2.0 and
Atom 1.0 feeds over HTTPS, follows bounded same-origin (or explicitly
allowlisted) redirects and `rel="next"` links, and emits stable feed-entry
upserts.

The connector deliberately does **not** declare `deletes`. RSS and Atom feeds
are usually rolling views: an older entry disappearing from a feed is not an
authoritative deletion signal. A missing item, empty response, permission
loss, pagination limit, parse failure, or failed request never emits a delete.

## Settings

Only `feedUrl` is required. It must be an HTTPS URL on a public-looking DNS
hostname with no credentials, fragment, or non-default port.

```js
{
  feedUrl: "https://news.example.test/feed.xml",
  allowedHosts: ["archive.example.test"],
  maxItems: 200,
  maxFeedPages: 3,
  maxResponseBytes: 1048576,
  requestTimeoutMs: 15000,
  maxAttempts: 3,
  baseRetryDelayMs: 250,
  maxRetryAfterMs: 60000,
  maxTrackedEntries: 1000
}
```

`allowedHosts` is needed only for an intentional cross-host redirect or Atom
pagination link. The initial host is added automatically. DNS rebinding and a
hostname that resolves to a private address cannot be ruled out by the Web
Fetch API alone; operators needing network-level SSRF prevention must apply an
egress policy outside the in-process connector.

## Checkpoints and identity

- Atom `id`, RSS `guid`, then an entry link are preferred as source identity.
- If all are absent, a deterministic content-derived fallback is used and
  labeled `derived-content`; edits can consequently appear as a new item.
- External IDs and revisions are SHA-256 digests made with the host hasher.
- The cursor stores a bounded recent `external_id -> revision` set plus HTTP
  validators. It never stores response bodies.
- A remote pagination chain is fetched completely within configured limits and
  emitted as one bounded SDK page, so no conditional validator can commit
  before the chain is complete.
- `ETag`/`Last-Modified` revalidation is used only for a prior single-page
  feed. Multi-page feeds are rescanned because a root-page `304` does not prove
  archive pages are unchanged.

Entries without usable dates fall back to the feed timestamp, HTTP
`Last-Modified`/`Date`, then the Unix epoch. The fallback is deterministic and
identified in metadata through the feed format and identity kind, but it is
not a claim about publication time.

## Security and bounds

The package has no runtime dependency beyond the public SDK. Its XML reader
rejects DTDs/entities and malformed documents, and bounds response bytes,
element depth, nodes, attributes, feed pages, entries, redirects, retries,
timeouts, and retained cursor entries. The built-in fetch transport disables
automatic redirects and bounds the decompressed byte stream.

This remains trusted JavaScript running in the host process. It is not a
sandbox.

## Tests

In an external copy, install the published SDK-compatible major and run:

```sh
npm install
npm run typecheck
npm test
npm run lint
npm run format:check
npm pack --dry-run
```

The ordinary suite is entirely synthetic and includes public SDK conformance,
crash replay, rolling-feed non-deletion, pagination, throttling, permission and
authentication failures, response bounds, hostile continuations, and
in-flight cancellation.

The live harness is opt-in and never runs without an explicit URL:

```sh
RSS_LIVE_URL="https://example.org/feed.xml" npm run test:live
```

It performs a real HTTPS fetch and prints no feed content or URL.
