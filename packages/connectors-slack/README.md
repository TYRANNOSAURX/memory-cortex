# Slack connector

Allowlist-scoped Slack Web API connector for channels, top-level messages, and
thread replies. It imports only the public `@memory-cortex/connector-sdk` root,
OAuth, and testing contracts. It has no storage, host, ingest, or adapter
dependency.

One connector instance binds one Slack workspace ID and an ordered, explicit
set of conversation IDs. The allowlist is part of every cursor. Changing the
workspace, channel order, or source name invalidates the cursor instead of
silently changing the source boundary.

The default snapshot manifest ceiling is 5,000 documents per instance (10,000
maximum) so replay cursors remain bounded. Use multiple narrowly scoped
instances rather than turning one connector into an unbounded workspace export.

```ts
import { createConnectorInstance } from "@memory-cortex/connector-sdk";
import {
  createSlackConnectorDefinition,
  createSlackFetch,
} from "@memory-cortex/connectors-slack";

const definition = createSlackConnectorDefinition({
  accessTokens, // injected OAuth-backed ephemeral token provider
  fetch: createSlackFetch(),
});

const connector = createConnectorInstance(definition, {
  instanceId: "team-slack",
  settings: {
    workspaceId: "T0123456789",
    channelIds: ["C0123456789"],
    source: "slack-team",
  },
  context: publicConnectorAuthorContext,
});
```

Tokens are never accepted in settings. `accessTokens.getAccessToken()` is a
runtime capability; `accessTokens.authState()` can bridge the public OAuth
manager's reference-only state. The connector retries one provider auth failure
with `forceRefresh: true`, then returns fixed `authentication-failed` or
`reauth-required` state without retaining Slack's response.

## Synchronization and normalization

Each cycle is a bounded, checkpointed snapshot of the configured allowlist:

1. `conversations.info` normalizes the channel name, topic, purpose, type,
   archive/privacy/share/member flags, and stable channel ID.
2. `conversations.history` walks every cursor page in provider order.
3. Every root with replies is expanded through all cursor pages of
   `conversations.replies`; the repeated root is skipped and each reply keeps
   `channelId`, `threadTs`, and root/reply metadata.
4. A final local page compares the prior complete manifest with the current
   complete manifest and emits bounded tombstones for missing messages.

Every provider response page produces a Memory Cortex checkpoint. The cursor
contains the provider cursor, pending thread roots, page phase, generation, and
bounded ID/revision manifests. A host may commit events and crash before the
checkpoint; replay from the prior cursor produces the same page identity and
ordered events for an unchanged provider page. `maxPagesPerPoll` stops only at
a committed provider or delete-page boundary, so a later poll resumes rather
than restarting the scan.

Channel documents use `slack:channel:<channel-id>`. Message and reply documents
use `slack:message:<channel-id>:<message-ts>`. Slack's per-channel message
timestamp remains the provider identity; document timestamps are normalized to
ISO 8601. Revisions are hashes of the bounded normalized document, not raw
Slack objects. Attachments, files, blocks, profiles, reactions, and arbitrary
provider fields are not copied into metadata.

## Delete and permission safety

Slack documents that hidden `message_deleted` events are delivered through its
event surfaces and do not appear in `conversations.history`. This polling
connector therefore treats only either an explicit `message_deleted` payload
passed through its exported normalizer or a complete authorized snapshot
comparison as deletion evidence.

Absence never becomes a delete when any provider page is missing or ambiguous:

- `missing_scope`, `no_permission`, `not_in_channel`, `channel_not_found`,
  workspace-access errors, and HTTP 403 stop the cycle as
  `permission-denied`;
- an invalid Slack cursor or a thread that disappears during pagination stops
  as `cursor-expired`;
- HTTP 429, provider errors, cancellation, invalid JSON, oversized responses,
  or incomplete pagination stop before delete comparison; and
- Slack's `is_limited: true` history marker fails closed because the visible
  response is not a complete deletion baseline.

A missing configured channel is deliberately not interpreted as a deleted
channel because Slack's `channel_not_found` response does not distinguish every
permission and identity failure needed for destructive action.

Delete pages are bounded by `deletePageSize`. A page larger than
`deleteCircuitBreakerThreshold` requires an injected runtime approval whose
returned `pageId` exactly matches the content-bound proposal. Missing, stale,
malformed, throwing, or cancelled approval does not advance the checkpoint.

