import type { JsonValue } from "@memory-cortex/contracts";
import type {
  AccessCredentialKind,
  VerifiedAccessCredential,
} from "@memory-cortex/adapters-cloudflare";

import { canonicalJson, sha256Bytes } from "./platform.js";

export const INTERNAL_ENVELOPE_HEADER = "x-memory-cortex-internal-envelope";
export const INTERNAL_SIGNATURE_HEADER = "x-memory-cortex-internal-signature";
export const INTERNAL_ENVELOPE_FORMAT = "memory-cortex/internal-request/v1";
export const DEFAULT_INTERNAL_ENVELOPE_TTL_MS = 30_000;
export const DEFAULT_MAX_REQUEST_BYTES = 1_048_576;

const KEY_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const NONCE = /^nonce-v1:[a-f0-9]{64}$/;
const HASH = /^sha256:[a-f0-9]{64}$/;
const FORWARDED_HEADERS = new Set([
  "accept",
  "content-type",
  "last-event-id",
  "mcp-protocol-version",
  "mcp-session-id",
  "origin",
  "user-agent",
]);

export class CloudRuntimeRequestError extends Error {
  constructor(
    readonly code:
      | "authentication-failed"
      | "internal-envelope-invalid"
      | "internal-envelope-replayed"
      | "request-invalid"
      | "request-too-large"
      | "runtime-misconfigured",
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CloudRuntimeRequestError";
  }
}

export interface InternalEnvelopeKeyring {
  readonly activeKeyId: string;
  readonly keys: ReadonlyMap<string, Uint8Array>;
}

export interface InternalRequestEnvelope {
  readonly format: typeof INTERNAL_ENVELOPE_FORMAT;
  readonly keyId: string;
  readonly credentialKind: AccessCredentialKind;
  readonly credentialId: string;
  readonly nonce: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly method: string;
  readonly pathAndQuery: string;
  readonly bodyHash: string;
}

export interface VerifiedInternalRequest {
  readonly credential: VerifiedAccessCredential;
  readonly nonce: string;
  readonly expiresAtMs: number;
}

export interface InternalNoncePersistence {
  consume(nonce: string, expiresAtMs: number, nowMs: number): Promise<boolean>;
}

export function parseInternalEnvelopeKeyring(
  serialized: string | undefined,
  activeKeyId: string | undefined,
): InternalEnvelopeKeyring {
  try {
    if (serialized === undefined || activeKeyId === undefined)
      throw new TypeError();
    const raw = JSON.parse(serialized) as unknown;
    if (
      typeof raw !== "object" ||
      raw === null ||
      Array.isArray(raw) ||
      Object.keys(raw).sort().join(",") !== "keys,version"
    ) {
      throw new TypeError();
    }
    const record = raw as Readonly<Record<string, unknown>>;
    if (record["version"] !== 1 || !Array.isArray(record["keys"]))
      throw new TypeError();
    if (record["keys"].length < 1 || record["keys"].length > 2)
      throw new TypeError();
    const keys = new Map<string, Uint8Array>();
    for (const entry of record["keys"]) {
      if (
        typeof entry !== "object" ||
        entry === null ||
        Array.isArray(entry) ||
        Object.keys(entry).sort().join(",") !== "id,key"
      ) {
        throw new TypeError();
      }
      const item = entry as Readonly<Record<string, unknown>>;
      if (
        typeof item["id"] !== "string" ||
        !KEY_ID.test(item["id"]) ||
        typeof item["key"] !== "string"
      ) {
        throw new TypeError();
      }
      const bytes = decodeBase64Url(item["key"]);
      if (bytes.byteLength !== 32 || keys.has(item["id"]))
        throw new TypeError();
      keys.set(item["id"], bytes);
    }
    if (!KEY_ID.test(activeKeyId) || !keys.has(activeKeyId))
      throw new TypeError();
    return Object.freeze({ activeKeyId, keys });
  } catch {
    throw misconfigured();
  }
}

