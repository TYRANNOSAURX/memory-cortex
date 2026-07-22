# Connector SDK

Status: Phase 3.1 publishable candidate. Public registry publication and release
provenance are Phase 4 work and are not claimed here.

The connector SDK lets an independently packaged source connector normalize
provider data into deterministic pages without importing Memory Cortex storage,
ingest, runtime, or deployment internals.

This candidate covers authoring, compatibility, standalone testing, and package
shape. It does not yet publish the SDK, discover packages from a registry, load
or activate arbitrary third-party packages, inject an OAuth manager into the
standard author context, or sandbox connector code. Those are separate runtime
and Phase 4 concerns, not implied by a green conformance report.

## Repository map

| Path | Purpose |
| --- | --- |
| `packages/connector-sdk` | Public root, OAuth 2.0, and testing entry points |
| `examples/connector-template` | Copyable synthetic connector package using public imports only |
| `packages/connectors-filesystem` | Bundled local-source implementation for reference |
| `packages/connectors-gmail` | Bundled Gmail provider implementation for reference |
| `packages/connectors-graph` | Bundled Microsoft Graph provider implementation for reference |
| `packages/connectors-imap` | Bundled IMAP provider implementation for reference |
| `packages/connector-host` | Private production host; not an author dependency |

The template is the starting point for an outsider. Bundled connectors are
implementation references, not additional public SDK surfaces.

## Public package paths

```ts
// Protocol, schemas, manifest compatibility, definitions, errors
import { defineConnector } from "@memory-cortex/connector-sdk";

// Runtime-integrator OAuth PKCE and credential lifecycle helpers
import { OAuthPkceService } from "@memory-cortex/connector-sdk/oauth2";

// Standalone mock host and conformance runner
import { runConnectorConformance } from "@memory-cortex/connector-sdk/testing";
```

Only the root, `/oauth2`, and `/testing` paths are exported. A connector must
not import `src/*`, `dist/*`, `@memory-cortex/contracts`, the private production
host, core ingest, or storage adapters.

## Author lifecycle

```text
strict manifest + settings parser
  -> defineConnector(...)
  -> host assigns instanceId and public author context
  -> authenticate(context)
  -> poll(last committed cursor, context)
  -> deterministic SourcePage stream
  -> host validates, scrubs, and durably applies page
  -> host commits checkpoint
```

The package identity (`connectorType`) is stable across installations. The
host-assigned `instanceId` identifies one configured installation and binds all
cursors, checkpoints, page identities, provider state, and secret references.

The host can crash after events commit but before the checkpoint commits.
Replaying from the prior cursor must produce the same deterministic page ID,
canonically identical events, and the same next cursor. The connector never
commits its own Memory Cortex checkpoint.

## Manifest v1

A valid v1 manifest declares:

- `manifestVersion: 1`;
- a stable lowercase/dotted `connectorType`;
- inclusive `sdkCompatibility.minimum` and exclusive
  `sdkCompatibility.maximumExclusive` plain semantic versions;
- unique capabilities;
- `authType` of `none`, `password`, or `oauth2`;
- unique source kinds; and
- a versioned object JSON Schema for non-secret settings.

The current candidate range is:

```ts
sdkCompatibility: {
  minimum: "1.0.0",
  maximumExclusive: "2.0.0",
}
```

The schema should be closed with `additionalProperties: false` at each object
level. It must not contain a host-assigned `connectorInstanceId`. The connector
still implements a strict `parseSettings` function because the SDK validates
JSON serializability but does not execute the manifest's JSON Schema.

See [Compatibility policy](../packages/connector-sdk/COMPATIBILITY.md) for
semver, manifest, cursor, error, and upgrade rules.

## Source pages

A `SourcePage` contains ordered upsert/delete events and a checkpoint. The page
must satisfy these core invariants:

- both checkpoint connector IDs equal `instanceId`;
- `eventCount` equals the number of events;
- cursor sequence increases strictly;
- timestamps are ISO 8601 with an offset;
- external IDs and revisions are stable provider identities;
- page IDs and ordering are deterministic; and
- bodies and metadata contain no credential material.

Checkpoint `observedAt` is deterministic provider/replay metadata. It is never
trusted as the ledger's audit time: the production host stamps its own
acceptance time on sanitized changes and ledger material, while
`SourceDoc.timestamp` preserves provider event time.

Connector output is untrusted data even though connector code is trusted. The
production host validates and bounds it before the core ingest path.

## Delete and move policy

The `deletes` capability is allowed only with authoritative evidence. A
provider tombstone, documented deletion transition, or complete authorized
snapshot comparison can support a delete.

Absence from a page or listing never supports a delete when pagination is
incomplete, a response is partial or empty unexpectedly, permissions changed,
authentication expired, a mount/source is unavailable, a cursor expired, an
item failed parsing, or the provider is throttled/unavailable. On ambiguity,
emit no delete and do not advance destructive state.

Manifest v1 has no move event. Preserve the same external ID and upsert changed
metadata where the provider identity is stable. If provider identity changes,
upsert the new identity before deleting the old identity and require
authoritative evidence for both.

## Authentication

