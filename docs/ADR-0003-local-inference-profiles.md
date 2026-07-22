# ADR-0003: explicit local inference profiles

- Status: accepted for Phase 2 beta
- Date: 2026-07-19

## Context

Memory Cortex needs two model capabilities: embeddings for semantic search and
fact extraction for SessionEnd mining. They are not interchangeable. In
particular, Codex CLI supplies extraction through a user's existing login but
is not an embedding service.

Calling every option “local LLM” would hide materially different privacy,
credential, network and failure boundaries. It would also invite silent
fallback from an unavailable local provider to a hosted provider, which would
violate user expectations.

## Decision

Expose four explicit local profiles:

| Profile | Embedder | Extractor | Network boundary |
| --- | --- | --- | --- |
| `exact-only` | None | None | No model traffic |
| `ollama-local` | Ollama | Ollama | Loopback only |
| `codex-hybrid` | Ollama | Ephemeral sandboxed Codex CLI | Embeddings local; extraction reaches Codex |
| `openai-compatible` | Compatible `/v1/embeddings` | Compatible `/v1/chat/completions` | Loopback or explicit HTTPS endpoints |

`bring-your-own` is only a CLI alias for the canonical
`openai-compatible` profile name.

Defaults for the Ollama composition are:

- `embeddinggemma:latest`, configured at 768 dimensions; and
- `qwen3.5:4b` extraction.

The install must validate provider health, model identity and embedding
dimensions. Vectors are labeled with model, dimensions, cosine metric and
generation. A change builds and atomically activates a new generation; vectors
from incompatible configurations are never mixed.

Remote OpenAI-compatible URLs require HTTPS and callback-scoped key bytes from
the OS credential store. Loopback HTTP is permitted, unauthenticated by
default, and can opt into independent embedding/extraction credentials. URLs
and opaque references may be persisted; secret values may not.

All extractors use the provider-neutral candidate schema and prompt package.
The host reconstructs model identity and provenance, requires verbatim source
evidence, bounds fields and response shape, and treats candidates as
lower-authority. No profile silently falls back to another provider. Exact
search remains available when semantic work is partial or unavailable.

## Consequences

- The fully offline claim applies only to `exact-only`, and to
  `ollama-local` after software and model installation. A loopback
  `openai-compatible` deployment can also be offline, but that is an operator
  composition rather than the default.
- `codex-hybrid` is presented as the convenient option for an existing Codex
  CLI user, not as an offline option and not as “using Codex for embeddings.”
- OpenAI compatibility describes endpoints, not a vendor endorsement. The
  operator owns endpoint behavior, model compatibility and provider privacy.
- Provider outages are visible. Pending extraction remains pending, and no
  hidden external call is substituted.
- Exact-only installs are smaller and avoid model work, but cannot mine
  sessions or provide semantic similarity. Claude Code hook maintenance or a
  configured folder can still require the local scheduler.

## Footprint note

The currently published default Ollama artifacts are approximately 622 MB for
[EmbeddingGemma](https://ollama.com/library/embeddinggemma) and 3.4 GB for
[Qwen 3.5 4B](https://registry.ollama.com/library/qwen3.5), as published on
2026-07-19 and excluding the Ollama application and runtime overhead. Tags and
quantizations can change; runtime documentation must describe these as
observed registry sizes and direct users to `ollama list` for the installed
truth.

## Revisit triggers

Revisit this decision when:

- a default model changes license, dimensions, output quality or availability;
- a supported provider cannot satisfy strict JSON/evidence bounds;
- local hardware qualification demonstrates that the default pair is
  impractical on the minimum machine; or
- separate compatible embedding/extraction providers need first-class mixed
  profiles beyond the current independent endpoint configuration.
