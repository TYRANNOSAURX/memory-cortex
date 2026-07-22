import { randomBytes } from "node:crypto";

import type { ProvisioningCredentialRef } from "@memory-cortex/installer";

import { cliError } from "./errors.js";

/** Process-only provisioning credentials. This object is deliberately non-serializable. */
export class InProcessCredentialVault {
  readonly #values = new Map<
    string,
    { readonly provider: string; readonly value: Uint8Array }
  >();

  store(provider: string, value: Uint8Array): ProvisioningCredentialRef {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider) || value.byteLength < 8) {
      throw cliError("credential-unavailable", false);
    }
    const handle = `cred-v1:${randomBytes(32).toString("hex")}`;
    this.#values.set(handle, {
      provider,
      value: Uint8Array.from(value),
    });
    return Object.freeze({ provider, handle });
  }

  /**
   * Provides a disposable copy of a credential and zeroes that same copy after
   * the callback settles. Callers must not make another copy of the bytes.
   */
  async withCredential<T>(
    ref: ProvisioningCredentialRef,
    callback: (value: Uint8Array) => T | Promise<T>,
  ): Promise<T> {
    const value = Uint8Array.from(this.#value(ref));
    try {
      return await callback(value);
    } finally {
      value.fill(0);
    }
  }

  #value(ref: ProvisioningCredentialRef): Uint8Array {
    const stored = this.#values.get(ref.handle);
    if (stored === undefined || stored.provider !== ref.provider) {
      throw cliError("credential-unavailable", false);
    }
    return stored.value;
  }

  release(ref: ProvisioningCredentialRef): void {
    const stored = this.#values.get(ref.handle);
    if (stored === undefined || stored.provider !== ref.provider) return;
    stored.value.fill(0);
    this.#values.delete(ref.handle);
  }

  /** Compatible with installer credential-owner disposal contracts. */
  async releaseCredential(ref: ProvisioningCredentialRef): Promise<void> {
    this.release(ref);
  }

  /** Cancels an unconsumed provisioning flow and destroys its credential. */
  cancel(ref: ProvisioningCredentialRef): void {
    this.release(ref);
  }

  clear(): void {
    for (const { value } of this.#values.values()) value.fill(0);
    this.#values.clear();
  }
}
