import {
  createAuthenticatedPrincipal,
  createSpaceContext,
  type AuthInput,
  type AuthProvider,
  type AuthenticatedPrincipal,
  type Authority,
  type Capability,
  type SpaceContext,
} from "@memory-cortex/contracts";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export interface CloudflareAccessClaims {
  readonly iss: string;
  readonly aud: string | readonly string[];
  readonly sub: string;
  readonly exp: number;
  readonly type: "app";
  readonly nbf?: number;
  readonly iat: number;
  readonly email?: string;
  readonly common_name?: string;
  readonly [claim: string]: unknown;
}

export type AccessCredentialKind = "human" | "service-token";

export interface VerifiedAccessCredential {
  readonly kind: AccessCredentialKind;
  readonly id: string;
}

const MAX_ACCESS_CREDENTIAL_BYTES = 4_096;

/** Derives one unambiguous credential only from already signature-verified claims. */
export function verifiedAccessCredential(
  claims: CloudflareAccessClaims,
): VerifiedAccessCredential {
  if (claims.type !== "app" || typeof claims.sub !== "string")
    throw new TypeError("Cloudflare Access credential claims are invalid");
  if (claims.sub === "") {
    if (
      !boundedCredentialId(claims.common_name) ||
      claims.email !== undefined ||
      claims["identity_nonce"] !== undefined
    ) {
      throw new TypeError("Cloudflare Access credential claims are ambiguous");
    }
    return Object.freeze({ kind: "service-token", id: claims.common_name });
  }
  if (!boundedCredentialId(claims.sub) || claims.common_name !== undefined) {
    throw new TypeError("Cloudflare Access credential claims are ambiguous");
  }
  return Object.freeze({ kind: "human", id: claims.sub });
}

function boundedCredentialId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    new TextEncoder().encode(value).byteLength <= MAX_ACCESS_CREDENTIAL_BYTES
  );
}

export interface AccessJwkProvider {
  get(kid: string): Promise<JsonWebKey | null>;
}

export interface CloudflareAccessJwtVerifierOptions {
  readonly issuer: string;
  readonly audience: string;
  readonly clockSkewSeconds?: number;
  readonly now?: () => number;
}

function base64UrlBytes(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value))
    throw new TypeError("JWT segment is not base64url");
  const padded = `${value.replaceAll("-", "+").replaceAll("_", "/")}${"=".repeat((4 - (value.length % 4)) % 4)}`;
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1)
    bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function parseSegment(
  value: string,
  label: string,
): Readonly<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(decoder.decode(base64UrlBytes(value))) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new TypeError(`${label} must be a JSON object`);
    }
    return parsed as Readonly<Record<string, unknown>>;
  } catch (error) {
    throw new TypeError(`Invalid JWT ${label}`, { cause: error });
  }
}

function normalizeIssuer(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw new TypeError(
      "Cloudflare Access issuer must be an HTTPS origin without credentials, path, query, or fragment",
    );
  }
  return url.origin;
}

export class CloudflareAccessJwtVerifier {
  readonly #keys: AccessJwkProvider;
  readonly #issuer: string;
  readonly #audience: string;
  readonly #clockSkew: number;
  readonly #now: () => number;

