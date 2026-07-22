# Connector SDK compatibility policy

This is the compatibility policy for the Phase 3.1 SDK candidate. It describes
the contract intended for publication in Phase 4; it does not claim that a
public registry release exists today.

## Version surfaces

Four related versions must not be confused:

| Surface                     | Current candidate | Purpose                                                           |
| --------------------------- | ----------------- | ----------------------------------------------------------------- |
| npm package version         | `1.0.0`           | Semantic version of public JavaScript and TypeScript entry points |
| manifest version            | `1`               | Shape and meaning of `ConnectorManifest`                          |
| source failure protocol     | `1`               | Structurally parseable `SourceConnectorError` fields              |
| conformance report protocol | `1`               | Content-free report shape from `runConnectorConformance`          |

The root entry point exports the current constants:

```ts
import {
  CONNECTOR_MANIFEST_VERSION,
  CONNECTOR_SDK_SUPPORTED_RANGE,
  CONNECTOR_SDK_VERSION,
} from "@memory-cortex/connector-sdk";
```

For this candidate they are `1`, `">=1.0.0 <2.0.0"`, and `"1.0.0"`.

## Public package entry points

Semantic-version compatibility covers only:

- `@memory-cortex/connector-sdk`
- `@memory-cortex/connector-sdk/oauth2`
- `@memory-cortex/connector-sdk/testing`

Files under `src/` or `dist/`, production host packages, workspace contracts,
and storage adapters are not public SDK surfaces. Deep imports can break in any
release and are rejected by package exports.

The `/testing` entry point is public and versioned. A conformance fixture should
not import the SDK's own internal test files or assume an implementation detail
of `MockConnectorHost` beyond its exported types and documented behavior.

## Semantic versioning after publication

Once Phase 4 publishes the package:

- **Patch** releases may fix implementation defects, improve fixed diagnostics,
  or relax an accidental rejection without requiring connector changes.
- **Minor** releases may add optional fields, new helpers, new schemas, or new
  conformance checks that do not invalidate a connector valid under the prior
  minor. New behavior must be opt-in or have a safe default.
- **Major** releases may remove or rename exports, require new methods or
  fields, change existing wire meaning, tighten accepted output in a way that
  rejects previously valid connectors, or change checkpoint/replay semantics.

A TypeScript-only source break is still a break. So is a runtime validation
change that rejects a previously accepted manifest, settings result, auth
state, cursor, page, or fixed source error.

Security fixes sometimes require a stricter patch or minor. If accepting the
old behavior is unsafe, the release notes must identify the exceptional break,
the affected versions, and the required connector change. A vulnerability is
not hidden behind a misleading compatibility claim.

## Declaring an SDK interval in manifest v1

Every manifest declares an inclusive minimum and exclusive maximum:

```ts
sdkCompatibility: {
  minimum: "1.0.0",
  maximumExclusive: "2.0.0",
}
```

Both fields are plain `MAJOR.MINOR.PATCH` strings. They are not npm range
expressions. The interval above means:

```text
1.0.0 <= host SDK version < 2.0.0
```

The connector package's dependency and manifest interval serve different
layers:

```json
{
  "dependencies": {
    "@memory-cortex/connector-sdk": "^1.0.0"
  }
}
```

- The package-manager range chooses which SDK can be installed with the
  connector.
- The manifest interval lets the runtime reject an already installed but
  incompatible connector before authentication or polling.

Keep them aligned. Do not widen `maximumExclusive` merely because a new major
exists. Build, typecheck, run conformance, and exercise provider-specific tests
against the new major first.

`validateConnectorManifest` rejects an interval whose minimum is not less than
its maximum or that does not contain the current SDK version. It returns a
deeply frozen manifest when compatible.

## Manifest versioning is independent

`manifestVersion: 1` fixes the current manifest fields and their meaning. An SDK
minor can support the same manifest version. A future manifest v2 requires
explicit host support even if a JavaScript type cast makes it compile.

Unknown top-level manifest fields are invalid in v1. Capabilities and source
kinds must be unique. The connector type must be stable and match the v1 ID
syntax.

Compatibility errors use `ConnectorCompatibilityError`:

| Code                           | Meaning                                                                                                          | Stable fields                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `manifest-invalid`             | Shape, ID, uniqueness, settings schema root, interval, definition, parsed settings, or instance invariant failed | `code`, `hostSdkVersion`, `supportedSdkRange`                     |
| `manifest-version-unsupported` | A recognized manifest version is not supported                                                                   | `code`, `hostSdkVersion`, `supportedSdkRange`                     |
| `sdk-version-incompatible`     | Current SDK is outside the connector interval                                                                    | Above fields plus `connectorMinimum`, `connectorMaximumExclusive` |

Consumers should branch on `code`, not the English message. Messages are fixed
and intentionally omit manifest/provider content.

## Connector type and installation identity

`connectorType` is the package/protocol identity. It remains stable across
accounts, machines, configurations, and compatible package upgrades.

`instanceId` is assigned to one installation. It binds:

- `SourceConnector.instanceId`;
- `ConnectorCursor.connectorId`;
- both connector IDs in `ConnectorCheckpoint`;
- page identity inputs;
- provider state; and
- `SecretRef.connectorInstanceId`.

Never replace `instanceId` with `connectorType` in state. Never move a cursor or
secret reference between instances, even if both use the same provider
account. `createConnectorInstance` verifies that the factory returns the exact
requested instance ID and manifest.