export async function buildSignedInternalRequest(input: {
  readonly request: Request;
  readonly verifiedCredential: VerifiedAccessCredential;
  readonly keyring: InternalEnvelopeKeyring;
  readonly nowMs?: number;
  readonly ttlMs?: number;
  readonly maxBodyBytes?: number;
}): Promise<Request> {
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? DEFAULT_INTERNAL_ENVELOPE_TTL_MS;
  if (
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 1_000 ||
    ttlMs > 60_000 ||
    !validCredential(input.verifiedCredential)
  ) {
    throw invalidEnvelope();
  }
  const body = await readBoundedBody(
    input.request,
    input.maxBodyBytes ?? DEFAULT_MAX_REQUEST_BYTES,
  );
  const key = input.keyring.keys.get(input.keyring.activeKeyId);
  if (key === undefined) throw misconfigured();
  const url = new URL(input.request.url);
  const envelope: InternalRequestEnvelope = Object.freeze({
    format: INTERNAL_ENVELOPE_FORMAT,
    keyId: input.keyring.activeKeyId,
    credentialKind: input.verifiedCredential.kind,
    credentialId: input.verifiedCredential.id,
    nonce: randomNonce(),
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    method: input.request.method.toUpperCase(),
    pathAndQuery: `${url.pathname}${url.search}`,
    bodyHash: await sha256Bytes(body),
  });
  const encodedEnvelope = encodeBase64Url(
    new TextEncoder().encode(JSON.stringify(envelope)),
  );
  const signature = await hmacSign(
    key,
    canonicalJson(envelope as unknown as JsonValue),
  );
  const headers = sanitizedForwardHeaders(input.request.headers);
  headers.set(INTERNAL_ENVELOPE_HEADER, `v1.${encodedEnvelope}`);
  headers.set(
    INTERNAL_SIGNATURE_HEADER,
    `v1.${envelope.keyId}.${encodeBase64Url(signature)}`,
  );
  return new Request(input.request.url, {
    method: input.request.method,
    headers,
    ...(body.byteLength === 0 ? {} : { body: exactArrayBuffer(body) }),
    redirect: "manual",
  });
}

export async function verifySignedInternalRequest(input: {
  readonly request: Request;
  readonly keyring: InternalEnvelopeKeyring;
  readonly nonces: InternalNoncePersistence;
  readonly nowMs?: number;
  readonly maxBodyBytes?: number;
}): Promise<VerifiedInternalRequest> {
  try {
    const nowMs = input.nowMs ?? Date.now();
    const envelope = decodeEnvelope(
      exactlyOne(input.request.headers, INTERNAL_ENVELOPE_HEADER),
    );
    const signature = decodeSignature(
      exactlyOne(input.request.headers, INTERNAL_SIGNATURE_HEADER),
    );
    if (
      signature.keyId !== envelope.keyId ||
      !Number.isSafeInteger(nowMs) ||
      envelope.issuedAtMs > nowMs + 5_000 ||
      envelope.expiresAtMs <= nowMs ||
      envelope.expiresAtMs - envelope.issuedAtMs > 60_000 ||
      envelope.method !== input.request.method.toUpperCase()
    ) {
      throw invalidEnvelope();
    }
    const url = new URL(input.request.url);
    if (envelope.pathAndQuery !== `${url.pathname}${url.search}`)
      throw invalidEnvelope();
    const body = await readBoundedBody(
      input.request.clone(),
      input.maxBodyBytes ?? DEFAULT_MAX_REQUEST_BYTES,
    );
    if (envelope.bodyHash !== (await sha256Bytes(body)))
      throw invalidEnvelope();
    const key = input.keyring.keys.get(envelope.keyId);
    if (
      key === undefined ||
      !(await hmacVerify(
        key,
        canonicalJson(envelope as unknown as JsonValue),
        signature.bytes,
      ))
    ) {
      throw invalidEnvelope();
    }
    if (
      !(await input.nonces.consume(envelope.nonce, envelope.expiresAtMs, nowMs))
    )
      throw new CloudRuntimeRequestError(
        "internal-envelope-replayed",
        401,
        "Internal request was rejected",
      );
    return Object.freeze({
      credential: Object.freeze({
        kind: envelope.credentialKind,
        id: envelope.credentialId,
      }),
      nonce: envelope.nonce,
      expiresAtMs: envelope.expiresAtMs,
    });
  } catch (error) {
    if (error instanceof CloudRuntimeRequestError) throw error;
    throw invalidEnvelope();
  }
}

export function sanitizedForwardHeaders(source: Headers): Headers {
  const target = new Headers();
  source.forEach((value, name) => {
    if (FORWARDED_HEADERS.has(name.toLowerCase())) target.set(name, value);
  });
  return target;
}