  constructor(
    keys: AccessJwkProvider,
    options: CloudflareAccessJwtVerifierOptions,
  ) {
    this.#keys = keys;
    this.#issuer = normalizeIssuer(options.issuer);
    if (!options.audience.trim())
      throw new TypeError("Cloudflare Access audience is required");
    this.#audience = options.audience;
    this.#clockSkew = options.clockSkewSeconds ?? 30;
    if (
      !Number.isFinite(this.#clockSkew) ||
      this.#clockSkew < 0 ||
      this.#clockSkew > 300
    ) {
      throw new RangeError("JWT clock skew must be between 0 and 300 seconds");
    }
    this.#now = options.now ?? (() => Date.now() / 1_000);
  }

  async verify(jwt: string): Promise<CloudflareAccessClaims> {
    const segments = jwt.split(".");
    if (segments.length !== 3 || segments.some((part) => !part))
      throw new TypeError("Malformed Cloudflare Access JWT");
    const [encodedHeader, encodedPayload, encodedSignature] = segments as [
      string,
      string,
      string,
    ];
    const header = parseSegment(encodedHeader, "header");
    if (
      header["alg"] !== "RS256" ||
      typeof header["kid"] !== "string" ||
      !header["kid"] ||
      (header["typ"] !== undefined && header["typ"] !== "JWT")
    ) {
      throw new TypeError(
        "Cloudflare Access JWT must use RS256 and include a key ID",
      );
    }
    const jwk = await this.#keys.get(header["kid"]);
    if (
      !jwk ||
      jwk.kty !== "RSA" ||
      (jwk.alg !== undefined && jwk.alg !== "RS256") ||
      (jwk.use !== undefined && jwk.use !== "sig")
    ) {
      throw new TypeError(
        "Cloudflare Access JWT signing key is unavailable or invalid",
      );
    }
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const signed = new TextEncoder().encode(
      `${encodedHeader}.${encodedPayload}`,
    );
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      base64UrlBytes(encodedSignature).buffer,
      signed,
    );
    if (!valid)
      throw new TypeError("Cloudflare Access JWT signature is invalid");

    const payload = parseSegment(encodedPayload, "payload");
    const audiences =
      typeof payload["aud"] === "string"
        ? [payload["aud"]]
        : Array.isArray(payload["aud"]) &&
            payload["aud"].every((item) => typeof item === "string")
          ? payload["aud"]
          : [];
    if (
      payload["iss"] !== this.#issuer ||
      !audiences.includes(this.#audience) ||
      typeof payload["sub"] !== "string" ||
      payload["type"] !== "app" ||
      typeof payload["exp"] !== "number" ||
      !Number.isInteger(payload["exp"]) ||
      typeof payload["iat"] !== "number" ||
      !Number.isInteger(payload["iat"])
    ) {
      throw new TypeError("Cloudflare Access JWT required claims are invalid");
    }
    const now = this.#now();
    if (payload["exp"] <= now - this.#clockSkew)
      throw new TypeError("Cloudflare Access JWT has expired");
    if (
      payload["nbf"] !== undefined &&
      (typeof payload["nbf"] !== "number" ||
        !Number.isInteger(payload["nbf"]) ||
        payload["nbf"] > now + this.#clockSkew)
    ) {
      throw new TypeError("Cloudflare Access JWT is not active");
    }
    if (payload["iat"] > now + this.#clockSkew) {
      throw new TypeError("Cloudflare Access JWT issue time is invalid");
    }
    const claims = payload as unknown as CloudflareAccessClaims;
    verifiedAccessCredential(claims);
    return claims;
  }
}

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export class RemoteCloudflareAccessJwks implements AccessJwkProvider {
  readonly #certsUrl: URL;
  readonly #fetch: FetchLike;
  readonly #cacheTtlMs: number;
  #cached = new Map<string, JsonWebKey>();
  #expiresAt = 0;
  #refreshing: Promise<void> | null = null;

  constructor(
    issuer: string,
    options?: { readonly fetch?: FetchLike; readonly cacheTtlMs?: number },
  ) {
    const origin = normalizeIssuer(issuer);
    const host = new URL(origin).hostname;
    if (
      !host.endsWith(".cloudflareaccess.com") ||
      host === "cloudflareaccess.com"
    ) {
      throw new TypeError(
        "Remote Access JWKS issuer must use a cloudflareaccess.com team domain",
      );
    }
    this.#certsUrl = new URL("/cdn-cgi/access/certs", origin);
    const fetcher = options?.fetch ?? globalThis.fetch;
    // Cloudflare's native fetch rejects a class instance as its receiver.
    // Keep the callable lexical so invoking this.#fetch never rebinds it.
    this.#fetch = (input, init) => fetcher(input, init);
    this.#cacheTtlMs = options?.cacheTtlMs ?? 5 * 60 * 1_000;
  }

  async get(kid: string): Promise<JsonWebKey | null> {
    if (Date.now() >= this.#expiresAt || !this.#cached.has(kid)) {
      const refresh = this.#refreshing ?? this.#startRefresh();
      await refresh;
    }
    return this.#cached.get(kid) ?? null;
  }

  #startRefresh(): Promise<void> {
    const refresh = this.#refresh().finally(() => {
      if (this.#refreshing === refresh) this.#refreshing = null;
    });
    this.#refreshing = refresh;
    return refresh;
  }

  async #refresh(): Promise<void> {
    const response = await this.#fetch(this.#certsUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      // Workers deliberately does not implement redirect:"error". Manual is
      // equivalent here because every non-2xx response is rejected below.
      redirect: "manual",
    });
    if (!response.ok)
      throw new Error(
        `Cloudflare Access JWKS fetch failed with HTTP ${response.status}`,
      );
    const body = (await response.json()) as unknown;
    if (
      typeof body !== "object" ||
      body === null ||
      !("keys" in body) ||
      !Array.isArray(body.keys)
    ) {
      throw new TypeError("Cloudflare Access JWKS response is malformed");
    }
    const next = new Map<string, JsonWebKey>();
    for (const candidate of body.keys) {
      if (
        typeof candidate === "object" &&
        candidate !== null &&
        "kid" in candidate &&
        typeof candidate.kid === "string" &&
        candidate.kid &&
        "kty" in candidate &&
        candidate.kty === "RSA"
      ) {
        next.set(candidate.kid, candidate as JsonWebKey);
      }
    }
    if (next.size === 0)
      throw new TypeError(
        "Cloudflare Access JWKS contains no RSA signing keys",
      );
    this.#cached = next;
    this.#expiresAt = Date.now() + this.#cacheTtlMs;
  }
}

