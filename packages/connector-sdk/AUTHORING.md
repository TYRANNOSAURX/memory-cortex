# Connector authoring guide

This guide describes the public Phase 3.1 connector contract as it exists in
the repository. The SDK is a publishable candidate, not yet a public registry
release. Phase 4 owns publication.

## 1. Start from a clean package

Requirements:

- Node.js `>=22.13.0 <23`
- ESM (`"type": "module"`)
- TypeScript `module` and `moduleResolution` set to `NodeNext`
- no imports from Memory Cortex internals

The repository includes a synthetic package at `examples/connector-template`.
It deliberately imports only these public entry points:

- `@memory-cortex/connector-sdk`
- `@memory-cortex/connector-sdk/oauth2`
- `@memory-cortex/connector-sdk/testing`

### Test the current candidate as an external tarball

Run this from the repository root. All mutations occur in a temporary
directory.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm --filter @memory-cortex/connector-sdk typecheck
pnpm --filter @memory-cortex/connector-sdk build

TMP_DIR="$(mktemp -d)"
pnpm --filter @memory-cortex/connector-sdk pack \
  --pack-destination "$TMP_DIR"
cp -R examples/connector-template "$TMP_DIR/connector"

cd "$TMP_DIR/connector"
npm install "$TMP_DIR/memory-cortex-connector-sdk-1.0.0.tgz"
npm test
npm pack --dry-run
```

This is the Phase 3.1 clean-room path. It proves that the tarball exports work
without workspace links or a Memory Cortex installation. The temporary
package may use the network to install its declared development dependencies;
its connector test itself uses a synthetic provider.

After Phase 4 publishes the SDK, replace the tarball installation with:

```sh
npm install @memory-cortex/connector-sdk@^1.0.0
```

Do not treat that registry command as evidence of publication until a Phase 4
release exists.

### Minimal package metadata

```json
{
  "name": "memory-cortex-connector-example-notes",
  "version": "0.1.0",
  "type": "module",
  "sideEffects": false,
  "engines": { "node": ">=22.13.0 <23" },
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js"
    }
  },
  "files": ["dist", "README.md"],
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "test": "npm run build && node --test test/*.test.mjs"
  },
  "dependencies": {
    "@memory-cortex/connector-sdk": "^1.0.0"
  }
}
```

Pin or lock all transitive dependencies in the package's release process.
Inspect `npm pack --dry-run` before distribution.

## 2. Use only public entry points

The root entry point contains the connector protocol, Zod schemas, manifest
compatibility checks, definition helpers, hashing and clock interfaces, and
provider-neutral source failures:

```ts
import {
  ConnectorCursorSchema,
  SourceConnectorError,
  createConnectorInstance,
  defineConnector,
  validateConnectorManifest,
  type AuthState,
  type ConnectorAuthorContext,
  type ConnectorAuthenticationContext,
  type ConnectorCursor,
  type ConnectorJsonObject,
  type ConnectorManifest,
  type ConnectorPollContext,
  type SourceConnector,
  type SourceEvent,
  type SourcePage,
} from "@memory-cortex/connector-sdk";
```

OAuth helpers are isolated at:

```ts
import {
  OAuthCredentialError,
  OAuthCredentialManager,
  OAuthPkceService,
} from "@memory-cortex/connector-sdk/oauth2";
```

Author tests use:

```ts
import {
  MockConnectorHost,
  MockConnectorHostError,
  runConnectorConformance,
} from "@memory-cortex/connector-sdk/testing";
```

Imports from `src/*`, `dist/*`, `@memory-cortex/contracts`, the production host,
or a storage adapter are unsupported.

## 3. Define one stable connector type

`connectorType` and `instanceId` solve different problems:

| Field           | Owner          | Lifetime                                            | Example          | Used for                                            |
| --------------- | -------------- | --------------------------------------------------- | ---------------- | --------------------------------------------------- |
| `connectorType` | Package author | Stable across installations and compatible releases | `example.notes`  | Package identity, manifest selection, compatibility |
| `instanceId`    | Host/operator  | One configured installation                         | `personal-notes` | Cursors, checkpoints, page identity, secret scope   |

A v1 `connectorType` must match `[a-z][a-z0-9.-]{1,127}`. Use a
reverse-domain or project-qualified value for a real ecosystem package. Never
put an account, tenant, mailbox, folder, hostname, path, or user identifier in
it.

The host supplies `instanceId`. Treat it as opaque, preserve it exactly, and
bind all state to it. For compatibility with the current production host,
generated IDs should match `[A-Za-z0-9][A-Za-z0-9._:-]{0,511}`. Do not include
`connectorInstanceId` in the manifest's settings JSON Schema.

```ts
export const EXAMPLE_CONNECTOR_TYPE = "example.notes";
```

## 4. Declare and validate manifest v1

```ts
export const manifest: ConnectorManifest = validateConnectorManifest({
  manifestVersion: 1,
  connectorType: EXAMPLE_CONNECTOR_TYPE,
  sdkCompatibility: {
    minimum: "1.0.0",
    maximumExclusive: "2.0.0",
  },
  displayName: "Example notes",
  capabilities: ["initial-sync", "incremental-sync"],
  authType: "none",
  sourceKinds: ["note"],
  configuration: {
    schemaVersion: 1,
    jsonSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      required: ["pageSize"],
      properties: {
        pageSize: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
  },
});
```

Manifest v1 fields are closed:

- `manifestVersion` is exactly `1`.
- `sdkCompatibility.minimum` is inclusive and
  `sdkCompatibility.maximumExclusive` is exclusive. Both are plain `X.Y.Z`
  versions, not npm range strings.
- `capabilities` contains unique values from `initial-sync`,
  `incremental-sync`, `deletes`, and `auth-refresh`.
- `authType` is `none`, `password`, or `oauth2`.
- `sourceKinds` contains unique, nonempty provider-neutral source names.
- `configuration.jsonSchema` must describe an object.

Use `additionalProperties: false` for every settings object, including nested
objects where possible. The JSON Schema is declarative metadata for hosts and
tools. `createConnectorInstance` does not execute that schema, so
`parseSettings` must independently enforce the same closed shape, bounds, URL
policy, and cross-field rules.

`validateConnectorManifest` validates compatibility and returns a deeply
frozen manifest. `defineConnector` performs that validation for a definition.

## 5. Parse settings twice, conceptually

The host accepts only JSON values. The connector parser is still the authority
for provider-specific rules.

```ts
type ExampleSettings = ConnectorJsonObject & {
  readonly pageSize: number;
};

function parseSettings(settings: ConnectorJsonObject): ExampleSettings {
  if (
    Object.keys(settings).some((key) => key !== "pageSize") ||
    !Number.isSafeInteger(settings["pageSize"]) ||
    Number(settings["pageSize"]) < 1 ||
    Number(settings["pageSize"]) > 100
  ) {
    throw new SourceConnectorError("configuration-invalid", false);
  }
  return Object.freeze({ pageSize: Number(settings["pageSize"]) });
}
```

`createConnectorInstance` deliberately normalizes parser failures, including a
`SourceConnectorError` thrown here, to
`ConnectorCompatibilityError("manifest-invalid")`. Settings parsing is an
installation compatibility boundary, not a provider-operation error boundary.

The parser's return value must also be JSON-serializable. Dates, URLs, Maps,
Sets, class instances, functions, `undefined`, `NaN`, and infinite numbers are
rejected. Normalize them to bounded strings, arrays, objects, booleans, finite
numbers, or `null`.

Settings are non-secret configuration. Never put passwords, access tokens,
refresh tokens, authorization codes, PKCE verifiers, private keys, or cookies
in settings.

## 6. Construct the connector through the definition

```ts
class ExampleConnector implements SourceConnector {
  readonly connectorType = EXAMPLE_CONNECTOR_TYPE;
  readonly manifest = manifest;

  constructor(
    readonly instanceId: string,
    readonly settings: ExampleSettings,
    readonly author: ConnectorAuthorContext,
  ) {}

  async authenticate(
    context: ConnectorAuthenticationContext,
  ): Promise<AuthState> {
    if (context.cancellation.cancelled) {
      throw new SourceConnectorError("cancelled", false);
    }
    return Object.freeze({ status: "ready", secretRefs: [], metadata: {} });
  }

  async *poll(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    // Parse cursor, perform bounded provider work, and yield deterministic pages.
    void cursor;
    void context;
  }
}

export const connector = defineConnector<ExampleSettings>({
  manifest,
  parseSettings,
  create: ({ instanceId, settings, context }) =>
    new ExampleConnector(instanceId, settings, context),
});
```

The host calls `createConnectorInstance`. That helper revalidates the manifest,
input settings, parsed settings, instance identity, type identity, and runtime
manifest. A factory cannot substitute a different manifest or instance ID.

The public `ConnectorAuthorContext` contains only:

- `clock`, for deterministic current time and bounded sleeps;
- `hasher`, for SHA-256 stream and canonical JSON digests; and
- `credentials`, for callback-scoped access to a named secret.

It does not contain the ledger, index, object store, checkpoint store, space
context, or production connector host. This is API separation, not a sandbox
against malicious same-user code. See [SECURITY.md](./SECURITY.md).

## 7. Choose an authentication pattern

### No authentication

Use `authType: "none"` and return no secret references:

```ts
async authenticate({ cancellation }: ConnectorAuthenticationContext) {
  if (cancellation.cancelled) {
    throw new SourceConnectorError("cancelled", false);
  }
  return Object.freeze({
    status: "ready" as const,
    secretRefs: [],
    metadata: {},
  });
}
```

The host rejects secret references from a no-auth connector.

### Password or application password

Use `authType: "password"`. Put only the logical credential name and non-secret
connection policy in settings. Read the credential through
`ConnectorAuthorContext.credentials.withSecret` and keep provider work inside
the callback:

```ts
return this.author.credentials.withSecret("password", async (borrowed) => {
  const workingCopy = Uint8Array.from(borrowed);
  try {
    await this.provider.verifyCredential(workingCopy);
    return Object.freeze({
      status: "ready" as const,
      secretRefs: [],
      metadata: { mechanism: "password" },
    });
  } catch {
    throw new SourceConnectorError("authentication-failed", false);
  } finally {
    workingCopy.fill(0);
  }
});
```

The callback buffer is borrowed. Do not retain, cache, mutate, stringify, log,
or return it. Any copy made by connector code is connector-owned and must be
zeroed in `finally`. If a provider library forces conversion to an immutable
JavaScript string, byte zeroing cannot erase that string; prefer byte-oriented
provider APIs and keep unavoidable strings scoped as narrowly as possible.

### OAuth 2.0 authorization code with PKCE

Use `authType: "oauth2"` and the `/oauth2` entry point. The SDK separates the
browser authorization lifecycle from polling:

The `/oauth2` exports are runtime-integrator plumbing. They are not injected by
`ConnectorDefinition.create`, whose standard `ConnectorAuthorContext` contains
only clock, hasher, and named credential access. A runtime that supports this
OAuth pattern must construct the stores, crypto, clients, and
`OAuthCredentialManager`, then explicitly inject the resulting provider/token
dependency into its connector factory. A portable connector must not assume a
manager appears in the standard author context.

1. The host/integration constructs `OAuthPkceService` with an HTTPS
   authorization endpoint, an HTTPS or loopback HTTP redirect, unique pending
   IDs and credential versions, cryptographic random bytes and SHA-256, an
   atomically consuming pending-state store, a scoped secret store, and a token
   exchange client.
2. `start()` returns a one-time authorization URL and pending ID. It emits S256,
   stores only the state hash in pending metadata, and stores the verifier as a
   secret reference.
3. The redirect handler passes the exact pending ID, state, and authorization
   code to `complete()`.
4. `complete()` atomically consumes pending state, exchanges the code once,
   installs versioned token bytes through `OAuthCredentialManager`, deletes the
   verifier, and returns non-secret metadata.
5. The connector's `authenticate()` returns
   `OAuthCredentialManager.authState()`.
6. Polling calls `accessToken()`, uses the returned caller-owned copy, and zeros
   it in `finally`.

```ts
const token = await this.oauthCredentials.accessToken();
try {
  return await this.provider.fetchChanges(token);
} finally {
  token.fill(0);
}
```

`OAuthTokenBundle` transfers ownership of both token arrays to
`OAuthCredentialManager`; the manager zeroes them after storing copies. Token
exchange and refresh clients must not retain those arrays. PKCE verifiers
passed to the code-exchange client are borrowed and are zeroed after exchange.
OAuth metadata and `AuthState` contain references and non-secret fields only.
The scoped secret store must implement the SDK's write-ahead ownership
contract: `put` records ownership before material is written, `delete` releases
ownership only after material is removed, and `ownedRefs()` includes
interrupted writes. This is what makes process-kill residue discoverable to
repair and uninstall.

OAuth helpers return fixed `OAuthCredentialError` codes. At the connector
boundary, convert provider/auth lifecycle outcomes to `AuthState` or a
provider-neutral `SourceConnectorError`; never expose a provider response body
or OAuth token in an error.

## 8. Implement deterministic polling

`poll(cursor, context)` returns an async sequence of `SourcePage` values. A
page contains events and the checkpoint that becomes valid only after the host
durably accepts the page.

### Cursor rules

- `null` means initial sync or explicit full-sync recovery.
- Parse every non-null cursor with `ConnectorCursorSchema`.
- Reject a cursor whose `connectorId` is not this connector's `instanceId`.
- Validate the complete provider position object and reject unknown fields.
- Preserve the prior sequence and increment it strictly for each yielded page.
- Use `cursor-invalid` for malformed or foreign cursor state.
- Use `cursor-expired` when the provider has invalidated otherwise valid state,
  such as a history window, delta token, or UID validity epoch.

### Page rules

For every page:

- `checkpoint.connectorId` and `checkpoint.cursor.connectorId` equal
  `instanceId`;
- `checkpoint.eventCount` equals `events.length`;
- `checkpoint.cursor.sequence` is strictly greater than the input cursor and
  every earlier page in the same poll;
- `observedAt` is an ISO 8601 timestamp with an offset;
- `pageId`, events, event order, revisions, and checkpoint are deterministic
  for the same input cursor and provider state; and
- documents and metadata contain no credential material.

Build a page ID from stable material with the host hasher. Do not use random
IDs, process-local counters, unsorted map/set iteration, wall-clock time, or a
fresh request ID.

```ts
const pageId = `example-notes:${await this.author.hasher.digestJson(
  {
    connectorType: this.connectorType,
    instanceId: this.instanceId,
    priorPosition,
    nextPosition,
    events,
  },
  "sha-256",
)}`;
```

Use a provider's stable event or snapshot timestamp for checkpoint
`observedAt`. This field is deterministic replay metadata, not trusted audit or
acceptance time. The production host supplies its own acceptance timestamp for
ledger rows, quarantines, deletes, and source manifests; provider event time
remains separately available as `SourceDoc.timestamp`. Never put the
connector's current wall-clock time in a replayable checkpoint. If the provider
returns unordered records, sort them by a stable provider key before creating
events or hashing the page.

### Replay contract

The host performs this sequence:

1. request a page using the last committed cursor;
2. validate, scrub, and durably apply its events;
3. commit the page checkpoint.

A crash can occur between steps 2 and 3. The next run supplies the old cursor.
The connector must reproduce the same page. It must not irreversibly advance
private state merely because it yielded a page. Provider acknowledgements that
destroy replayability must wait for an explicit, separately designed protocol;
manifest v1 does not provide one.

Stable `external_id`, `revision`, and `pageId` values make replay idempotent.
Do not derive revisions from local time.

## 9. Handle deletes and moves safely

Declare the `deletes` capability only if deletion can be proven.

Safe delete evidence is one of:

- an authoritative provider tombstone or delete event with a stable revision;
- an explicit provider state transition whose documented meaning is deletion;
  or
- a completed, authorized, gap-free snapshot comparison with safeguards sized
  for the source.

The following never proves deletion:

- an item is absent from one page or search result;
- a list operation is partial, truncated, paginated incompletely, stale, or
  rate-limited;
- authentication expires or a permission is removed;
- a folder, mount, mailbox, tenant, or API is unavailable;
- the provider returns an empty result after previously returning data; or
- parsing fails for one item.

On any ambiguous condition, emit no delete, advance no destructive snapshot
state, and throw the appropriate fixed source failure. Permission loss should
usually be `permission-denied`; provider or network failure should usually be
`provider-unavailable` or `throttled`.

Manifest v1 has no move event. When a provider keeps the same object identity,
emit an `upsert` with the same `external_id`, a new revision, and updated
metadata. When the provider truly changes identity, emit the new upsert before
the old delete, preferably in the same deterministic page, and only when both
sides are authoritative. Never synthesize a delete-plus-upsert from absence.

Use source-loss and mass-delete circuit breakers in provider-specific code.
Conformance verifies explicit synthetic deletion behavior, but it cannot prove
that a live provider's delete signal is trustworthy.

## 10. Map provider failures to fixed source errors

Throw `SourceConnectorError`, not a raw provider error:

| Code                    | Typical meaning                                                  | Usual retry policy                                                   |
| ----------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------- |
| `authentication-failed` | Credential rejected, revoked, or unusable                        | False; request reauthorization unless a documented transient applies |
| `cancelled`             | The operation context requested cancellation                     | False                                                                |
| `configuration-invalid` | Invalid connector settings or unsupported combination            | False                                                                |
| `cursor-expired`        | Provider invalidated a valid history/delta position              | False; recover with an intentional full sync                         |
| `cursor-invalid`        | Malformed, foreign, or unsupported connector cursor              | False                                                                |
| `hostile-link`          | Continuation URL violates scheme, host, path, or redirect policy | False                                                                |
| `permission-denied`     | Authenticated identity cannot read the configured source         | Usually false; never infer deletes                                   |
| `provider-unavailable`  | Network failure, timeout, or provider 5xx after bounded handling | True when replay is safe                                             |
| `response-invalid`      | Provider response fails strict parsing or invariants             | Usually false                                                        |
| `response-too-large`    | Response exceeds a connector resource limit                      | False until configuration/provider behavior changes                  |
| `throttled`             | Provider rate limit remains after bounded handling               | True; include a safe `retryAfterMs` when known                       |

```ts
throw new SourceConnectorError("throttled", true, 30_000);
```

`retryAfterMs`, when present, is a non-negative safe integer. It is policy data
for the host, not a place to encode a provider status, token, or message.

The base class supplies fixed messages. A provider-specific subclass may use
only another fixed, content-free message. Do not attach the raw cause, response
body, URL, query, account, token, or provider message. The host structurally
parses `protocolVersion`, `code`, `retryable`, and optional `retryAfterMs`, so
it does not depend on `instanceof` across duplicate package copies or a future
process boundary.

Provider-specific subclasses are allowed only if they preserve those wire-safe
fields and fixed messages.

## 11. Cooperate with cancellation

Both `authenticate` and `poll` receive a `ConnectorCancellationSignal`:

- `cancelled` is the current state;
- `wait()` resolves once cancellation is requested and must never reject.

Check before provider I/O, after provider I/O, before and after backoff, at page
boundaries, and before yielding. Wire `wait()` to the provider client's abort
mechanism when available. Close sockets, iterators, response bodies, and files
in `finally`.

Once the signal is cancelled, stop producing pages and throw
`SourceConnectorError("cancelled", false)` when an operation must unwind. Do not
mislabel operator cancellation as authentication failure, provider
unavailability, or throttling. Cancellation is never a retryable provider
failure.

Cancellation is cooperative because connector code runs in process. The host
can race an operation, stop pulling pages, request iterator cleanup, and ignore
a late result; it cannot forcibly stop synchronous code or guarantee that a
provider request aborts. Every provider call still needs its own finite
timeout.

## 12. Test with the mock host

Create a connector instance using only public helpers, then run it in memory:

```ts
import { createConnectorInstance } from "@memory-cortex/connector-sdk";
import { MockConnectorHost } from "@memory-cortex/connector-sdk/testing";
import { connector } from "../dist/index.js";

const instance = createConnectorInstance(connector, {
  instanceId: "synthetic-installation",
  settings: { pageSize: 10 },
  context: syntheticAuthorContext,
});

const host = new MockConnectorHost(instance);
await host.authenticate();
await host.run();
```

The mock host validates manifests, auth state, page schemas, instance binding,
monotonic sequences, page size, node count, JSON depth, and deterministic reuse
of a page ID. It materializes upserts/deletes in memory.

Inject the critical crash boundary:

```ts
try {
  await host.run({ crashAfterApplyAtSequence: 0 });
  throw new Error("Expected injected crash");
} catch (error) {
  if (
    !(error instanceof MockConnectorHostError) ||
    error.code !== "injected-crash"
  ) {
    throw error;
  }
}
const restartedInstance = createConnectorInstance(connector, {
  instanceId: "synthetic-installation",
  settings: { pageSize: 10 },
  context: syntheticAuthorContext,
});
const restartedHost = host.restart(restartedInstance);
await restartedHost.run(); // imports durable state into a fresh process model
```

`restart` accepts only the same connector type, installation ID, and manifest.
It also requires a genuinely new connector runtime. Calling
`createConnectorInstance` again is not enough when the definition returns the
same underlying `SourceConnector` object; the mock host rejects that reused
runtime so process-local state cannot make crash replay pass accidentally.

The mock host is not the production ingest host and does not test scrubbing,
indexing, database behavior, provider network calls, or OS credential storage.

## 13. Run conformance

`runConnectorConformance` takes a fixture whose `createSubject()` returns fresh,
isolated deterministic state every time. The subject exposes:

- `connector`;
- a `crashAfterApplyAtSequence` page;
- `advanceIncremental()`; and
- `advanceDelete()` when `deletes` is declared. It makes an authoritative
  synthetic delete visible and returns the deleted document's external ID.

Optional source scenarios cover provider error translation, reauthorization,
and full-sync recovery after an expired/invalid cursor.

The checkpoint-replay check injects apply-before-checkpoint failure, creates a
fresh subject/connector, imports only the mock host's durable state, and then
requires the exact pending page transition to replay. Constructor-cached IDs or
other process-local replay state therefore fail conformance.

Each lifecycle step consumes one complete `poll` iterable. The fixture must
therefore expose its bounded current backlog in one poll, although that poll may
contain multiple pages and cursor-only checkpoint pages. For incremental sync,
the runner also advances a fresh subject while leaving an identical control
subject unchanged, then compares materialized documents. A no-op advance that
merely exposes preloaded state is not conformant. Delete checks additionally
require the returned external ID to exist before and disappear after the
authoritative delete advance.

```ts
const report = await runConnectorConformance({
  createSubject: () => createSyntheticSubject(),
  source: {
    authenticationFailed: authenticationFailureScenario,
    throttled: throttlingScenario,
    reauthorization: createReauthorizationConnector,
    cursorRecovery: expiredCursorScenario,
  },
});

if (report.status !== "passed") {
  throw new Error(JSON.stringify(report));
}
```

The runner checks:

- manifest, authentication, initial sync, checkpoint replay, and incremental
  sync;
- deletes when declared;
- cancellation;
- malformed and oversized page rejection; and
- optional authentication failure, throttling, reauthorization, and cursor
  recovery scenarios.

Reports contain fixed check IDs/status/codes only, not fixture documents,
provider errors, instance IDs, or source content. Skipped optional source
scenarios do not fail the core lifecycle, but a release-quality connector
should supply every scenario it supports.

Know the current runner's coverage boundary:

- the mock host binds each cursor-sequence transition to one deterministic page
  ID and canonical page fingerprint, and conformance also checks materialized
  convergence after replay. Connector tests should additionally replay through
  a newly constructed connector/process over the same durable provider state;
- cancellation checks already-cancelled host operations and an immediately
  cancelled first poll, so connector tests must still cover a real in-flight
  provider abort, authentication cancellation, and cleanup;
- malformed/oversized checks substitute synthetic bad pages to prove host
  rejection, not that the subject connector can never emit one; and
- optional provider scenarios can be skipped while the overall report passes.

Conformance is a deterministic protocol check, not package certification or
release approval.

## 14. Build, test, and inspect the package

In the connector package:

```sh
npm run build
npm test
npm pack --dry-run
```

Then install the produced tarball into a second empty directory and rerun its
consumer test. Confirm that:

- no workspace path or undeclared dependency is required;
- generated declarations resolve all three public SDK entry points;
- the tarball contains only intended `dist` files and documentation;
- tests contain only synthetic data;
- conformance is green; and
- provider live tests require explicit opt-in credentials and never run during
  ordinary package installation.

Passing conformance does not authorize publication. Phase 4 owns registry
release, provenance, license/dependency review, SBOM, secret scanning, and
release signing.

## Troubleshooting

| Symptom                                           | Likely cause                                                                                                                                 | Fix                                                                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `ERR_PACKAGE_PATH_NOT_EXPORTED`                   | Import from `src/*`, `dist/*`, or an undeclared subpath                                                                                      | Import only the root, `/oauth2`, or `/testing` entry point                                                      |
| SDK package cannot be resolved in this repository | SDK has not been built or the external test still requests the unpublished registry package                                                  | Build and install the candidate tarball using the clean-room flow                                               |
| `manifest-invalid`                                | Invalid type ID, duplicate capability/source kind, non-object schema, non-JSON parsed settings, or runtime manifest mismatch                 | Call `validateConnectorManifest` in a focused test and check the closed manifest/settings rules                 |
| `manifest-version-unsupported`                    | Manifest is not v1                                                                                                                           | Emit `manifestVersion: 1` or use a host that supports the future version                                        |
| `sdk-version-incompatible`                        | Installed SDK `1.0.0` is outside the manifest's inclusive/exclusive range                                                                    | Test and declare the actual supported interval; do not widen blindly                                            |
| Mock host `checkpoint-invalid`                    | Cursor/checkpoint uses `connectorType`, wrong instance ID, or a non-increasing sequence                                                      | Bind both connector IDs to `instanceId` and increment sequence per page                                         |
| Mock host `page-invalid` on replay                | Reused page ID has different content, event count is wrong, or output is nondeterministic                                                    | Remove clock/random/order drift and hash stable page material                                                   |
| Checkpoint replay differs from clean run          | Connector advanced private/provider state when it yielded instead of when the host committed                                                 | Make polling reproducible from the supplied cursor and provider state                                           |
| Delete conformance is skipped                     | Manifest omits `deletes`                                                                                                                     | Leave it omitted unless authoritative deletion exists; otherwise add a safe synthetic `advanceDelete()` fixture |
| Delete conformance fails                          | Synthetic delete does not reduce materialized documents                                                                                      | Emit a deterministic delete for an existing `external_id` with a stable revision                                |
| Cancellation hangs                                | Provider operation ignores cancellation and has no finite timeout                                                                            | Wire `cancellation.wait()` to abort/cleanup and bound every provider call                                       |
| OAuth state always fails                          | State was stored in plaintext, pending state is not atomically consumed, redirect differs, or pending ID format is invalid                   | Use `OAuthPkceService` unchanged and preserve the exact start/complete values                                   |
| OAuth token install fails                         | Token is not a `Uint8Array`, is shorter than 8 bytes or over 256 KiB, expiry is not future, or version is not a unique positive safe integer | Correct the provider adapter and version generator; never log the token                                         |
| Conformance fixture is invalid                    | `createSubject()` reuses mutable state or omits required methods                                                                             | Return a new isolated subject and connector on every call                                                       |
| Live provider works but conformance fails         | Provider test relies on ambient state, unstable ordering, or raw errors                                                                      | Create a deterministic synthetic adapter around the same parser/error path                                      |

For compatibility policy, see [COMPATIBILITY.md](./COMPATIBILITY.md). For the
trust and credential model, see [SECURITY.md](./SECURITY.md).
