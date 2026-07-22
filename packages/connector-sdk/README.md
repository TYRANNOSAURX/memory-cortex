# Memory Cortex connector SDK

`@memory-cortex/connector-sdk` is the public TypeScript contract for source
connectors. It includes manifest validation, connector construction helpers,
provider-neutral errors, OAuth 2.0 PKCE and credential helpers, an in-memory
mock host, and a deterministic conformance runner.

This directory is a Phase 3.1 publishable candidate. It is not a claim that the
package is available from a public registry. Registry publication, provenance,
and release distribution belong to Phase 4.

## Requirements

- Node.js `>=22.13.0 <23`
- An ESM TypeScript or JavaScript package
- Only JSON-serializable connector settings, cursors, metadata, and events

## Public entry points

```ts
import {
  SourceConnectorError,
  createConnectorInstance,
  defineConnector,
  validateConnectorManifest,
  type SourceConnector,
} from "@memory-cortex/connector-sdk";

import {
  OAuthCredentialManager,
  OAuthPkceService,
} from "@memory-cortex/connector-sdk/oauth2";

import {
  MockConnectorHost,
  runConnectorConformance,
} from "@memory-cortex/connector-sdk/testing";
```

The OAuth entry point is runtime-integrator plumbing. It is not automatically
present in `ConnectorAuthorContext`; an integrating host must construct and
inject its credential manager, stores, crypto, and provider clients.

No other package path is public. In particular, do not import `dist/*`,
`src/*`, Memory Cortex internal contracts, the production connector host, or
storage adapters.

## Validate this candidate from the repository

From the repository root:

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm --filter @memory-cortex/connector-sdk typecheck
pnpm --filter @memory-cortex/connector-sdk build
pnpm --filter @memory-cortex/connector-sdk test
pnpm --filter @memory-cortex/connector-sdk pack --dry-run
```

The repository pins `pnpm@10.32.1`. The copyable synthetic package lives at
`examples/connector-template`. It builds and tests against the public package
entry points only.

After Phase 4 publishes the package, a connector package can install the
compatible major with:

```sh
npm install @memory-cortex/connector-sdk@^1.0.0
```

Until then, use a tarball produced by `pnpm pack`; the complete clean-room flow
is in [AUTHORING.md](./AUTHORING.md).

## Contract in one minute

A connector exports a `ConnectorDefinition` created with `defineConnector`.
The definition has:

- one manifest with a stable package identity (`connectorType`);
- one strict settings parser;
- one factory that receives a host-assigned installation identity
  (`instanceId`) and public author services; and
- one `SourceConnector` that authenticates and polls pages.

`connectorType` identifies the connector implementation, such as
`example.notes`. `instanceId` identifies one configured installation, such as
`personal-notes`. Every cursor, checkpoint, page identity, and secret reference
is bound to `instanceId`, never to `connectorType`.

Polling is replayable. The host may durably apply a page and crash before its
checkpoint commits. Calling `poll` again with the prior cursor must reproduce
the same deterministic page ID, canonically identical ordered events, and the
same next cursor. The host, not the connector, commits checkpoints.

Deletes require an authoritative provider deletion signal or a demonstrably
complete comparison. Absence from a listing, a partial page, permission loss,
authentication failure, an unavailable mount, or a provider error never
implies deletion.

## Test without Memory Cortex

`MockConnectorHost` validates authentication state and pages, applies events in
memory, enforces resource limits, and injects a crash after apply but before
checkpoint commit. `runConnectorConformance` tests the public lifecycle using
fresh synthetic connector instances. Neither requires a Memory Cortex
installation, provider account, network call, index, or database.

Conformance is necessary but not sufficient. A provider connector also needs
its own parser, transport, permission-loss, throttling, reauthorization,
pagination, and live sandbox tests.

## Security warning

Connector packages are trusted, arbitrary JavaScript loaded into the Memory
Cortex process under the same operating-system user. The current SDK is not a
sandbox, does not isolate connectors with a separate OS identity, and does not
prevent a malicious package from using Node.js APIs outside the SDK. Withholding
ledger, index, object-store, and checkpoint services is an API architecture
boundary, not a security boundary against hostile code.

Install only reviewed connector packages and dependencies. See
[SECURITY.md](./SECURITY.md) for the full trust model and the explicitly future,
not-yet-implemented subprocess protocol design.

## Guides

- [Authoring and clean-room testing](./AUTHORING.md)
- [Compatibility and machine error policy](./COMPATIBILITY.md)
- [Security and credential handling](./SECURITY.md)
