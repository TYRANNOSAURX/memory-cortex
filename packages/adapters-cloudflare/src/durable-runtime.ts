import {
  DurableAdapterError,
  stableOperationFailure,
} from "./durable-routing.js";
import type { DurableWorkSqlStorageLike } from "./durable-work.js";

export interface CloudflareDurableObjectIdLike {
  readonly name?: string;
}

export interface CloudflareDurableObjectStateLike {
  readonly id: CloudflareDurableObjectIdLike;
  readonly storage: DurableWorkSqlStorageLike;
}

export interface DurableSpaceCoordinatorLike {
  submitSerialized(request: string): Promise<string>;
  alarm(): Promise<void>;
  verifyIntegrity(): void;
}

export interface DurableObjectRuntimeComposition<Environment> {
  readonly objectName: string;
  readonly state: CloudflareDurableObjectStateLike;
  readonly environment: Environment;
}

export interface DurableObjectBaseConstructor<Environment> {
  new (
    state: CloudflareDurableObjectStateLike,
    environment: Environment,
  ): object;
}

export interface MemoryCortexDurableObjectInstance {
  submitSerialized(request: string): Promise<string>;
  alarm(): Promise<void>;
  verifyIntegrity(): void;
}

export interface MemoryCortexDurableObjectConstructor<Environment> {
  new (
    state: CloudflareDurableObjectStateLike,
    environment: Environment,
  ): MemoryCortexDurableObjectInstance;
}

/**
 * Produces the concrete RPC/alarm subclass around Cloudflare's DurableObject
 * base. Only the composition callback sees `env`; the resulting RPC surface
 * exposes strings/void and retains only the coordinator.
 */
export function createMemoryCortexDurableObjectClass<Environment>(
  Base: DurableObjectBaseConstructor<Environment>,
  compose: (
    input: DurableObjectRuntimeComposition<Environment>,
  ) => DurableSpaceCoordinatorLike,
): MemoryCortexDurableObjectConstructor<Environment> {
  class MemoryCortexDurableObject extends Base {
    readonly #coordinator: DurableSpaceCoordinatorLike;

    constructor(
      state: CloudflareDurableObjectStateLike,
      environment: Environment,
    ) {
      super(state, environment);
      const objectName = state.id.name;
      if (
        typeof objectName !== "string" ||
        !/^[a-f0-9]{64}$/.test(objectName)
      ) {
        throw new DurableAdapterError(
          "invalid-durable-attestation",
          "Durable Object name is invalid",
        );
      }
      try {
        this.#coordinator = compose(
          Object.freeze({ objectName, state, environment }),
        );
      } catch (error) {
        if (error instanceof DurableAdapterError) throw error;
        throw stableOperationFailure("Durable Object initialization failed");
      }
    }

    async submitSerialized(request: string): Promise<string> {
      return this.#coordinator.submitSerialized(request);
    }

    async alarm(): Promise<void> {
      await this.#coordinator.alarm();
    }

    verifyIntegrity(): void {
      this.#coordinator.verifyIntegrity();
    }
  }

  return MemoryCortexDurableObject;
}
