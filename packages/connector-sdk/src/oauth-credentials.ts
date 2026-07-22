import {
  AuthStateSchema,
  SecretRefSchema,
  type AuthState,
  type ConnectorClock as Clock,
  type ConnectorScopedSecretStore as ScopedSecretStore,
  type SecretRef,
} from "./contract.js";

export type OAuthCredentialErrorCode =
  | "authentication-required"
  | "configuration-invalid"
  | "credential-state-conflict"
  | "credential-store-failed"
  | "refresh-failed"
  | "token-invalid";

const ERROR_MESSAGES: Readonly<Record<OAuthCredentialErrorCode, string>> = {
  "authentication-required": "Connector authorization is required",
  "configuration-invalid": "OAuth credential configuration is invalid",
  "credential-state-conflict": "OAuth credential state changed concurrently",
  "credential-store-failed": "OAuth credential storage failed",
  "refresh-failed": "OAuth credential refresh failed",
  "token-invalid": "OAuth provider returned an invalid token",
};

export class OAuthCredentialError extends Error {
  constructor(
    readonly code: OAuthCredentialErrorCode,
    readonly retryable: boolean,
  ) {
    super(ERROR_MESSAGES[code]);
    this.name = "OAuthCredentialError";
    Object.freeze(this);
  }
}

export interface OAuthCredentialMetadata {
  readonly connectorInstanceId: string;
  readonly provider: string;
  readonly revision: number;
  readonly credentialVersion: number;
  readonly accessRef: SecretRef;
  readonly refreshRef: SecretRef;
  readonly expiresAt: string;
  readonly status: "ready" | "reauth-required";
}

export interface OAuthCredentialMetadataStore {
  load(connectorInstanceId: string): Promise<OAuthCredentialMetadata | null>;
  compareAndSwap(
    connectorInstanceId: string,
    expectedRevision: number | null,
    next: OAuthCredentialMetadata,
  ): Promise<boolean>;
}

/** Returned token arrays transfer ownership to the manager and are zeroed. */
export interface OAuthTokenBundle {
  readonly accessToken: Uint8Array;
  readonly refreshToken: Uint8Array;
  readonly expiresAt: string;
}

export interface OAuthRefreshClient {
  /** The refresh token is borrowed for this call and must not be retained. */
  refresh(refreshToken: Uint8Array): Promise<OAuthTokenBundle>;
}

/** Must return a globally collision-resistant positive safe integer. */
export interface OAuthCredentialVersionGenerator {
  generate(): number;
}

export interface OAuthCredentialManagerOptions {
  readonly connectorInstanceId: string;
  readonly provider: string;
  readonly secrets: ScopedSecretStore;
  readonly metadata: OAuthCredentialMetadataStore;
  readonly refreshClient: OAuthRefreshClient;
  readonly versions: OAuthCredentialVersionGenerator;
  readonly clock: Clock;
  readonly refreshSkewMs?: number;
}

const DEFAULT_REFRESH_SKEW_MS = 60_000;
const MIN_TOKEN_BYTES = 8;
const MAX_TOKEN_BYTES = 256 * 1_024;

export class OAuthCredentialManager {
  readonly #options: OAuthCredentialManagerOptions;
  readonly #refreshSkewMs: number;
  #refreshing: Promise<OAuthCredentialMetadata> | null = null;

  constructor(options: OAuthCredentialManagerOptions) {
    requireId(options.connectorInstanceId);
    requireId(options.provider);
    this.#options = options;
    this.#refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    if (
      !Number.isSafeInteger(this.#refreshSkewMs) ||
      this.#refreshSkewMs < 0 ||
      this.#refreshSkewMs > 24 * 60 * 60 * 1_000
    ) {
      throw oauthError("configuration-invalid");
    }
  }

