import {
  SecretRefSchema,
  assertSpaceContext,
  type SecretRef,
  type SecretStore,
  type SecretValue,
  type SpaceContext,
} from "@memory-cortex/contracts";

import type { D1DatabaseLike } from "./cloudflare-types.js";

const AES_GCM_NAME = "AES-GCM";
const AES_256_BITS = 256;
const DEK_BYTES = AES_256_BITS / 8;
const GCM_IV_BYTES = 12;
const GCM_TAG_BITS = 128;
const GCM_TAG_BYTES = GCM_TAG_BITS / 8;
const WRAPPED_DEK_BYTES = DEK_BYTES + GCM_TAG_BYTES;
const AAD_DOMAIN = "memory-cortex/envelope-secret/v1";
const KEK_VERSION_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

export const CLOUDFLARE_SECRET_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mc_encrypted_secrets (
  space_id TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  credential_version INTEGER NOT NULL CHECK (credential_version > 0),
  name TEXT NOT NULL,
  kek_version TEXT NOT NULL CHECK (length(kek_version) BETWEEN 1 AND 128),
  wrap_iv BLOB NOT NULL CHECK (length(wrap_iv) = 12),
  wrapped_dek BLOB NOT NULL CHECK (length(wrapped_dek) = 48),
  data_iv BLOB NOT NULL CHECK (length(data_iv) = 12),
  ciphertext BLOB NOT NULL CHECK (length(ciphertext) >= 16),
  PRIMARY KEY (
    space_id,
    connector_instance_id,
    provider,
    credential_version,
    name
  )
) WITHOUT ROWID;
`;

/** A non-exporting KEK source supplied by the trusted Worker composition root. */
export interface SecretKekProvider {
  active(): Promise<{
    readonly version: string;
    readonly key: CryptoKey;
  }>;
  resolve(version: string): Promise<CryptoKey | null>;
}

/** Injectable Web Crypto surface; tests may replace randomness, never crypto. */
export interface SecretCryptoProvider {
  readonly subtle: SubtleCrypto;
  randomBytes(length: number): Uint8Array;
}

export interface EncryptedSecretRecord {
  readonly kekVersion: string;
  readonly wrapIv: Uint8Array;
  readonly wrappedDek: Uint8Array;
  readonly dataIv: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export interface EncryptedSecretRepository {
  put(
    space: SpaceContext,
    ref: SecretRef,
    record: EncryptedSecretRecord,
  ): Promise<void>;
  get(
    space: SpaceContext,
    ref: SecretRef,
  ): Promise<EncryptedSecretRecord | null>;
  delete(space: SpaceContext, ref: SecretRef): Promise<void>;
}

export class CloudflareSecretStoreError extends Error {
  readonly code = "SECRET_OPERATION_FAILED" as const;

  constructor() {
    super("Secret operation failed");
    this.name = "CloudflareSecretStoreError";
  }
}

interface SecretDbRow {
  readonly kek_version?: unknown;
  readonly wrap_iv?: unknown;
  readonly wrapped_dek?: unknown;
  readonly data_iv?: unknown;
  readonly ciphertext?: unknown;
}

/** Concrete D1 persistence for encrypted envelopes only. */
export class D1EncryptedSecretRepository implements EncryptedSecretRepository {
  readonly #database: D1DatabaseLike;

  constructor(database: D1DatabaseLike) {
    this.#database = database;
  }

  async put(
    space: SpaceContext,
    ref: SecretRef,
    record: EncryptedSecretRecord,
  ): Promise<void> {
    try {
      assertSpaceContext(space);
      const parsedRef = SecretRefSchema.parse(ref);
      const result = await this.#database
        .prepare(
          `
          INSERT INTO mc_encrypted_secrets (
            space_id,
            connector_instance_id,
            provider,
            credential_version,
            name,
            kek_version,
            wrap_iv,
            wrapped_dek,
            data_iv,
            ciphertext
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (
            space_id,
            connector_instance_id,
            provider,
            credential_version,
            name
          ) DO UPDATE SET
            kek_version = excluded.kek_version,
            wrap_iv = excluded.wrap_iv,
            wrapped_dek = excluded.wrapped_dek,
            data_iv = excluded.data_iv,
            ciphertext = excluded.ciphertext
        `,
        )
        .bind(
          space.spaceId,
          parsedRef.connectorInstanceId,
          parsedRef.provider,
          parsedRef.credentialVersion,
          parsedRef.name,
          checkedKekVersion(record.kekVersion),
          copiedBuffer(record.wrapIv, GCM_IV_BYTES),
          copiedBuffer(record.wrappedDek, WRAPPED_DEK_BYTES),
          copiedBuffer(record.dataIv, GCM_IV_BYTES),
          copiedCiphertext(record.ciphertext),
        )
        .run();
      if (!result.success) throw new Error("D1 write was unsuccessful");
    } catch {
      throw new CloudflareSecretStoreError();
    }
  }

  async get(
    space: SpaceContext,
    ref: SecretRef,
  ): Promise<EncryptedSecretRecord | null> {
    try {
      assertSpaceContext(space);
      const parsedRef = SecretRefSchema.parse(ref);
      const row = await this.#database
        .prepare(
          `
          SELECT kek_version, wrap_iv, wrapped_dek, data_iv, ciphertext
          FROM mc_encrypted_secrets
          WHERE space_id = ?
            AND connector_instance_id = ?
            AND provider = ?
            AND credential_version = ?
            AND name = ?
          LIMIT 1
        `,
        )
        .bind(...secretIdentity(space, parsedRef))
        .first<SecretDbRow>();
      if (row === null) return null;
      return Object.freeze({
        kekVersion: checkedKekVersion(row.kek_version),
        wrapIv: copiedBytes(row.wrap_iv, GCM_IV_BYTES),
        wrappedDek: copiedBytes(row.wrapped_dek, WRAPPED_DEK_BYTES),
        dataIv: copiedBytes(row.data_iv, GCM_IV_BYTES),
        ciphertext: copiedCiphertextBytes(row.ciphertext),
      });
    } catch {
      throw new CloudflareSecretStoreError();
    }
  }

  async delete(space: SpaceContext, ref: SecretRef): Promise<void> {
    try {
      assertSpaceContext(space);
      const parsedRef = SecretRefSchema.parse(ref);
      const result = await this.#database
        .prepare(
          `
          DELETE FROM mc_encrypted_secrets
          WHERE space_id = ?
            AND connector_instance_id = ?
            AND provider = ?
            AND credential_version = ?
            AND name = ?
        `,
        )
        .bind(...secretIdentity(space, parsedRef))
        .run();
      if (!result.success) throw new Error("D1 delete was unsuccessful");
    } catch {
      throw new CloudflareSecretStoreError();
    }
  }
}

/** AES-256-GCM envelope encryption backed by a space-scoped D1 repository. */
export class CloudflareEnvelopeSecretStore implements SecretStore {
  readonly #repository: EncryptedSecretRepository;
  readonly #keks: SecretKekProvider;
  readonly #crypto: SecretCryptoProvider;

  constructor(
    repository: EncryptedSecretRepository,
    keks: SecretKekProvider,
    cryptoProvider: SecretCryptoProvider = runtimeCryptoProvider(),
  ) {
    this.#repository = repository;
    this.#keks = keks;
    this.#crypto = cryptoProvider;
  }

  async put(
    space: SpaceContext,
    ref: SecretRef,
    value: SecretValue,
  ): Promise<void> {
    let plaintext: Uint8Array | undefined;
    let rawDek: Uint8Array | undefined;
    try {
      assertSpaceContext(space);
      const parsedRef = SecretRefSchema.parse(ref);
      if (!(value instanceof Uint8Array)) throw new TypeError("bytes required");
      plaintext = value.slice();
      rawDek = randomBytes(this.#crypto, DEK_BYTES);
      const dataIv = randomBytes(this.#crypto, GCM_IV_BYTES);
      const wrapIv = randomBytes(this.#crypto, GCM_IV_BYTES);
      const active = await this.#keks.active();
      const kekVersion = checkedKekVersion(active.version);
      assertAes256GcmKey(active.key, "encrypt");
      const dek = await this.#crypto.subtle.importKey(
        "raw",
        copiedBuffer(rawDek, DEK_BYTES),
        { name: AES_GCM_NAME, length: AES_256_BITS },
        false,
        ["encrypt", "decrypt"],
      );
      const dataAad = boundAad(space, parsedRef, kekVersion, "payload");
      const wrapAad = boundAad(space, parsedRef, kekVersion, "dek-wrap");
      const ciphertext = new Uint8Array(
        await this.#crypto.subtle.encrypt(
          gcmParameters(dataIv, dataAad),
          dek,
          copiedBuffer(plaintext),
        ),
      );
      const wrappedDek = new Uint8Array(
        await this.#crypto.subtle.encrypt(
          gcmParameters(wrapIv, wrapAad),
          active.key,
          copiedBuffer(rawDek, DEK_BYTES),
        ),
      );
      await this.#repository.put(space, parsedRef, {
        kekVersion,
        wrapIv: wrapIv.slice(),
        wrappedDek: wrappedDek.slice(),
        dataIv: dataIv.slice(),
        ciphertext: ciphertext.slice(),
      });
    } catch {
      throw new CloudflareSecretStoreError();
    } finally {
      plaintext?.fill(0);
      rawDek?.fill(0);
    }
  }

  async get(space: SpaceContext, ref: SecretRef): Promise<SecretValue> {
    let rawDek: Uint8Array | undefined;
    let plaintext: Uint8Array | undefined;
    try {
      assertSpaceContext(space);
      const parsedRef = SecretRefSchema.parse(ref);
      const record = await this.#repository.get(space, parsedRef);
      if (record === null) throw new Error("not found");
      const kek = await this.#keks.resolve(record.kekVersion);
      if (kek === null) throw new Error("unavailable key");
      assertAes256GcmKey(kek, "decrypt");
      const wrapAad = boundAad(space, parsedRef, record.kekVersion, "dek-wrap");
      rawDek = new Uint8Array(
        await this.#crypto.subtle.decrypt(
          gcmParameters(record.wrapIv, wrapAad),
          kek,
          copiedBuffer(record.wrappedDek, WRAPPED_DEK_BYTES),
        ),
      );
      if (rawDek.byteLength !== DEK_BYTES) throw new Error("invalid DEK");
      const dek = await this.#crypto.subtle.importKey(
        "raw",
        copiedBuffer(rawDek, DEK_BYTES),
        { name: AES_GCM_NAME, length: AES_256_BITS },
        false,
        ["decrypt"],
      );
      const dataAad = boundAad(space, parsedRef, record.kekVersion, "payload");
      plaintext = new Uint8Array(
        await this.#crypto.subtle.decrypt(
          gcmParameters(record.dataIv, dataAad),
          dek,
          copiedBuffer(record.ciphertext),
        ),
      );
      return plaintext.slice();
    } catch {
      throw new CloudflareSecretStoreError();
    } finally {
      rawDek?.fill(0);
      plaintext?.fill(0);
    }
  }

  async delete(space: SpaceContext, ref: SecretRef): Promise<void> {
    try {
      assertSpaceContext(space);
      await this.#repository.delete(space, SecretRefSchema.parse(ref));
    } catch {
      throw new CloudflareSecretStoreError();
    }
  }
}

function runtimeCryptoProvider(): SecretCryptoProvider {
  const runtime = globalThis.crypto;
  if (runtime === undefined) throw new CloudflareSecretStoreError();
  return Object.freeze({
    subtle: runtime.subtle,
    randomBytes(length: number): Uint8Array {
      return runtime.getRandomValues(new Uint8Array(length));
    },
  });
}

function randomBytes(
  provider: SecretCryptoProvider,
  length: number,
): Uint8Array {
  const generated = provider.randomBytes(length);
  if (!(generated instanceof Uint8Array) || generated.byteLength !== length)
    throw new TypeError("invalid random bytes");
  return generated.slice();
}

function assertAes256GcmKey(
  key: CryptoKey,
  usage: "encrypt" | "decrypt",
): void {
  const algorithm = key.algorithm as Partial<AesKeyAlgorithm>;
  if (
    key.type !== "secret" ||
    key.extractable ||
    algorithm.name !== AES_GCM_NAME ||
    algorithm.length !== AES_256_BITS ||
    !key.usages.includes(usage)
  ) {
    throw new TypeError("invalid KEK");
  }
}

function gcmParameters(iv: Uint8Array, aad: Uint8Array): AesGcmParams {
  return {
    name: AES_GCM_NAME,
    iv: copiedBuffer(iv, GCM_IV_BYTES),
    additionalData: copiedBuffer(aad),
    tagLength: GCM_TAG_BITS,
  };
}

function boundAad(
  space: SpaceContext,
  ref: SecretRef,
  kekVersion: string,
  purpose: "dek-wrap" | "payload",
): Uint8Array {
  return encodeFields([
    AAD_DOMAIN,
    purpose,
    space.spaceId,
    ref.connectorInstanceId,
    ref.provider,
    String(ref.credentialVersion),
    ref.name,
    kekVersion,
  ]);
}

function encodeFields(fields: readonly string[]): Uint8Array {
  const encoder = new TextEncoder();
  const encoded = fields.map((field) => encoder.encode(field));
  const total = encoded.reduce((sum, field) => sum + 4 + field.byteLength, 0);
  const output = new Uint8Array(total);
  const view = new DataView(output.buffer);
  let offset = 0;
  for (const field of encoded) {
    view.setUint32(offset, field.byteLength, false);
    offset += 4;
    output.set(field, offset);
    offset += field.byteLength;
  }
  return output;
}

function secretIdentity(
  space: SpaceContext,
  ref: SecretRef,
): readonly [string, string, string, number, string] {
  return [
    space.spaceId,
    ref.connectorInstanceId,
    ref.provider,
    ref.credentialVersion,
    ref.name,
  ];
}

function checkedKekVersion(value: unknown): string {
  if (typeof value !== "string" || !KEK_VERSION_PATTERN.test(value))
    throw new TypeError("invalid KEK version");
  return value;
}

function copiedCiphertext(value: Uint8Array): ArrayBuffer {
  if (value.byteLength < GCM_TAG_BYTES)
    throw new TypeError("invalid ciphertext");
  return copiedBuffer(value);
}

function copiedCiphertextBytes(value: unknown): Uint8Array {
  const bytes = copiedBytes(value);
  if (bytes.byteLength < GCM_TAG_BYTES)
    throw new TypeError("invalid ciphertext");
  return bytes;
}

function copiedBuffer(value: Uint8Array, exactLength?: number): ArrayBuffer {
  if (!(value instanceof Uint8Array)) throw new TypeError("bytes required");
  if (exactLength !== undefined && value.byteLength !== exactLength)
    throw new TypeError("unexpected byte length");
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy.buffer;
}

function copiedBytes(value: unknown, exactLength?: number): Uint8Array {
  let bytes: Uint8Array;
  if (value instanceof ArrayBuffer) {
    bytes = new Uint8Array(value.slice(0));
  } else if (ArrayBuffer.isView(value)) {
    bytes = new Uint8Array(value.byteLength);
    bytes.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  } else {
    throw new TypeError("invalid binary field");
  }
  if (exactLength !== undefined && bytes.byteLength !== exactLength)
    throw new TypeError("unexpected byte length");
  return bytes;
}
