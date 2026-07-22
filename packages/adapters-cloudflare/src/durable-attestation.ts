import {
  LedgerCommandEnvelopeSchema,
  assertSpaceContext,
  createSpaceContext,
  type Capability,
  type LedgerCommandEnvelope,
  type SpaceContext,
} from "@memory-cortex/contracts";

import type { D1DatabaseLike } from "./cloudflare-types.js";
import {
  DurableAdapterError,
  stableOperationFailure,
} from "./durable-routing.js";
import type {
  DurableSpaceBindingResolver,
  DurableWriterContextAttestor,
} from "./durable-writer.js";
import { sha256Hex } from "./util.js";

const ATTESTATION_ID_BYTES = 32;
const DEFAULT_TTL_MS = 15_000;
const MAX_TTL_MS = 60_000;
const MAX_INSERT_ATTEMPTS = 4;
const OPAQUE_OBJECT_NAME = /^[a-f0-9]{64}$/;
const ATTESTATION_ID = /^att-v1:[a-f0-9]{64}$/;

export const D1_CONTEXT_ATTESTATION_SCHEMA_STATEMENTS = Object.freeze([
  "CREATE TABLE IF NOT EXISTS mc_context_attestations (attestation_id TEXT PRIMARY KEY, object_name TEXT NOT NULL, envelope_hash TEXT NOT NULL, space_id TEXT NOT NULL, principal_id TEXT NOT NULL, authority TEXT NOT NULL CHECK (authority IN ('interactive','session-miner','connector','admin')), capabilities_json TEXT NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK (expires_at > issued_at))",
  "CREATE INDEX IF NOT EXISTS mc_context_attestations_expiry_idx ON mc_context_attestations(expires_at)",
  "CREATE INDEX IF NOT EXISTS mc_context_attestations_binding_idx ON mc_context_attestations(object_name, envelope_hash, attestation_id)",
]);

export const D1_CONTEXT_ATTESTATION_SCHEMA_SQL =
  D1_CONTEXT_ATTESTATION_SCHEMA_STATEMENTS.join(";\n");

export interface DurableAttestationClock {
  now(): Date;
}

export interface DurableAttestationRandom {
  bytes(length: number): Uint8Array;
}

export interface DurableContextAttestationRecord {
  readonly formatVersion: 1;
  readonly attestationId: string;
  readonly objectName: string;
  readonly envelopeHash: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly context: {
    readonly spaceId: string;
    readonly principalId: string;
    readonly authority: SpaceContext["authority"];
    readonly capabilities: readonly Capability[];
  };
}

export interface DurableContextAttestationConsume {
  readonly attestationId: string;
  readonly objectName: string;
  readonly envelopeHash: string;
  readonly nowMs: number;
}

/**
 * `consume` must atomically match and delete one exact record. Implementations
 * may not split the match/read/delete across separate transactions.
 */
export interface DurableContextAttestationPersistence {
  insert(record: DurableContextAttestationRecord): Promise<boolean>;
  pruneExpired(nowMs: number, limit: number): Promise<void>;
  consume(
    request: DurableContextAttestationConsume,
  ): Promise<DurableContextAttestationRecord | null>;
}

interface D1AttestationRow {
  readonly attestation_id: string;
  readonly object_name: string;
  readonly envelope_hash: string;
  readonly space_id: string;
  readonly principal_id: string;
  readonly authority: SpaceContext["authority"];
  readonly capabilities_json: string;
  readonly issued_at: number;
  readonly expires_at: number;
}

/** D1 persistence using single-statement INSERT/DELETE ... RETURNING atoms. */
export class D1ContextAttestationPersistence implements DurableContextAttestationPersistence {
  constructor(private readonly database: D1DatabaseLike) {}

  async initialize(): Promise<void> {
    try {
      for (const statement of D1_CONTEXT_ATTESTATION_SCHEMA_STATEMENTS)
        await this.database.exec(statement);
    } catch {
      throw stableOperationFailure("Durable writer attestation failed");
    }
  }

  async insert(record: DurableContextAttestationRecord): Promise<boolean> {
    const parsed = parseRecord(record);
    try {
      const row = await this.database
        .prepare(
          `
          INSERT INTO mc_context_attestations(
            attestation_id, object_name, envelope_hash, space_id, principal_id,
            authority, capabilities_json, issued_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(attestation_id) DO NOTHING
          RETURNING attestation_id
        `,
        )
        .bind(
          parsed.attestationId,
          parsed.objectName,
          parsed.envelopeHash,
          parsed.context.spaceId,
          parsed.context.principalId,
          parsed.context.authority,
          JSON.stringify(parsed.context.capabilities),
          parsed.issuedAtMs,
          parsed.expiresAtMs,
        )
        .first<{ readonly attestation_id: string }>();
      return row?.attestation_id === parsed.attestationId;
    } catch {
      throw stableOperationFailure("Durable writer attestation failed");
    }
  }