function decodeEnvelope(value: string): InternalRequestEnvelope {
  if (!value.startsWith("v1.")) throw invalidEnvelope();
  const raw = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      decodeBase64Url(value.slice(3)),
    ),
  ) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw invalidEnvelope();
  const record = raw as Readonly<Record<string, unknown>>;
  if (
    Object.keys(record).sort().join(",") !==
      "bodyHash,credentialId,credentialKind,expiresAtMs,format,issuedAtMs,keyId,method,nonce,pathAndQuery" ||
    record["format"] !== INTERNAL_ENVELOPE_FORMAT ||
    typeof record["keyId"] !== "string" ||
    !KEY_ID.test(record["keyId"]) ||
    !validCredential({
      kind: record["credentialKind"],
      id: record["credentialId"],
    }) ||
    typeof record["nonce"] !== "string" ||
    !NONCE.test(record["nonce"]) ||
    typeof record["issuedAtMs"] !== "number" ||
    !Number.isSafeInteger(record["issuedAtMs"]) ||
    typeof record["expiresAtMs"] !== "number" ||
    !Number.isSafeInteger(record["expiresAtMs"]) ||
    typeof record["method"] !== "string" ||
    !/^[A-Z]{3,10}$/.test(record["method"]) ||
    typeof record["pathAndQuery"] !== "string" ||
    !record["pathAndQuery"].startsWith("/") ||
    record["pathAndQuery"].length > 8_192 ||
    typeof record["bodyHash"] !== "string" ||
    !HASH.test(record["bodyHash"])
  ) {
    throw invalidEnvelope();
  }
  return record as unknown as InternalRequestEnvelope;
}

function validCredential(value: {
  readonly kind: unknown;
  readonly id: unknown;
}): value is VerifiedAccessCredential {
  return (
    (value.kind === "service-token" || value.kind === "human") &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    new TextEncoder().encode(value.id).byteLength <= 4_096
  );
}

function decodeSignature(value: string): {
  readonly keyId: string;
  readonly bytes: Uint8Array;
} {
  const match = /^v1\.([a-z0-9][a-z0-9._-]{0,63})\.([A-Za-z0-9_-]+)$/.exec(
    value,
  );
  if (match === null) throw invalidEnvelope();
  const keyId = match[1];
  const encoded = match[2];
  if (keyId === undefined || encoded === undefined) throw invalidEnvelope();
  const bytes = decodeBase64Url(encoded);
  if (bytes.byteLength !== 32) throw invalidEnvelope();
  return { keyId, bytes };
}

async function readBoundedBody(
  request: {
    readonly headers: Headers;
    readonly body: ReadableStream<Uint8Array> | null;
  },
  maxBytes: number,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 4_194_304)
    throw invalidRequest();
  const declared = request.headers.get("content-length");
  if (
    declared !== null &&
    (!/^\d+$/.test(declared) || Number(declared) > maxBytes)
  )
    throw tooLarge();
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    length += next.value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(next.value);
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copied = new Uint8Array(bytes.byteLength);
  copied.set(bytes);
  return copied.buffer;
}

async function hmacSign(
  keyBytes: Uint8Array,
  material: string,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    copyBuffer(keyBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(material)),
  );
}

async function hmacVerify(
  keyBytes: Uint8Array,
  material: string,
  signature: Uint8Array,
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    copyBuffer(keyBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    "HMAC",
    key,
    copyBuffer(signature),
    new TextEncoder().encode(material),
  );
}

function exactlyOne(headers: Headers, name: string): string {
  const value = headers.get(name);
  if (value === null || value.includes(",")) throw invalidEnvelope();
  return value;
}

function randomNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `nonce-v1:${Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw invalidEnvelope();
  try {
    const padded = `${value.replaceAll("-", "+").replaceAll("_", "/")}${"=".repeat((4 - (value.length % 4)) % 4)}`;
    const binary = atob(padded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    throw invalidEnvelope();
  }
}

function copyBuffer(value: Uint8Array): ArrayBuffer {
  const copied = new Uint8Array(value.byteLength);
  copied.set(value);
  return copied.buffer;
}

function invalidEnvelope(): CloudRuntimeRequestError {
  return new CloudRuntimeRequestError(
    "internal-envelope-invalid",
    401,
    "Internal request was rejected",
  );
}

function invalidRequest(): CloudRuntimeRequestError {
  return new CloudRuntimeRequestError(
    "request-invalid",
    400,
    "Request is invalid",
  );
}

function tooLarge(): CloudRuntimeRequestError {
  return new CloudRuntimeRequestError(
    "request-too-large",
    413,
    "Request body is too large",
  );
}

function misconfigured(): CloudRuntimeRequestError {
  return new CloudRuntimeRequestError(
    "runtime-misconfigured",
    503,
    "Runtime configuration is unavailable",
  );
}