  async install(bundle: OAuthTokenBundle): Promise<OAuthCredentialMetadata> {
    try {
      const current = await this.#safeLoad();
      const expectedRevision = current?.revision ?? null;
      return await this.#commitBundle(
        bundle,
        expectedRevision,
        current,
        "interactive-install",
      );
    } finally {
      // Ownership transfers on entry, including when metadata loading fails
      // before the normal commit path can inspect the bundle.
      zeroTokenBundle(bundle);
    }
  }

  async authState(): Promise<AuthState> {
    const current = await this.#safeLoad();
    if (current === null || current.status !== "ready") {
      return deepFreeze({
        status: "reauth-required",
        secretRefs: [],
        metadata: {},
      });
    }
    return deepFreeze(
      AuthStateSchema.parse({
        status: "ready",
        secretRefs: [current.accessRef, current.refreshRef],
        metadata: {
          provider: current.provider,
          credentialVersion: current.credentialVersion,
          expiresAt: current.expiresAt,
        },
      }),
    );
  }

  /** Returns a fresh caller-owned buffer that the caller must zero. */
  async accessToken(): Promise<Uint8Array> {
    let metadata = await this.ensureFresh();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let token: Uint8Array | undefined;
      try {
        // SecretStore.get transfers ownership of a fresh buffer to this caller;
        // accessToken transfers that ownership once more to its caller.
        token = await this.#options.secrets.get(metadata.accessRef);
        assertToken(token);
        return token;
      } catch {
        zeroBytes(token);
        if (attempt === 0) {
          const winner = await this.#safeLoad();
          if (
            winner !== null &&
            winner.status === "ready" &&
            winner.revision > metadata.revision
          ) {
            metadata = needsRefresh(
              winner,
              this.#options.clock,
              this.#refreshSkewMs,
            )
              ? await this.ensureFresh()
              : winner;
            continue;
          }
        }
        throw oauthError("credential-store-failed", true);
      }
    }
    throw oauthError("credential-store-failed", true);
  }

  async ensureFresh(): Promise<OAuthCredentialMetadata> {
    const current = await this.#safeLoad();
    if (current === null || current.status !== "ready") {
      throw oauthError("authentication-required", false);
    }
    if (!needsRefresh(current, this.#options.clock, this.#refreshSkewMs)) {
      return current;
    }
    if (this.#refreshing !== null) return this.#refreshing;
    const pending = this.#refresh(current).finally(() => {
      if (this.#refreshing === pending) this.#refreshing = null;
    });
    this.#refreshing = pending;
    return pending;
  }

  async #refresh(
    initial: OAuthCredentialMetadata,
  ): Promise<OAuthCredentialMetadata> {
    let current = initial;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let refreshToken: Uint8Array | undefined;
      try {
        refreshToken = await this.#options.secrets.get(current.refreshRef);
        assertToken(refreshToken);
      } catch {
        zeroBytes(refreshToken);
        if (attempt === 0) {
          const winner = await this.#safeLoad();
          if (
            winner !== null &&
            winner.status === "ready" &&
            winner.revision > current.revision
          ) {
            if (
              !needsRefresh(winner, this.#options.clock, this.#refreshSkewMs)
            ) {
              return winner;
            }
            current = winner;
            continue;
          }
        }
        throw oauthError("credential-store-failed", true);
      }
      let bundle: OAuthTokenBundle;
      try {
        bundle = await this.#options.refreshClient.refresh(refreshToken);
      } catch (error) {
        if (error instanceof OAuthCredentialError) throw error;
        throw oauthError("refresh-failed", true);
      } finally {
        zeroBytes(refreshToken);
      }
      return this.#commitBundle(bundle, current.revision, current, "refresh");
    }
    throw oauthError("credential-store-failed", true);
  }

  async #commitBundle(
    bundle: OAuthTokenBundle,
    expectedRevision: number | null,
    prior: OAuthCredentialMetadata | null,
    operation: "interactive-install" | "refresh",
  ): Promise<OAuthCredentialMetadata> {
    let access: unknown;
    let refresh: unknown;
    let expiresAtValue: unknown;
    let candidateRefs: readonly SecretRef[] = [];
    try {
      try {
        const record = bundle as unknown as Readonly<Record<string, unknown>>;
        access = record["accessToken"];
        refresh = record["refreshToken"];
        expiresAtValue = record["expiresAt"];
      } catch {
        throw oauthError("token-invalid", false);
      }
      assertToken(access);
      assertToken(refresh);
      const expiresAt = requireFutureTimestamp(
        expiresAtValue,
        this.#options.clock,
      );
      const credentialVersion = this.#options.versions.generate();
      if (
        !Number.isSafeInteger(credentialVersion) ||
        credentialVersion <= 0 ||
        credentialVersion === prior?.credentialVersion
      ) {
        throw oauthError("configuration-invalid", false);
      }
      const accessRef = secretRef(
        this.#options,
        credentialVersion,
        "oauth-access-token",
      );
      const refreshRef = secretRef(
        this.#options,
        credentialVersion,
        "oauth-refresh-token",
      );
      candidateRefs = [accessRef, refreshRef];
      try {
        await this.#options.secrets.put(accessRef, access);
        await this.#options.secrets.put(refreshRef, refresh);
      } catch {
        await this.#cleanup(candidateRefs);
        throw oauthError("credential-store-failed", true);
      }
      const next = deepFreeze<OAuthCredentialMetadata>({
        connectorInstanceId: this.#options.connectorInstanceId,
        provider: this.#options.provider,
        revision: (prior?.revision ?? 0) + 1,
        credentialVersion,
        accessRef,
        refreshRef,
        expiresAt,
        status: "ready",
      });
      let committed = false;
      try {
        committed = await this.#options.metadata.compareAndSwap(
          this.#options.connectorInstanceId,
          expectedRevision,
          next,
        );
      } catch {
        await this.#cleanup(candidateRefs);
        throw oauthError("credential-store-failed", true);
      }
      if (!committed) {
        const winner = await this.#safeLoad();
        const collidedWithWinner =
          winner !== null &&
          (sameSecretRef(winner.accessRef, accessRef) ||
            sameSecretRef(winner.refreshRef, refreshRef));
        if (!collidedWithWinner) await this.#cleanup(candidateRefs);
        if (
          operation === "refresh" &&
          winner !== null &&
          winner.status === "ready" &&
          !collidedWithWinner
        ) {
          return winner;
        }
        throw oauthError("credential-state-conflict", true);
      }
      if (prior !== null) {
        await this.#cleanup([prior.accessRef, prior.refreshRef]);
      }
      return next;
    } finally {
      zeroBytes(access);
      zeroBytes(refresh);
    }
  }

  async #safeLoad(): Promise<OAuthCredentialMetadata | null> {
    let value: OAuthCredentialMetadata | null;
    try {
      value = await this.#options.metadata.load(
        this.#options.connectorInstanceId,
      );
    } catch {
      throw oauthError("credential-store-failed", true);
    }
    if (value === null) return null;
    return validateMetadata(value, this.#options);
  }

  async #cleanup(refs: readonly SecretRef[]): Promise<void> {
    await Promise.all(
      refs.map(async (ref) => {
        try {
          await this.#options.secrets.delete(ref);
        } catch {
          // Stale encrypted versions are a doctor/repair concern, not a reason
          // to roll back a committed metadata pointer.
        }
      }),
    );
  }
}