The mock-host restart simulation additionally rejects durable-state imports
from another connector type, installation ID, or manifest. A restart fixture
must construct a new connector runtime; wrapping the same underlying instance
in another checked facade is not a fresh restart.

Changing `connectorType` creates a different connector protocol identity. Do
not change it for branding or a routine major package release. If a future
connector cannot safely migrate any settings, cursors, external IDs, or delete
semantics, a new connector type may be safer, but that is an explicit migration
decision rather than an automatic semver action.

## Settings compatibility

The manifest JSON Schema and `parseSettings` behavior are both compatibility
surfaces.

Within a compatible connector release:

- existing valid settings must remain meaningful;
- new settings should be optional with safe defaults;
- removed settings need an explicit migration;
- secret bytes must never move into settings; and
- parser normalization must continue returning JSON values only.

The SDK verifies that raw and parsed settings are JSON objects, but it does not
execute the manifest's JSON Schema. The connector parser must enforce the same
closed shape. A schema/parser disagreement is a connector bug.

## Cursor and replay compatibility

A connector upgrade is compatible only if it safely handles every committed
cursor produced by the supported prior version, or intentionally reports a
provider-neutral cursor recovery error.

For the same input cursor and provider state, replay must reproduce the same:

- page boundary and ordering;
- page ID;
- events, external IDs, and revisions;
- checkpoint position and sequence; and
- observed timestamp.

This is part of the protocol, not merely a test optimization. The host can
apply a page durably and crash before checkpoint commit.

When a provider itself expires a valid delta/history position, throw
`SourceConnectorError("cursor-expired", false)`. When local cursor shape or
instance binding is invalid, use `cursor-invalid`. A host/operator can then
make an explicit full-sync recovery decision by polling from `null`. Do not
silently reset to full sync inside a non-null poll, because that hides state
loss and can make deletes unsafe.

If a connector package changes its cursor JSON format, it should accept and
migrate prior supported formats deterministically. If it cannot, release notes
must state the recovery behavior and its delete-safety implications.

## External ID, revision, and delete compatibility

`external_id` is the stable source identity. `revision` is a stable source
version or deterministic content/version digest. Changing either algorithm can
duplicate documents, suppress updates, or delete the wrong material.

Compatible upgrades must preserve their meaning. If an identity migration is
unavoidable, design an explicit deterministic transition that upserts the new
identity before deleting the old identity and proves complete source coverage.
Never infer migration deletes from absence.

Adding the `deletes` capability is behaviorally significant even though it is
an additive manifest value. Treat it as a security-sensitive connector release
requiring authoritative tombstone, permission-loss, partial-listing, source
disconnect, mass-delete, replay, and live sandbox tests.

## Source failure protocol

`SourceConnectorError` exposes only these stable fields:

```ts
{
  protocolVersion: 1,
  code,
  retryable,
  retryAfterMs?,
}
```

Use `parseSourceConnectorFailure(value)` at a boundary instead of
`instanceof`. Structural parsing works across duplicate dependency copies and
is deliberately compatible with a future process boundary.

Source failure codes in protocol v1 are:

- `authentication-failed`
- `cancelled`
- `configuration-invalid`
- `cursor-expired`
- `cursor-invalid`
- `hostile-link`
- `permission-denied`
- `provider-unavailable`
- `response-invalid`
- `response-too-large`
- `throttled`

The code, retryability, and optional delay are machine policy. The base class
uses fixed English summaries, not a provider-debug channel. A subclass may use
only another fixed, content-free message. Never append or retain raw provider
exceptions, bodies, URLs, credentials, account identifiers, or source content.

Consumers must tolerate a source failure subclass and must not depend on its
class name. Authors must not invent unrecognized code strings. A connector uses
`cancelled` with `retryable: false` only after the operation context requests
cancellation; it is not a provider outage.

## OAuth helper errors

`OAuthCredentialError` is an SDK-helper error with fixed `code` and `retryable`
fields. Its v1 codes are:

- `authentication-required`
- `configuration-invalid`
- `credential-state-conflict`
- `credential-store-failed`
- `refresh-failed`
- `token-invalid`

These describe the local OAuth lifecycle, not a provider wire protocol. A
connector should convert its final boundary outcome to `AuthState` or
`SourceConnectorError` rather than leaking an OAuth provider error.

## Conformance report compatibility

`runConnectorConformance` returns protocol v1 with:

- overall `status`: `passed` or `failed`;
- stable check IDs;
- check `status`: `passed`, `failed`, or `skipped`; and
- a fixed failure `code` when a check fails.

Reports intentionally omit connector content, provider messages, and fixture
identities. New optional checks may appear in a compatible SDK minor. CI should
fail when overall status is `failed`, identify checks by ID, and tolerate
additional check IDs rather than comparing the entire array to a frozen list.

## Upgrade checklist

Before claiming support for another SDK or connector release:

1. install the exact candidate version in a clean directory;
2. typecheck and build using public entry points only;
3. run mock-host crash/replay tests;
4. run full conformance with fresh isolated fixtures;
5. run provider parser, pagination, permission-loss, throttling,
   reauthorization, cursor-expiry, and delete-safety tests;
6. verify old committed cursors and settings;
7. inspect `npm pack --dry-run`;
8. update the package dependency and manifest interval only after evidence is
   green; and
9. record any recovery or migration requirement in release notes.

Publication, provenance, and public release evidence remain Phase 4 work.
