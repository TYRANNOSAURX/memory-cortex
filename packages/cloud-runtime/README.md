# Cloudflare runtime composition

This package is the Phase 1 deployable Cloudflare composition root. It keeps a
small Access-gated public Worker separate from an internal core Worker and
binds all durable state only to the core.

## Trust boundary

The public edge has one service binding (`CORE`), Cloudflare Access issuer and
audience variables, and one dedicated Worker secret (`INTERNAL_ENVELOPE_KEY`).
It has no D1, Vectorize, R2, Workers AI, SecretStore, KV, or Durable Object
binding. The environment validator rejects an edge deployment containing any
extra binding.

The edge validates `Cf-Access-Jwt-Assertion`, discards caller identity/context
headers, hashes the exact request body, and signs a short-lived envelope over
the verified credential kind and ID, nonce, expiry, method, path/query, and body
hash. Service-token application JWTs use signed `common_name` because
Cloudflare defines their `sub` as empty; human application JWTs use signed
nonempty `sub`. Ambiguous claim combinations are rejected. The core verifies
the HMAC and atomically consumes the nonce in D1 before resolving the
kind-separated credential hash through `mc_access_bindings`. Only that D1
binding creates the immutable `SpaceContext`; payload space, authority, role,
email, headers, and capability claims are ignored.

The HMAC secret is a narrow exception to the general prohibition on public-edge
secret bindings. It attests edge-to-core requests only and is never available
to connectors or data-plane tools. It is a JSON keyring containing one active
32-byte base64url key and, during rotation only, one previous key. Both Workers
fail closed if the secret or active key ID is absent or malformed.

Rotation is core-first:

1. Put a two-key keyring on the core with the old key still active.
2. Deploy the core, then put the same keyring on the edge and switch the active
   key ID to the new key.
3. After the maximum 60-second envelope lifetime, remove the old key from the
   edge and then the core.

## Runtime composition

The internal core owns these bindings:

- D1 ledger, CAS transaction runner, Access registry, replay ledger, lexical
  FTS tables, current search documents, and projection status;
- Vectorize with per-space namespaces and model/generation fencing;
- Workers AI embedding and strict fact extraction adapters;
- R2 object storage;
- one `MemoryCortexSpaceWriter` Durable Object name per immutable space;
- one `MemoryCortexSpaceBudget` Durable Object name per immutable space; and
- one `MemoryCortexMcpSession` Durable Object name per hashed credential; and
- one `MemoryCortexHookSession` Durable Object with durable context pinning,
  cache, prompt idempotency, and opaque session spool per hashed credential.

The session object owns the Streamable HTTP MCP transport and pins every MCP
session engine to one exact `SpaceContext`. The budget object enforces fixed
windows for requests/minute, mutations/day, and embeddings/day. Search
projection failures never roll back an already committed fact: the projection
is marked failed and sanitized index status reports degradation.

`POST /hooks/v1/execute` accepts at most 2 MiB of raw Claude Code hook JSON and
supports `SessionStart`, `UserPromptSubmit`, `PreCompact`, and `SessionEnd`.
Only HTTP 200 returns the exact bounded hook-result wrapper. Provider, cache,
spool, deadline, malformed-input, and context-substitution failures are
non-200 fixed responses; only the local CLI proxy converts those failures to a
fail-open hook exit.

`POST /connectors/v1/ledger` accepts at most 4 MiB of JSON from a separately
provisioned Access service-token binding with the `ingest` role. D1 resolves
that role to connector authority with `memory:write` and `source:manage`; no
payload or header can select a space, principal, authority, role, or
capability. The only accepted envelope command is `ingest-source-page`:

```json
{
  "format": "memory-cortex/connector-ledger",
  "version": 1,
  "envelope": {}
}
```

Before the writer, projection, or provider is composed, the core distrusts and
re-runs the source scrub across every source-derived free-form field, nested
location/cursor metadata, manifest/chunk metadata, and stored/embedding text.
Host-generated source, revision, checkpoint, content-hash, and chunk identities
must also match their exact SHA-256-derived formats. Any finding, quarantine,
or malformed trusted-host identity returns a fixed non-200 response.
On success, the response is the exact bounded connector-ledger result wrapper.
The ledger result is durable truth: projection enqueue or execution ambiguity
cannot convert an already committed result into a failed ledger submission.
Only `fact:` and `desired-work:` resources enter projection state. Source
upserts create current lexical documents and semantic vectors per sanitized
chunk; exact-only creates lexical documents only. Deletes retire every prior
chunk, and source generation plus ledger sequence fence stale work. The
scheduled ledger sweep repairs the commit-to-enqueue crash window directly
from durable desired-work rows without projecting manifests or audit rows.

