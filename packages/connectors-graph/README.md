# Microsoft Graph connector

Provider-neutral Microsoft Graph email delta connector. The deployment supplies
an access-token provider, streaming fetch implementation, portable SHA-256
hasher, and clock. Tokens are neither accepted in serializable connector
configuration nor returned in cursors. Delta state URLs remain opaque cursor
state; authentication tokens never enter them.

For Node 22 deployments, `createMicrosoftGraphFetch()` is the production
transport. It pins requests to the configured Graph cloud, rejects redirects and
URL credentials, omits ambient browser credentials and referrers, streams
response bytes, and applies a finite timeout to both headers and body
consumption.

```ts
import {
  createMicrosoftGraphFetch,
  MicrosoftGraphMailConnector,
} from "@memory-cortex/connectors-graph";

const connector = new MicrosoftGraphMailConnector({
  config,
  accessTokens, // injected ephemeral access-token provider
  fetch: createMicrosoftGraphFetch({ cloud: config.cloud }),
  hasher,
  clock,
});
```

`MICROSOFT_GRAPH_CONNECTOR_TYPE` (`memory-cortex.microsoft-graph`) and
`MICROSOFT_GRAPH_CONNECTOR_MANIFEST` describe the stable connector package.
They do not change between installations. `connector.instanceId`, supplied by
`config.connectorInstanceId`, identifies one installation and binds its
checkpoints. Authentication and polling use the cancellation-aware contexts
exported by `@memory-cortex/connector-sdk`.

Each connector instance tracks one configured mailbox/folder pair. Folder
hierarchies use one instance per folder because Microsoft Graph message delta is
folder-scoped. Returned continuation and delta URLs are accepted only when their
origin and route exactly match the configured Microsoft Graph cloud and folder.
Microsoft documents message delta as unavailable in the China deployment, so
that known Graph origin is represented in the closed cloud enum but rejected
for this connector before any network request.

The connector requests text bodies. If Graph still returns HTML, it applies a
conservative non-rendering text conversion. Attachments are not fetched.
Response bodies are incrementally decoded with independent byte and character
limits; the fetch adapter must expose cancellation for prompt upstream abort.

## Delete circuit breaker

Folder-scoped `@removed` entries are authoritative tombstones, but a single
page containing more than `deleteCircuitBreakerThreshold` deletes (default
`20`) fails closed as `response-too-large` with detail
`delete-circuit-breaker` before yield. A runtime may inject
`deleteBatchApproval.approveDeleteBatch()` as a non-serializable approval
capability. Its content-free proposal includes an exact, event-bound `pageId`;
return `{ approved: true, pageId: proposal.pageId }` only for a previously
reviewed exact page. Missing, stale, malformed, throwing, or cancelled approval
never advances the delta checkpoint.

## Opt-in live acceptance gate

No tenant, mailbox identifier, address, or access token is included in this
repository. The skipped `test/graph-live.test.ts` harness accepts an injected
ephemeral access-token provider and a provider-owned disposable-mailbox driver.
The driver must prepare an isolated folder containing one small synthetic
message, make each requested mutation observable before resolving, and remove
all test data during idempotent cleanup.

The live gate verifies an initial delta, restart from the last committed cursor,
a forced 401 refresh followed by a real Graph request, a new message, a move out
of the tracked folder, deletion when the driver supports it, an oversized live
message, fixed throttle classification, malformed-response rejection, and
cleanup. Move-outs and deletes are intentionally both normalized from Graph's
folder-scoped `@removed` entry. Synthetic 401, 429, and malformed transport
responses exercise deterministic boundary cases that a disposable tenant cannot
safely force; successful retry after the synthetic 401 still uses the real
Graph endpoint.

The gate runs only when all three explicit opt-ins are present:

```sh
MEMORY_CORTEX_GRAPH_LIVE=1 \
MEMORY_CORTEX_GRAPH_LIVE_DISPOSABLE_ACK=1 \
MEMORY_CORTEX_GRAPH_LIVE_FIXTURE='file:///absolute/path/to/fixture.mjs' \
pnpm --filter @memory-cortex/connectors-graph test
```

The fixture module exports `{ fixture }` matching `GraphLiveFixture`. It keeps
credentials behind `accessTokens.getAccessToken({ forceRefresh })`; sensitive
inputs may be resolved from the fixture's environment or injected driver, but
must not be exported, returned, logged, or embedded in repository source. The
driver implements `prepare`, `deliver`, `moveOut`,
`deliverOversized`, optional `deleteInPlace`, and `cleanup`. The harness emits
only fixed diagnostic codes and never includes provider exceptions, cursor
links, mailbox/folder identifiers, message identifiers, or token material.

The live harness uses the shipped `createMicrosoftGraphFetch()` transport. A
deployment may still inject a different `GraphFetch`, but that replacement owns
equivalent origin pinning, redirect refusal, finite header/body timeouts, and
prompt upstream cancellation.

Because this connector selects the message body, its read token needs delegated
or application `Mail.Read`; `Mail.ReadBasic` explicitly excludes body content.
Keep any `Mail.ReadWrite` or delivery permission needed by the disposable test
driver separate from the production connector token.

Protocol references:

- [Message delta](https://learn.microsoft.com/en-us/graph/api/message-delta?view=graph-rest-1.0)
- [Message delta synchronization](https://learn.microsoft.com/en-us/graph/delta-query-messages)
- [Graph throttling guidance](https://learn.microsoft.com/en-us/graph/throttling)
- [National cloud endpoints](https://learn.microsoft.com/en-us/graph/deployments)
- [Microsoft Graph permissions reference](https://learn.microsoft.com/en-us/graph/permissions-reference#mailread)
- [Outlook immutable identifiers](https://learn.microsoft.com/en-us/graph/outlook-immutable-id)
