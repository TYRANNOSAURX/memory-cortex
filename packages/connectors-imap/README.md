# IMAP connector

Strict, folder-scoped IMAP connector for servers that can provide deterministic
incremental state. The production wire adapter is `ImapFlowClient`, backed by
[ImapFlow 1.4.7](https://github.com/postalsys/imapflow/tree/v1.4.7) under its
[MIT license](https://github.com/postalsys/imapflow/blob/v1.4.7/LICENSE). One
connector instance binds one host, port, account, and an ordered set of folders.
Passwords, app passwords, and OAuth bearer tokens are supplied only by the
injected secret provider; they are rejected from serializable configuration and
never appear in authentication state, cursors, IDs, or errors.

```ts
import { ImapFlowClient, ImapMailConnector } from "@memory-cortex/connectors-imap";

const connector = new ImapMailConnector({
  config,
  secrets, // injected password, app-password, or OAuth access-token provider
  client: new ImapFlowClient(),
  hasher,
  clock,
  cancellation,
});
```

## Security and capability contract

`ImapFlowClient` opens **implicit TLS** from the first byte (`secure: true`),
sets `doSTARTTLS: false`, pins SNI to the configured hostname, verifies the
certificate and hostname, and requires TLS 1.2 or newer. ImapFlow logging, raw
wire logging, and log events are disabled. Connection, greeting, socket, lock,
operation, cancellation, and body-stream boundaries are finite. The connector
verifies the negotiated session before selecting a folder. It requires
`IMAP4rev1` or `IMAP4rev2` plus `UIDPLUS`, `CONDSTORE`, and `QRESYNC`; both
`CONDSTORE` and `QRESYNC` must also be enabled. Servers without that combination
are rejected instead of falling back to a mailbox-count heuristic.

The adapter first fetches only UID, flags, MODSEQ, INTERNALDATE, ENVELOPE, and
BODYSTRUCTURE. After that metadata iterator has completed, it opens a fresh
read-only folder lock and downloads only transfer-decoded inline `text/plain` or
`text/html` parts with an explicit byte ceiling. It never asks ImapFlow for raw
message source, attachments, or non-text body parts. The connector independently
bounds MIME depth, part count, streamed bytes, and decoded characters, prefers
`text/plain`, and uses conservative HTML-to-text fallback.

The exported session port is deliberately above raw IMAP framing. Initial-page
requests use an exclusive `afterUid`/`beforeUid` range. The production adapter
scans bounded 10,000-UID numeric windows, so sparse UID allocation cannot be
mistaken for contiguous messages and every partial initial page advances its
checkpoint. Incremental responses must contain only the changes represented by
their returned UIDNEXT, last UID, and HIGHESTMODSEQ checkpoint. A change set
larger than the configured page limit fails closed as `response-too-large`
instead of advancing an unsafe partial MODSEQ checkpoint. Adapter failures use
the fixed `SourceConnectorError` contract without retaining server text, wire
commands, or credentials.

## Synchronization semantics

Each folder cursor carries `UIDVALIDITY`, the initial `UIDNEXT`/MODSEQ baseline,
last processed UID, current `UIDNEXT`/MODSEQ, and a bounded hashed replay window.
Initial scans stop at the captured UIDNEXT boundary. Incremental sync performs a
read-only QRESYNC `SELECT` with the prior UIDVALIDITY and HIGHESTMODSEQ, then
combines UID `FETCH ... CHANGEDSINCE` for existing messages with a separate UID
range for newly delivered mail. This prevents a concurrent new message with an
older MODSEQ from being skipped when another change advances HIGHESTMODSEQ.

Only explicit QRESYNC `VANISHED` records, including `VANISHED (EARLIER)`, produce
delete events. Sequence-number `EXPUNGE` notifications are ignored. A `\Deleted`
flag is an upsert with flag metadata until the message is actually expunged.
Moves are therefore represented as a VANISHED delete in the source folder and,
when the destination is configured, a new upsert under its destination-folder
identity. An empty, unavailable, or ambiguously changed folder never triggers a
mass delete. A changed `UIDVALIDITY` returns `cursor-expired`; an operator must
explicitly authorize a fresh initial scan.

An incremental page containing more than `deleteCircuitBreakerThreshold`
VANISHED tombstones (default `20`) fails closed as `response-too-large` with
detail `delete-circuit-breaker` before yield. A runtime may inject
`deleteBatchApproval.approveDeleteBatch()` as a non-serializable approval
capability. Its content-free proposal includes an exact, event-bound `pageId`;
return `{ approved: true, pageId: proposal.pageId }` only for a previously
reviewed exact page. Missing, stale, malformed, throwing, timed-out, or
cancelled approval never advances the folder checkpoint.

Provider behavior varies. Gmail, Microsoft, Fastmail, and self-hosted servers may
differ in QRESYNC enablement, OAuth SASL mechanism, namespace naming, throttling,
and retention of expunge history. The concrete adapter owns wire parsing, SASL,
timeouts, and safe pagination while honoring the exported request contract.

## Opt-in live gate

No account credentials or live server are included. The skipped
`test/imapflow-live.test.ts` harness accepts an injected secret provider and a
provider-owned disposable-mailbox driver. It exercises verified TLS and
capabilities, initial body streaming, reconnect, changed flags, new delivery,
expunge/VANISHED, and optionally UIDVALIDITY reset. It never prints or returns a
credential. Opt in by setting `MEMORY_CORTEX_IMAP_LIVE_FIXTURE` to an ESM module
that exports `{ fixture }` matching `ImapLiveFixture`, then run the package test
command. The mailbox must have a valid certificate and verified
QRESYNC/CONDSTORE/UIDPLUS support.

From the repository root, replace only the fixture-module placeholder and run
the package's actual live-gated test script:

```sh
MEMORY_CORTEX_IMAP_LIVE_FIXTURE='file:///absolute/path/to/imap-live-fixture.mjs' \
corepack pnpm --filter @memory-cortex/connectors-imap test
```

The normal adversarial suite uses an injected fake ImapFlow factory. It verifies
TLS constructor options, password/OAuth separation, credential-free errors,
sparse and dense pages, checkpoint monotonicity, changed flags, new delivery,
VANISHED EARLIER, UIDVALIDITY mismatch, cancellation and timeouts, malformed and
oversized MIME, attachment exclusion, and fresh reconnects without network or
secrets.

Protocol references:

- [IMAP4rev2 (RFC 9051)](https://www.rfc-editor.org/rfc/rfc9051)
- [QRESYNC (RFC 7162)](https://www.rfc-editor.org/rfc/rfc7162)
- [UIDPLUS (RFC 4315)](https://www.rfc-editor.org/rfc/rfc4315)
- [IMAP over TLS (RFC 8314)](https://www.rfc-editor.org/rfc/rfc8314)
- [OAuth for mail protocols (RFC 7628)](https://www.rfc-editor.org/rfc/rfc7628)
- [ImapFlow client API](https://imapflow.com/docs/api/imapflow-client/)
- [ImapFlow message fetching guide](https://imapflow.com/docs/guides/fetching-messages/)
- [ImapFlow source](https://github.com/postalsys/imapflow)
