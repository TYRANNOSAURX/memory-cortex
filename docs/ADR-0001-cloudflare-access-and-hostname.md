# ADR-0001: Cloudflare Access and hostname model

Status: accepted and implemented for Phase 1; one-account live rehearsal
completed, independent-account acceptance remains open

## Context

The cloud beta needs one stable public MCP and hook origin while keeping all
data bindings out of the public Worker. Authentication must bind every runtime
credential to exactly one space and role. Request JSON, URL paths, query
parameters, and client-supplied identity headers are never trusted sources of
space or authority.

Cloudflare supports several Worker routing and Access application models. The
Phase 1 installer must use one model consistently, verify exact ownership, and
tear it down without leaving a public `workers.dev` or preview route.

References:

- [Cloudflare Access application types](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/choose-application-type/)
- [Cloudflare Access application-token claims](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/)
- [Access application API](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/create/)
- [Workers routes and domains](https://developers.cloudflare.com/workers/configuration/routing/)
- [Workers custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

## Decision

Phase 1 requires an eligible custom hostname in a zone owned by the same
Cloudflare account as the deployment. The installer:

1. deploys a private core Worker with D1, Durable Object, R2, optional
   Vectorize, and optional Workers AI bindings;
2. deploys a separate public edge Worker with no data-store binding and one
   service binding to the core;
3. disables `workers.dev` and preview URLs for both Workers;
4. creates the exact custom Worker domain for the public edge; and
5. creates one `self_hosted` Access application for that hostname.

The hostname is therefore a prerequisite, not an optional alternative. The
installer does not create, transfer, or choose a DNS zone.

Each operational Access service token is registered in server-owned D1 state
with:

- one opaque credential identity;
- one opaque space ID;
- one role: interactive, ingest, session miner, backup, or installation admin;
  and
- the exact capability set for that role.

The public edge validates the Access JWT signature, `RS256` algorithm, issuer,
exact application audience, issue and expiry times, not-before time, and
service-token claim shape. Cloudflare service-token JWTs use an empty `sub`
and signed `common_name` equal to the Client ID. The edge accepts either that
unambiguous service-token shape or a human token with a nonempty `sub`; mixed
or ambiguous shapes fail closed.

After JWT verification, the edge sends the core a short-lived HMAC envelope.
The signature covers credential kind and identity, nonce, expiry, method,
path and query, and request-body hash. The core atomically consumes the nonce,
loads the kind-separated credential binding from D1, and constructs the
immutable `SpaceContext`. A request cannot select or override this context.

Installation-admin credentials can reach only administrative operations and
have no content-read or content-write capability. Session-miner credentials
have lower-authority write capability only; they cannot read memory, promote
facts, operate connectors, use backups, or administer the install. Profiles
with extraction provision separate interactive and session-miner tokens.

The edge has no D1, Vectorize, R2, SecretStore, or Durable Object binding. Its
only secret binding is the dedicated internal-envelope key shared with the
core. This key is not a connector or data-plane credential and is unavailable
to public tools. Both Workers fail closed if the keyring is absent or invalid.

The envelope verifier supports an active plus immediately previous key, which
permits overlap for at most the 60-second envelope lifetime. Phase 1 installer
automation creates and preserves one `key-v1` keyring. Automated key rotation
is not yet a CLI operation; a future implementation must install the new key
on the core first, switch the edge second, wait out the envelope lifetime, and
remove the old key last.

## Prerequisites and acceptance gate

The installer proceeds only after it verifies:

1. the Cloudflare account and initialized Zero Trust organization are visible;
2. the temporary token can use the exact Workers, custom-domain, D1, R2,
   Vectorize and Workers AI when selected, Access application and policy, and
   Access service-token endpoints;
3. the configured hostname is eligible for a custom Worker domain in the same
   account;
4. the edge and core deployment artifact matches the desired bundle; and
5. tokenless requests are denied and randomized foreign-space operations are
   indistinguishable from absent resources.

Generic token-verification endpoints are not used as permission proof. The
installer probes the actual endpoints it needs, and the first mutation is
protected by its ownership journal.

The local and workerd gates cover JWT negatives, HMAC tamper and replay,
credential-kind separation, space isolation, and edge/core binding separation.
A live custom-domain rehearsal has also exercised Access, service tokens,
multi-space MCP, backup, update, repair, and teardown recovery in one
Cloudflare account. The Phase 1 acceptance record remains the source of truth
for independent-account and clean-machine evidence.

## Consequences

- A same-account custom hostname is a documented requirement for Phase 1.
- The deployment leaves no public `workers.dev` or preview fallback.
- One Access application can serve N isolated space-role credentials.
- Credential-to-space resolution remains a product authorization boundary
  even after Access authenticates the caller.
- Revoking one operational credential does not require redeploying a Worker or
  changing another space.
- The provisioning token is discarded after each command and is never a
  runtime binding.
- Custom-domain ownership and automated internal-key rotation must remain
  explicit lifecycle concerns.
