import { describe, expect, it } from "vitest";

import type {
  ConnectorClock as Clock,
  ConnectorScopedSecretStore as ScopedSecretStore,
  SecretRef,
} from "../src/contract.js";

import {
  OAuthCredentialManager,
  OAuthPkceService,
  type OAuthCredentialMetadata,
  type OAuthCredentialMetadataStore,
  type OAuthPkceCrypto,
  type OAuthPkceServiceOptions,
  type OAuthTokenBundle,
  type PendingOAuthAuthorization,
  type PendingOAuthAuthorizationStore,
} from "../src/oauth2.js";

const NOW = Date.parse("2026-01-15T12:00:00.000Z");

class TestClock implements Clock {
  now(): Date {
    return new Date(NOW);
  }
  async sleep(): Promise<void> {}
}

class CryptoProvider implements OAuthPkceCrypto {
  #counter = 1;

  randomBytes(length: number): Uint8Array {
    const output = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      output[index] = (this.#counter + index * 37) & 0xff;
    }
    this.#counter += 1;
    return output;
  }
  async sha256(value: Uint8Array): Promise<Uint8Array> {
    const output = new Uint8Array(32);
    for (const [index, byte] of value.entries()) {
      const position = index % output.length;
      output[position] = (output[position] ?? 0) ^ ((byte + index) & 0xff);
    }
    return output;
  }
}

class Secrets implements ScopedSecretStore {
  readonly values = new Map<string, Uint8Array>();
  readonly refs = new Map<string, SecretRef>();
  readonly issued: Uint8Array[] = [];
  async put(ref: SecretRef, value: Uint8Array): Promise<void> {
    this.values.set(ref.name, Uint8Array.from(value));
    this.refs.set(ref.name, structuredClone(ref));
  }
  async get(ref: SecretRef): Promise<Uint8Array> {
    const value = this.values.get(ref.name);
    if (value === undefined) throw new Error("missing");
    const issued = Uint8Array.from(value);
    this.issued.push(issued);
    return issued;
  }
  async delete(ref: SecretRef): Promise<void> {
    this.values.delete(ref.name);
    this.refs.delete(ref.name);
  }
  async ownedRefs(): Promise<readonly SecretRef[]> {
    return [...this.refs.values()].map((ref) => structuredClone(ref));
  }
}

class Pending implements PendingOAuthAuthorizationStore {
  value: PendingOAuthAuthorization | null = null;
  transformConsumed:
    | ((value: PendingOAuthAuthorization) => PendingOAuthAuthorization)
    | undefined;
  async create(value: PendingOAuthAuthorization): Promise<boolean> {
    if (this.value !== null) return false;
    this.value = structuredClone(value);
    return true;
  }
  async consume(
    pendingId: string,
    stateHash: string,
  ): Promise<PendingOAuthAuthorization | null> {
    if (
      this.value?.pendingId !== pendingId ||
      this.value.stateHash !== stateHash
    ) {
      return null;
    }
    const value = this.value;
    this.value = null;
    const consumed = structuredClone(value);
    return this.transformConsumed?.(consumed) ?? consumed;
  }
}

class Metadata implements OAuthCredentialMetadataStore {
  value: OAuthCredentialMetadata | null = null;
  beforeCompareAndSwap: (() => Promise<void>) | undefined;
  async load(): Promise<OAuthCredentialMetadata | null> {
    return this.value;
  }
  async compareAndSwap(
    _id: string,
    revision: number | null,
    next: OAuthCredentialMetadata,
  ): Promise<boolean> {
    await this.beforeCompareAndSwap?.();
    if ((this.value?.revision ?? null) !== revision) return false;
    this.value = next;
    return true;
  }
}

class Versions {
  value = 900;
  generate(): number {
    this.value += 1;
    return this.value;
  }
}

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value.padEnd(16, "x"));
}

