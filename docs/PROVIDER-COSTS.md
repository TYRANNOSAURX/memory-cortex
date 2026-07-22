# Provider, capacity, and cost disclosure

Memory Cortex has no subscription fee in the source code, but operators pay for
their chosen infrastructure, models, storage, and network usage. Prices and
quotas are external and time-varying; this repository intentionally does not
bake in provider rates.

## Local profiles

| Profile | External service cost boundary | Local resource boundary |
| --- | --- | --- |
| `exact-only` | None after package acquisition | SQLite/FTS storage and a small maintenance process; no embeddings or extraction |
| `ollama-local` | None after package/model acquisition | Model downloads, model inference CPU/GPU/RAM, sqlite-vec, SQLite, and object storage |
| `codex-hybrid` | Uses the operator's existing Codex service entitlement for extraction | Ollama embeddings plus local storage; not an offline profile |
| `openai-compatible` | Whatever the configured embedding and chat-completions endpoints charge | Local storage/vector index plus network and provider latency when endpoints are remote |

The measured local adapter result in
[`PHASE-3.6-UPGRADE-CAPACITY.md`](acceptance/PHASE-3.6-UPGRADE-CAPACITY.md)
is a calibration on one machine, not a limit or service-level objective. Rerun
at production dimensions and expected corpus size:

```sh
PHASE36_CAPACITY_RECORDS=25000 \
PHASE36_CAPACITY_DIMENSIONS=768 \
node --expose-gc scripts/benchmarks/phase36-capacity-cost.mjs
```

## Cloud mode

Potential provider meters include Workers requests/CPU, Durable Objects, D1
rows/storage, R2 storage/operations/egress, Vectorize dimensions/records/query,
Workers AI tokens, Cloudflare Access plan limits, and any connector-provider
API quotas. Exact-only omits Vectorize and Workers AI resources.

Use current provider pricing pages and the exact account plan when planning.
The release documentation must not state an unverified monthly price.

## Parameterized estimate

The capacity script emits usage assumptions and a currency estimate only when
all rates are explicitly supplied:

```sh
PHASE36_MONTHLY_DOCUMENTS=100000 \
PHASE36_AVERAGE_CHARACTERS=1200 \
PHASE36_COST_DIMENSIONS=768 \
PHASE36_MONTHLY_QUERIES=50000 \
PHASE36_EMBED_USD_PER_MILLION_TOKENS=RATE \
PHASE36_VECTOR_GB_MONTH_USD=RATE \
PHASE36_QUERY_USD_PER_MILLION=RATE \
node --expose-gc scripts/benchmarks/phase36-capacity-cost.mjs
```

The output estimates embedding tokens and vector storage using documented
assumptions. It is planning math, not a provider invoice, and excludes model
downloads, inference host cost, source API charges, backup retention, network,
taxes, free tiers, minimums, and provider-specific rounding.

## Operator guardrails

- Set provider and storage budgets outside Memory Cortex.
- Alert at 80 percent disk allocation and before provider hard limits.
- Keep at least twice measured local vector RSS growth as process headroom.
- Bound connector pages, retries, and concurrency; honor `Retry-After`.
- During provider outage, retain exact search and report semantic degraded state
  rather than silently switching models or mixing generations.
- Recalculate before changing embedding model, dimensions, corpus size,
  connector frequency, backup retention, or provider account plan.
