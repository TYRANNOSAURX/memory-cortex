interface ProvidedEnvironment {
  readonly DB: D1Database;
  readonly SPACE_BUDGET: DurableObjectNamespace;
  readonly SPACE_WRITER: DurableObjectNamespace;
  readonly HOOK_SESSION: DurableObjectNamespace;
  readonly MCP_SESSION: DurableObjectNamespace;
  readonly BACKUPS: R2Bucket;
  readonly RUNTIME_PROFILE: string;
  readonly EMBEDDINGS_PER_DAY: string;
  readonly ALLOWED_ORIGINS: string;
}

declare namespace Cloudflare {
  interface Env extends ProvidedEnvironment {}
}