- `none`: return `ready` with no secret references.
- `password`: keep only a logical credential name in settings and use
  callback-scoped `credentials.withSecret` access.
- `oauth2`: a runtime integrator wires `OAuthPkceService`,
  `OAuthCredentialManager`, scoped secret/pending/metadata stores, crypto,
  IDs, and provider exchange/refresh clients from the `/oauth2` entry point.
  The secret store journals ownership before each write and exposes
  `ownedRefs()` so interrupted writes remain repairable.

The standard `ConnectorDefinition.create` context does not itself contain an
`OAuthCredentialManager`; OAuth manager/provider wiring is an integration
responsibility. Connector code receives only the public author context unless
an integrating runtime explicitly supplies additional provider dependencies.

`AuthState` contains secret references and non-secret metadata only. Token,
password, authorization-code, PKCE-state, and verifier bytes never belong in
settings or serialized auth state.

See [Authoring guide](../packages/connector-sdk/AUTHORING.md) for each pattern
and [SDK security](../packages/connector-sdk/SECURITY.md) for buffer ownership
and zeroing requirements.

## Fixed source failures

Provider exceptions are mapped to `SourceConnectorError` with protocol version
1, a recognized code, `retryable`, and optional `retryAfterMs`. The base error
uses fixed provider-neutral messages and retains no provider cause. Boundaries
use `parseSourceConnectorFailure` rather than relying on `instanceof`.

Provider response bodies, URLs, account identifiers, source content, and
credentials must not enter errors, diagnostics, or conformance reports.

Cancellation is requested through the auth/poll operation context. A connector
that must unwind reports `SourceConnectorError("cancelled", false)`. It is
cooperative in the current in-process model, so provider calls still need
finite timeouts and explicit abort/cleanup wiring.

## Standalone testing

`MockConnectorHost` requires no Memory Cortex installation. It validates public
auth/page contracts, bounds in-memory materialization, applies events, and can
inject a crash after page application but before checkpoint commit.

`runConnectorConformance` creates fresh synthetic subjects and reports fixed,
content-free checks for:

- manifest and authentication;
- initial and incremental sync;
- crash/checkpoint replay convergence;
- deletes when declared;
- already-cancelled host operations and an immediately cancelled first poll;
- host rejection of malformed and oversized synthetic pages; and
- optional source authentication failure, throttling, reauthorization, and
  cursor recovery scenarios.

Each lifecycle step consumes one complete `poll` iterable, which may contain
multiple pages and cursor-only checkpoints. The incremental check compares an
advanced subject with an identical unadvanced control, so a no-op advance that
only reveals preloaded state fails. The mock host binds a cursor-sequence
transition to one page ID and canonical page fingerprint, then checks
materialized convergence after a crash/replay. Connector tests should
additionally replay through a newly constructed connector/process over the same
durable provider state.

Current coverage still has deliberate limits. Its cancellation check does not
replace a real in-flight provider abort, authentication-cancellation, and
cleanup test. Host-rejection probes do not replace tests that the connector
itself never emits malformed or oversized pages.

Provider connectors also require live sandbox tests for pagination,
permissions, auth refresh, throttling, source loss, redirects, response bounds,
and delete semantics. Live tests must be explicit opt-in and must not place real
data or credentials in fixtures or ordinary CI logs.

## Exact candidate validation

From the repository root with Node.js `>=22.13.0 <23`:

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm --filter @memory-cortex/connector-sdk typecheck
pnpm --filter @memory-cortex/connector-sdk build
pnpm --filter @memory-cortex/connector-sdk test
pnpm --filter @memory-cortex/connector-sdk pack --dry-run
```

Clean-room tarball test:

```sh
TMP_DIR="$(mktemp -d)"
pnpm --filter @memory-cortex/connector-sdk pack \
  --pack-destination "$TMP_DIR"
cp -R examples/connector-template "$TMP_DIR/connector"
cd "$TMP_DIR/connector"
npm install "$TMP_DIR/memory-cortex-connector-sdk-1.0.0.tgz"
npm test
npm pack --dry-run
```

This proves the template consumes packaged public exports without workspace
links. It does not publish either package and does not replace Phase 4 release
gates.

## Trust disclosure

The current connector runs as trusted in-process arbitrary code under the same
OS user. The SDK is not a sandbox and does not provide least-privilege OS
isolation. API omission of internal stores does not stop a malicious package
from calling Node.js or OS APIs directly.

A future opt-in subprocess protocol may add crash, timeout, frame, and
backpressure containment. No such runner or protocol exists today, and a child
process alone would not provide least privilege without OS sandboxing and a
credential/network capability design.

See [ADR-0004](./ADR-0004-connector-trust-boundary.md) for the decision and
future boundary, and [SDK security](../packages/connector-sdk/SECURITY.md) before
installing or reviewing any third-party connector.

## Further reading

- [Package README](../packages/connector-sdk/README.md)
- [Complete authoring guide](../packages/connector-sdk/AUTHORING.md)
- [Compatibility policy](../packages/connector-sdk/COMPATIBILITY.md)
- [Security model](../packages/connector-sdk/SECURITY.md)
- [Copyable connector template](../examples/connector-template/README.md)
