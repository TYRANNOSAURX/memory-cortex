import {
  SecretRefSchema,
  type ConnectorClock as Clock,
  type ConnectorScopedSecretStore as ScopedSecretStore,
  type SecretRef,
} from "./contract.js";

import {
  OAuthCredentialError,
  OAuthCredentialManager,
  type OAuthCredentialMetadata,
  type OAuthCredentialVersionGenerator,
  type OAuthTokenBundle,
} from "./oauth-credentials.js";

export interface OAuthPkceCrypto {
  randomBytes(length: number): Uint8Array;
  sha256(value: Uint8Array): Promise<Uint8Array>;
}

export interface PendingOAuthAuthorization {
  readonly pendingId: string;
  readonly connectorInstanceId: string;
  readonly provider: string;
  readonly stateHash: string;
  readonly verifierRef: SecretRef;
  readonly redirectUri: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface PendingOAuthAuthorizationStore {
  create(pending: PendingOAuthAuthorization): Promise<boolean>;
  /** Atomically returns and removes the exact pending state, or returns null. */
  consume(
    pendingId: string,
    stateHash: string,
  ): Promise<PendingOAuthAuthorization | null>;
}

export interface OAuthAuthorizationCodeClient {
  /** The PKCE verifier is borrowed for this call and must not be retained. */
  exchange(input: {
    readonly code: string;
    readonly verifier: Uint8Array;
    readonly redirectUri: string;
  }): Promise<OAuthTokenBundle>;
}

export interface OAuthPkceServiceOptions {
  readonly connectorInstanceId: string;
  readonly provider: string;
  readonly clientId: string;
  readonly authorizationEndpoint: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly pending: PendingOAuthAuthorizationStore;
  readonly secrets: ScopedSecretStore;
  readonly credentials: OAuthCredentialManager;
  readonly codeClient: OAuthAuthorizationCodeClient;
  readonly versions: OAuthCredentialVersionGenerator;
  readonly ids: { generate(kind: string): string };
  readonly crypto: OAuthPkceCrypto;
  readonly clock: Clock;
  readonly ttlMs?: number;
}

export interface OAuthAuthorizationStart {
  readonly pendingId: string;
  readonly authorizationUrl: string;
  readonly expiresAt: string;
}

const DEFAULT_TTL_MS = 10 * 60_000;

export class OAuthPkceService {
  readonly #options: OAuthPkceServiceOptions;
  readonly #ttlMs: number;
  readonly #authorizationEndpoint: string;
  readonly #redirectUri: string;

  constructor(options: OAuthPkceServiceOptions) {
    requireId(options.connectorInstanceId);
    requireId(options.provider);
    requireBounded(options.clientId, 1, 1_024);
    this.#authorizationEndpoint = requireHttpsEndpoint(
      options.authorizationEndpoint,
    );
    this.#redirectUri = requireRedirectUri(options.redirectUri);
    if (
      options.scopes.length === 0 ||
      options.scopes.length > 64 ||
      new Set(options.scopes).size !== options.scopes.length
    ) {
      throw new OAuthCredentialError("configuration-invalid", false);
    }
    for (const scope of options.scopes) requireBounded(scope, 1, 256);
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    if (
      !Number.isSafeInteger(this.#ttlMs) ||
      this.#ttlMs < 60_000 ||
      this.#ttlMs > 60 * 60_000
    ) {
      throw new OAuthCredentialError("configuration-invalid", false);
    }
    this.#options = options;
  }

