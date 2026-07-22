import {
  assertSpaceContext,
  type Authority,
  type Capability,
  type SpaceContext,
} from "@memory-cortex/contracts";

import type {
  AccessCredentialKind,
  CloudflareAccessClaims,
  ResolvedAccessIdentity,
  VerifiedAccessCredential,
} from "./access.js";
import { verifiedAccessCredential } from "./access.js";
import type { D1DatabaseLike } from "./cloudflare-types.js";
import { sha256Hex, utf8ByteLength } from "./util.js";

const ACCESS_CREDENTIAL_DOMAIN =
  "memory-cortex:cloudflare-access-credential:v1\u0000";
const ACCESS_PRINCIPAL_PREFIX = "access-v1:";
const SPACE_ID_PREFIX = "spc-v1:";
const SPACE_ID_PATTERN = /^spc-v1:[a-f0-9]{64}$/;
const CREDENTIAL_KEY_PATTERN = /^[a-f0-9]{64}$/;
const MAX_CREATE_ATTEMPTS = 4;
const MAX_DISPLAY_NAME_BYTES = 256;
const MAX_ACCESS_CREDENTIAL_BYTES = 4_096;

export const D1_ACCESS_REGISTRY_SCHEMA_STATEMENTS = Object.freeze([
  "CREATE TABLE IF NOT EXISTS mc_spaces (space_id TEXT PRIMARY KEY CHECK (length(space_id) = 71 AND substr(space_id, 1, 7) = 'spc-v1:' AND substr(space_id, 8) NOT GLOB '*[^0-9a-f]*'), display_name TEXT NOT NULL CHECK (length(display_name) > 0 AND length(CAST(display_name AS BLOB)) <= 256), status TEXT NOT NULL CHECK (status IN ('active','disabled')), revision INTEGER NOT NULL CHECK (revision >= 1), created_at INTEGER NOT NULL CHECK (created_at >= 0), updated_at INTEGER NOT NULL CHECK (updated_at >= created_at))",
  "CREATE TABLE IF NOT EXISTS mc_access_bindings (credential_key TEXT PRIMARY KEY CHECK (length(credential_key) = 64 AND credential_key NOT GLOB '*[^0-9a-f]*'), credential_kind TEXT NOT NULL CHECK (credential_kind IN ('service-token','human')), space_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('interactive','ingest','session-miner','backup','install-admin')), status TEXT NOT NULL CHECK (status IN ('active','disabled')), revision INTEGER NOT NULL CHECK (revision >= 1), created_at INTEGER NOT NULL CHECK (created_at >= 0), updated_at INTEGER NOT NULL CHECK (updated_at >= created_at), FOREIGN KEY(space_id) REFERENCES mc_spaces(space_id) ON UPDATE RESTRICT ON DELETE RESTRICT)",
  "CREATE INDEX IF NOT EXISTS mc_access_bindings_space_idx ON mc_access_bindings(space_id, status, role)",
]);

export const D1_ACCESS_REGISTRY_SCHEMA_SQL =
  D1_ACCESS_REGISTRY_SCHEMA_STATEMENTS.join(";\n");

export type AccessRole =
  "interactive" | "ingest" | "session-miner" | "backup" | "install-admin";

export type AccessRegistryStatus = "active" | "disabled";

export type AccessCredentialReference = VerifiedAccessCredential;

export interface AccessRoleProfile {
  readonly role: AccessRole;
  readonly authority: Authority;
  readonly capabilities: readonly Capability[];
}

const ROLE_PROFILES: Readonly<Record<AccessRole, AccessRoleProfile>> =
  Object.freeze({
    interactive: Object.freeze({
      role: "interactive",
      authority: "interactive",
      capabilities: Object.freeze([
        "memory:read",
        "memory:write",
        "memory:promote",
      ] satisfies Capability[]),
    }),
    ingest: Object.freeze({
      role: "ingest",
      authority: "connector",
      capabilities: Object.freeze([
        "memory:write",
        "source:read",
        "source:manage",
      ] satisfies Capability[]),
    }),
    "session-miner": Object.freeze({
      role: "session-miner",
      authority: "session-miner",
      capabilities: Object.freeze(["memory:write"] satisfies Capability[]),
    }),
    backup: Object.freeze({
      role: "backup",
      authority: "admin",
      capabilities: Object.freeze([
        "backup:read",
        "backup:write",
      ] satisfies Capability[]),
    }),
    "install-admin": Object.freeze({
      role: "install-admin",
      authority: "admin",
      capabilities: Object.freeze([
        "operations:read",
        "operations:admin",
      ] satisfies Capability[]),
    }),
  });

