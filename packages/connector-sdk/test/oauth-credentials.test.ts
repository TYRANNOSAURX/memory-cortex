import { describe, expect, it } from "vitest";

import {
  type ConnectorClock as Clock,
  type ConnectorScopedSecretStore as ScopedSecretStore,
  type SecretRef,
} from "../src/contract.js";

import {
  OAuthCredentialManager,
  type OAuthCredentialMetadata,
  type OAuthCredentialMetadataStore,
  type OAuthRefreshClient,
  type OAuthTokenBundle,
} from "../src/oauth2.js";

class FixedClock implements Clock {
  constructor(readonly milliseconds: number) {}

  now(): Date {
    return new Date(this.milliseconds);
  }

  async sleep(): Promise<void> {}
}

class MemorySecrets implements ScopedSecretStore {
  readonly values = new Map<string, Uint8Array>();
  readonly refs = new Map<string, SecretRef>();
  readonly deleted: string[] = [];
  readonly issued: Uint8Array[] = [];
  beforeGet: ((ref: SecretRef) => void | Promise<void>) | undefined;

  async put(ref: SecretRef, value: Uint8Array): Promise<void> {
    this.values.set(key(ref), Uint8Array.from(value));
    this.refs.set(key(ref), structuredClone(ref));
  }

  async get(ref: SecretRef): Promise<Uint8Array> {
    await this.beforeGet?.(ref);
    const value = this.values.get(key(ref));
    if (value === undefined) throw new Error("missing secret provider detail");
    const issued = Uint8Array.from(value);
    this.issued.push(issued);
    return issued;
  }

  async delete(ref: SecretRef): Promise<void> {
    this.deleted.push(key(ref));
    this.values.delete(key(ref));
    this.refs.delete(key(ref));
  }

  async ownedRefs(): Promise<readonly SecretRef[]> {
    return [...this.refs.values()].map((ref) => structuredClone(ref));
  }
}

class MemoryMetadata implements OAuthCredentialMetadataStore {
  value: OAuthCredentialMetadata | null = null;

  async load(): Promise<OAuthCredentialMetadata | null> {
    return this.value === null ? null : structuredClone(this.value);
  }

  async compareAndSwap(
    _connectorInstanceId: string,
    expectedRevision: number | null,
    next: OAuthCredentialMetadata,
  ): Promise<boolean> {
    if ((this.value?.revision ?? null) !== expectedRevision) return false;
    this.value = structuredClone(next);
    return true;
  }
}

class SequenceVersions {
  constructor(private value: number) {}

  generate(): number {
    this.value += 1;
    return this.value;
  }
}

class RefreshClient implements OAuthRefreshClient {
  calls = 0;
  readonly returned: OAuthTokenBundle[] = [];

  async refresh(_refreshToken: Uint8Array): Promise<OAuthTokenBundle> {
    this.calls += 1;
    const bundle = tokenBundle(
      `access-new-${this.calls}`,
      `refresh-new-${this.calls}`,
      3_600_000,
    );
    this.returned.push(bundle);
    return bundle;
  }
}

const NOW = Date.parse("2026-01-15T12:00:00.000Z");

function token(value: string): Uint8Array {
  return new TextEncoder().encode(value.padEnd(16, "x"));
}

function tokenBundle(
  access: string,
  refresh: string,
  expiresInMs: number,
): OAuthTokenBundle {
  return {
    accessToken: token(access),
    refreshToken: token(refresh),
    expiresAt: new Date(NOW + expiresInMs).toISOString(),
  };
}

function manager(
  secrets: MemorySecrets,
  metadata: MemoryMetadata,
  refreshClient: RefreshClient,
  startVersion: number,
): OAuthCredentialManager {
  return new OAuthCredentialManager({
    connectorInstanceId: "connector-oauth",
    provider: "synthetic-oauth",
    secrets,
    metadata,
    refreshClient,
    versions: new SequenceVersions(startVersion),
    clock: new FixedClock(NOW),
    refreshSkewMs: 60_000,
  });
}