  async pruneExpired(nowMs: number, limit: number): Promise<void> {
    if (
      !isSafeTimestamp(nowMs) ||
      !Number.isSafeInteger(limit) ||
      limit <= 0 ||
      limit > 1_000
    ) {
      throw invalidAttestation();
    }
    try {
      const result = await this.database
        .prepare(
          `
          DELETE FROM mc_context_attestations
          WHERE attestation_id IN (
            SELECT attestation_id
            FROM mc_context_attestations
            WHERE expires_at <= ?
            ORDER BY expires_at ASC
            LIMIT ?
          )
        `,
        )
        .bind(nowMs, limit)
        .run();
      if (!result.success)
        throw stableOperationFailure("Durable writer attestation failed");
    } catch (error) {
      if (error instanceof DurableAdapterError) throw error;
      throw stableOperationFailure("Durable writer attestation failed");
    }
  }

  async consume(
    request: DurableContextAttestationConsume,
  ): Promise<DurableContextAttestationRecord | null> {
    validateBinding(request.objectName, request.attestationId);
    if (!isHash(request.envelopeHash) || !isSafeTimestamp(request.nowMs))
      throw invalidAttestation();
    try {
      const row = await this.database
        .prepare(
          `
          DELETE FROM mc_context_attestations
          WHERE attestation_id = ?
            AND object_name = ?
            AND envelope_hash = ?
            AND expires_at > ?
          RETURNING attestation_id, object_name, envelope_hash, space_id,
                    principal_id, authority, capabilities_json, issued_at, expires_at
        `,
        )
        .bind(
          request.attestationId,
          request.objectName,
          request.envelopeHash,
          request.nowMs,
        )
        .first<D1AttestationRow>();
      if (row === null) return null;
      return parseRecord({
        formatVersion: 1,
        attestationId: row.attestation_id,
        objectName: row.object_name,
        envelopeHash: row.envelope_hash,
        issuedAtMs: row.issued_at,
        expiresAtMs: row.expires_at,
        context: {
          spaceId: row.space_id,
          principalId: row.principal_id,
          authority: row.authority,
          capabilities: parseCapabilities(row.capabilities_json),
        },
      });
    } catch (error) {
      if (error instanceof DurableAdapterError) throw error;
      throw stableOperationFailure("Durable writer attestation failed");
    }
  }
}

export class DurableContextAttestationIssuer implements DurableWriterContextAttestor {
  readonly #ttlMs: number;

  constructor(
    private readonly persistence: DurableContextAttestationPersistence,
    private readonly clock: DurableAttestationClock,
    private readonly random: DurableAttestationRandom,
    options?: { readonly ttlMs?: number },
  ) {
    this.#ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
    if (
      !Number.isSafeInteger(this.#ttlMs) ||
      this.#ttlMs <= 0 ||
      this.#ttlMs > MAX_TTL_MS
    ) {
      throw new RangeError(`ttlMs must be between 1 and ${MAX_TTL_MS}`);
    }
  }

  async attest(
    objectName: string,
    space: SpaceContext,
    rawEnvelope: LedgerCommandEnvelope,
  ): Promise<string> {
    validateObjectName(objectName);
    assertSpaceContext(space);
    const envelope = LedgerCommandEnvelopeSchema.parse(rawEnvelope);
    const nowMs = this.clock.now().getTime();
    if (!isSafeTimestamp(nowMs))
      throw stableOperationFailure("Durable writer attestation failed");
    try {
      await this.persistence.pruneExpired(nowMs, 100);
    } catch (error) {
      if (error instanceof DurableAdapterError) throw error;
      throw stableOperationFailure("Durable writer attestation failed");
    }
    const envelopeHash = await canonicalEnvelopeHash(envelope);
    const capabilities = [...space.capabilities].sort();
    for (let attempt = 0; attempt < MAX_INSERT_ATTEMPTS; attempt += 1) {
      const random = this.random.bytes(ATTESTATION_ID_BYTES);
      if (
        !(random instanceof Uint8Array) ||
        random.byteLength !== ATTESTATION_ID_BYTES
      )
        throw stableOperationFailure("Durable writer attestation failed");
      const attestationId = `att-v1:${hex(random)}`;
      const record = parseRecord({
        formatVersion: 1,
        attestationId,
        objectName,
        envelopeHash,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + this.#ttlMs,
        context: {
          spaceId: space.spaceId,
          principalId: space.principalId,
          authority: space.authority,
          capabilities,
        },
      });
      try {
        if (await this.persistence.insert(record)) return attestationId;
      } catch (error) {
        if (error instanceof DurableAdapterError) throw error;
        throw stableOperationFailure("Durable writer attestation failed");
      }
    }
    throw stableOperationFailure("Durable writer attestation failed");
  }
}

export class DurableContextAttestationResolver implements DurableSpaceBindingResolver {
  constructor(
    private readonly persistence: DurableContextAttestationPersistence,
    private readonly objectName: string,
    private readonly clock: DurableAttestationClock,
  ) {
    validateObjectName(objectName);
  }