function validateMetadata(
  value: unknown,
  options: OAuthCredentialManagerOptions,
): OAuthCredentialMetadata {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new TypeError("invalid metadata");
    }
    const expectedKeys = [
      "accessRef",
      "connectorInstanceId",
      "credentialVersion",
      "expiresAt",
      "provider",
      "refreshRef",
      "revision",
      "status",
    ];
    const keys = Reflect.ownKeys(value);
    if (
      keys.some((key) => typeof key !== "string") ||
      (keys as string[]).sort().join("\0") !== expectedKeys.join("\0")
    ) {
      throw new TypeError("invalid metadata");
    }
    const record = value as Readonly<Record<string, unknown>>;
    const connectorInstanceId = record["connectorInstanceId"];
    const provider = record["provider"];
    const revision = record["revision"];
    const credentialVersion = record["credentialVersion"];
    const expiresAt = record["expiresAt"];
    const status = record["status"];
    const accessRef = SecretRefSchema.safeParse(record["accessRef"]);
    const refreshRef = SecretRefSchema.safeParse(record["refreshRef"]);
    if (
      connectorInstanceId !== options.connectorInstanceId ||
      provider !== options.provider ||
      !Number.isSafeInteger(revision) ||
      Number(revision) <= 0 ||
      !Number.isSafeInteger(credentialVersion) ||
      Number(credentialVersion) <= 0 ||
      typeof expiresAt !== "string" ||
      !Number.isFinite(Date.parse(expiresAt)) ||
      (status !== "ready" && status !== "reauth-required") ||
      !accessRef.success ||
      !refreshRef.success ||
      accessRef.data.connectorInstanceId !== options.connectorInstanceId ||
      refreshRef.data.connectorInstanceId !== options.connectorInstanceId ||
      accessRef.data.provider !== options.provider ||
      refreshRef.data.provider !== options.provider ||
      accessRef.data.credentialVersion !== credentialVersion ||
      refreshRef.data.credentialVersion !== credentialVersion ||
      accessRef.data.name !== "oauth-access-token" ||
      refreshRef.data.name !== "oauth-refresh-token"
    ) {
      throw new TypeError("invalid metadata");
    }
    return deepFreeze({
      connectorInstanceId,
      provider,
      revision: Number(revision),
      credentialVersion: Number(credentialVersion),
      accessRef: accessRef.data,
      refreshRef: refreshRef.data,
      expiresAt: new Date(Date.parse(expiresAt)).toISOString(),
      status,
    });
  } catch {
    throw oauthError("credential-store-failed", false);
  }
}

