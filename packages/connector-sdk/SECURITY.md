# Connector SDK security model

## Read this before installing a connector

A connector package is trusted, arbitrary JavaScript running in the Memory
Cortex process as the same operating-system user. The current SDK does not
sandbox connector code. It does not provide a separate OS identity, container,
virtual machine, Node.js permission boundary, filesystem jail, network policy,
or memory isolation.

A malicious or compromised connector can use ordinary Node.js APIs to read the
user's files and environment, open network connections, start child processes,
modify process state, inspect data available to the process, retain credential
bytes, falsify source events, or terminate the host. Package dependencies and
install scripts have the same supply-chain significance.

The public author context deliberately omits the Memory Cortex ledger, index,
object store, checkpoint store, production host, and ambient space context.
That is an architectural API boundary for correct connector code. It is not a
security boundary against hostile same-user code.

Install only connector packages and versions you trust and have reviewed.

## Current trust boundary

The current model separates trusted code from untrusted data:

- The connector package, its dependencies, its provider client, and native
  modules are trusted code.
- Provider responses, continuation links, local filenames, document bodies,
  metadata, embedded instructions, settings, cursors, and connector output are
  untrusted data.
- The host validates manifest/auth/page shape and resource limits, and the
  production ingest path scrubs accepted source data before durable content
  processing.
- Validation of connector output does not make malicious connector code safe.
  A trusted-code package can bypass its own declared SDK behavior by calling OS
  APIs directly.

The mock host and conformance runner check protocol behavior. They are not a
malware scanner, dependency audit, code review, provider authorization audit,
or sandbox certification.

Cloud deployments bundle approved connector code at build/deployment time. The
SDK candidate does not define a remote marketplace that dynamically loads
arbitrary packages into a Worker. Local installations that load a connector
package still trust that package as the local user.

## Operator installation guidance

Before enabling a connector:

1. review the connector source, manifest, package metadata, dependencies,
   lifecycle scripts, native modules, and lockfile;
2. prefer an exact reviewed version and verify package-manager integrity;
3. inspect `npm pack --dry-run` and the installed tarball contents;
4. run typecheck, unit tests, mock-host replay tests, conformance, and provider
   sandbox tests from synthetic fixtures;
5. inspect requested provider scopes and grant only the source scope needed;
6. confirm delete behavior under permission loss, partial listings, empty
   results, source disconnect, throttling, and cursor expiry; and
7. run the connector under a dedicated OS account, container, or external
   sandbox if the deployment requires stronger isolation.

The last item is operator-provided isolation. Memory Cortex does not currently
create or verify it.

Phase 3.1 creates a publishable SDK candidate. Phase 4 owns registry
publication, provenance, SBOM, dependency/license review, release signing,
secret/history scanning, and public distribution evidence. A `publishConfig`
field or successful local `npm pack` is not proof that those gates occurred.

## Connector settings and output

Settings are non-secret JSON configuration. Do not place any of the following
in settings, cursors, checkpoints, source documents, metadata, errors, logs,
conformance reports, package fixtures, or snapshots:

- passwords or application passwords;
- access or refresh tokens;
- authorization codes, PKCE state, or PKCE verifiers;
- private keys, cookies, session IDs, or provider headers; or
- full provider response bodies that may contain source or credential data.

Use strict settings schemas and strict parsers. Bound string lengths, array
sizes, nesting, page counts, response bytes, decompression, redirects, retries,
and provider timeouts before allocating or yielding.

Normalize only the source fields needed for retrieval. Treat document metadata
as content subject to the same privacy and secret-handling policy as the body.
Never copy a raw provider object into `metadata` for convenience.

## Credential capability and buffer ownership

`ConnectorAuthorContext.credentials.withSecret(name, operation)` provides
callback-scoped access to a named secret. Treat the callback `Uint8Array` as a
borrowed buffer:

- do not retain it after the callback settles;
- do not store it on the connector or provider client;
- do not mutate, stringify, log, serialize, return, or transfer it;
- keep network use inside the callback when practical; and
- if a copy is unavoidable, zero the connector-owned copy in `finally`.