export interface AccessRegistryClock {
  now(): Date;
}

export interface AccessRegistryRandom {
  bytes(length: number): Uint8Array;
}

export interface RegisteredSpace {
  readonly spaceId: string;
  readonly displayName: string;
  readonly status: AccessRegistryStatus;
  readonly revision: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface AccessCredentialBinding {
  readonly credentialKey: string;
  readonly credentialKind: AccessCredentialKind;
  readonly spaceId: string;
  readonly role: AccessRole;
  readonly status: AccessRegistryStatus;
  readonly revision: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export class AccessRegistryError extends Error {
  readonly code:
    | "access-credential-unavailable"
    | "access-registry-admin-required"
    | "access-registry-conflict"
    | "access-registry-invalid"
    | "access-registry-operation-failed";

  constructor(code: AccessRegistryError["code"], message: string) {
    super(message);
    this.name = "AccessRegistryError";
    this.code = code;
  }
}

interface SpaceRow {
  readonly space_id: string;
  readonly display_name: string;
  readonly status: string;
  readonly revision: number;
  readonly created_at: number;
  readonly updated_at: number;
}

interface BindingRow {
  readonly credential_key: string;
  readonly credential_kind: string;
  readonly space_id: string;
  readonly role: string;
  readonly status: string;
  readonly revision: number;
  readonly created_at: number;
  readonly updated_at: number;
}

interface ResolutionRow {
  readonly credential_key: string;
  readonly credential_kind: string;
  readonly space_id: string;
  readonly role: string;
  readonly binding_status: string;
  readonly binding_revision: number;
  readonly space_status: string;
  readonly space_revision: number;
}

export function accessRoleProfile(role: AccessRole): AccessRoleProfile {
  return ROLE_PROFILES[role];
}

export async function accessCredentialKey(
  credential: AccessCredentialReference,
): Promise<string> {
  const parsed = parseCredentialReference(credential);
  return sha256Hex(
    `${ACCESS_CREDENTIAL_DOMAIN}${parsed.kind}\u0000${parsed.id}`,
  );
}

export function accessPrincipalId(
  kind: AccessCredentialKind,
  credentialKey: string,
): string {
  if (!CREDENTIAL_KEY_PATTERN.test(credentialKey)) throw invalidRequest();
  return `${ACCESS_PRINCIPAL_PREFIX}${kind}:${credentialKey}`;
}

export function opaqueAccessSpaceId(random: AccessRegistryRandom): string {
  const bytes = random.bytes(32);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32)
    throw operationFailed();
  return `${SPACE_ID_PREFIX}${hex(bytes)}`;
}

export function systemAccessRegistryClock(): AccessRegistryClock {
  return Object.freeze({ now: () => new Date() });
}

export function webCryptoAccessRegistryRandom(): AccessRegistryRandom {
  return Object.freeze({
    bytes(length: number): Uint8Array {
      if (!Number.isSafeInteger(length) || length <= 0) throw invalidRequest();
      return crypto.getRandomValues(new Uint8Array(length));
    },
  });
}

export async function initializeD1AccessRegistry(
  database: D1DatabaseLike,
): Promise<void> {
  try {
    for (const statement of D1_ACCESS_REGISTRY_SCHEMA_STATEMENTS)
      await database.exec(statement);
  } catch {
    throw operationFailed();
  }
}

/** Resolves one kind-separated credential derived from verified app claims. */
export class D1AccessCredentialBindingResolver {
  constructor(private readonly database: D1DatabaseLike) {}

  readonly resolve = async (
    claims: CloudflareAccessClaims,
  ): Promise<ResolvedAccessIdentity> =>
    this.resolveCredential(verifiedAccessCredential(claims));