function needsRefresh(
  metadata: OAuthCredentialMetadata,
  clock: Clock,
  skewMs: number,
): boolean {
  return Date.parse(metadata.expiresAt) - clock.now().getTime() <= skewMs;
}

function requireFutureTimestamp(value: unknown, clock: Clock): string {
  if (typeof value !== "string") throw oauthError("token-invalid", false);
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || milliseconds <= clock.now().getTime()) {
    throw oauthError("token-invalid", false);
  }
  return new Date(milliseconds).toISOString();
}

function assertToken(value: unknown): asserts value is Uint8Array {
  if (
    !(value instanceof Uint8Array) ||
    value.byteLength < MIN_TOKEN_BYTES ||
    value.byteLength > MAX_TOKEN_BYTES
  ) {
    throw oauthError("token-invalid", false);
  }
}

function secretRef(
  options: OAuthCredentialManagerOptions,
  credentialVersion: number,
  name: string,
): SecretRef {
  return SecretRefSchema.parse({
    connectorInstanceId: options.connectorInstanceId,
    provider: options.provider,
    credentialVersion,
    name,
  });
}

function sameSecretRef(left: SecretRef, right: SecretRef): boolean {
  return (
    left.connectorInstanceId === right.connectorInstanceId &&
    left.provider === right.provider &&
    left.credentialVersion === right.credentialVersion &&
    left.name === right.name
  );
}

function requireId(value: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(value)) {
    throw oauthError("configuration-invalid");
  }
}

function zeroBytes(value: unknown): void {
  if (!(value instanceof Uint8Array)) return;
  try {
    Uint8Array.prototype.fill.call(value, 0);
  } catch {
    // Detached or hostile buffers must not replace the fixed outward result.
  }
}

function zeroTokenBundle(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const key of ["accessToken", "refreshToken"] as const) {
    try {
      zeroBytes((value as Readonly<Record<string, unknown>>)[key]);
    } catch {
      // A hostile getter must not replace the fixed outward failure.
    }
  }
}

function oauthError(
  code: OAuthCredentialErrorCode,
  retryable = false,
): OAuthCredentialError {
  return new OAuthCredentialError(code, retryable);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
