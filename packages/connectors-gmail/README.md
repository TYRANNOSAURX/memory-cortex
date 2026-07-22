# Gmail connector

Label-scoped Gmail API connector. One connector instance tracks one configured
Gmail user/account and one immutable label ID. The deployment injects a scoped
access-token provider, streaming fetch implementation, portable SHA-256 hasher,
and clock. Serializable configuration and cursors never contain OAuth tokens.

For Node 22 deployments, `createGmailFetch()` is the production transport. It
pins the official Gmail API origin, rejects redirects and URL credentials, omits
ambient browser credentials and referrers, streams response bytes, and applies a
finite timeout to both headers and body consumption.

```ts
import {
  createGmailFetch,
  GmailMailConnector,
} from "@memory-cortex/connectors-gmail";

const connector = new GmailMailConnector({
  config,
  accessTokens, // injected ephemeral access-token provider
  fetch: createGmailFetch(),
  hasher,
  clock,
});
```

`GMAIL_CONNECTOR_TYPE` (`memory-cortex.gmail`) and
`GMAIL_CONNECTOR_MANIFEST` describe the stable connector package. They do not
change between installations. `connector.instanceId`, supplied by
`config.connectorInstanceId`, identifies one installation and binds its
checkpoints. Authentication and polling use the cancellation-aware contexts
exported by `@memory-cortex/connector-sdk`.

Initial synchronization captures a mailbox `historyId` before listing messages,
pages through `messages.list`, then transitions the final cursor to incremental
history from that original baseline. This deliberately replays changes that race
the initial scan. Incremental synchronization never silently resets an expired
history cursor.

The connector recursively normalizes bounded MIME trees, prefers `text/plain`,
falls back to conservative HTML-to-text conversion, and never calls the Gmail
attachments endpoint. API responses are streamed with byte and decoded-character
limits and best-effort upstream cancellation.

## Delete circuit breaker

Gmail history tombstones and tracked-label removals are authoritative delete
signals, but a single page containing more than
`deleteCircuitBreakerThreshold` deletes (default `20`) fails closed as
`response-too-large` with detail `delete-circuit-breaker` before the page is
yielded. A runtime may inject `deleteBatchApproval.approveDeleteBatch()` as a
non-serializable approval capability. The callback receives only a content-free
proposal whose `pageId` binds the exact cursor transition and ordered events;
return `{ approved: true, pageId: proposal.pageId }` only for an already
reviewed exact page. Missing, stale, malformed, throwing, or cancelled approval
never advances the checkpoint.

## OAuth

Required least-privilege scope:

`https://www.googleapis.com/auth/gmail.readonly`

The narrower `gmail.metadata` scope is insufficient because Gmail forbids
`format=full` body access with that scope. A live deployment needs a Google Cloud
project with Gmail API enabled, an OAuth consent screen/client, redirect URI,
refresh-token storage, user consent, and any production verification required
for Gmail user-data scopes.

## Opt-in disposable-mailbox acceptance gate

`test/live-harness.test.ts` contains a live gate around the production connector
and `createGmailFetch()`. It is skipped unless all three variables are set:

- `MEMORY_CORTEX_GMAIL_LIVE=1`
- `MEMORY_CORTEX_GMAIL_LIVE_DISPOSABLE_ACK=1`
- `MEMORY_CORTEX_GMAIL_LIVE_FIXTURE=<ESM module specifier>`

From the repository root, replace only the fixture-module placeholder and run
the package's actual live-gated test script:

```sh
MEMORY_CORTEX_GMAIL_LIVE=1 \
MEMORY_CORTEX_GMAIL_LIVE_DISPOSABLE_ACK=1 \
MEMORY_CORTEX_GMAIL_LIVE_FIXTURE='file:///absolute/path/to/gmail-live-fixture.mjs' \
corepack pnpm --filter @memory-cortex/connectors-gmail test
```

The module exports `{ fixture }` implementing `GmailLiveFixture`. The fixture
injects a valid ephemeral token provider, a provider that deliberately supplies
an expired token before its forced refresh, and a disposable-mailbox driver. No
token, mailbox identifier, module path, provider response, or message content is
logged or included in a harness error.

The disposable driver must isolate a non-personal mailbox and dedicated label,
prepare an initial message, wait for Gmail history propagation, deliver a new
message, remove the tracked label (the move/label-leave case), prepare a separate
deletion candidate, optionally delete it, and clean up every created message and
label. The gate exercises initial sync, restart from the committed cursor,
incremental delivery, label removal, deletion when the driver reports it is
supported, one-shot expired-auth refresh, terminal throttle classification, and
malformed/oversized response rejection.

Keep mutation credentials separate from the connector credential. The connector
app requires only `gmail.readonly`. A test driver that changes labels needs
`gmail.modify`; one that sends through the API also needs `gmail.send`. Permanent
`users.messages.delete` requires the full mail scope, so a driver without that
test-only permission must return `"unsupported"` and still remove its disposable
artifacts through its authorized cleanup channel. Do not point the harness at a
personal mailbox or reuse a production refresh token.

Official references:

- [Synchronize Gmail clients](https://developers.google.com/workspace/gmail/api/guides/sync)
- [Mailbox profile](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile)
- [History list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list)
- [Messages list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list)
- [Messages get](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get)
- [Messages delete](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/delete)
- [Message and MIME resources](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages)
- [Gmail API errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors)
- [Google OAuth scopes](https://developers.google.com/identity/protocols/oauth2/scopes)