  /** Core-only resolution for an HMAC-attested verified Access credential. */
  async resolveCredential(
    credential: AccessCredentialReference,
  ): Promise<ResolvedAccessIdentity> {
    let credentialKey: string;
    let parsed: AccessCredentialReference;
    try {
      parsed = parseCredentialReference(credential);
      credentialKey = await accessCredentialKey(parsed);
    } catch {
      throw credentialUnavailable();
    }

    let row: ResolutionRow | null;
    try {
      row = await this.database
        .prepare(
          `SELECT b.credential_key, b.credential_kind, b.space_id, b.role,
                  b.status AS binding_status, b.revision AS binding_revision,
                  s.status AS space_status, s.revision AS space_revision
             FROM mc_access_bindings AS b
             JOIN mc_spaces AS s ON s.space_id = b.space_id
            WHERE b.credential_key = ? AND b.credential_kind = ?
            LIMIT 1`,
        )
        .bind(credentialKey, parsed.kind)
        .first<ResolutionRow>();
    } catch {
      throw operationFailed();
    }
    if (row === null) throw credentialUnavailable();
    const resolution = parseResolutionRow(row);
    if (
      resolution.credentialKey !== credentialKey ||
      resolution.credentialKind !== parsed.kind ||
      resolution.bindingStatus !== "active" ||
      resolution.spaceStatus !== "active"
    ) {
      throw credentialUnavailable();
    }
    const profile = accessRoleProfile(resolution.role);
    const principalId = accessPrincipalId(parsed.kind, credentialKey);
    return Object.freeze({
      principalId,
      subject: principalId,
      authority: profile.authority,
      capabilities: Object.freeze([...profile.capabilities]),
      spaceId: resolution.spaceId,
    });
  }
}

/**
 * Provisioning-only registry surface. It exposes no content read, search,
 * mutation, backup-body, connector-state, or job-inspection operation.
 */
export class D1AccessRegistryAdmin {
  readonly #clock: AccessRegistryClock;
  readonly #random: AccessRegistryRandom;

  constructor(
    private readonly database: D1DatabaseLike,
    private readonly administrator: SpaceContext,
    options?: {
      readonly clock?: AccessRegistryClock;
      readonly random?: AccessRegistryRandom;
    },
  ) {
    assertInstallAdmin(administrator);
    this.#clock = options?.clock ?? systemAccessRegistryClock();
    this.#random = options?.random ?? webCryptoAccessRegistryRandom();
  }

  async createSpace(input: unknown): Promise<RegisteredSpace> {
    this.#authorize();
    const request = strictRequest(input, ["displayName"]);
    const displayName = parseDisplayName(request["displayName"]);
    const nowMs = this.#nowMs();
    for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
      const spaceId = opaqueAccessSpaceId(this.#random);
      const inserted = await this.#insertSpace(spaceId, displayName, nowMs);
      if (inserted !== null) return inserted;
    }
    throw operationFailed();
  }

  async adoptSpace(input: unknown): Promise<RegisteredSpace> {
    this.#authorize();
    const request = strictRequest(input, ["spaceId", "displayName"]);
    const spaceId = parseSpaceId(request["spaceId"]);
    const displayName = parseDisplayName(request["displayName"]);
    const inserted = await this.#insertSpace(
      spaceId,
      displayName,
      this.#nowMs(),
    );
    if (inserted !== null) return inserted;
    const existing = await this.#findSpace(spaceId);
    if (existing !== null && existing.displayName === displayName)
      return existing;
    throw conflict();
  }

