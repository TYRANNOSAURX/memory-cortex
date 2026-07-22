import {
  createSpaceContext,
  type SecretRef,
  type SpaceContext,
} from "@memory-cortex/contracts";
import {
  runConformanceSuite,
  secretStoreConformance,
} from "@memory-cortex/conformance";
import { describe, expect, it } from "vitest";

import {
  CLOUDFLARE_BASE_SCHEMA_SQL,
  CLOUDFLARE_SECRET_SCHEMA_SQL,
  CloudflareEnvelopeSecretStore,
  CloudflareSecretStoreError,
  D1EncryptedSecretRepository,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1ResultLike,
  type D1Value,
  type SecretCryptoProvider,
  type SecretKekProvider,
} from "../src/index.js";

interface StoredSecretRow {
  readonly identity: readonly [string, string, string, number, string];
  kekVersion: string;
  wrapIv: Uint8Array;
  wrappedDek: Uint8Array;
  dataIv: Uint8Array;
  ciphertext: Uint8Array;
}

class SecretD1Statement implements D1PreparedStatementLike {
  values: readonly D1Value[] = [];

  constructor(
    readonly sql: string,
    readonly database: SecretMemoryD1,
  ) {}

  bind(...values: readonly D1Value[]): D1PreparedStatementLike {
    this.values = values.map(copyD1Value);
    this.database.boundValues.push(this.values);
    return this;
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    this.database.maybeFail();
    if (!this.sql.includes("FROM mc_encrypted_secrets")) return null;
    const row = this.database.rows.get(identityKey(this.values));
    if (row === undefined) return null;
    return {
      kek_version: row.kekVersion,
      wrap_iv: bufferCopy(row.wrapIv),
      wrapped_dek: bufferCopy(row.wrappedDek),
      data_iv: bufferCopy(row.dataIv),
      ciphertext: bufferCopy(row.ciphertext),
    } as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    this.database.maybeFail();
    return { success: true, results: [] };
  }

  async run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    this.database.maybeFail();
    if (this.sql.includes("INSERT INTO mc_encrypted_secrets")) {
      const identity = identityFrom(this.values.slice(0, 5));
      this.database.rows.set(identityKey(identity), {
        identity,
        kekVersion: stringValue(this.values[5]),
        wrapIv: bytesValue(this.values[6]),
        wrappedDek: bytesValue(this.values[7]),
        dataIv: bytesValue(this.values[8]),
        ciphertext: bytesValue(this.values[9]),
      });
    } else if (this.sql.includes("DELETE FROM mc_encrypted_secrets")) {
      this.database.rows.delete(identityKey(this.values));
    }
    return { success: true } as D1ResultLike<T>;
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    return [];
  }
}

class SecretMemoryD1 implements D1DatabaseLike {
  readonly rows = new Map<string, StoredSecretRow>();
  readonly boundValues: (readonly D1Value[])[] = [];
  failureMessage: string | null = null;

  prepare(sql: string): D1PreparedStatementLike {
    return new SecretD1Statement(sql, this);
  }

  async batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatementLike[],
  ): Promise<readonly D1ResultLike<T>[]> {
    return Promise.all(statements.map((statement) => statement.run<T>()));
  }

  async exec(): Promise<{ readonly count: number; readonly duration: number }> {
    this.maybeFail();
    return { count: 1, duration: 0 };
  }

  maybeFail(): void {
    if (this.failureMessage !== null) throw new Error(this.failureMessage);
  }

  row(space: SpaceContext, ref: SecretRef): StoredSecretRow {
    const row = this.rows.get(
      identityKey([
        space.spaceId,
        ref.connectorInstanceId,
        ref.provider,
        ref.credentialVersion,
        ref.name,
      ]),
    );
    if (row === undefined) throw new Error("Synthetic row was not found");
    return row;
  }

  copyEnvelope(
    fromSpace: SpaceContext,
    fromRef: SecretRef,
    toSpace: SpaceContext,
    toRef: SecretRef,
  ): void {
    const source = this.row(fromSpace, fromRef);
    const identity = [
      toSpace.spaceId,
      toRef.connectorInstanceId,
      toRef.provider,
      toRef.credentialVersion,
      toRef.name,
    ] as const;
    this.rows.set(identityKey(identity), {
      identity,
      kekVersion: source.kekVersion,
      wrapIv: source.wrapIv.slice(),
      wrappedDek: source.wrappedDek.slice(),
      dataIv: source.dataIv.slice(),
      ciphertext: source.ciphertext.slice(),
    });
  }
}

class RuntimeKekProvider implements SecretKekProvider {
  readonly #keys = new Map<string, Promise<CryptoKey>>();
  #activeVersion: string;

  constructor(initialVersion = "kek-v1") {
    this.#activeVersion = initialVersion;
    this.add(initialVersion);
  }

