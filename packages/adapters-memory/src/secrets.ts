import type {
  SecretRef,
  SecretStore,
  SecretValue,
  SpaceContext,
} from "@memory-cortex/contracts";

import { cloneBytes, scopeKey } from "./shared.js";

export class InMemorySecretStore implements SecretStore {
  readonly #spaces = new Map<string, Map<string, Uint8Array>>();

  async put(
    space: SpaceContext,
    ref: SecretRef,
    value: SecretValue,
  ): Promise<void> {
    this.#values(space).set(secretKey(ref), cloneBytes(value));
  }

  async get(space: SpaceContext, ref: SecretRef): Promise<SecretValue> {
    const value = this.#values(space).get(secretKey(ref));
    if (value === undefined) throw new Error("Secret was not found");
    return cloneBytes(value);
  }

  async delete(space: SpaceContext, ref: SecretRef): Promise<void> {
    this.#values(space).delete(secretKey(ref));
  }

  #values(space: SpaceContext): Map<string, Uint8Array> {
    const key = scopeKey(space);
    const existing = this.#spaces.get(key);
    if (existing !== undefined) return existing;
    const created = new Map<string, Uint8Array>();
    this.#spaces.set(key, created);
    return created;
  }
}

function secretKey(ref: SecretRef): string {
  return JSON.stringify([
    ref.connectorInstanceId,
    ref.provider,
    ref.credentialVersion,
    ref.name,
  ]);
}
