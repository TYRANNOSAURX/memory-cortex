# ADR-0004: Connector trust boundary

Status: accepted for the Phase 3.1 in-process SDK candidate. The subprocess
section is a future design direction only and is not implemented.

## Context

Memory Cortex connectors read remote providers or local sources and normalize
untrusted data into source pages. A connector needs provider transport,
configuration, hashing, time, cancellation, and scoped credential access. It
must not own the Memory Cortex ledger, index, object store, checkpoint store,
or space authority.

There are two different security questions:

1. Which application capabilities does correct connector code receive through
   the public API?
2. What prevents hostile connector code from using operating-system or Node.js
   capabilities outside that API?

An interface can answer the first question. It cannot answer the second when
the connector is arbitrary JavaScript loaded into the same process under the
same OS user.

The Phase 3.1 SDK also needs an honest third-party authoring story. A mock host
and conformance suite can test behavior, but they cannot certify that a package
or dependency is non-malicious.

## Decision

### Current execution model

The current connector execution model is trusted and in process.

A connector package and all of its dependencies are arbitrary code running in
the Memory Cortex process as the same operating-system user. The current
implementation provides no:

- separate process;
- dedicated OS user or group;
- filesystem, network, syscall, or environment sandbox;
- container or virtual machine;
- Node.js permission model enforcement;
- heap or process-state isolation; or
- automatic package trust, signature, or provenance verification.

A malicious connector can call Node.js built-ins directly, read same-user
files and environment, open network connections, spawn processes, retain
credentials, alter process state, falsify events, or terminate the host. The
SDK does not claim otherwise.

Cloud deployments bundle explicitly approved connectors with the deployment.
The current design does not dynamically load arbitrary remote connector
packages into a Worker. Local connector loading still trusts the installed
package as local same-user code.

### Public API capability separation

The public `ConnectorAuthorContext` supplies only:

- a clock;
- SHA-256 hashing; and
- callback-scoped named credential access.

The connector protocol supplies manifest, settings, authentication, polling,
cursors, events, checkpoints, errors, and cancellation. It does not supply
ledger, index, object-store, checkpoint-store, production-host, backup, or
ambient-space services.

The host remains the only owner of Memory Cortex checkpoint commit. Connector
pages are validated and bounded before the production ingest service accepts
them, and complete source content follows the production scrub/quarantine path
before durable content processing.

This separation reduces accidental coupling and limits what conforming code can
do through the SDK. It is not an enforcement boundary against malicious code.

### Trusted code, untrusted data

The connector package, provider client, transitive dependencies, lifecycle
scripts, and native modules are trusted code.

These remain untrusted data even when emitted by trusted connector code:

- settings and cursors;
- provider responses and continuation links;
- local filenames and source bytes;
- source documents and metadata;
- event revisions and delete claims; and
- authentication metadata.

The host validates shape, instance binding, monotonic sequence, resource
budgets, and fixed errors. The ingest path validates and scrubs accepted source
data. Neither layer can prove that a connector's claim about provider identity
or deletion authority is truthful.

### Installation policy

Operators install only connector packages and versions they trust after source,
dependency, lifecycle-script, native-module, provider-scope, and delete-safety
review. Exact versions, lockfiles, integrity metadata, tarball inspection,
conformance, synthetic tests, and provider sandbox tests are required release
evidence, not a sandbox.

If an operator requires stronger isolation today, the operator must supply it,
for example with a dedicated OS account, container, VM, network policy, or
other platform control. Memory Cortex does not currently configure, attest, or
enforce that isolation.

## Credential consequences

The API keeps credentials out of serializable settings, cursors, pages,
`AuthState`, diagnostics, and conformance reports. Named secrets are exposed to
connector code only through a callback-scoped byte buffer. OAuth helpers use
versioned secret references, hashed PKCE state, one-time pending-state
consumption, and zeroing of helper-owned token/verifier working arrays.

These controls reduce accidental persistence and leakage. They cannot stop
trusted connector code from copying or exfiltrating bytes while it has access.
JavaScript zeroing is best-effort because libraries and the runtime may create
copies outside the caller's control.

Credential buffer ownership must remain explicit in the public contract:

- `withSecret` callback bytes are borrowed and may not escape the callback;
- connector-created copies are connector-owned and zeroed in `finally`;
- OAuth token bundles transfer ownership to the credential manager;
- OAuth access-token copies returned to connector code are caller-owned and
  zeroed after use; and
- secret stores copy on write, journal ownership before material is written,
  return fresh caller-owned buffers on read, and retain ownership records until
  deletion succeeds. `ownedRefs()` therefore includes interrupted writes.

These obligations are normative in the public declaration comments and tested
where SDK helpers own the buffers. TypeScript cannot enforce non-retention or
zeroing by connector or provider code, so package review and provider-specific
tests remain required.

## Delete consequence

The host cannot infer whether provider absence means deletion. A connector may
emit delete only from an authoritative tombstone/state transition or a
completed authorized gap-free comparison with source-specific safeguards.

Partial or empty listing, permission loss, authentication expiry, cursor
expiry, source unavailability, parsing failure, and throttling never imply
delete. On ambiguity, the connector emits no delete and advances no destructive
comparison state.

Conformance verifies deterministic synthetic delete application and replay. It
does not certify live provider authority or mass-delete safety.