function fixture() {
  const secrets = new Secrets();
  const pending = new Pending();
  const metadata = new Metadata();
  const versions = new Versions();
  const credentials = new OAuthCredentialManager({
    connectorInstanceId: "connector-pkce",
    provider: "synthetic-oauth",
    secrets,
    metadata,
    refreshClient: {
      async refresh(): Promise<OAuthTokenBundle> {
        throw new Error("not used");
      },
    },
    versions,
    clock: new TestClock(),
  });
  let exchangedVerifier = "";
  let exchangedVerifierBytes: Uint8Array | null = null;
  const options: OAuthPkceServiceOptions = {
    connectorInstanceId: "connector-pkce",
    provider: "synthetic-oauth",
    clientId: "public-client",
    authorizationEndpoint: "https://identity.example.invalid/authorize",
    redirectUri: "http://127.0.0.1:43119/callback",
    scopes: ["mail.read"],
    pending,
    secrets,
    credentials,
    codeClient: {
      async exchange(input): Promise<OAuthTokenBundle> {
        exchangedVerifier = new TextDecoder().decode(input.verifier);
        exchangedVerifierBytes = input.verifier;
        return {
          accessToken: bytes("access-token"),
          refreshToken: bytes("refresh-token"),
          expiresAt: new Date(NOW + 3_600_000).toISOString(),
        };
      },
    },
    versions,
    ids: { generate: () => "oauth-pending:synthetic-identifier" },
    crypto: new CryptoProvider(),
    clock: new TestClock(),
  };
  const service = new OAuthPkceService(options);
  return {
    service,
    options,
    pending,
    secrets,
    metadata,
    getVerifier: () => exchangedVerifier,
    verifierWasZeroed: () =>
      exchangedVerifierBytes?.every((value) => value === 0) ?? false,
  };
}