  async start(): Promise<OAuthAuthorizationStart> {
    let verifierRandom: Uint8Array | undefined;
    let stateRandom: Uint8Array | undefined;
    let verifier: string;
    let state: string;
    try {
      verifierRandom = safeRandom(this.#options.crypto, 32);
      stateRandom = safeRandom(this.#options.crypto, 32);
      verifier = base64url(verifierRandom);
      state = base64url(stateRandom);
    } finally {
      wipeBytes(verifierRandom);
      wipeBytes(stateRandom);
    }
    if (verifier.length < 43 || state.length < 43) {
      throw new OAuthCredentialError("configuration-invalid", false);
    }
    const verifierBytes = new TextEncoder().encode(verifier);
    const stateBytes = new TextEncoder().encode(state);
    let challenge: string;
    let stateHash: string;
    try {
      challenge = base64url(
        await safeDigest(this.#options.crypto, verifierBytes),
      );
      stateHash = hex(await safeDigest(this.#options.crypto, stateBytes));
    } catch (error) {
      wipeBytes(verifierBytes);
      wipeBytes(stateBytes);
      if (error instanceof OAuthCredentialError) throw error;
      throw new OAuthCredentialError("configuration-invalid", false);
    }
    wipeBytes(stateBytes);
    if (challenge.length !== 43 || !/^[a-f0-9]{64}$/.test(stateHash)) {
      wipeBytes(verifierBytes);
      throw new OAuthCredentialError("configuration-invalid", false);
    }
    let credentialVersion: number;
    let pendingId: string;
    let issuedAtMs: number;
    try {
      credentialVersion = safeVersion(this.#options.versions);
      pendingId = safePendingId(this.#options.ids);
      issuedAtMs = safeNow(this.#options.clock);
    } catch (error) {
      wipeBytes(verifierBytes);
      if (error instanceof OAuthCredentialError) throw error;
      throw new OAuthCredentialError("configuration-invalid", false);
    }
    const verifierRef: SecretRef = {
      connectorInstanceId: this.#options.connectorInstanceId,
      provider: this.#options.provider,
      credentialVersion,
      name: `oauth-pkce-verifier:${pendingId}`,
    };
    const pending = deepFreeze<PendingOAuthAuthorization>({
      pendingId,
      connectorInstanceId: this.#options.connectorInstanceId,
      provider: this.#options.provider,
      stateHash,
      verifierRef,
      redirectUri: this.#redirectUri,
      issuedAt: new Date(issuedAtMs).toISOString(),
      expiresAt: new Date(issuedAtMs + this.#ttlMs).toISOString(),
    });
    try {
      await this.#options.secrets.put(verifierRef, verifierBytes);
      if (!(await this.#options.pending.create(pending))) {
        throw new OAuthCredentialError("credential-state-conflict", true);
      }
    } catch (error) {
      await bestEffortDelete(this.#options.secrets, verifierRef);
      if (error instanceof OAuthCredentialError) throw error;
      throw new OAuthCredentialError("credential-store-failed", true);
    } finally {
      wipeBytes(verifierBytes);
    }
    const url = new URL(this.#authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.#options.clientId);
    url.searchParams.set("redirect_uri", this.#redirectUri);
    url.searchParams.set("scope", this.#options.scopes.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return deepFreeze({
      pendingId,
      authorizationUrl: url.toString(),
      expiresAt: pending.expiresAt,
    });
  }

  async complete(input: {
    readonly pendingId: string;
    readonly state: string;
    readonly code: string;
  }): Promise<OAuthCredentialMetadata> {
    const pendingId = requirePendingId(input.pendingId);
    const state = requireBounded(input.state, 43, 512);
    const code = requireBounded(input.code, 1, 8_192);
    const stateBytes = new TextEncoder().encode(state);
    let stateHash: string;
    try {
      stateHash = hex(await safeDigest(this.#options.crypto, stateBytes));
    } finally {
      wipeBytes(stateBytes);
    }
    const now = safeNow(this.#options.clock);
    let consumed: unknown;
    try {
      consumed = await this.#options.pending.consume(pendingId, stateHash);
    } catch {
      throw new OAuthCredentialError("credential-store-failed", true);
    }
    if (consumed === null) {
      throw new OAuthCredentialError("authentication-required", false);
    }
    const cleanupRef = recoverVerifierRef(consumed, pendingId, this.#options);
    let pending: PendingOAuthAuthorization;
    try {
      pending = parsePending(
        consumed,
        pendingId,
        stateHash,
        this.#options,
        this.#redirectUri,
        now,
        this.#ttlMs,
      );
    } catch {
      if (cleanupRef !== null) {
        await bestEffortDelete(this.#options.secrets, cleanupRef);
      }
      throw new OAuthCredentialError("credential-store-failed", false);
    }
    if (Date.parse(pending.expiresAt) <= now) {
      await bestEffortDelete(this.#options.secrets, pending.verifierRef);
      throw new OAuthCredentialError("authentication-required", false);
    }
    let verifier: Uint8Array | undefined;
    try {
      verifier = await this.#options.secrets.get(pending.verifierRef);
      if (!(verifier instanceof Uint8Array) || verifier.byteLength !== 43) {
        throw new OAuthCredentialError("credential-store-failed", false);
      }
    } catch {
      wipeBytes(verifier);
      await bestEffortDelete(this.#options.secrets, pending.verifierRef);
      throw new OAuthCredentialError("credential-store-failed", true);
    }
    try {
      let bundle: OAuthTokenBundle;
      try {
        bundle = await this.#options.codeClient.exchange({
          code,
          verifier,
          redirectUri: this.#redirectUri,
        });
      } catch (error) {
        if (error instanceof OAuthCredentialError) throw error;
        throw new OAuthCredentialError("refresh-failed", true);
      }
      // Keep the pending verifier owned until credential installation settles.
      // Returning the raw promise would enter `finally` concurrently with the
      // install and create needless state-store lock contention.
      return await this.#options.credentials.install(bundle);
    } finally {
      wipeBytes(verifier);
      await bestEffortDelete(this.#options.secrets, pending.verifierRef);
    }
  }
}

function parsePending(
  value: unknown,
  pendingId: string,
  expectedStateHash: string,
  options: OAuthPkceServiceOptions,
  redirectUri: string,
  now: number,
  ttlMs: number,
): PendingOAuthAuthorization {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("invalid pending authorization");
  }
  const expectedKeys = [
    "connectorInstanceId",
    "expiresAt",
    "issuedAt",
    "pendingId",
    "provider",
    "redirectUri",
    "stateHash",
    "verifierRef",
  ];
  const keys = Reflect.ownKeys(value);
  if (
    keys.some((key) => typeof key !== "string") ||
    (keys as string[]).sort().join("\0") !== expectedKeys.join("\0")
  ) {
    throw new TypeError("invalid pending authorization");
  }
  const record = value as Readonly<Record<string, unknown>>;
  const storedPendingId = record["pendingId"];
  const connectorInstanceId = record["connectorInstanceId"];
  const provider = record["provider"];
  const stateHash = record["stateHash"];
  const storedRedirectUri = record["redirectUri"];
  const issuedAt = record["issuedAt"];
  const expiresAt = record["expiresAt"];
  const verifierRef = SecretRefSchema.safeParse(record["verifierRef"]);
  const issuedAtMs =
    typeof issuedAt === "string" ? Date.parse(issuedAt) : Number.NaN;
  const expiresAtMs =
    typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
  if (
    storedPendingId !== pendingId ||
    connectorInstanceId !== options.connectorInstanceId ||
    provider !== options.provider ||
    stateHash !== expectedStateHash ||
    !/^[a-f0-9]{64}$/.test(String(stateHash)) ||
    storedRedirectUri !== redirectUri ||
    !Number.isFinite(issuedAtMs) ||
    !Number.isFinite(expiresAtMs) ||
    issuedAtMs > now ||
    expiresAtMs <= issuedAtMs ||
    expiresAtMs - issuedAtMs !== ttlMs ||
    !verifierRef.success ||
    verifierRef.data.connectorInstanceId !== options.connectorInstanceId ||
    verifierRef.data.provider !== options.provider ||
    verifierRef.data.name !== `oauth-pkce-verifier:${pendingId}`
  ) {
    throw new TypeError("invalid pending authorization");
  }
  return deepFreeze({
    pendingId: storedPendingId,
    connectorInstanceId,
    provider,
    stateHash,
    verifierRef: verifierRef.data,
    redirectUri: storedRedirectUri,
    issuedAt: new Date(issuedAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
  });
}

function recoverVerifierRef(
  value: unknown,
  pendingId: string,
  options: OAuthPkceServiceOptions,
): SecretRef | null {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return null;
    }
    const parsed = SecretRefSchema.safeParse(
      (value as Readonly<Record<string, unknown>>)["verifierRef"],
    );
    if (
      !parsed.success ||
      parsed.data.connectorInstanceId !== options.connectorInstanceId ||
      parsed.data.provider !== options.provider ||
      parsed.data.name !== `oauth-pkce-verifier:${pendingId}`
    ) {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

function requireHttpsEndpoint(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  if (
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0
  ) {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  return url.toString();
}

function requireRedirectUri(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  const loopback =
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]" ||
      url.hostname === "localhost");
  if (
    (!loopback && url.protocol !== "https:") ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0
  ) {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  return url.toString();
}

function requirePendingId(value: string): string {
  if (!/^oauth-pending:[a-zA-Z0-9._:-]{8,255}$/.test(value)) {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  return value;
}

function requireId(value: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(value)) {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
}

function requireBounded(
  value: string,
  minimum: number,
  maximum: number,
): string {
  if (
    value.length < minimum ||
    value.length > maximum ||
    value.includes("\u0000") ||
    value.includes("\r") ||
    value.includes("\n")
  ) {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  return value;
}

function base64url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function safeRandom(crypto: OAuthPkceCrypto, length: number): Uint8Array {
  let value: unknown;
  try {
    value = crypto.randomBytes(length);
  } catch {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  if (!(value instanceof Uint8Array) || value.byteLength !== length) {
    wipeBytes(value);
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  return value;
}

function safeVersion(versions: OAuthCredentialVersionGenerator): number {
  let value: number;
  try {
    value = versions.generate();
  } catch {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  return value;
}

function safePendingId(ids: OAuthPkceServiceOptions["ids"]): string {
  try {
    return requirePendingId(ids.generate("oauth-pending"));
  } catch (error) {
    if (error instanceof OAuthCredentialError) throw error;
    throw new OAuthCredentialError("configuration-invalid", false);
  }
}

function safeNow(clock: Clock): number {
  let milliseconds: number;
  try {
    milliseconds = clock.now().getTime();
  } catch {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  if (!Number.isFinite(milliseconds)) {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  return milliseconds;
}

async function safeDigest(
  crypto: OAuthPkceCrypto,
  value: Uint8Array,
): Promise<Uint8Array> {
  let digest: Uint8Array;
  try {
    digest = await crypto.sha256(value);
  } catch {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  if (!(digest instanceof Uint8Array) || digest.byteLength !== 32) {
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  return digest;
}

function hex(value: Uint8Array): string {
  return [...value].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function bestEffortDelete(
  secrets: ScopedSecretStore,
  ref: SecretRef,
): Promise<void> {
  try {
    await secrets.delete(ref);
  } catch {
    // Expired verifier cleanup is repaired separately and never leaks detail.
  }
}

function wipeBytes(value: unknown): void {
  if (!(value instanceof Uint8Array)) return;
  try {
    Uint8Array.prototype.fill.call(value, 0);
  } catch {
    // Detached or hostile buffers must not replace fixed OAuth failures.
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