Host credential implementations must provide an isolated callback buffer,
must not reuse a mutable buffer across callers, and should zero their owned
working buffer after the callback settles. JavaScript zeroing is best-effort:
the runtime, provider library, TLS stack, or an immutable string conversion can
create copies that user code cannot erase. Avoid conversions to strings and
keep lifetime and scope minimal.

`ConnectorScopedSecretStore` implementations used by OAuth helpers have these
ownership obligations:

- `put(ref, value)` must copy the bytes it needs before its Promise resolves;
  it must not retain the caller's mutable array object, and it must durably
  register `ref` as owned before writing the secret;
- `get(ref)` returns a fresh caller-owned array that is never shared with the
  store's internal state; and
- `delete(ref)` removes the referenced secret version before releasing its
  ownership record, or reports failure while leaving that record repairable;
  and
- `ownedRefs()` enumerates active versions and interrupted writes so doctor,
  repair, and uninstall can reconcile crash-orphaned material.

This write-ahead ownership rule is required because token and PKCE secret bytes
are stored before their higher-level metadata pointer commits. A host that
derives ownership only from committed metadata can permanently lose track of a
secret after a process kill at that boundary.

The current interfaces cannot technically prevent a dishonest implementation
from violating these rules. Store and connector implementations remain trusted
code.

## OAuth token ownership

The `/oauth2` helpers enforce a provider-neutral lifecycle:

- `OAuthTokenBundle.accessToken` and `.refreshToken` transfer ownership to
  `OAuthCredentialManager.install` or the manager's refresh path. The manager
  zeroes those exact arrays after it stores copies or fails.
- `OAuthRefreshClient.refresh(refreshToken)` receives a borrowed refresh-token
  buffer. It must not retain or mutate it. The manager zeros its working copy
  after the call settles.
- `OAuthAuthorizationCodeClient.exchange({ verifier, ... })` receives a borrowed
  PKCE verifier. It must not retain or mutate it. `OAuthPkceService` zeros the
  verifier after exchange and deletes its stored secret reference.
- `OAuthCredentialManager.accessToken()` returns a fresh caller-owned token
  copy. The connector must zero it in `finally` after the provider request.

`AuthState` and `OAuthCredentialMetadata` contain opaque secret references and
non-secret metadata only. They never contain token or verifier bytes.

PKCE security relies on the supplied collaborators:

- cryptographically secure random bytes;
- correct SHA-256;
- unique positive credential versions and unique pending IDs;
- atomic one-time pending-state consumption;
- exact redirect URI matching;
- HTTPS authorization endpoints;
- HTTPS redirects, except explicit loopback HTTP redirects; and
- a token client that rejects redirects and bounds responses.

The helper emits S256 only, stores a hash of state rather than plaintext state,
and gives pending authorization a bounded lifetime. Do not weaken those rules
in provider-specific code.

## Password authentication

For `authType: "password"`, store only a logical credential name and non-secret
connection policy in settings. Resolve the password through `withSecret` at the
point of use. Prefer application-specific passwords or revocable scoped
credentials over an account's primary password.

Do not place passwords in environment-backed settings, command-line arguments,
URLs, connection strings, exception causes, or provider-library debug logs.
Disable provider wire logging when it can include authentication frames or
source content.

## Provider transport and continuation links

Connectors are responsible for provider transport policy:

- require HTTPS for remote HTTP APIs;
- allow only documented provider hosts and paths;
- validate every continuation/delta link before use, not only the first URL;
- disable redirects or revalidate scheme, DNS/IP, host, port, and path after
  every redirect;
- reject embedded user information and fragments;
- guard against private, loopback, link-local, multicast, metadata-service,
  and other special network targets when the connector accepts a remote URL;
- bound response headers, body bytes, decompression, JSON depth, arrays, MIME
  parts, and attachment behavior; and
- use finite connect, read, total-operation, and retry budgets.

Map a continuation link that violates policy to `hostile-link`. Do not include
the rejected URL in an outward error or diagnostic.

