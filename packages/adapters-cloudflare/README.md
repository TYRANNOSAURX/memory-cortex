# Cloudflare adapters

This package contains the Cloudflare-specific implementations of provider-neutral Memory Cortex ports. Cloudflare binding types are deliberately structural and remain inside this package; application and connector packages depend only on `@memory-cortex/contracts`.

Implemented foundation:

- D1-backed ledger reads, scans, migration catalog execution, and a transaction-runner seam for the portable command handler.
- D1 FTS5 lexical upsert, exact-ID lookup, delete, search, and atomic staged rebuild swap.
- Vectorize V2 upsert, exact delete, cosine query, model/generation fencing, metadata-index mapping, space namespaces, and hashed physical IDs.
- Workers AI embedding with a runtime dimension probe and drift checks. There is intentionally no hardcoded model default.
- Workers AI fact extraction with an explicit JSON-mode-capable generative model, bounded untrusted-source prompting, local candidate revalidation, exact evidence checks, trusted-input provenance construction, recursive output limits, and abort-signal timeout handling. The model never supplies authority, space, identity, or provenance.
- R2 small-object and multipart streaming writes, streaming reads, sidecar commit metadata, collision reservations, and space-scoped keys.
- Bounded backup-artifact repair detects stale reservations and visible orphan bodies/sidecars inside one ambient space. Incomplete multipart uploads remain a provisioning lifecycle-rule responsibility because Worker bindings cannot enumerate them.
- D1-backed AES-256-GCM envelope-encrypted secrets. Every write generates a fresh 256-bit DEK and independent payload/wrap IVs; authenticated data binds the ambient space, complete `SecretRef`, purpose, and KEK version. The trusted composition root supplies non-exportable versioned KEKs, so historical rows remain readable during rotation without persisting KEK material.
- Full RS256 Cloudflare Access assertion validation: signature, key ID, issuer, audience, expiry, not-before, issue time, and trusted claim-to-space resolution.
- D1-backed N-space and Access credential registry. Opaque random `spc-v1:` IDs are canonical; duplicate display names are allowed data. Each kind-separated credential (`service-token` or `human`) is hashed and bound to exactly one space and one closed role profile, with FK enforcement, active/disabled lifecycle, idempotent create/adopt, and optimistic revision updates.
- A pure prerequisite inventory and a binding probe seam. The adapter never accepts, stores, or logs a Cloudflare API token.

## Current Cloudflare constraints

The implementation follows the current official API references rather than older bundled limits:

