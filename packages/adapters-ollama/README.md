# `@memory-cortex/adapters-ollama`

Local Ollama implementations of the Memory Cortex `Embedder` and
`FactExtractor` ports. The default transport is fenced to loopback and calls
Ollama's `/api/embed` and `/api/generate` endpoints directly.

```ts
import {
  OllamaEmbedder,
  OllamaFactExtractor,
} from "@memory-cortex/adapters-ollama";

const embedder = new OllamaEmbedder({ model: "embeddinggemma" });
const extractor = new OllamaFactExtractor({ model: "qwen3:8b" });
```

The adapter never falls back to a hosted provider. A non-loopback endpoint
requires the explicit `allowRemote: true` option. Model output is treated as
untrusted: evidence must be copied verbatim from the trusted source, provider
provenance is ignored, response sizes are bounded, and errors never include
provider response bodies.