## Current cancellation consequence

Cancellation is cooperative. The host can race a Promise, stop pulling pages,
request iterator cleanup, ignore late results, and apply deadlines. It cannot
interrupt synchronous code or guarantee that connector/provider work has
stopped.

Connectors must wire the cancellation signal to provider abort mechanisms,
check at I/O and page boundaries, close resources, and use finite provider
timeouts. A buggy or malicious connector can still hang or exhaust the process.
Context-requested cancellation is a fixed non-retryable source failure, not a
provider outage.

## Future opt-in subprocess protocol

The accepted future direction is an optional subprocess execution boundary for
local connectors. It is not part of manifest v1 and no implementation exists in
the Phase 3.1 candidate. There is currently no runner, executable contract,
handshake, frame parser, credential broker, or CLI switch to enable.

The primary goals of a future subprocess mode are:

- contain connector crashes and process exits;
- enforce message/frame, page, event, memory-observable, and time budgets at a
  parent boundary;
- provide backpressure for streamed pages;
- deliver cancellation and allow forced termination after a grace period;
- prevent connector code from sharing the host JavaScript heap or mutating host
  process state; and
- preserve deterministic replay across child failure.

The subprocess protocol should have a version independent of SDK semver,
manifest version, and source-failure protocol. The future design should define:

1. a bounded binary length prefix plus UTF-8 JSON payload, with a hard maximum
   before allocation;
2. a handshake containing protocol version, connector type, SDK interval,
   manifest digest, instance ID, and supported operations;
3. request IDs and closed message schemas for create, authenticate, poll,
   streamed page, completion, cancel, close, and content-free failure;
4. strict ordering and one active poll per connector instance unless a later
   protocol explicitly supports more;
5. parent-side schema/resource validation for every frame before use;
6. bounded stdout/stderr handling, with protocol on a dedicated channel and no
   provider/source content copied into diagnostics;
7. cancellation acknowledgement, a finite cleanup grace period, then process
   termination;
8. checkpoint ownership in the parent only, preserving replay when a child
   exits after page apply but before checkpoint commit; and
9. an explicit credential-broker protocol that scopes name, instance, purpose,
   byte limit, lifetime, and one operation.

The exact wire format requires its own ADR and threat model before code. New
fields must not be smuggled into manifest v1 without a version transition.

### A subprocess is not automatically a sandbox

Running a connector as a child process provides failure and heap containment.
If the child uses the same OS identity with inherited filesystem, environment,
and network access, it can still read and exfiltrate same-user data. Passing
credential bytes over a brokered pipe also gives the child an opportunity to
copy them.

Least-privilege security would additionally require platform-specific controls
such as:

- a dedicated OS identity and private home/data directories;
- a minimal environment and closed file descriptors;
- explicit filesystem allowlists;
- provider-specific network egress/DNS policy;
- process/syscall/resource controls;
- no ambient credential-store access;
- a narrowly scoped credential broker; and
- audited executable/package provenance.

Those controls differ across macOS, Linux, containers, and cloud runtimes. They
are not promised by the future generic subprocess protocol alone.

### Adoption gates for subprocess mode

Subprocess implementation may begin only after approval of:

- a protocol and downgrade/upgrade policy;
- hostile frame, truncation, allocation, ordering, and backpressure tests;
- crash-at-every-boundary replay tests;
- cancellation, grace-period, process-tree termination, and orphan cleanup
  tests;
- credential broker ownership, zeroing, replay, timeout, and leakage tests;
- stdout/stderr and diagnostic redaction rules;
- OS-specific isolation claims with evidence for each supported platform;
- package discovery, executable selection, integrity, and upgrade policy; and
- parity tests showing in-process and subprocess connectors materialize the
  same deterministic state.

Subprocess mode remains opt-in until those gates pass. Documentation and UI
must state exactly which containment and OS isolation properties are active for
an installation.

## Alternatives considered

### Treat the public author context as a sandbox

Rejected. JavaScript loaded in process can call APIs outside the supplied
object. Calling an API capability boundary a security sandbox would mislead
operators.

### Require subprocess execution in Phase 3.1

Rejected for this phase. No versioned wire protocol, cross-platform process
lifecycle, credential broker, or OS isolation evidence exists. Rushing one
would create false confidence and destabilize the public connector contract.

### Use worker threads or a JavaScript VM as the security boundary

Rejected as a general claim. Worker threads share the OS identity and process
resources. A language VM does not by itself control native modules, filesystem,
network, environment, or runtime escapes. Either may be useful internally but
does not replace an OS threat model.

### Trust conformance as package certification

Rejected. Conformance tests protocol behavior using synthetic fixtures. They do
not examine malicious code paths, dependency compromise, install scripts,
provider scopes, or live delete authority.

## Consequences

- The Phase 3.1 authoring and testing surface can stabilize without claiming a
  nonexistent sandbox.
- Third-party connectors are usable only under an explicit trusted-code model.
- Operators who need isolation must provide and validate external controls.
- Provider data remains untrusted and host-validated.
- Credential and delete safety remain connector-review responsibilities as well
  as protocol concerns.
- A future subprocess mode has a bounded direction and explicit non-claims, but
  requires a separate implementation and acceptance phase.
- Phase 4 publication must repeat the trusted-code disclosure in package,
  installation, and release documentation.