- Vectorize Worker upserts accept at most 1,000 vectors. Queries that return all metadata are limited to `topK <= 50`. See [Vectorize limits](https://developers.cloudflare.com/vectorize/platform/limits/) and the [Worker binding API](https://developers.cloudflare.com/vectorize/reference/client-api/).
- `WorkersAiFactExtractor` requires an explicit model ID; choose a text-generation model listed in the [Workers AI model catalog](https://developers.cloudflare.com/workers-ai/models/) that supports [JSON Mode](https://developers.cloudflare.com/workers-ai/features/json-mode/). JSON Mode is only a provider hint and does not guarantee schema conformance, so the adapter independently rejects extra fields, malformed/deep/oversized output, non-verbatim evidence, and over-cap candidate arrays.
- Each Vectorize index must pre-create metadata indexes for `mc_model`, `mc_generation`, and every configured physical filter property. The adapter refuses unconfigured logical metadata filters and indexed strings longer than Vectorize's 64-byte indexed-value limit.
- R2 multipart parts are 5 MiB, except the final part, and a multipart upload supports at most 10,000 parts. See the [R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) and [upload guidance](https://developers.cloudflare.com/r2/objects/upload-objects/).
- Access assertions are read from `Cf-Access-Jwt-Assertion`; the cookie is not a trusted fallback. Signing keys come from the team-domain JWKS endpoint and rotate. See [Cloudflare Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).
- `D1AccessCredentialBindingResolver` derives one unambiguous identity from signed application-token claims. Cloudflare service-token JWTs have an empty `sub`, so their credential ID is the nonempty signed `common_name` (the service-token Client ID); optional human identities use a nonempty signed `sub`. The two kinds use separate hash inputs and principal IDs. Ambiguous combinations, organization tokens, missing issue/expiry times, headers, email fallbacks, client-supplied space, role, authority, and capability claims are rejected. See Cloudflare's current [application-token claim reference](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/).
- Access roles are closed server-owned profiles: `interactive` has memory read/write/promote; `ingest` has memory write and source read/manage; `session-miner` has `session-miner` authority and memory write only; `backup` has backup read/write; `install-admin` has only operations read/admin. `D1AccessRegistryAdmin` requires an immutable exact install-admin `SpaceContext` and exposes provisioning methods only, not content or cross-space search methods.
- D1 uses prepared statements for data and trusted migration catalog SQL. Migration statements and their markers execute together in one transactional `batch()`. See the [D1 Worker binding API](https://developers.cloudflare.com/d1/worker-api/).
- D1 enforces foreign keys by default; the base schema also sets `PRAGMA foreign_keys = ON`, and `mc_current_facts` has a composite same-space foreign key to `mc_facts`. See [D1 foreign keys](https://developers.cloudflare.com/d1/sql-api/foreign-keys/).
- Registry migrations can consume the exported `D1_ACCESS_REGISTRY_SCHEMA_STATEMENTS` one statement at a time, or `D1_ACCESS_REGISTRY_SCHEMA_SQL` as migration text. The schema creates `mc_spaces` and FK-bound `mc_access_bindings`; it has no raw identity columns.
- Encrypted secret rows use the composite D1 primary key `(space_id, connector_instance_id, provider, credential_version, name)`. D1 stores only the KEK version, GCM IVs, wrapped DEK, and authenticated ciphertext. Secret plaintext and KEKs are never serialized into D1 or JSON.

The resolver is the existing Access provider's trusted server-side mapping seam:

```ts
const resolver = new D1AccessCredentialBindingResolver(env.REGISTRY);
const auth = new CloudflareAccessAuthProvider(verifier, resolver.resolve);
```

Call `initializeD1AccessRegistry()` only from trusted initialization or apply the exported SQL through Wrangler migrations. Runtime requests should resolve existing bindings, not initialize schema.

## Remaining cloud-beta boundaries

- Real local workerd tests exercise SQLite-backed Durable Objects and D1 registry/attestation statements, constraints, alarms, concurrent claims, credential CAS, lifecycle denial, and many-space isolation. The packaged composition has also exercised these adapters on one live Cloudflare account; independent-account and Linux qualification remain external beta gates.
- `CloudflareD1LedgerTransactionRunner` delegates all command outcomes, identifiers, dedupe, tombstone/current-fact, sanitized-ingest, and hash-chain semantics to the portable core executor. The adapter only loads a transactionally consistent space snapshot and persists the returned frozen plan.
- D1 writes use one atomic `batch()` beginning with a SQLite trigger-validated chain-head guard. A stale head aborts and rolls back the entire batch; the runner reloads state and retries, resolving both concurrent chain writers and concurrent idempotency-key winners without forking the chain. `createD1DurableSpaceCoordinator()` wires this runner beneath the per-space Durable Object.
- Serialized `source-manifest` and `desired-work` payloads are preflighted at
  1,500,000 bytes, below D1's 2,000,000-byte SQLite value ceiling. An
  oversized row fails with the fixed transaction error before entering the
  CAS persistence retry loop.
- `mc_ledger_rows` persist frozen `previous_chain_hash`, `payload_hash`, and `chain_hash` integrity columns. The first previous hash is `NULL`; every later value equals the preceding row's chain hash. `mc_command_results` persists the core-computed envelope hash and result for exact replay and collision rejection.
- The runner writes a fact's optional `dedupe_fingerprint` in the same transaction as the fact, chain, audit, and desired-work rows. D1's partial unique index on `(space_id, dedupe_fingerprint)` rejects a repeated observation within that space even when the earlier fact has since been superseded; the runner must translate that constraint outcome into the core's typed dedupe result rather than retrying the insert.
- D1 migration catalog entries contain one prepared statement per item. A plan, including every version marker, is limited to 40 statements and runs in one `batch()` transaction; a failure rolls the whole plan back. Each statement is capped at 100,000 UTF-8 bytes. If the Worker loses the response after commit, retry recovery requires the persisted version, step IDs, and checksums to exactly match the requested plan; drift fails closed.
- R2 uses a small reservation object for race-safe `expectedAbsent` writes and a JSON sidecar for commit metadata that is known only after streaming begins. A crashed writer can leave a stale reservation; `doctor`/repair must verify age and object absence before removing it.
- The current lexical mutation default is 25 documents per atomic D1 batch. Rebuilds stream into staging rows and atomically swap the selected space after staging completes.
- KEKs are intentionally absent from configuration files and D1. A Worker composition root must import each KEK as a non-exportable 256-bit AES-GCM `CryptoKey`, expose one active version for writes, and retain the needed historical versions for reads until rotation is complete.
- The shared capability contract does not yet expose a work-claim or work-submit capability. The `session-miner` Access role therefore receives only `memory:write`; the composition root must keep queue submission behind its trusted internal service boundary until a provider-neutral work capability is added.
- Space-scoped request, mutation, and embedding budgets, the public-edge/core service-binding split, integrity-bound internal requests, and black-box content-operation checks are composed in `@memory-cortex/cloud-runtime`. This lower-level adapter package deliberately exposes no public content API that could bypass that composition root.
- Workers AI inference cannot run in the local workerd pool. One live
  Cloudflare account has confirmed the selected model's response envelope,
  JSON-mode handling, dimension probe, and semantic path. Model availability,
  latency, quotas, and response drift still require per-account preflight and
  independent-account qualification.
