# Notion connector

Scoped Notion connector built only against the public
`@memory-cortex/connector-sdk` entry points and Notion's public REST API. It
normalizes pages, database containers, data-source schemas, data-source rows,
and recursively paginated block content. No Memory Cortex runtime, storage,
contract, host, or adapter package is imported.

The connector pins `Notion-Version: 2026-03-11`. A deployment injects an
ephemeral access-token provider, fetch implementation, portable SHA-256 hasher,
and clock. Tokens never enter serializable settings, events, or cursors.

```ts
import {
  createNotionFetch,
  NotionConnector,
} from "@memory-cortex/connectors-notion";

const connector = new NotionConnector({
  config: {
    connectorInstanceId: "team-notion",
    roots: [
      { kind: "page", id: "..." },
      { kind: "database", id: "..." },
      { kind: "data_source", id: "..." },
    ],
    source: "notion",
  },
  accessTokens, // injected OAuth or static-token provider
  fetch: createNotionFetch(),
  hasher,
  clock,
});
```

`NOTION_CONNECTOR_TYPE` (`memory-cortex.notion`) is the stable package
identity. `config.connectorInstanceId` identifies one installation and binds
its cursors and page IDs. Manifest settings deliberately omit that host-owned
field.

## Incremental model

Notion does not expose a polling delta cursor, and its Search endpoint is
explicitly not guaranteed to exhaustively enumerate everything a connection
can access. This connector therefore does not use Search as an inventory.
Operators configure one or more explicit roots:

- `page`: retrieve the page, recursively paginate its block tree, and discover
  child pages and child databases;
- `database`: retrieve the database container and follow each listed data
  source; or
- `data_source`: retrieve its schema, paginate its query results, and follow
  every returned row page.

Each poll performs a bounded complete traversal of that explicit scope before
yielding its first page. The committed cursor contains a sorted inventory of
resource IDs and exact normalized revisions. Later polls emit only revisions
that changed. Large change sets are checkpointed in deterministic batches; if
the host stops after one batch, a new poll rescans and emits the uncommitted
remainder. A no-change poll emits one deterministic cursor-only checkpoint.

This inventory approach is intentionally conservative:

- a provider error, incomplete pagination, or permission failure occurs before
  any event/checkpoint is yielded;
- a resource absent from a later parent/query traversal remains in cursor
  inventory, is probed directly by stable ID for `in_trash`, and is never
  inferred deleted from absence;
- a data-source query that reaches Notion's 10,000-result cap fails closed as
  `response-too-large`, because completeness cannot be proven at the cap; and
- configured limits require large workspaces to be split across connector
  instances rather than silently truncated.

The cursor grows with the bounded resource inventory. `maxResourcesPerPoll`
is therefore both a scan and durable-cursor safety limit. Block pages are
consumed as a stream rather than accumulated across the whole tree, query pages
are reduced to stable IDs immediately, and `maxScanCharacters` bounds the
normalized event material retained before the first checkpoint.

## Normalization

Page documents include normalized properties and recursively ordered plain-text
block content. Database documents include title, description, parent metadata,
and stable child data-source identities. Data-source documents include their
normalized property schema; each row is emitted separately as a page document.

Provider identities are namespaced:

- `notion:page:<id>`
- `notion:database:<id>`
- `notion:data-source:<id>`

Revisions hash the normalized content, provider edit timestamps, parent/schema
metadata, and block revision state. Notion-hosted signed file URLs and expiry
timestamps are intentionally omitted because they are short-lived bearer
capabilities; stable filenames and file-upload IDs remain. Attachments are not
downloaded.

Notion documents that inline page-property values can truncate large formulas,
rollups, relations, and people lists. This connector preserves the bounded
values returned by Retrieve page and marks no absence as authoritative. It does
not claim complete expansion of every large computed property. Linked data
sources are also not retrievable through the API; share and configure the
original data source instead.

## Delete and permission policy

The only deletion signal is an object returned by Notion with `in_trash: true`.
That field produces a tombstone for a page, database, or data source. A later
`in_trash: false` response produces a restoration upsert.

Notion documents HTTP 404 as ambiguous: the object may not exist, or it may no
longer be shared with the connection. Both 403 and 404 are therefore classified
as non-retryable `permission-denied`. Neither status, Search absence, query
absence, pagination failure, or an unexpectedly empty response emits a delete.

A poll containing more than `deleteCircuitBreakerThreshold` tombstones
(default `20`) fails before its first yield unless the runtime supplies
`deletePlanApproval.approveDeletePlan()`. Approval is bound to one exact plan ID
derived from the prior sequence and ordered event identities. Missing, stale,
throwing, or cancelled approval cannot advance the checkpoint.

## Retry, authentication, and cancellation

