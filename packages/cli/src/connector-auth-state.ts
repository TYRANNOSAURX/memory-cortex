import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

import {
  SecretRefSchema,
  type ScopedSecretStore,
  type SecretRef,
} from "@memory-cortex/contracts";
import type {
  OAuthCredentialMetadata,
  OAuthCredentialMetadataStore,
  PendingOAuthAuthorization,
  PendingOAuthAuthorizationStore,
} from "@memory-cortex/connector-sdk/oauth2";

import type { PersistentCredentialPort } from "./cloudflare-driver.js";
import { cliError } from "./errors.js";
import { acquireNonceLeaseLock } from "./state-store.js";

const MAX_STATE_BYTES = 512 * 1_024;

interface ConnectorAuthState {
  readonly format: "memory-cortex/connector-auth-state";
  readonly version: 2;
  readonly revision: number;
  readonly credentials: Readonly<Record<string, OAuthCredentialMetadata>>;
  readonly pending: Readonly<Record<string, PendingOAuthAuthorization>>;
  readonly ownedSecretRefs: readonly SecretRef[];
}

export class NodeConnectorAuthStateStore
  implements OAuthCredentialMetadataStore, PendingOAuthAuthorizationStore
{
  constructor(private readonly path: string) {}

  async ownedSecretRefs(): Promise<readonly SecretRef[]> {
    return Object.freeze(
      (await this.#read()).ownedSecretRefs.map((ref) =>
        Object.freeze({ ...ref }),
      ),
    );
  }

  async claimSecretRef(rawRef: SecretRef): Promise<void> {
    const ref = checkedSecretRef(rawRef);
    await this.#mutate((current) => ({
      ...current,
      ownedSecretRefs: mergeSecretRefs(current.ownedSecretRefs, [ref]),
    }));
  }

  async releaseSecretRef(rawRef: SecretRef): Promise<void> {
    const ref = checkedSecretRef(rawRef);
    await this.#mutate((current) => {
      const ownedSecretRefs = current.ownedSecretRefs.filter(
        (candidate) => secretRefKey(candidate) !== secretRefKey(ref),
      );
      return ownedSecretRefs.length === current.ownedSecretRefs.length
        ? null
        : { ...current, ownedSecretRefs };
    });
  }

  async removeFile(): Promise<void> {
    await rm(this.path, { force: true });
    await rm(`${this.path}.lock`, { force: true });
  }

  async load(
    connectorInstanceId: string,
  ): Promise<OAuthCredentialMetadata | null> {
    safeId(connectorInstanceId);
    return (await this.#read()).credentials[connectorInstanceId] ?? null;
  }

  async compareAndSwap(
    connectorInstanceId: string,
    expectedRevision: number | null,
    next: OAuthCredentialMetadata,
  ): Promise<boolean> {
    safeId(connectorInstanceId);
    validateMetadata(next, connectorInstanceId);
    return this.#mutate((current) => {
      const prior = current.credentials[connectorInstanceId];
      if ((prior?.revision ?? null) !== expectedRevision) return null;
      return {
        ...current,
        credentials: { ...current.credentials, [connectorInstanceId]: next },
        ownedSecretRefs: mergeSecretRefs(current.ownedSecretRefs, [
          next.accessRef,
          next.refreshRef,
        ]),
      };
    });
  }

  /**
   * Persist an observed provider revocation without retaining provider error
   * detail. The prior secret references remain owned so a later OAuth install
   * can replace and clean them atomically.
   */
  async markReauthRequired(connectorInstanceId: string): Promise<boolean> {
    safeId(connectorInstanceId);
    return this.#mutate((current) => {
      const prior = current.credentials[connectorInstanceId];
      if (prior === undefined || prior.status === "reauth-required")
        return null;
      return {
        ...current,
        credentials: {
          ...current.credentials,
          [connectorInstanceId]: {
            ...prior,
            revision: prior.revision + 1,
            status: "reauth-required",
          },
        },
      };
    });
  }

  async create(pending: PendingOAuthAuthorization): Promise<boolean> {
    validatePending(pending);
    return this.#mutate((current) =>
      current.pending[pending.pendingId] === undefined
        ? {
            ...current,
            pending: { ...current.pending, [pending.pendingId]: pending },
            ownedSecretRefs: mergeSecretRefs(current.ownedSecretRefs, [
              pending.verifierRef,
            ]),
          }
        : null,
    );
  }

  async consume(
    pendingId: string,
    stateHash: string,
  ): Promise<PendingOAuthAuthorization | null> {
    safeId(pendingId);
    if (!/^[a-f0-9]{64}$/.test(stateHash)) return null;
    let consumed: PendingOAuthAuthorization | null = null;
    await this.#mutate((current) => {
      const pending = current.pending[pendingId];
      if (
        pending === undefined ||
        !timingSafeText(pending.stateHash, stateHash)
      )
        return null;
      consumed = pending;
      const nextPending = Object.fromEntries(
        Object.entries(current.pending).filter(([id]) => id !== pendingId),
      );
      return { ...current, pending: nextPending };
    });
    return consumed;
  }

  async discardConnectorPending(
    connectorInstanceId: string,
  ): Promise<readonly PendingOAuthAuthorization[]> {
    safeId(connectorInstanceId);
    const discarded: PendingOAuthAuthorization[] = [];
    await this.#mutate((current) => {
      const pending = Object.fromEntries(
        Object.entries(current.pending).filter(([, value]) => {
          if (value.connectorInstanceId !== connectorInstanceId) return true;
          discarded.push(value);
          return false;
        }),
      );
      return discarded.length === 0 ? null : { ...current, pending };
    });
    return Object.freeze(discarded);
  }

  async #mutate(
    operation: (current: ConnectorAuthState) => ConnectorAuthState | null,
  ): Promise<boolean> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const lock = await acquireNonceLeaseLock({
      path: `${this.path}.lock`,
      attempts: 50,
      delayMs: 20,
      leaseMs: 30_000,
    });
    try {
      const current = await this.#read();
      const candidate = operation(current);
      if (candidate === null) return false;
      await this.#write({ ...candidate, revision: current.revision + 1 });
      return true;
    } finally {
      await lock.release();
    }
  }

  async #read(): Promise<ConnectorAuthState> {
    let handle;
    try {
      handle = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const metadata = await handle.stat();
      if (
        !metadata.isFile() ||
        metadata.nlink !== 1 ||
        (metadata.mode & 0o777) !== 0o600 ||
        metadata.size > MAX_STATE_BYTES
      )
        throw cliError("state-permissions");
      const bytes = Buffer.alloc(metadata.size + 1);
      const read = await handle.read(bytes, 0, bytes.byteLength, 0);
      if (read.bytesRead !== metadata.size) throw cliError("state-invalid");
      return parseState(
        JSON.parse(bytes.subarray(0, read.bytesRead).toString("utf8")),
      );
    } catch (error) {
      if (nodeError(error, "ENOENT")) return emptyState();
      if (error instanceof Error && error.name === "CliRuntimeError")
        throw error;
      throw cliError("state-invalid");
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async #write(state: ConnectorAuthState): Promise<void> {
    const checked = parseState(state);
    const serialized = `${JSON.stringify(checked, null, 2)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_STATE_BYTES)
      throw cliError("state-invalid");
    const temporary = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    let handle;
    try {
      handle = await open(
        temporary,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      await handle.writeFile(serialized, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporary, this.path);
    } catch {
      await handle?.close().catch(() => undefined);
      await rm(temporary, { force: true }).catch(() => undefined);
      throw cliError("state-write-failed", true);
    }
  }
}

export class OsScopedSecretStore implements ScopedSecretStore {
  constructor(
    private readonly installId: string,
    private readonly credentials: PersistentCredentialPort,
    private readonly ownership: NodeConnectorAuthStateStore,
  ) {
    safeId(installId);
  }

  async put(ref: SecretRef, value: Uint8Array): Promise<void> {
    await this.ownership.claimSecretRef(ref);
    await this.credentials.put(connectorSecretKey(this.installId, ref), value);
  }
  get(ref: SecretRef): Promise<Uint8Array> {
    return this.credentials.get(connectorSecretKey(this.installId, ref));
  }
  async delete(ref: SecretRef): Promise<void> {
    await this.credentials.delete(connectorSecretKey(this.installId, ref));
    await this.ownership.releaseSecretRef(ref);
  }
  ownedRefs(): Promise<readonly SecretRef[]> {
    return this.ownership.ownedSecretRefs();
  }
}

export function connectorSecretKey(
  installId: string,
  rawRef: SecretRef,
): string {
  safeId(installId);
  const ref = SecretRefSchema.parse(rawRef);
  const digest = createHash("sha256")
    .update("memory-cortex:connector-secret:v1\0")
    .update(installId)
    .update("\0")
    .update(ref.connectorInstanceId)
    .update("\0")
    .update(ref.provider)
    .update("\0")
    .update(String(ref.credentialVersion))
    .update("\0")
    .update(ref.name)
    .digest("hex");
  return `connector.${digest}`;
}

function emptyState(): ConnectorAuthState {
  return {
    format: "memory-cortex/connector-auth-state",
    version: 2,
    revision: 0,
    credentials: {},
    pending: {},
    ownedSecretRefs: [],
  };
}

function parseState(value: unknown): ConnectorAuthState {
  if (
    !record(value) ||
    value["format"] !== "memory-cortex/connector-auth-state" ||
    (value["version"] !== 1 && value["version"] !== 2) ||
    !Number.isSafeInteger(value["revision"]) ||
    (value["revision"] as number) < 0 ||
    !record(value["credentials"]) ||
    !record(value["pending"])
  )
    throw cliError("state-invalid");
  const expectedKeys =
    value["version"] === 1
      ? "credentials,format,pending,revision,version"
      : "credentials,format,ownedSecretRefs,pending,revision,version";
  if (Object.keys(value).sort().join(",") !== expectedKeys) {
    throw cliError("state-invalid");
  }
  for (const [id, metadata] of Object.entries(value["credentials"]))
    validateMetadata(metadata, id);
  for (const [id, pending] of Object.entries(value["pending"]))
    validatePending(pending, id);
  const pointerRefs = [
    ...Object.values(value["credentials"]).flatMap((credential) => {
      const checked = credential as OAuthCredentialMetadata;
      return [checked.accessRef, checked.refreshRef];
    }),
    ...Object.values(value["pending"]).map(
      (pending) => (pending as PendingOAuthAuthorization).verifierRef,
    ),
  ];
  let ownedSecretRefs: readonly SecretRef[];
  if (value["version"] === 1) {
    ownedSecretRefs = mergeSecretRefs([], pointerRefs);
  } else {
    if (
      !Array.isArray(value["ownedSecretRefs"]) ||
      value["ownedSecretRefs"].length > 4_096
    ) {
      throw cliError("state-invalid");
    }
    ownedSecretRefs = mergeSecretRefs([], value["ownedSecretRefs"]);
    if (ownedSecretRefs.length !== value["ownedSecretRefs"].length) {
      throw cliError("state-invalid");
    }
    const ownedKeys = new Set(ownedSecretRefs.map(secretRefKey));
    if (pointerRefs.some((ref) => !ownedKeys.has(secretRefKey(ref)))) {
      // A live pointer without a corresponding ownership journal entry could
      // make uninstall delete the state file while leaving its secret behind.
      throw cliError("state-invalid");
    }
  }
  return {
    format: "memory-cortex/connector-auth-state",
    version: 2,
    revision: value["revision"] as number,
    credentials: value["credentials"] as Readonly<
      Record<string, OAuthCredentialMetadata>
    >,
    pending: value["pending"] as Readonly<
      Record<string, PendingOAuthAuthorization>
    >,
    ownedSecretRefs,
  };
}

function validateMetadata(value: unknown, connectorInstanceId: string): void {
  if (!record(value)) throw cliError("state-invalid");
  const accessRef = SecretRefSchema.safeParse(value["accessRef"]);
  const refreshRef = SecretRefSchema.safeParse(value["refreshRef"]);
  if (
    Object.keys(value).sort().join(",") !==
      "accessRef,connectorInstanceId,credentialVersion,expiresAt,provider,refreshRef,revision,status" ||
    value["connectorInstanceId"] !== connectorInstanceId ||
    !safeText(value["provider"]) ||
    !Number.isSafeInteger(value["revision"]) ||
    (value["revision"] as number) < 1 ||
    !Number.isSafeInteger(value["credentialVersion"]) ||
    (value["credentialVersion"] as number) < 1 ||
    !accessRef.success ||
    !refreshRef.success ||
    accessRef.data.connectorInstanceId !== connectorInstanceId ||
    refreshRef.data.connectorInstanceId !== connectorInstanceId ||
    accessRef.data.provider !== value["provider"] ||
    refreshRef.data.provider !== value["provider"] ||
    accessRef.data.credentialVersion !== value["credentialVersion"] ||
    refreshRef.data.credentialVersion !== value["credentialVersion"] ||
    accessRef.data.name !== "oauth-access-token" ||
    refreshRef.data.name !== "oauth-refresh-token" ||
    typeof value["expiresAt"] !== "string" ||
    !Number.isFinite(Date.parse(value["expiresAt"])) ||
    (value["status"] !== "ready" && value["status"] !== "reauth-required")
  )
    throw cliError("state-invalid");
}

function validatePending(
  value: unknown,
  expectedPendingId?: string,
): asserts value is PendingOAuthAuthorization {
  if (!record(value)) throw cliError("state-invalid");
  const verifierRef = SecretRefSchema.safeParse(value["verifierRef"]);
  if (
    Object.keys(value).sort().join(",") !==
      "connectorInstanceId,expiresAt,issuedAt,pendingId,provider,redirectUri,stateHash,verifierRef" ||
    !safeText(value["pendingId"]) ||
    (expectedPendingId !== undefined &&
      value["pendingId"] !== expectedPendingId) ||
    !safeText(value["connectorInstanceId"]) ||
    !safeText(value["provider"]) ||
    !/^[a-f0-9]{64}$/.test(String(value["stateHash"])) ||
    !verifierRef.success ||
    verifierRef.data.connectorInstanceId !== value["connectorInstanceId"] ||
    verifierRef.data.provider !== value["provider"] ||
    verifierRef.data.name !==
      `oauth-pkce-verifier:${String(value["pendingId"])}` ||
    typeof value["redirectUri"] !== "string" ||
    !value["redirectUri"].startsWith("http://127.0.0.1:") ||
    typeof value["issuedAt"] !== "string" ||
    typeof value["expiresAt"] !== "string" ||
    !Number.isFinite(Date.parse(value["issuedAt"])) ||
    !Number.isFinite(Date.parse(value["expiresAt"]))
  )
    throw cliError("state-invalid");
}

function checkedSecretRef(value: unknown): SecretRef {
  const parsed = SecretRefSchema.safeParse(value);
  if (!parsed.success) throw cliError("state-invalid");
  return Object.freeze({ ...parsed.data });
}

function mergeSecretRefs(
  current: readonly SecretRef[],
  additions: readonly unknown[],
): readonly SecretRef[] {
  const unique = new Map<string, SecretRef>();
  for (const raw of [...current, ...additions]) {
    const ref = checkedSecretRef(raw);
    unique.set(secretRefKey(ref), ref);
  }
  return Object.freeze(
    [...unique.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, ref]) => ref),
  );
}

function secretRefKey(ref: SecretRef): string {
  return JSON.stringify([
    ref.connectorInstanceId,
    ref.provider,
    ref.credentialVersion,
    ref.name,
  ]);
}

function timingSafeText(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1)
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}
function safeId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value))
    throw cliError("state-invalid");
}
function safeText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1_024;
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nodeError(value: unknown, code: string): boolean {
  return value instanceof Error && "code" in value && value.code === code;
}
