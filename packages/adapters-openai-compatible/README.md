# OpenAI-compatible adapters

This package implements the optional bring-your-own model plane. Embeddings use
`POST /v1/embeddings`; extraction uses structured JSON through
`POST /v1/chat/completions`. The base URL may include a path prefix such as
`https://models.example/v1/`.

Remote endpoints must use HTTPS and must supply callback-scoped API-key bytes.
Memory Cortex does not accept credentials in a URL or persist them in runtime
configuration. Loopback HTTP is allowed for OpenAI-compatible local servers.

Embedding and extraction are independent adapters. A deployment may use one
compatible endpoint for both, different endpoints, or pair compatible
extraction with another local embedder. Provider output never supplies trusted
authority, provenance, model identity, or source identity.