The Node 22 `createNotionFetch()` transport pins `https://api.notion.com`,
rejects redirects and URL credentials, omits ambient credentials/referrers,
streams response bytes, and keeps one finite timeout over headers and body.

- 401 forces one access-token refresh; a second 401 becomes
  `authentication-failed`. `authenticate()` reports `reauth-required` for that
  terminal condition.
- 429 respects integer-second `Retry-After`, retries within configured bounds,
  then emits retryable `throttled` with a bounded delay.
- 409 and 5xx responses use bounded exponential/`Retry-After` retry, then emit
  retryable `provider-unavailable`.
- cancellation races token acquisition, fetch, response-body iteration,
  throttling sleep, and delete approval. It aborts the transport/iterator on a
  best-effort basis and emits fixed non-retryable `cancelled`.

Public Notion connections use OAuth 2.0 and require the **read content**
capability. An internal connection or personal access token can be supplied by
an access-token provider that ignores `forceRefresh`, but the secret still must
remain outside configuration. Explicitly share every configured root (and any
related original database/data source) with the connection.

## Deterministic tests

Ordinary tests are synthetic and network-free. They cover SDK conformance,
initial/incremental sync, crash replay, all three resource kinds, nested block
and data-source pagination, trash/restoration, 403/404 permission loss,
throttling/transient retry, one-shot refresh, terminal reauthorization,
cancellation, malformed/oversized responses, and exact mass-delete approval.

From the repository root with Node 22:

```sh
pnpm --filter @memory-cortex/connectors-notion typecheck
pnpm --filter @memory-cortex/connectors-notion build
pnpm --filter @memory-cortex/connectors-notion test
```

## Opt-in disposable-workspace gate

`test/live-harness.test.ts` is skipped unless all three variables are present:

```sh
MEMORY_CORTEX_NOTION_LIVE=1 \
MEMORY_CORTEX_NOTION_LIVE_DISPOSABLE_ACK=1 \
MEMORY_CORTEX_NOTION_LIVE_FIXTURE='file:///absolute/path/to/notion-live-fixture.mjs' \
pnpm --filter @memory-cortex/connectors-notion test
```

The fixture module exports `{ fixture }` matching `NotionLiveFixture`. It must
use an isolated, non-production workspace and provide:

- roots containing a page with at least two direct blocks and a database/data
  source with at least two rows (the harness forces `pageSize: 1` and proves
  both pagination paths);
- an access-token provider that can honor `forceRefresh`;
- idempotent prepare, edit, add-row, trash, restore, access-revoke,
  access-restore, propagation-wait, and cleanup operations; and
- a trash candidate whose connector external ID is returned only in memory.

Notion exposes no API for changing which pages are shared with a connection, so
the permission-loss driver step must use a disposable workspace/UI automation
or equivalent administrative test channel. Cleanup must restore access before
removing every fixture-created object. Keep mutation/admin credentials separate
from the connector's read-only credential. The harness emits only fixed error
codes and never includes tokens, workspace/page/database IDs, provider bodies,
fixture paths, or source content in diagnostics.

The live path also verifies restart, edit and new-row incrementality, trash and
restore, permission-loss recovery, a synthetic 401 followed by a real refreshed
request, terminal reauthorization, bounded throttling, malformed-response
classification, and in-flight cancellation/abort. Provider failures that are
unsafe or impractical to force are injected at the transport boundary while the
successful lifecycle uses the real Notion API.

This repository contains no Notion client ID, client secret, redirect URI,
refresh token, personal access token, disposable workspace, or live fixture
module. The live gate therefore remains skipped until an operator supplies all
of them out of tree.

## Official Notion references

- [Authorization](https://developers.notion.com/guides/get-started/authorization)
- [Search limitations](https://developers.notion.com/reference/search-optimizations-and-limitations)
- [Retrieve a page](https://developers.notion.com/reference/retrieve-a-page)
- [Retrieve block children](https://developers.notion.com/reference/get-block-children)
- [Database object](https://developers.notion.com/reference/database)
- [Retrieve a database](https://developers.notion.com/reference/retrieve-database)
- [Data source object](https://developers.notion.com/reference/data-source)
- [Retrieve a data source](https://developers.notion.com/reference/retrieve-a-data-source)
- [Query a data source](https://developers.notion.com/reference/query-a-data-source)
- [Page property values](https://developers.notion.com/reference/page-property-values)
- [Pagination](https://developers.notion.com/reference/pagination)
- [Request limits](https://developers.notion.com/reference/request-limits)
- [Status codes](https://developers.notion.com/reference/status-codes)
- [Trash a page](https://developers.notion.com/reference/trash-page)
- [API version changes](https://developers.notion.com/reference/changes-by-version)