  add(version: string): void {
    this.#keys.set(
      version,
      crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]),
    );
  }

  activate(version: string): void {
    if (!this.#keys.has(version)) this.add(version);
    this.#activeVersion = version;
  }

  forget(version: string): void {
    this.#keys.delete(version);
  }

  async active(): Promise<{
    readonly version: string;
    readonly key: CryptoKey;
  }> {
    const key = await this.resolve(this.#activeVersion);
    if (key === null) throw new Error("Synthetic active key is unavailable");
    return { version: this.#activeVersion, key };
  }

  async resolve(version: string): Promise<CryptoKey | null> {
    return (await this.#keys.get(version)) ?? null;
  }
}

function deterministicCrypto(): SecretCryptoProvider {
  let next = 1;
  return {
    subtle: crypto.subtle,
    randomBytes(length: number): Uint8Array {
      const output = new Uint8Array(length);
      for (let index = 0; index < length; index += 1) {
        output[index] = next;
        next = (next + 17) & 0xff;
      }
      return output;
    },
  };
}

function fixture(cryptoProvider?: SecretCryptoProvider) {
  const database = new SecretMemoryD1();
  const repository = new D1EncryptedSecretRepository(database);
  const keks = new RuntimeKekProvider();
  const store = new CloudflareEnvelopeSecretStore(
    repository,
    keks,
    cryptoProvider,
  );
  return { database, repository, keks, store };
}

function testSpace(spaceId: string): SpaceContext {
  return createSpaceContext({
    spaceId,
    principalId: `principal-${spaceId}`,
    authority: "connector",
    capabilities: ["source:read", "source:manage"],
  });
}

const ref: SecretRef = {
  connectorInstanceId: "connector-instance",
  provider: "synthetic-provider",
  credentialVersion: 7,
  name: "access-token",
};

describe("CloudflareEnvelopeSecretStore conformance", () => {
  for (const contractCase of secretStoreConformance(() => fixture().store)) {
    it(contractCase.name, contractCase.run);
  }

  it("also runs the reusable package suite as one integration gate", async () => {
    await runConformanceSuite(secretStoreConformance(() => fixture().store));
  });
});

describe("Cloudflare envelope-encrypted secret persistence", () => {
  it("declares an exact composite space/ref key and persists ciphertext only", async () => {
    expect(CLOUDFLARE_SECRET_SCHEMA_SQL).toMatch(
      /PRIMARY KEY \(\s*space_id,\s*connector_instance_id,\s*provider,\s*credential_version,\s*name\s*\)/,
    );
    expect(CLOUDFLARE_BASE_SCHEMA_SQL).toContain(
      "CREATE TABLE IF NOT EXISTS mc_encrypted_secrets",
    );
    expect(CLOUDFLARE_SECRET_SCHEMA_SQL).not.toContain("plaintext");

    const { database, store } = fixture(deterministicCrypto());
    const scoped = testSpace("space-a");
    const canary = `runtime-secret-canary-${crypto.randomUUID()}`;
    const input = new TextEncoder().encode(canary);
    await store.put(scoped, ref, input);
    input.fill(0);

    const first = database.row(scoped, ref);
    const firstEnvelope = {
      wrapIv: first.wrapIv.slice(),
      wrappedDek: first.wrappedDek.slice(),
      dataIv: first.dataIv.slice(),
      ciphertext: first.ciphertext.slice(),
    };
    for (const encrypted of Object.values(firstEnvelope)) {
      expect(new TextDecoder().decode(encrypted)).not.toContain(canary);
    }
    const persistedStrings = database.boundValues
      .flat()
      .filter((value): value is string => typeof value === "string");
    expect(persistedStrings).not.toContain(canary);
    for (const persisted of database.boundValues.flat()) {
      if (persisted instanceof ArrayBuffer) {
        expect(new TextDecoder().decode(persisted)).not.toContain(canary);
      }
    }
    await expect(store.get(scoped, ref)).resolves.toEqual(
      new TextEncoder().encode(canary),
    );

    await store.put(scoped, ref, new TextEncoder().encode(canary));
    const second = database.row(scoped, ref);
    expect(second.dataIv).not.toEqual(firstEnvelope.dataIv);
    expect(second.wrapIv).not.toEqual(firstEnvelope.wrapIv);
    expect(second.wrappedDek).not.toEqual(firstEnvelope.wrappedDek);
    expect(second.ciphertext).not.toEqual(firstEnvelope.ciphertext);
  });

  it("fails closed with one generic error for ciphertext or wrapped-DEK tampering", async () => {
    const scoped = testSpace("space-a");
    const ciphertextFixture = fixture();
    await ciphertextFixture.store.put(
      scoped,
      ref,
      new TextEncoder().encode("synthetic value"),
    );
    const ciphertext = ciphertextFixture.database.row(scoped, ref).ciphertext;
    ciphertext[0] = (ciphertext[0] ?? 0) ^ 0xff;
    const ciphertextError = await captureError(() =>
      ciphertextFixture.store.get(scoped, ref),
    );
    expect(ciphertextError).toBeInstanceOf(CloudflareSecretStoreError);
    expect(ciphertextError.message).toBe("Secret operation failed");
    expect(ciphertextError.cause).toBeUndefined();

    const wrapFixture = fixture();
    await wrapFixture.store.put(
      scoped,
      ref,
      new TextEncoder().encode("synthetic value"),
    );
    const wrappedDek = wrapFixture.database.row(scoped, ref).wrappedDek;
    wrappedDek[0] = (wrappedDek[0] ?? 0) ^ 0xff;
    const wrapError = await captureError(() =>
      wrapFixture.store.get(scoped, ref),
    );
    expect(wrapError.message).toBe(ciphertextError.message);
    expect(wrapError.cause).toBeUndefined();
  });

  it("authenticates ambient space and every SecretRef field", async () => {
    const { database, store } = fixture();
    const left = testSpace("space-left");
    const right = testSpace("space-right");
    await store.put(left, ref, new TextEncoder().encode("synthetic value"));
    await expect(store.get(right, ref)).rejects.toThrow(
      "Secret operation failed",
    );

    database.copyEnvelope(left, ref, right, ref);
    await expect(store.get(right, ref)).rejects.toThrow(
      "Secret operation failed",
    );

    const substitutions: readonly SecretRef[] = [
      { ...ref, connectorInstanceId: "other-connector" },
      { ...ref, provider: "other-provider" },
      { ...ref, credentialVersion: ref.credentialVersion + 1 },
      { ...ref, name: "refresh-token" },
    ];
    for (const substituted of substitutions) {
      database.copyEnvelope(left, ref, left, substituted);
      await expect(store.get(left, substituted)).rejects.toThrow(
        "Secret operation failed",
      );
    }
  });

  it("reads historical KEK versions during rotation and writes the active version", async () => {
    const { database, keks, store } = fixture();
    const scoped = testSpace("space-a");
    await store.put(scoped, ref, new TextEncoder().encode("version-one"));
    expect(database.row(scoped, ref).kekVersion).toBe("kek-v1");

    keks.activate("kek-v2");
    await expect(store.get(scoped, ref)).resolves.toEqual(
      new TextEncoder().encode("version-one"),
    );
    const rotatedRef = { ...ref, credentialVersion: 8 };
    await store.put(
      scoped,
      rotatedRef,
      new TextEncoder().encode("version-two"),
    );
    expect(database.row(scoped, rotatedRef).kekVersion).toBe("kek-v2");
    await expect(store.get(scoped, rotatedRef)).resolves.toEqual(
      new TextEncoder().encode("version-two"),
    );

    keks.forget("kek-v1");
    await expect(store.get(scoped, ref)).rejects.toThrow(
      "Secret operation failed",
    );
    await expect(store.get(scoped, rotatedRef)).resolves.toEqual(
      new TextEncoder().encode("version-two"),
    );
  });

  it("does not surface secret canaries from provider failures", async () => {
    const { database, store } = fixture();
    const canary = `provider-secret-canary-${crypto.randomUUID()}`;
    database.failureMessage = `synthetic D1 failure contained ${canary}`;
    const error = await captureError(() =>
      store.put(testSpace("space-a"), ref, new TextEncoder().encode(canary)),
    );
    expect(error.message).toBe("Secret operation failed");
    expect(error.message).not.toContain(canary);
    expect(error.cause).toBeUndefined();
  });

  it("rejects a forged ambient-space lookalike before touching D1", async () => {
    const { database, store } = fixture();
    const forged = Object.freeze({
      spaceId: "space-forged",
      principalId: "principal-forged",
      authority: "connector",
      capabilities: new Set(["source:manage"]),
    }) as unknown as SpaceContext;
    await expect(store.get(forged, ref)).rejects.toThrow(
      "Secret operation failed",
    );
    expect(database.boundValues).toHaveLength(0);
  });
});

async function captureError(operation: () => Promise<unknown>): Promise<Error> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("Expected operation to fail");
}

function identityFrom(
  values: readonly D1Value[],
): readonly [string, string, string, number, string] {
  if (values.length !== 5) throw new TypeError("Synthetic identity expected");
  const credentialVersion = values[3];
  if (typeof credentialVersion !== "number")
    throw new TypeError("Synthetic numeric version expected");
  return [
    stringValue(values[0]),
    stringValue(values[1]),
    stringValue(values[2]),
    credentialVersion,
    stringValue(values[4]),
  ];
}

function identityKey(values: readonly D1Value[]): string {
  const identity = identityFrom(values);
  return identity
    .map((value) => `${String(value).length}:${String(value)}`)
    .join("|");
}

function stringValue(value: D1Value | undefined): string {
  if (typeof value !== "string")
    throw new TypeError("Synthetic string expected");
  return value;
}

function bytesValue(value: D1Value | undefined): Uint8Array {
  if (!(value instanceof ArrayBuffer))
    throw new TypeError("Synthetic ArrayBuffer expected");
  return new Uint8Array(value.slice(0));
}

function bufferCopy(value: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy.buffer;
}

function copyD1Value(value: D1Value): D1Value {
  return value instanceof ArrayBuffer ? value.slice(0) : value;
}