describe("OAuth credential manager", () => {
  it("installs versioned tokens and exposes references only", async () => {
    const secrets = new MemorySecrets();
    const metadata = new MemoryMetadata();
    const refreshClient = new RefreshClient();
    const subject = manager(secrets, metadata, refreshClient, 100);
    const bundle = tokenBundle("access-initial", "refresh-initial", 3_600_000);

    const installed = await subject.install(bundle);
    expect(installed.credentialVersion).toBe(101);
    expect(bundle.accessToken.every((value) => value === 0)).toBe(true);
    expect(bundle.refreshToken.every((value) => value === 0)).toBe(true);
    const state = await subject.authState();
    expect(state).toMatchObject({ status: "ready" });
    expect(JSON.stringify(state)).not.toContain("access-initial");
    expect(Object.isFrozen(state)).toBe(true);
    const access = await subject.accessToken();
    expect(access).toBe(secrets.issued.at(-1));
    expect(access.some((value) => value !== 0)).toBe(true);
    access.fill(0);
    expect(secrets.issued.at(-1)?.every((value) => value === 0)).toBe(true);
  });

  it("single-flights concurrent refresh and deletes superseded versions", async () => {
    const secrets = new MemorySecrets();
    const metadata = new MemoryMetadata();
    const refreshClient = new RefreshClient();
    const subject = manager(secrets, metadata, refreshClient, 200);
    await subject.install(tokenBundle("access-old", "refresh-old", 1));

    const results = await Promise.all(
      Array.from({ length: 20 }, () => subject.ensureFresh()),
    );
    expect(refreshClient.calls).toBe(1);
    expect(
      new Set(results.map(({ credentialVersion }) => credentialVersion)).size,
    ).toBe(1);
    expect(secrets.deleted).toHaveLength(2);
    expect(
      refreshClient.returned[0]?.accessToken.every((value) => value === 0),
    ).toBe(true);
    expect(
      secrets.issued.every((value) => value.every((byte) => byte === 0)),
    ).toBe(true);
  });

  it("resolves a cross-instance CAS race to the winning unique version", async () => {
    const secrets = new MemorySecrets();
    const metadata = new MemoryMetadata();
    const firstClient = new RefreshClient();
    const secondClient = new RefreshClient();
    const installer = manager(secrets, metadata, firstClient, 300);
    await installer.install(tokenBundle("access-old", "refresh-old", 1));
    const first = manager(secrets, metadata, firstClient, 400);
    const second = manager(secrets, metadata, secondClient, 500);

    const [left, right] = await Promise.all([
      first.ensureFresh(),
      second.ensureFresh(),
    ]);
    expect(left.credentialVersion).toBe(right.credentialVersion);
    expect(metadata.value?.credentialVersion).toBe(left.credentialVersion);
    expect(firstClient.calls + secondClient.calls).toBe(2);
    expect(secrets.values.has(key(left.accessRef))).toBe(true);
    expect(secrets.values.has(key(left.refreshRef))).toBe(true);
  });

  it("never reports an unrelated CAS winner as a successful interactive install", async () => {
    const secrets = new MemorySecrets();
    const metadata = new MemoryMetadata();
    const initial = manager(secrets, metadata, new RefreshClient(), 300);
    await initial.install(tokenBundle("access-old", "refresh-old", 3_600_000));
    const prior = structuredClone(metadata.value!);
    const winner: OAuthCredentialMetadata = {
      ...prior,
      revision: prior.revision + 1,
      credentialVersion: 999,
      accessRef: { ...prior.accessRef, credentialVersion: 999 },
      refreshRef: { ...prior.refreshRef, credentialVersion: 999 },
    };
    await secrets.put(winner.accessRef, token("winner-access"));
    await secrets.put(winner.refreshRef, token("winner-refresh"));
    const racingMetadata: OAuthCredentialMetadataStore = {
      load: () => metadata.load(),
      async compareAndSwap(): Promise<boolean> {
        metadata.value = structuredClone(winner);
        return false;
      },
    };
    const subject = new OAuthCredentialManager({
      connectorInstanceId: "connector-oauth",
      provider: "synthetic-oauth",
      secrets,
      metadata: racingMetadata,
      refreshClient: new RefreshClient(),
      versions: new SequenceVersions(1_200),
      clock: new FixedClock(NOW),
    });
    const candidate = tokenBundle(
      "new-user-access",
      "new-user-refresh",
      3_600_000,
    );

    await expect(subject.install(candidate)).rejects.toMatchObject({
      code: "credential-state-conflict",
      retryable: true,
    });
    expect(metadata.value).toEqual(winner);
    expect(secrets.values.has(key(winner.accessRef))).toBe(true);
    expect(secrets.values.has(key(winner.refreshRef))).toBe(true);
  });

  it("reloads a newer credential when concurrent rotation deletes the prior access ref", async () => {
    const secrets = new MemorySecrets();
    const metadata = new MemoryMetadata();
    const subject = manager(secrets, metadata, new RefreshClient(), 1_300);
    await subject.install(tokenBundle("access-old", "refresh-old", 3_600_000));
    const prior = structuredClone(metadata.value!);
    const winner: OAuthCredentialMetadata = {
      ...prior,
      revision: prior.revision + 1,
      credentialVersion: prior.credentialVersion + 1,
      accessRef: {
        ...prior.accessRef,
        credentialVersion: prior.credentialVersion + 1,
      },
      refreshRef: {
        ...prior.refreshRef,
        credentialVersion: prior.credentialVersion + 1,
      },
    };
    secrets.beforeGet = async (ref) => {
      if (!sameRef(ref, prior.accessRef)) return;
      secrets.beforeGet = undefined;
      metadata.value = structuredClone(winner);
      await secrets.put(winner.accessRef, token("winner-access"));
      await secrets.put(winner.refreshRef, token("winner-refresh"));
      await secrets.delete(prior.accessRef);
      await secrets.delete(prior.refreshRef);
    };

    const access = await subject.accessToken();
    expect(new TextDecoder().decode(access)).toContain("winner-access");
    access.fill(0);
  });

  it("reloads a newer fresh credential when concurrent rotation removes the refresh ref", async () => {
    const secrets = new MemorySecrets();
    const metadata = new MemoryMetadata();
    const refreshClient = new RefreshClient();
    const subject = manager(secrets, metadata, refreshClient, 1_400);
    await subject.install(tokenBundle("access-old", "refresh-old", 1));
    const prior = structuredClone(metadata.value!);
    const winner: OAuthCredentialMetadata = {
      ...prior,
      revision: prior.revision + 1,
      credentialVersion: prior.credentialVersion + 1,
      accessRef: {
        ...prior.accessRef,
        credentialVersion: prior.credentialVersion + 1,
      },
      refreshRef: {
        ...prior.refreshRef,
        credentialVersion: prior.credentialVersion + 1,
      },
      expiresAt: new Date(NOW + 3_600_000).toISOString(),
    };
    secrets.beforeGet = async (ref) => {
      if (!sameRef(ref, prior.refreshRef)) return;
      secrets.beforeGet = undefined;
      metadata.value = structuredClone(winner);
      await secrets.put(winner.accessRef, token("winner-access"));
      await secrets.put(winner.refreshRef, token("winner-refresh"));
      await secrets.delete(prior.accessRef);
      await secrets.delete(prior.refreshRef);
    };

    await expect(subject.ensureFresh()).resolves.toEqual(winner);
    expect(refreshClient.calls).toBe(0);
  });

  it("returns fixed errors without refresh or store canaries", async () => {
    const canary = ["provider", "oauth", "private"].join("-");
    const secrets = new MemorySecrets();
    const metadata = new MemoryMetadata();
    const subject = new OAuthCredentialManager({
      connectorInstanceId: "connector-oauth",
      provider: "synthetic-oauth",
      secrets,
      metadata,
      refreshClient: {
        async refresh(): Promise<OAuthTokenBundle> {
          throw new Error(canary);
        },
      },
      versions: new SequenceVersions(600),
      clock: new FixedClock(NOW),
      refreshSkewMs: 60_000,
    });
    await subject.install(tokenBundle("access-old", "refresh-old", 1));

    let failure: unknown;
    try {
      await subject.ensureFresh();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "refresh-failed", retryable: true });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });

  it("returns reauthorization state when no credential pointer exists", async () => {
    const subject = manager(
      new MemorySecrets(),
      new MemoryMetadata(),
      new RefreshClient(),
      700,
    );
    await expect(subject.authState()).resolves.toEqual({
      status: "reauth-required",
      secretRefs: [],
      metadata: {},
    });
  });

  it("sanitizes malformed provider token values without a cleanup type error", async () => {
    const subject = manager(
      new MemorySecrets(),
      new MemoryMetadata(),
      new RefreshClient(),
      800,
    );
    const malformed = {
      accessToken: "provider-private-token",
      refreshToken: token("refresh-valid"),
      expiresAt: new Date(NOW + 3_600_000).toISOString(),
    } as unknown as OAuthTokenBundle;

    let failure: unknown;
    try {
      await subject.install(malformed);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "token-invalid" });
    expect(JSON.stringify(failure)).not.toContain("provider-private-token");
  });

  it("zeros transferred tokens when metadata loading fails before commit", async () => {
    const bundle = tokenBundle("access-owned", "refresh-owned", 3_600_000);
    const subject = new OAuthCredentialManager({
      connectorInstanceId: "connector-oauth",
      provider: "synthetic-oauth",
      secrets: new MemorySecrets(),
      metadata: {
        async load(): Promise<OAuthCredentialMetadata | null> {
          throw new Error("private metadata failure");
        },
        async compareAndSwap(): Promise<boolean> {
          return false;
        },
      },
      refreshClient: new RefreshClient(),
      versions: new SequenceVersions(900),
      clock: new FixedClock(NOW),
    });

    await expect(subject.install(bundle)).rejects.toMatchObject({
      code: "credential-store-failed",
    });
    expect(bundle.accessToken.every((value) => value === 0)).toBe(true);
    expect(bundle.refreshToken.every((value) => value === 0)).toBe(true);
  });

  it("sanitizes throwing token-bundle getters and zeros recovered bytes", async () => {
    const canary = "private-refresh-getter";
    const access = token("access-partial");
    const malformed = Object.defineProperties(
      {},
      {
        accessToken: { get: () => access },
        refreshToken: {
          get(): never {
            throw new Error(canary);
          },
        },
        expiresAt: {
          value: new Date(NOW + 3_600_000).toISOString(),
        },
      },
    ) as OAuthTokenBundle;
    const subject = manager(
      new MemorySecrets(),
      new MemoryMetadata(),
      new RefreshClient(),
      1_000,
    );

    let failure: unknown;
    try {
      await subject.install(malformed);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "token-invalid" });
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(access.every((value) => value === 0)).toBe(true);
  });

  it("zeros token arrays even when an instance overrides fill", async () => {
    const access = token("hostile-fill-access");
    const refresh = token("hostile-fill-refresh");
    const canary = "private-fill-canary";
    for (const value of [access, refresh]) {
      Object.defineProperty(value, "fill", {
        value(): never {
          throw new Error(canary);
        },
      });
    }
    const subject = manager(
      new MemorySecrets(),
      new MemoryMetadata(),
      new RefreshClient(),
      1_050,
    );

    await expect(
      subject.install({
        accessToken: access,
        refreshToken: refresh,
        expiresAt: new Date(NOW + 3_600_000).toISOString(),
      }),
    ).resolves.toMatchObject({ status: "ready" });
    expect([...access].every((value) => value === 0)).toBe(true);
    expect([...refresh].every((value) => value === 0)).toBe(true);
  });

  it("rejects malformed, extended, and hostile persisted metadata with a fixed error", async () => {
    const secrets = new MemorySecrets();
    const metadata = new MemoryMetadata();
    const subject = manager(secrets, metadata, new RefreshClient(), 1_100);
    await subject.install(
      tokenBundle("access-valid", "refresh-valid", 3_600_000),
    );
    const valid = structuredClone(metadata.value!);
    const canary = "private-metadata-getter-canary";
    const candidates: unknown[] = [
      { ...valid, accessRef: { malformed: canary } },
      { ...valid, unexpected: canary },
      Object.defineProperty({ ...valid }, "expiresAt", {
        enumerable: true,
        get(): never {
          throw new Error(canary);
        },
      }),
    ];

    for (const candidate of candidates) {
      metadata.value = candidate as OAuthCredentialMetadata;
      let failure: unknown;
      try {
        await subject.authState();
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ code: "credential-store-failed" });
      expect(typeof (failure as { retryable?: unknown }).retryable).toBe(
        "boolean",
      );
      expect(JSON.stringify(failure)).not.toContain(canary);
    }
  });
});

function key(ref: SecretRef): string {
  return JSON.stringify([
    ref.connectorInstanceId,
    ref.provider,
    ref.credentialVersion,
    ref.name,
  ]);
}

function sameRef(left: SecretRef, right: SecretRef): boolean {
  return key(left) === key(right);
}