Provider SDK defaults are not automatically safe. Audit redirect, proxy,
environment-variable, DNS, retry, compression, telemetry, and logging behavior
for every supported version.

## Delete and move safety

Delete events are destructive input. Emit one only from an authoritative
provider tombstone/state transition or a completed, authorized, gap-free
snapshot comparison with source-specific safeguards.

Absence never proves deletion when any of these conditions exists:

- pagination is incomplete;
- a listing is partial, truncated, stale, filtered, or rate-limited;
- authentication or authorization changed;
- a mailbox, folder, mount, tenant, API, or network is unavailable;
- parsing rejected an item;
- a cursor expired; or
- the provider returned an unexpected empty result.

On ambiguity, emit no delete and do not advance destructive comparison state.
Return a fixed error such as `permission-denied`, `provider-unavailable`,
`response-invalid`, `cursor-expired`, or `throttled`.

Manifest v1 has no move event. Preserve a stable provider `external_id` and
emit an upsert when possible. If provider identity changes, upsert the new
identity before deleting the old one, only with authoritative evidence for
both. Add source-loss and mass-delete circuit breakers to live connectors.

Conformance can prove that explicit synthetic deletes materialize and replay.
It cannot prove that a live provider's absence or tombstone semantics are safe.

## Cancellation and denial of service

Cancellation is cooperative in the current in-process model. Connectors must:

- check `cancelled` before and after provider I/O and before every yield;
- connect `wait()` to an available provider abort mechanism;
- close iterators, files, response bodies, and sockets in `finally`;
- use finite timeouts even when cancellation exists; and
- stop yielding once cancellation is requested.

The host can stop pulling, race a Promise, request async-iterator cleanup, and
ignore a late result. It cannot interrupt synchronous loops, force a native
module to return, reclaim leaked memory, or guarantee that an ignored Promise
stops its network request. A connector can therefore hang or exhaust the host
process. This is another consequence of the trusted in-process boundary.

Report context-requested cancellation as
`SourceConnectorError("cancelled", false)`. Do not report it as a retryable
provider failure.

## Errors, diagnostics, and tests

Use `SourceConnectorError` for outward provider-neutral failures. The base
class has fixed messages and wire-safe fields. A provider-specific subclass may
use only a fixed, content-free message. It must not retain a raw `cause`.

Do not pass provider exceptions through. Catch them at the provider boundary,
classify them, and discard the raw object. Errors and diagnostics must not
contain:

- response bodies or headers;
- request URLs, queries, or provider continuation tokens;
- source documents or metadata;
- credential or account identifiers; or
- filesystem paths unless an explicit, local operator-only preview requires
  them.

Use synthetic fixtures only. Never copy a real message, filename, account,
tenant, endpoint with embedded identity, credential shape, or secret into a
test. Construct negative secret canaries at runtime from separate fragments
rather than committing a complete secret-like value.

The conformance report is intentionally content-free, but test-runner assertion
output and custom fixture errors can still leak content. Keep fixture names,
assertion messages, snapshots, and console output synthetic.

## Future opt-in subprocess boundary

A future connector execution mode may place a connector behind a versioned
subprocess protocol. That mode does not exist in the Phase 3.1 SDK candidate.
There is no current subprocess runner, protocol handshake, broker, or OS
sandbox to enable.

The future design is intended to add crash containment, frame limits,
backpressure, cancellation, deadlines, and forced process termination. A
subprocess alone is not a least-privilege security boundary. Without a
dedicated OS identity, filesystem/network policy, syscall controls, and a
carefully scoped credential broker, child code still has the same-user access
described above.

The architecture decision is recorded in the repository at
`docs/ADR-0004-connector-trust-boundary.md`. It explicitly separates protocol
containment from OS-level isolation and makes subprocess execution opt-in.

## Reporting a vulnerability

Follow the repository's top-level `SECURITY.md`. Do not place a vulnerability,
real credential, provider response, source document, account identifier, or
database export in a public issue or connector fixture.
