import {
  assertSpaceContext,
  type SpaceContext,
} from "@memory-cortex/contracts";
import {
  DASHBOARD_PROTOCOL_VERSION,
  type DashboardBootstrapResponse,
  type DashboardErrorCode,
  type DashboardErrorResponse,
  type DashboardOverview,
  type DashboardSearchInput,
  type DashboardSearchResponse,
} from "./types.js";
import { parseDashboardBootstrap, parseDashboardSearch } from "./validation.js";

const API_PREFIX = "/dashboard/v1";
const BOOTSTRAP_PATH = `${API_PREFIX}/bootstrap`;
const SEARCH_PATH = `${API_PREFIX}/search`;
const MAX_REQUEST_BYTES = 4_096;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

export const DASHBOARD_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "font-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

export interface DashboardIdentity {
  readonly space: SpaceContext;
  readonly displayName: string;
}

export interface DashboardAuthenticator {
  authenticate(request: Request): Promise<DashboardIdentity>;
}

export interface DashboardDataSource {
  overview(space: SpaceContext): Promise<DashboardOverview>;
  search(
    space: SpaceContext,
    input: DashboardSearchInput,
  ): Promise<DashboardSearchResponse>;
}

export interface DashboardApiOptions {
  readonly origin: string;
  readonly authenticator: DashboardAuthenticator;
  readonly dataSource: DashboardDataSource;
  readonly randomToken?: () => string;
  readonly secureCookies?: boolean;
}

interface AuthenticatedDashboardRequest {
  readonly identity: DashboardIdentity;
}

class ApiFailure extends Error {
  readonly status: number;
  readonly code: DashboardErrorCode;

  constructor(status: number, code: DashboardErrorCode) {
    super(code);
    this.name = "ApiFailure";
    this.status = status;
    this.code = code;
  }
}

function normalizeOrigin(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError("Dashboard origin must be an absolute HTTP(S) origin");
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    value !== parsed.origin
  ) {
    throw new TypeError("Dashboard origin must be an exact HTTP(S) origin");
  }
  return parsed.origin;
}

function defaultRandomToken(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}

