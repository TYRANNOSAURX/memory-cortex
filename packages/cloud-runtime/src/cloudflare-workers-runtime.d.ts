declare module "cloudflare:workers" {
  /** Runtime module supplied by workerd; this local surface prevents NodeNext
   * from treating the `cloudflare:` scheme as a filesystem package. */
  export interface DurableObjectConstructor {
    new <Environment = unknown>(
      state: unknown,
      environment: Environment,
    ): object;
  }

  export const DurableObject: DurableObjectConstructor;
}