  async updateSpace(input: unknown): Promise<RegisteredSpace> {
    this.#authorize();
    const request = strictRequest(
      input,
      ["spaceId", "expectedRevision"],
      ["displayName", "status"],
    );
    if (request["displayName"] === undefined && request["status"] === undefined)
      throw invalidRequest();
    const spaceId = parseSpaceId(request["spaceId"]);
    const expectedRevision = parseRevision(request["expectedRevision"]);
    const displayName =
      request["displayName"] === undefined
        ? null
        : parseDisplayName(request["displayName"]);
    const status =
      request["status"] === undefined ? null : parseStatus(request["status"]);
    try {
      const row = await this.database
        .prepare(
          `UPDATE mc_spaces
              SET display_name = COALESCE(?, display_name),
                  status = COALESCE(?, status),
                  revision = revision + 1,
                  updated_at = ?
            WHERE space_id = ? AND revision = ?
          RETURNING space_id, display_name, status, revision, created_at, updated_at`,
        )
        .bind(displayName, status, this.#nowMs(), spaceId, expectedRevision)
        .first<SpaceRow>();
      if (row === null) throw conflict();
      return parseSpaceRow(row);
    } catch (error) {
      if (error instanceof AccessRegistryError) throw error;
      throw operationFailed();
    }
  }

  async bindCredential(input: unknown): Promise<AccessCredentialBinding> {
    this.#authorize();
    const request = strictRequest(input, ["credential", "spaceId", "role"]);
    const credential = parseCredentialReference(request["credential"]);
    const spaceId = parseSpaceId(request["spaceId"]);
    const role = parseRole(request["role"]);
    const credentialKey = await accessCredentialKey(credential);
    const inserted = await this.#insertBinding(
      credentialKey,
      credential.kind,
      spaceId,
      role,
      this.#nowMs(),
    );
    if (inserted !== null) return inserted;
    const existing = await this.#findBinding(credentialKey);
    if (
      existing !== null &&
      existing.credentialKind === credential.kind &&
      existing.spaceId === spaceId &&
      existing.role === role
    ) {
      return existing;
    }
    throw conflict();
  }

  async updateCredential(input: unknown): Promise<AccessCredentialBinding> {
    this.#authorize();
    const request = strictRequest(
      input,
      ["credential", "expectedRevision"],
      ["spaceId", "role", "status"],
    );
    if (
      request["spaceId"] === undefined &&
      request["role"] === undefined &&
      request["status"] === undefined
    ) {
      throw invalidRequest();
    }
    const credential = parseCredentialReference(request["credential"]);
    const credentialKey = await accessCredentialKey(credential);
    const expectedRevision = parseRevision(request["expectedRevision"]);
    const spaceId =
      request["spaceId"] === undefined
        ? null
        : parseSpaceId(request["spaceId"]);
    const role =
      request["role"] === undefined ? null : parseRole(request["role"]);
    const status =
      request["status"] === undefined ? null : parseStatus(request["status"]);
    try {
      const row = await this.database
        .prepare(
          `UPDATE mc_access_bindings
              SET space_id = COALESCE(?, space_id),
                  role = COALESCE(?, role),
                  status = COALESCE(?, status),
                  revision = revision + 1,
                  updated_at = ?
            WHERE credential_key = ? AND credential_kind = ? AND revision = ?
          RETURNING credential_key, credential_kind, space_id, role, status, revision,
                    created_at, updated_at`,
        )
        .bind(
          spaceId,
          role,
          status,
          this.#nowMs(),
          credentialKey,
          credential.kind,
          expectedRevision,
        )
        .first<BindingRow>();
      if (row === null) throw conflict();
      return parseBindingRow(row);
    } catch (error) {
      if (error instanceof AccessRegistryError) throw error;
      throw operationFailed();
    }
  }