function baseHeaders(): Headers {
  return new Headers({
    "Cache-Control": "no-store, max-age=0",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
}

export function dashboardStaticSecurityHeaders(): Readonly<
  Record<string, string>
> {
  return Object.freeze({
    "Cache-Control": "no-store, max-age=0",
    "Content-Security-Policy": DASHBOARD_CONTENT_SECURITY_POLICY,
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
}

function jsonResponse(
  value: unknown,
  status: number,
  headers = baseHeaders(),
): Response {
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(value), { status, headers });
}

function failure(status: number, code: DashboardErrorCode): Response {
  const body: DashboardErrorResponse = {
    protocolVersion: DASHBOARD_PROTOCOL_VERSION,
    error: { code },
  };
  return jsonResponse(body, status);
}

function requireCapability(
  space: SpaceContext,
  capability: "memory:read" | "operations:read",
): void {
  if (
    space.capabilities.has(capability) ||
    (capability === "operations:read" &&
      space.capabilities.has("operations:admin"))
  ) {
    return;
  }
  throw new ApiFailure(403, "dashboard_forbidden");
}

function parseCookies(value: string | null): ReadonlyMap<string, string> {
  const cookies = new Map<string, string>();
  if (value === null || value.length === 0) return cookies;
  for (const segment of value.split(";")) {
    const separator = segment.indexOf("=");
    if (separator <= 0) continue;
    const name = segment.slice(0, separator).trim();
    const cookieValue = segment.slice(separator + 1).trim();
    if (cookies.has(name)) throw new ApiFailure(403, "invalid_csrf");
    cookies.set(name, cookieValue);
  }
  return cookies;
}

function equalToken(left: string, right: string): boolean {
  const maximum = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < maximum; index += 1) {
    difference |=
      (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function parseSearchRequest(value: unknown): DashboardSearchInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ApiFailure(400, "invalid_request");
  }
  const item = value as Record<string, unknown>;
  const keys = Object.keys(item).sort();
  if (
    keys.length !== 3 ||
    keys[0] !== "limit" ||
    keys[1] !== "protocolVersion" ||
    keys[2] !== "query" ||
    item["protocolVersion"] !== DASHBOARD_PROTOCOL_VERSION ||
    typeof item["query"] !== "string" ||
    item["query"].trim().length === 0 ||
    item["query"].length > 512 ||
    typeof item["limit"] !== "number" ||
    !Number.isInteger(item["limit"]) ||
    item["limit"] < 1 ||
    item["limit"] > 20
  ) {
    throw new ApiFailure(400, "invalid_request");
  }
  return Object.freeze({ query: item["query"].trim(), limit: item["limit"] });
}

async function boundedJson(request: Request): Promise<unknown> {
  const declaredLength = request.headers.get("content-length");
  if (
    declaredLength !== null &&
    (!/^\d+$/.test(declaredLength) ||
      Number(declaredLength) > MAX_REQUEST_BYTES)
  ) {
    throw new ApiFailure(400, "invalid_request");
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_REQUEST_BYTES) {
    throw new ApiFailure(400, "invalid_request");
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ApiFailure(400, "invalid_request");
  }
}

export class DashboardApi {
  readonly #origin: string;
  readonly #authenticator: DashboardAuthenticator;
  readonly #dataSource: DashboardDataSource;
  readonly #randomToken: () => string;
  readonly #secureCookies: boolean;
  readonly #cookieName: string;

  constructor(options: DashboardApiOptions) {
    this.#origin = normalizeOrigin(options.origin);
    this.#authenticator = options.authenticator;
    this.#dataSource = options.dataSource;
    this.#randomToken = options.randomToken ?? defaultRandomToken;
    this.#secureCookies = options.secureCookies ?? true;
    this.#cookieName = this.#secureCookies
      ? "__Host-memory-cortex-dashboard-csrf"
      : "memory-cortex-dashboard-csrf";
    Object.freeze(this);
  }

  async handle(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.origin !== this.#origin) {
        throw new ApiFailure(403, "invalid_origin");
      }
      if (url.pathname === BOOTSTRAP_PATH) {
        if (request.method !== "GET") {
          throw new ApiFailure(405, "method_not_allowed");
        }
        return await this.#bootstrap(request);
      }
      if (url.pathname === SEARCH_PATH) {
        if (request.method !== "POST") {
          throw new ApiFailure(405, "method_not_allowed");
        }
        return await this.#search(request);
      }
      throw new ApiFailure(404, "not_found");
    } catch (error) {
      if (error instanceof ApiFailure) return failure(error.status, error.code);
      return failure(503, "dashboard_unavailable");
    }
  }

  async #authenticate(
    request: Request,
  ): Promise<AuthenticatedDashboardRequest> {
    let identity: DashboardIdentity;
    try {
      identity = await this.#authenticator.authenticate(request);
      assertSpaceContext(identity.space);
      if (
        typeof identity.displayName !== "string" ||
        identity.displayName.trim().length === 0 ||
        identity.displayName.length > 256
      ) {
        throw new TypeError("Invalid dashboard display name");
      }
    } catch {
      throw new ApiFailure(401, "authentication_required");
    }
    return { identity };
  }

  async #bootstrap(request: Request): Promise<Response> {
    const { identity } = await this.#authenticate(request);
    requireCapability(identity.space, "operations:read");
    const token = this.#randomToken();
    if (!TOKEN_PATTERN.test(token)) {
      throw new TypeError(
        "Dashboard random token generator returned an invalid token",
      );
    }
    const overview = await this.#dataSource.overview(identity.space);
    const body: DashboardBootstrapResponse = parseDashboardBootstrap({
      protocolVersion: DASHBOARD_PROTOCOL_VERSION,
      csrfToken: token,
      space: { displayName: identity.displayName.trim() },
      overview,
    });
    const headers = baseHeaders();
    headers.set(
      "Set-Cookie",
      [
        `${this.#cookieName}=${token}`,
        "Path=/",
        "HttpOnly",
        "SameSite=Strict",
        ...(this.#secureCookies ? ["Secure"] : []),
      ].join("; "),
    );
    return jsonResponse(body, 200, headers);
  }

  async #search(request: Request): Promise<Response> {
    if (request.headers.get("origin") !== this.#origin) {
      throw new ApiFailure(403, "invalid_origin");
    }
    const contentType = request.headers.get("content-type")?.toLowerCase();
    if (
      contentType === undefined ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/.test(contentType)
    ) {
      throw new ApiFailure(415, "invalid_content_type");
    }
    const headerToken = request.headers.get("x-memory-cortex-csrf") ?? "";
    const cookieToken =
      parseCookies(request.headers.get("cookie")).get(this.#cookieName) ?? "";
    if (
      !TOKEN_PATTERN.test(headerToken) ||
      !TOKEN_PATTERN.test(cookieToken) ||
      !equalToken(headerToken, cookieToken)
    ) {
      throw new ApiFailure(403, "invalid_csrf");
    }
    const input = parseSearchRequest(await boundedJson(request));
    const { identity } = await this.#authenticate(request);
    requireCapability(identity.space, "memory:read");
    return jsonResponse(
      parseDashboardSearch(
        await this.#dataSource.search(identity.space, input),
      ),
      200,
    );
  }
}
