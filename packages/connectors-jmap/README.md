# JMAP mail connector

RFC 8620/8621 mail connector built only on the public
`@memory-cortex/connector-sdk` contract. It discovers and validates a JMAP
Session resource, scans one configured mailbox with `Email/query` plus bounded
`Email/get` calls, then consumes account-wide `Email/changes` pages.

The deployment supplies the access-token provider, SHA-256 hasher, clock, and
transport. Tokens are runtime capabilities: they are not accepted in
serializable configuration, cursors, pages, errors, or approval proposals.

```ts
import {
  createJmapFetch,
  JmapMailConnector,
} from "@memory-cortex/connectors-jmap";

const config = {
  connectorInstanceId: "personal-mail",
  sessionUrl: "https://mail.example/.well-known/jmap",
  approvedOrigins: ["https://api.example"],
  accountId: "A_primary",
  mailboxId: "M_archive",
  source: "personal-mail",
};

const connector = new JmapMailConnector({
  config,
  accessTokens,
  fetch: createJmapFetch({
    sessionUrl: config.sessionUrl,
    approvedOrigins: config.approvedOrigins,
  }),
  hasher,
  clock,
});
```

`JMAP_CONNECTOR_TYPE` (`memory-cortex.jmap-mail`) and
`JMAP_CONNECTOR_MANIFEST` identify the package. `connector.instanceId`
identifies one configured installation and binds every checkpoint.

## Endpoint and token policy

Production endpoints must use HTTPS. Plain HTTP is accepted only for literal
loopback hosts (`localhost`, `127.0.0.1`, or `[::1]`) so a local disposable
sandbox can be used without weakening remote transport requirements.

The Session URL's origin is implicitly approved. Every additional origin that
may receive the bearer token, including a cross-origin Session redirect or
`apiUrl`, must be listed exactly in `approvedOrigins`; entries are origins, not
paths. URL credentials and fragments are rejected. The Node 22 transport uses
manual redirects, omits ambient credentials/referrers, disables caching, and
applies a finite timeout to headers and streamed body consumption. The
connector validates each redirect target before making the next authenticated
request, bounds redirect count, and rejects loops.

The Session must advertise both `urn:ietf:params:jmap:core` and
`urn:ietf:params:jmap:mail`. Core request/get limits and the configured
account's mandatory Mail capability record are validated before the API URL is
used. `Email/get` IDs are split by the advertised `maxObjectsInGet`, and every
request is checked against `maxSizeRequest`.

## Synchronization and deletion semantics

Initial synchronization first obtains the Email state with an empty
`Email/get`, then pages an `Email/query` filtered by `inMailbox`. Once the query
is complete, the cursor transitions to `Email/changes` from that pre-query
state. Changes that occur while the initial query is being scanned therefore
remain visible on the next incremental round. Query state is held stable across
pages; if the server invalidates it, the connector fails with `cursor-expired`
instead of advancing an inconsistent checkpoint.

Incremental synchronization honors `hasMoreChanges` and intermediate
`newState` values. RFC-permitted overlap between `created`, `updated`, and
`destroyed` is handled deterministically, with an explicit `destroyed` result
taking precedence. Updated Emails fetched successfully with an authoritative
`mailboxIds` map that excludes the configured mailbox produce a delete for the
mailbox-scoped document. A `notFound` result never produces a delete, and no
events are yielded if a method-level permission error occurs.

The connector asks only for `textBody` and its text body values. It never asks
for attachment blobs, HTML body values, all body values, download URLs, or blob
content. Non-plain MIME leaves that legitimately appear in RFC 8621's
`textBody` selection are ignored. Response bytes, decoded characters, query
size, body parts, body characters, mailbox maps, redirects, pages per poll,
and retries are all independently bounded.

HTTP 401 is retried once with
`accessTokens.getAccessToken({ forceRefresh: true })`; another 401 is a fixed
`authentication-failed` result. HTTP 429/503 honors bounded `Retry-After` and
is cancellation-aware. JMAP request and method errors are mapped to fixed
public SDK failure codes without retaining provider descriptions.

## Delete circuit breaker

A page with more deletes than `deleteCircuitBreakerThreshold` (default `20`)
is blocked before yield. A runtime may inject the non-serializable
`deleteBatchApproval` capability. Its content-free proposal is bound to the
exact page and delete revisions by a SHA-256 digest. Approval must return:

```ts
{
  proposalVersion: 1,
  connectorInstanceId: proposal.connectorInstanceId,
  digest: proposal.digest,
}
```

Missing, stale, malformed, throwing, or cancelled approval does not advance
the Email state.

## Opt-in disposable live sandbox

No server, username, account ID, mailbox ID, email address, or credential is
stored in this repository. `test/live-harness.test.ts` remains skipped unless
all three explicit opt-ins are present:

```sh
MEMORY_CORTEX_JMAP_LIVE=1 \
MEMORY_CORTEX_JMAP_LIVE_DISPOSABLE_ACK=1 \
MEMORY_CORTEX_JMAP_LIVE_FIXTURE='file:///absolute/path/to/jmap-fixture.mjs' \
pnpm --filter @memory-cortex/connectors-jmap test
```

The fixture module exports `{ fixture }` with this shape:

```ts
export const fixture = {
  config: {
    sessionUrl: "https://sandbox.example/.well-known/jmap",
    approvedOrigins: ["https://sandbox-api.example"],
    accountId: "A_disposable",
    mailboxId: "M_disposable",
  },
  accessTokens: {
    async getAccessToken({ forceRefresh }) {
      // Return an ephemeral token without logging or exporting it.
    },
  },
  sandbox: {
    async prepare() {
      // Reset the isolated mailbox and seed one small synthetic email.
    },
    async deliver() {
      // Deliver one new small synthetic email to the tracked mailbox.
    },
    async moveOut() {
      // Move the most recently delivered email to another mailbox.
    },
    async deleteInPlace() {
      // Optional: destroy one still-tracked synthetic email.
    },
    async cleanup() {
      // Idempotently remove every fixture-created artifact.
    },
  },
};
```

The gate verifies initial sync, restart from the committed cursor, forced token
refresh followed by a real request, new-mail incremental sync, authoritative
mailbox-removal deletion, optional destroyed-ID deletion, and cleanup. It emits
only fixed diagnostic codes. The sandbox driver may need write privileges;
the production connector itself requires only the provider's read scope.

Protocol references:

- [RFC 8620: The JSON Meta Application Protocol](https://www.rfc-editor.org/rfc/rfc8620.html)
- [RFC 8621: The JSON Meta Application Protocol for Mail](https://www.rfc-editor.org/rfc/rfc8621.html)