describe("OAuth PKCE service", () => {
  it("stores only a verifier reference and completes an S256 authorization once", async () => {
    const test = fixture();
    const started = await test.service.start();
    const url = new URL(started.authorizationUrl);
    const state = url.searchParams.get("state")!;
    const verifierRefName = test.pending.value!.verifierRef.name;
    const storedVerifier = new TextDecoder().decode(
      test.secrets.values.get(verifierRefName),
    );

    expect(url.protocol).toBe("https:");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(test.pending.value?.stateHash).not.toBe(state);
    expect(JSON.stringify(test.pending.value)).not.toContain(state);
    expect(JSON.stringify(test.pending.value)).not.toContain(storedVerifier);

    await expect(
      test.service.complete({
        pendingId: started.pendingId,
        state,
        code: "auth-code",
      }),
    ).resolves.toMatchObject({ status: "ready" });
    expect(test.getVerifier().length).toBeGreaterThanOrEqual(43);
    expect(test.verifierWasZeroed()).toBe(true);
    expect(
      test.secrets.issued.every((value) => value.every((byte) => byte === 0)),
    ).toBe(true);
    expect(test.secrets.values.has(verifierRefName)).toBe(false);
    await expect(
      test.service.complete({
        pendingId: started.pendingId,
        state,
        code: "auth-code",
      }),
    ).rejects.toMatchObject({ code: "authentication-required" });
  });

  it("retains the pending verifier until credential installation settles", async () => {
    const test = fixture();
    const started = await test.service.start();
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    const verifierRefName = test.pending.value!.verifierRef.name;
    let releaseInstall!: () => void;
    const installBlocked = new Promise<void>((resolve) => {
      releaseInstall = resolve;
    });
    let installReached!: () => void;
    const installStarted = new Promise<void>((resolve) => {
      installReached = resolve;
    });
    test.metadata.beforeCompareAndSwap = async () => {
      installReached();
      await installBlocked;
    };

    const completion = test.service.complete({
      pendingId: started.pendingId,
      state,
      code: "auth-code",
    });
    await installStarted;
    expect(test.secrets.values.has(verifierRefName)).toBe(true);
    releaseInstall();
    await expect(completion).resolves.toMatchObject({ status: "ready" });
    expect(test.secrets.values.has(verifierRefName)).toBe(false);
  });

  it("rejects wrong state without consuming the valid pending authorization", async () => {
    const test = fixture();
    const started = await test.service.start();
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;

    await expect(
      test.service.complete({
        pendingId: started.pendingId,
        state: `${state}x`,
        code: "code",
      }),
    ).rejects.toMatchObject({ code: "authentication-required" });
    expect(test.pending.value).not.toBeNull();
  });

  it("requires HTTPS provider endpoints and loopback-or-HTTPS redirects", () => {
    const test = fixture();
    expect(
      () =>
        new OAuthPkceService({
          ...test.options,
          authorizationEndpoint: "http://identity.example.invalid/authorize",
        }),
    ).toThrowError(expect.objectContaining({ code: "configuration-invalid" }));
    expect(
      () =>
        new OAuthPkceService({
          ...test.options,
          redirectUri: "http://remote.example.invalid/callback",
        }),
    ).toThrowError(expect.objectContaining({ code: "configuration-invalid" }));
  });

  it("zeros every acquired random buffer when PKCE random generation fails", async () => {
    const test = fixture();
    const first = new Uint8Array(32).fill(7);
    const wrongLength = new Uint8Array(31).fill(9);
    for (const value of [first, wrongLength]) {
      Object.defineProperty(value, "fill", {
        value(): never {
          throw new Error("private-random-fill-canary");
        },
      });
    }
    let calls = 0;
    const service = new OAuthPkceService({
      ...test.options,
      crypto: {
        randomBytes() {
          calls += 1;
          if (calls === 1) return first;
          return wrongLength;
        },
        sha256: (value) => test.options.crypto.sha256(value),
      },
    });

    await expect(service.start()).rejects.toMatchObject({
      code: "configuration-invalid",
    });
    expect(first.every((value) => value === 0)).toBe(true);
    expect(wrongLength.every((value) => value === 0)).toBe(true);
  });

  it("sanitizes callback hash failures and zeros the borrowed state bytes", async () => {
    const test = fixture();
    const started = await test.service.start();
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    const canary = "private-state-hash-failure";
    let borrowed: Uint8Array | null = null;
    const service = new OAuthPkceService({
      ...test.options,
      crypto: {
        randomBytes: (length) => test.options.crypto.randomBytes(length),
        async sha256(value): Promise<Uint8Array> {
          borrowed = value;
          throw new Error(canary);
        },
      },
    });

    let failure: unknown;
    try {
      await service.complete({
        pendingId: started.pendingId,
        state,
        code: "auth-code",
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "configuration-invalid" });
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(
      (borrowed as Uint8Array | null)?.every((value: number) => value === 0),
    ).toBe(true);
    expect(test.pending.value).not.toBeNull();
  });

  it("revalidates consumed state and cleans a safely scoped verifier after tampering", async () => {
    const test = fixture();
    const started = await test.service.start();
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    const verifierRef = structuredClone(test.pending.value!.verifierRef);
    test.pending.transformConsumed = (value) => ({
      ...value,
      stateHash: "f".repeat(64),
    });

    await expect(
      test.service.complete({
        pendingId: started.pendingId,
        state,
        code: "auth-code",
      }),
    ).rejects.toMatchObject({
      code: "credential-store-failed",
      retryable: false,
    });
    expect(test.secrets.values.has(verifierRef.name)).toBe(false);
  });

  it("rejects extended consumed state without leaking getter detail or orphaning its verifier", async () => {
    const test = fixture();
    const started = await test.service.start();
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    const verifierRef = structuredClone(test.pending.value!.verifierRef);
    const canary = "private-pending-getter-canary";
    test.pending.transformConsumed = (value) =>
      Object.defineProperty({ ...value }, "unexpected", {
        enumerable: true,
        get(): never {
          throw new Error(canary);
        },
      }) as PendingOAuthAuthorization;

    let failure: unknown;
    try {
      await test.service.complete({
        pendingId: started.pendingId,
        state,
        code: "auth-code",
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "credential-store-failed" });
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(test.secrets.values.has(verifierRef.name)).toBe(false);
  });
});