## Rate limiting and cancellation

The default history/reply page size is `15`, matching Slack's current limit for
affected non-Marketplace applications. Slack currently documents a one-request
per-minute limit for `conversations.history` and `conversations.replies` for
those applications. Complete snapshots can therefore be slow; keep the
allowlist narrow and set a scheduling interval appropriate to the workspace.

HTTP 429 and Slack `ratelimited` responses honor the integer-seconds
`Retry-After` header, bounded by `maxRetryAfterMs`. Missing or malformed headers
use bounded exponential delay. Retries are finite. Terminal throttle failures
carry only the provider-neutral code and retry delay.

Provider fetch, response-body streaming, retry sleeps, authentication, page
normalization, delete approval, and every yield are cancellation-aware.
`createSlackFetch()` pins `https://slack.com/api/{auth.test,conversations.info,
conversations.history,conversations.replies}`, rejects redirects and URL
credentials, omits ambient browser credentials/referrers, streams bounded
responses, and applies a finite request/body timeout.

## Slack app scopes

Request only the conversation types placed in the instance allowlist:

| Conversation type | Metadata scope | History scope |
| --- | --- | --- |
| Public channel | `channels:read` | `channels:history` |
| Private channel | `groups:read` | `groups:history` |
| Direct message | `im:read` | `im:history` |
| Multi-person direct message | `mpim:read` | `mpim:history` |

Bot tokens can read only conversations available to the installed app under
Slack's token and membership rules. Use a dedicated Slack app, OAuth v2,
allowlisted conversations, and the minimum scopes above. Keep any mutation
scopes used by a disposable test driver separate from the connector token.

## Deterministic tests

The ordinary package suite uses synthetic fixtures only. It covers:

- public SDK conformance, initial/incremental sync, crash replay, and restart;
- history and reply pagination with channel/root/reply normalization;
- complete-snapshot deletion and explicit deletion tombstones;
- permission loss, limited history, cursor expiry, and mass-delete approval;
- `Retry-After`, finite throttling, token refresh, and reauthorization;
- in-flight cancellation/abort, response bounds, hostile transport targets,
  and credential/content-free errors.

From the repository root with Node 22:

```sh
corepack pnpm --filter @memory-cortex/connectors-slack typecheck
corepack pnpm --filter @memory-cortex/connectors-slack build
corepack pnpm --filter @memory-cortex/connectors-slack test
```

## Opt-in disposable-workspace gate

No Slack workspace, channel, message, client secret, signing secret, access
token, refresh token, or fixture module is included. The skipped
`test/live-harness.test.ts` gate loads an operator-owned ESM module exporting
`{ fixture }` that implements `SlackLiveFixture`.

The driver must create an isolated non-personal channel with one small synthetic
message, wait for Slack propagation, add a top-level message and thread reply,
optionally remove/restore connector access, optionally delete the created root,
and idempotently remove every artifact. The fixture supplies a normal ephemeral
token provider and a provider that returns an invalid token before forced
refresh. The harness never logs token, workspace, channel, message, response,
or fixture-module values; driver failures become fixed stage names.

Explicitly acknowledge the destructive disposable-workspace contract:

```sh
MEMORY_CORTEX_SLACK_LIVE=1 \
MEMORY_CORTEX_SLACK_LIVE_DISPOSABLE_ACK=1 \
MEMORY_CORTEX_SLACK_LIVE_FIXTURE='file:///absolute/path/to/slack-live-fixture.mjs' \
corepack pnpm --filter @memory-cortex/connectors-slack test
```

The live gate verifies authentication, initial sync, restart, top-level and
thread delivery, optional permission loss/restoration, optional deletion,
one-shot auth refresh, cleanup, plus synthetic throttle and malformed-response
classification. A green ordinary CI run reports the live case as skipped until
all three opt-ins and an operator-owned fixture are present.

Official Slack references:

- [OAuth v2 installation and token handling](https://api.slack.com/authentication/oauth-v2)
- [`auth.test`](https://api.slack.com/methods/auth.test)
- [`conversations.info`](https://api.slack.com/methods/conversations.info)
- [`conversations.history`](https://api.slack.com/methods/conversations.history)
- [`conversations.replies`](https://api.slack.com/methods/conversations.replies)
- [Message events and `message_deleted`](https://api.slack.com/events/message)
- [Web API rate limits and `Retry-After`](https://api.slack.com/apis/rate-limits)