  async resolve(
    rawEnvelope: LedgerCommandEnvelope,
    attestationId: string,
  ): Promise<SpaceContext> {
    validateBinding(this.objectName, attestationId);
    const envelope = LedgerCommandEnvelopeSchema.parse(rawEnvelope);
    const nowMs = this.clock.now().getTime();
    if (!isSafeTimestamp(nowMs)) throw invalidAttestation();
    const envelopeHash = await canonicalEnvelopeHash(envelope);
    let record: DurableContextAttestationRecord | null;
    try {
      record = await this.persistence.consume({
        attestationId,
        objectName: this.objectName,
        envelopeHash,
        nowMs,
      });
    } catch (error) {
      if (error instanceof DurableAdapterError) throw error;
      throw stableOperationFailure("Durable writer attestation failed");
    }
    if (record === null) throw invalidAttestation();
    const parsed = parseRecord(record);
    if (
      parsed.attestationId !== attestationId ||
      parsed.objectName !== this.objectName ||
      parsed.envelopeHash !== envelopeHash ||
      parsed.issuedAtMs > nowMs ||
      parsed.expiresAtMs <= nowMs
    ) {
      throw invalidAttestation();
    }
    return createSpaceContext({
      spaceId: parsed.context.spaceId,
      principalId: parsed.context.principalId,
      authority: parsed.context.authority,
      capabilities: parsed.context.capabilities,
    });
  }
}

export function systemAttestationClock(): DurableAttestationClock {
  return Object.freeze({ now: () => new Date() });
}

export function webCryptoAttestationRandom(): DurableAttestationRandom {
  return Object.freeze({
    bytes(length: number): Uint8Array {
      if (!Number.isSafeInteger(length) || length <= 0)
        throw new TypeError("length must be a positive safe integer");
      return crypto.getRandomValues(new Uint8Array(length));
    },
  });
}

async function canonicalEnvelopeHash(
  envelope: LedgerCommandEnvelope,
): Promise<string> {
  return sha256Hex(canonicalJson(envelope));
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalidAttestation();
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value !== "object") throw invalidAttestation();
  return `{${Object.entries(value)
    .filter(([, nested]) => nested !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
    .join(",")}}`;
}

function parseRecord(
  record: DurableContextAttestationRecord,
): DurableContextAttestationRecord {
  validateBinding(record.objectName, record.attestationId);
  if (
    record.formatVersion !== 1 ||
    !isHash(record.envelopeHash) ||
    !isSafeTimestamp(record.issuedAtMs) ||
    !isSafeTimestamp(record.expiresAtMs) ||
    record.expiresAtMs <= record.issuedAtMs
  ) {
    throw invalidAttestation();
  }
  let context: SpaceContext;
  try {
    context = createSpaceContext({
      spaceId: record.context.spaceId,
      principalId: record.context.principalId,
      authority: record.context.authority,
      capabilities: record.context.capabilities,
    });
  } catch {
    throw invalidAttestation();
  }
  return Object.freeze({
    formatVersion: 1,
    attestationId: record.attestationId,
    objectName: record.objectName,
    envelopeHash: record.envelopeHash,
    issuedAtMs: record.issuedAtMs,
    expiresAtMs: record.expiresAtMs,
    context: Object.freeze({
      spaceId: context.spaceId,
      principalId: context.principalId,
      authority: context.authority,
      capabilities: Object.freeze([...context.capabilities].sort()),
    }),
  });
}

function parseCapabilities(serialized: string): readonly Capability[] {
  let raw: unknown;
  try {
    raw = JSON.parse(serialized) as unknown;
  } catch {
    throw invalidAttestation();
  }
  if (!Array.isArray(raw)) throw invalidAttestation();
  let context: SpaceContext;
  try {
    context = createSpaceContext({
      spaceId: "validation-space",
      principalId: "validation-principal",
      authority: "admin",
      capabilities: raw,
    });
  } catch {
    throw invalidAttestation();
  }
  return Object.freeze([...context.capabilities].sort());
}

function validateObjectName(objectName: string): void {
  if (!OPAQUE_OBJECT_NAME.test(objectName)) throw invalidAttestation();
}

function validateBinding(objectName: string, attestationId: string): void {
  validateObjectName(objectName);
  if (!ATTESTATION_ID.test(attestationId)) throw invalidAttestation();
}

function isHash(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

function isSafeTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function invalidAttestation(): DurableAdapterError {
  return new DurableAdapterError(
    "invalid-durable-attestation",
    "Durable writer attestation is invalid or expired",
  );
}
