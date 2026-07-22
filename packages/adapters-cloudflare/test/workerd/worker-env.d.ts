interface ProvidedEnvironment {
  readonly MEMORY_CORTEX_SPACE: DurableObjectNamespace;
  readonly CONTEXT_ATTESTATIONS: D1Database;
}

declare namespace Cloudflare {
  interface Env extends ProvidedEnvironment {}
}