  #authorize(): void {
    assertInstallAdmin(this.administrator);
  }

  #nowMs(): number {
    const nowMs = this.#clock.now().getTime();
    if (!isTimestamp(nowMs)) throw operationFailed();
    return nowMs;
  }

  async #insertSpace(
    spaceId: string,
    displayName: string,
    nowMs: number,
  ): Promise<RegisteredSpace | null> {
    try {
      const row = await this.database
        .prepare(
          `INSERT INTO mc_spaces(
             space_id, display_name, status, revision, created_at, updated_at
           ) VALUES (?, ?, 'active', 1, ?, ?)
           ON CONFLICT(space_id) DO NOTHING
           RETURNING space_id, display_name, status, revision, created_at, updated_at`,
        )
        .bind(spaceId, displayName, nowMs, nowMs)
        .first<SpaceRow>();
      return row === null ? null : parseSpaceRow(row);
    } catch {
      throw operationFailed();
    }
  }

  async #findSpace(spaceId: string): Promise<RegisteredSpace | null> {
    try {
      const row = await this.database
        .prepare(
          `SELECT space_id, display_name, status, revision, created_at, updated_at
             FROM mc_spaces WHERE space_id = ? LIMIT 1`,
        )
        .bind(spaceId)
        .first<SpaceRow>();
      return row === null ? null : parseSpaceRow(row);
    } catch (error) {
      if (error instanceof AccessRegistryError) throw error;
      throw operationFailed();
    }
  }

  async #insertBinding(
    credentialKey: string,
    credentialKind: AccessCredentialKind,
    spaceId: string,
    role: AccessRole,
    nowMs: number,
  ): Promise<AccessCredentialBinding | null> {
    try {
      const row = await this.database
        .prepare(
          `INSERT INTO mc_access_bindings(
             credential_key, credential_kind, space_id, role, status, revision,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'active', 1, ?, ?)
           ON CONFLICT(credential_key) DO NOTHING
           RETURNING credential_key, credential_kind, space_id, role, status, revision,
                     created_at, updated_at`,
        )
        .bind(credentialKey, credentialKind, spaceId, role, nowMs, nowMs)
        .first<BindingRow>();
      return row === null ? null : parseBindingRow(row);
    } catch {
      throw operationFailed();
    }
  }

  async #findBinding(
    credentialKey: string,
  ): Promise<AccessCredentialBinding | null> {
    try {
      const row = await this.database
        .prepare(
          `SELECT credential_key, credential_kind, space_id, role, status, revision,
                  created_at, updated_at
             FROM mc_access_bindings
            WHERE credential_key = ? LIMIT 1`,
        )
        .bind(credentialKey)
        .first<BindingRow>();
      return row === null ? null : parseBindingRow(row);
    } catch (error) {
      if (error instanceof AccessRegistryError) throw error;
      throw operationFailed();
    }
  }
}

function parseSpaceRow(row: SpaceRow): RegisteredSpace {
  strictRow(row, [
    "space_id",
    "display_name",
    "status",
    "revision",
    "created_at",
    "updated_at",
  ]);
  const spaceId = parseSpaceId(row.space_id, registryInvalid);
  const displayName = parseDisplayName(row.display_name, registryInvalid);
  const status = parseStatus(row.status, registryInvalid);
  const revision = parseRevision(row.revision, registryInvalid);
  if (
    !isTimestamp(row.created_at) ||
    !isTimestamp(row.updated_at) ||
    row.updated_at < row.created_at
  ) {
    throw registryInvalid();
  }
  return Object.freeze({
    spaceId,
    displayName,
    status,
    revision,
    createdAtMs: row.created_at,
    updatedAtMs: row.updated_at,
  });
}

function parseBindingRow(row: BindingRow): AccessCredentialBinding {
  strictRow(row, [
    "credential_key",
    "credential_kind",
    "space_id",
    "role",
    "status",
    "revision",
    "created_at",
    "updated_at",
  ]);
  if (!CREDENTIAL_KEY_PATTERN.test(row.credential_key)) throw registryInvalid();
  const credentialKind = parseCredentialKind(
    row.credential_kind,
    registryInvalid,
  );
  const spaceId = parseSpaceId(row.space_id, registryInvalid);
  const role = parseRole(row.role, registryInvalid);
  const status = parseStatus(row.status, registryInvalid);
  const revision = parseRevision(row.revision, registryInvalid);
  if (
    !isTimestamp(row.created_at) ||
    !isTimestamp(row.updated_at) ||
    row.updated_at < row.created_at
  ) {
    throw registryInvalid();
  }
  return Object.freeze({
    credentialKey: row.credential_key,
    credentialKind,
    spaceId,
    role,
    status,
    revision,
    createdAtMs: row.created_at,
    updatedAtMs: row.updated_at,
  });
}

function parseResolutionRow(row: ResolutionRow): {
  readonly credentialKey: string;
  readonly credentialKind: AccessCredentialKind;
  readonly spaceId: string;
  readonly role: AccessRole;
  readonly bindingStatus: AccessRegistryStatus;
  readonly spaceStatus: AccessRegistryStatus;
} {
  strictRow(row, [
    "credential_key",
    "credential_kind",
    "space_id",
    "role",
    "binding_status",
    "binding_revision",
    "space_status",
    "space_revision",
  ]);
  if (
    !CREDENTIAL_KEY_PATTERN.test(row.credential_key) ||
    !Number.isSafeInteger(row.binding_revision) ||
    row.binding_revision < 1 ||
    !Number.isSafeInteger(row.space_revision) ||
    row.space_revision < 1
  ) {
    throw registryInvalid();
  }
  return Object.freeze({
    credentialKey: row.credential_key,
    credentialKind: parseCredentialKind(row.credential_kind, registryInvalid),
    spaceId: parseSpaceId(row.space_id, registryInvalid),
    role: parseRole(row.role, registryInvalid),
    bindingStatus: parseStatus(row.binding_status, registryInvalid),
    spaceStatus: parseStatus(row.space_status, registryInvalid),
  });
}