export interface ResolvedAccessIdentity {
  readonly principalId: string;
  readonly subject: string;
  readonly authority: Authority;
  readonly capabilities: readonly Capability[];
  readonly spaceId: string;
}

export class CloudflareAccessAuthProvider implements AuthProvider {
  readonly #verifier: CloudflareAccessJwtVerifier;
  readonly #resolver: (
    claims: CloudflareAccessClaims,
  ) => Promise<ResolvedAccessIdentity> | ResolvedAccessIdentity;
  readonly #spaces = new WeakMap<
    AuthenticatedPrincipal,
    Omit<ResolvedAccessIdentity, "subject">
  >();

  constructor(
    verifier: CloudflareAccessJwtVerifier,
    resolver: (
      claims: CloudflareAccessClaims,
    ) => Promise<ResolvedAccessIdentity> | ResolvedAccessIdentity,
  ) {
    this.#verifier = verifier;
    this.#resolver = resolver;
  }

  async authenticate(input: AuthInput): Promise<AuthenticatedPrincipal> {
    if (input.kind !== "bearer" || !input.credential)
      throw new TypeError("A Cloudflare Access bearer assertion is required");
    const claims = await this.#verifier.verify(input.credential);
    const resolved = await this.#resolver(claims);
    const principal = createAuthenticatedPrincipal({
      principalId: resolved.principalId,
      subject: resolved.subject,
      authority: resolved.authority,
      capabilities: resolved.capabilities,
    });
    this.#spaces.set(principal, resolved);
    return principal;
  }

  async resolveSpace(principal: AuthenticatedPrincipal): Promise<SpaceContext> {
    const resolved = this.#spaces.get(principal);
    if (!resolved)
      throw new TypeError(
        "Principal was not authenticated by this provider instance",
      );
    return createSpaceContext({
      spaceId: resolved.spaceId,
      principalId: principal.principalId,
      authority: principal.authority,
      capabilities: [...principal.capabilities],
    });
  }
}

/** Header-only by design. Cloudflare documents the cookie as non-guaranteed. */
export function getCloudflareAccessAssertion(headers: Headers): string {
  const value = headers.get("cf-access-jwt-assertion");
  if (!value || value.includes(","))
    throw new TypeError(
      "Exactly one Cf-Access-Jwt-Assertion header is required",
    );
  return value;
}
