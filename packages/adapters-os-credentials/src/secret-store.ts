import { createHash } from "node:crypto";

import {
  SecretRefSchema,
  assertSpaceContext,
  type SecretRef,
  type SecretStore,
  type SecretValue,
  type SpaceContext,
} from "@memory-cortex/contracts";

import { credentialUnavailable } from "./errors.js";
import type { PersistentCredentialPort } from "./stores.js";

const KEY_DOMAIN = "memory-cortex:os-secret-store:v1";
const KEY_PREFIX = "secret.v1.";
const ENVELOPE_PREFIX = Uint8Array.from([109, 99, 115, 115, 49, 58]); // mcss1:
const BASE64URL = new TextEncoder().encode(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_",
);

/**
 * Implements the runtime-neutral SecretStore over an OS credential port.
 * Account names are one-way hashes of the space and complete SecretRef. Secret
 * bytes are encoded only in the credential value and never participate in key
 * derivation, command arguments, or JSON serialization.
 */
export class OsCredentialSecretStore implements SecretStore {
  constructor(private readonly credentials: PersistentCredentialPort) {}

  async put(
    space: SpaceContext,
    ref: SecretRef,
    value: SecretValue,
  ): Promise<void> {
    if (!(value instanceof Uint8Array)) throw credentialUnavailable();
    const key = deriveSecretCredentialKey(space, ref);
    const envelope = encodeEnvelope(value);
    try {
      await this.credentials.put(key, envelope);
    } finally {
      envelope.fill(0);
    }
  }

  async get(space: SpaceContext, ref: SecretRef): Promise<SecretValue> {
    const key = deriveSecretCredentialKey(space, ref);
    const envelope = await this.credentials.get(key);
    try {
      return decodeEnvelope(envelope);
    } finally {
      envelope.fill(0);
    }
  }

  async delete(space: SpaceContext, ref: SecretRef): Promise<void> {
    await this.credentials.delete(deriveSecretCredentialKey(space, ref));
  }
}

export function deriveSecretCredentialKey(
  space: SpaceContext,
  ref: SecretRef,
): string {
  assertSpaceContext(space);
  const parsed = SecretRefSchema.parse(ref);
  const hash = createHash("sha256");
  hash.update(KEY_DOMAIN, "utf8");
  hashComponent(hash, space.spaceId);
  hashComponent(hash, parsed.connectorInstanceId);
  hashComponent(hash, parsed.provider);
  hashComponent(hash, parsed.credentialVersion.toString(10));
  hashComponent(hash, parsed.name);
  return `${KEY_PREFIX}${hash.digest("hex")}`;
}

function hashComponent(
  hash: ReturnType<typeof createHash>,
  value: string,
): void {
  const bytes = new TextEncoder().encode(value);
  const length = new Uint8Array(8);
  new DataView(length.buffer).setBigUint64(0, BigInt(bytes.byteLength), false);
  hash.update(length);
  hash.update(bytes);
}

function encodeEnvelope(value: Uint8Array): Uint8Array {
  if (!Number.isSafeInteger(value.byteLength)) throw credentialUnavailable();
  const lengthText = new TextEncoder().encode(value.byteLength.toString(36));
  const encoded = encodeBase64Url(value);
  const result = new Uint8Array(
    ENVELOPE_PREFIX.byteLength + lengthText.byteLength + 1 + encoded.byteLength,
  );
  result.set(ENVELOPE_PREFIX, 0);
  result.set(lengthText, ENVELOPE_PREFIX.byteLength);
  result[ENVELOPE_PREFIX.byteLength + lengthText.byteLength] = 58;
  result.set(encoded, ENVELOPE_PREFIX.byteLength + lengthText.byteLength + 1);
  encoded.fill(0);
  return result;
}

function decodeEnvelope(envelope: Uint8Array): Uint8Array {
  if (!startsWith(envelope, ENVELOPE_PREFIX)) throw credentialUnavailable();
  const lengthStart = ENVELOPE_PREFIX.byteLength;
  const separator = envelope.indexOf(58, lengthStart);
  if (separator < lengthStart + 1) throw credentialUnavailable();
  const lengthBytes = envelope.subarray(lengthStart, separator);
  if (
    lengthBytes.byteLength > 13 ||
    (lengthBytes.byteLength > 1 && lengthBytes[0] === 48)
  )
    throw credentialUnavailable();
  let expectedLength = 0;
  for (const byte of lengthBytes) {
    const digit = base36Digit(byte);
    if (digit < 0) throw credentialUnavailable();
    expectedLength = expectedLength * 36 + digit;
    if (!Number.isSafeInteger(expectedLength)) throw credentialUnavailable();
  }
  const payload = envelope.subarray(separator + 1);
  if (payload.byteLength !== Math.ceil((expectedLength * 8) / 6))
    throw credentialUnavailable();
  return decodeBase64Url(payload, expectedLength);
}

function encodeBase64Url(value: Uint8Array): Uint8Array {
  const output = new Uint8Array(Math.ceil((value.byteLength * 8) / 6));
  let accumulator = 0;
  let bits = 0;
  let offset = 0;
  for (const byte of value) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      output[offset] = BASE64URL[(accumulator >> bits) & 63] ?? 0;
      offset += 1;
      accumulator &= (1 << bits) - 1;
    }
  }
  if (bits > 0)
    output[offset] = BASE64URL[(accumulator << (6 - bits)) & 63] ?? 0;
  return output;
}

function decodeBase64Url(value: Uint8Array, length: number): Uint8Array {
  const output = new Uint8Array(length);
  try {
    let accumulator = 0;
    let bits = 0;
    let offset = 0;
    for (const byte of value) {
      const digit = base64UrlDigit(byte);
      if (digit < 0) throw credentialUnavailable();
      accumulator = (accumulator << 6) | digit;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        if (offset >= output.byteLength) throw credentialUnavailable();
        output[offset] = (accumulator >> bits) & 255;
        offset += 1;
        accumulator &= (1 << bits) - 1;
      }
    }
    if (offset !== output.byteLength || accumulator !== 0)
      throw credentialUnavailable();
    return output;
  } catch {
    output.fill(0);
    throw credentialUnavailable();
  }
}

function startsWith(value: Uint8Array, prefix: Uint8Array): boolean {
  if (value.byteLength < prefix.byteLength) return false;
  for (let index = 0; index < prefix.byteLength; index += 1) {
    if (value[index] !== prefix[index]) return false;
  }
  return true;
}

function base36Digit(byte: number): number {
  if (byte >= 48 && byte <= 57) return byte - 48;
  if (byte >= 97 && byte <= 122) return byte - 87;
  return -1;
}

function base64UrlDigit(byte: number): number {
  if (byte >= 65 && byte <= 90) return byte - 65;
  if (byte >= 97 && byte <= 122) return byte - 71;
  if (byte >= 48 && byte <= 57) return byte + 4;
  if (byte === 45) return 62;
  if (byte === 95) return 63;
  return -1;
}