function assertInstallAdmin(space: SpaceContext): void {
  try {
    assertSpaceContext(space);
  } catch {
    throw adminRequired();
  }
  const profile = accessRoleProfile("install-admin");
  if (
    space.authority !== profile.authority ||
    space.capabilities.size !== profile.capabilities.length ||
    !profile.capabilities.every((capability) =>
      space.capabilities.has(capability),
    )
  ) {
    throw adminRequired();
  }
}

function strictRequest(
  input: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Readonly<Record<string, unknown>> {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw invalidRequest();
  const record = input as Readonly<Record<string, unknown>>;
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(record);
  if (
    required.some((key) => !Object.hasOwn(record, key)) ||
    keys.some((key) => !allowed.has(key))
  ) {
    throw invalidRequest();
  }
  return record;
}

function strictRow(row: unknown, keys: readonly string[]): void {
  if (row === null || typeof row !== "object" || Array.isArray(row))
    throw registryInvalid();
  const actual = Object.keys(row).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    throw registryInvalid();
  }
}

function parseDisplayName(
  value: unknown,
  error: () => Error = invalidRequest,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value ||
    utf8ByteLength(value) > MAX_DISPLAY_NAME_BYTES
  ) {
    throw error();
  }
  return value;
}

function parseSpaceId(
  value: unknown,
  error: () => Error = invalidRequest,
): string {
  if (typeof value !== "string" || !SPACE_ID_PATTERN.test(value)) throw error();
  return value;
}

function parseRole(
  value: unknown,
  error: () => Error = invalidRequest,
): AccessRole {
  if (
    value !== "interactive" &&
    value !== "ingest" &&
    value !== "session-miner" &&
    value !== "backup" &&
    value !== "install-admin"
  ) {
    throw error();
  }
  return value;
}

function parseStatus(
  value: unknown,
  error: () => Error = invalidRequest,
): AccessRegistryStatus {
  if (value !== "active" && value !== "disabled") throw error();
  return value;
}

function parseRevision(
  value: unknown,
  error: () => Error = invalidRequest,
): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw error();
  return value as number;
}

function parseCredentialKind(
  value: unknown,
  error: () => Error = invalidRequest,
): AccessCredentialKind {
  if (value !== "service-token" && value !== "human") throw error();
  return value;
}

function parseCredentialReference(value: unknown): AccessCredentialReference {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "id,kind"
  ) {
    throw invalidRequest();
  }
  const record = value as Readonly<Record<string, unknown>>;
  const kind = parseCredentialKind(record["kind"]);
  const id = record["id"];
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    utf8ByteLength(id) > MAX_ACCESS_CREDENTIAL_BYTES
  ) {
    throw invalidRequest();
  }
  return Object.freeze({ kind, id });
}

function isTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function credentialUnavailable(): AccessRegistryError {
  return new AccessRegistryError(
    "access-credential-unavailable",
    "Access credential is unavailable",
  );
}

function adminRequired(): AccessRegistryError {
  return new AccessRegistryError(
    "access-registry-admin-required",
    "Installation administrator context is required",
  );
}

function conflict(): AccessRegistryError {
  return new AccessRegistryError(
    "access-registry-conflict",
    "Access registry update conflicted",
  );
}

function registryInvalid(): AccessRegistryError {
  return new AccessRegistryError(
    "access-registry-invalid",
    "Access registry state is invalid",
  );
}

function operationFailed(): AccessRegistryError {
  return new AccessRegistryError(
    "access-registry-operation-failed",
    "Access registry operation failed",
  );
}

function invalidRequest(): TypeError {
  return new TypeError("Access registry request is invalid");
}