The runtime profile is mandatory and changes bindings and behavior:

- `cloud-native`: Workers AI extraction and embeddings, plus Vectorize;
- `codex-hybrid`: strict evidence-bearing local Codex extraction submissions,
  always committed with server-authored session-miner authority/provenance,
  while Workers AI still supplies embeddings; and
- `exact-only`: no AI or Vectorize binding or call. Manual memory and lexical
  search remain healthy; semantic results and index status are explicitly
  unavailable/degraded.

`POST /hooks/v1/extractions` is profile-gated. The server scrubs the complete
source before any provider call or evidence check, rejects quarantine, ignores
model-supplied provenance/identity, and requires a session-miner credential.
Cloud-native and Codex-hybrid installations therefore provision separate
interactive and session-miner service tokens; one credential is never assigned
two roles.

## Deployment artifacts

`cloudRuntimeDeploymentManifest` is exported from the main package. It is the
stable provider-driver contract for Worker modules, binding kinds, D1
migrations, Durable Object class migrations, compatibility date, deployment
order, and secret names.

After `pnpm --filter @memory-cortex/cloud-runtime build`, a Node deployment
driver can load actual standalone module and SQL bytes without knowing package
paths:

```ts
import { loadCloudRuntimeDeploymentBundle } from "@memory-cortex/cloud-runtime/deployment";

const bundle = await loadCloudRuntimeDeploymentBundle();
```

Each artifact includes a SHA-256 checksum. The driver still owns resource
creation, provider IDs, secure random HMAC-key generation/storage, Access
application creation, uploads, verification, and rollback.

Wrangler templates are `wrangler.core.jsonc` and `wrangler.edge.jsonc`. Deploy
the core first; it has `workers_dev = false` and is reachable only through the
edge service binding. Apply `migrations/0001_cloud_runtime.sql` before traffic.

## Verification

```sh
pnpm --filter @memory-cortex/cloud-runtime typecheck
pnpm --filter @memory-cortex/cloud-runtime build
pnpm --filter @memory-cortex/cloud-runtime test
pnpm --filter @memory-cortex/cloud-runtime test:workerd
pnpm --filter @memory-cortex/cloud-runtime test:migrations
pnpm --filter @memory-cortex/cloud-runtime test:deployment
```

Unit black-box tests exercise every exposed MCP content tool across randomized
spaces, forged context fields, replay, body/path/signature tampering, rotation,
and exhausted budgets. Workerd tests use real D1 and SQLite-backed Durable
Object storage. The migration gate applies the complete SQL file through
Wrangler to a fresh local D1 database.

## Honest release gaps

- Packaged `exact-only`, `cloud-native`, and `codex-hybrid` compositions have
  been exercised on macOS against one real Cloudflare account, including
  Access denial, two-space isolation, positive own-space and negative
  foreign-space semantic search, backup/restore verification, Workers AI and
  local Codex extraction, update/repair, and owned-resource teardown. This does
  not qualify a second account, Linux, or a stranger install.
- The installer provisions Vectorize metadata indexes for `mc_model`,
  `mc_generation`, `authority`, `source_kind`, and `entity_id`. Vector
  visibility and same-name index reuse after deletion are eventually
  consistent; provisioning waits within a bounded convergence window and
  retains its ownership receipt for a retry rather than adopting an unknown
  index.
- Workers AI inference is unavailable in the local workerd pool. One live
  account has exercised the selected embedding dimensions and extraction
  response envelope, but independent-account model availability, latency,
  quota, and provider-drift checks remain open.
- MCP initialization lifecycle is persisted in Durable Object SQLite. An
  evicted object restores the session and tool lifecycle without accepting
  calls before the client initialization notification.
- Projection failures remain durable and visible through sanitized health. A
  scheduled desired-work sweep repairs the ledger-commit-to-enqueue crash
  window and retries fenced source generations without projecting manifests or
  audit rows.
- SessionEnd does not wait for extraction or a network round trip. The local
  proxy reads the transcript under a hard deadline, retains only scrubbed,
  normalized text in a private durable spool, and returns. User-level
  background maintenance submits bounded work to the profile-gated extraction
  endpoint with leases, retries, dead letters, and duplicate-completion
  tombstones. Uninstall removes the owned spool and scheduler.
- Connector polling/execution remains a local user scheduler and is
  intentionally not a public MCP operation. Connector-led ingestion enters
  only through the authenticated, command-restricted ledger endpoint.
  Space-scoped backup creation and streamed scratch verification use the
  separate backup endpoint and backup-only credential role.
