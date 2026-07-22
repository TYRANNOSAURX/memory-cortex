import { createHash, randomBytes, randomInt } from "node:crypto";
import { createServer, type Server } from "node:http";

import type { Clock } from "@memory-cortex/contracts";
import {
  OAuthCredentialError,
  OAuthCredentialManager,
  OAuthPkceService,
  type OAuthAuthorizationCodeClient,
  type OAuthCredentialVersionGenerator,
  type OAuthPkceCrypto,
  type OAuthRefreshClient,
  type OAuthTokenBundle,
} from "@memory-cortex/connector-sdk/oauth2";

import type { ChildProcessRunner } from "./os-credentials.js";
import type {
  NodeConnectorAuthStateStore,
  OsScopedSecretStore,
} from "./connector-auth-state.js";
import { CliRuntimeError, cliError } from "./errors.js";

const CALLBACK_PATH = "/oauth/callback";
const START_PATH = "/start";
const MAX_TOKEN_RESPONSE_BYTES = 512 * 1_024;

export interface OAuthLoopbackResult {
  readonly code: string;
  readonly state: string;
}

export interface OAuthLoopbackSession {
  readonly redirectUri: string;
  readonly startUrl: string;
  setAuthorizationUrl(url: string): void;
  wait(timeoutMs: number): Promise<OAuthLoopbackResult | "cancelled">;
  close(): Promise<void>;
}

export interface OAuthLoopbackPort {
  bind(provider: OAuthProvider["id"]): Promise<OAuthLoopbackSession>;
}

export interface BrowserPort {
  open(url: string): Promise<void>;
}

export class StructuralBrowser implements BrowserPort {
  constructor(
    private readonly platform: NodeJS.Platform,
    private readonly runner: ChildProcessRunner,
  ) {}

  async open(url: string): Promise<void> {
    const parsed = new URL(url);
    if (
      parsed.protocol !== "http:" ||
      parsed.hostname !== "127.0.0.1" ||
      parsed.pathname !== START_PATH ||
      parsed.search !== "" ||
      parsed.hash !== ""
    )
      throw cliError("input-invalid");
    const command = this.platform === "darwin" ? "open" : "xdg-open";
    if (this.platform !== "darwin" && this.platform !== "linux")
      throw cliError("deployment-unavailable");
    const result = await this.runner.run({ command, args: [url] });
    if (result.exitCode !== 0) throw cliError("input-cancelled");
  }
}

export class NodeOAuthLoopback implements OAuthLoopbackPort {
  constructor(
    private readonly port = 53_682,
    private readonly host = "127.0.0.1",
  ) {
    if (
      !Number.isSafeInteger(port) ||
      port < 1_024 ||
      port > 65_535 ||
      host !== "127.0.0.1"
    )
      throw cliError("input-invalid");
  }

  async bind(provider: OAuthProvider["id"]): Promise<OAuthLoopbackSession> {
    const optionalCallbackParameters = callbackParameters(provider);
    let authorizationUrl: string | null = null;
    let authorizationState: string | null = null;
    let settled = false;
    let settle: ((value: OAuthLoopbackResult | "cancelled") => void) | null =
      null;
    const result = new Promise<OAuthLoopbackResult | "cancelled">((resolve) => {
      settle = resolve;
    });
    const hostHeader = `${this.host}:${this.port}`;
    const server = createServer((request, response) => {
      const fail = (status: number, text: string): void => {
        response.writeHead(status, fixedHeaders("text/plain; charset=utf-8"));
        response.end(text);
      };
      try {
        if (
          request.method !== "GET" ||
          request.headers.host !== hostHeader ||
          request.url === undefined
        ) {
          fail(400, "Invalid request");
          return;
        }
        const url = new URL(request.url, `http://${hostHeader}`);
        if (request.url.length > 16_384) {
          fail(400, "Invalid callback");
          return;
        }
        if (url.pathname === START_PATH && url.search === "") {
          if (authorizationUrl === null || settled) {
            fail(409, "Authorization unavailable");
            return;
          }
          response.writeHead(302, {
            ...fixedHeaders("text/plain; charset=utf-8"),
            Location: authorizationUrl,
          });
          response.end("Continue authorization");
          return;
        }
        if (url.pathname !== CALLBACK_PATH || settled) {
          fail(settled ? 410 : 404, "Authorization unavailable");
          return;
        }
        const keys = [...url.searchParams.keys()];
        if (
          keys.length > 8 ||
          new Set(keys).size !== keys.length ||
          keys.some(
            (key) =>
              key !== "code" &&
              key !== "state" &&
              key !== "error" &&
              !optionalCallbackParameters.has(key),
          ) ||
          [...optionalCallbackParameters].some((key) => {
            const value = url.searchParams.get(key);
            return value !== null && !bounded(value, 0, 8_192);
          })
        ) {
          fail(400, "Invalid callback");
          return;
        }
        const primaryKeys = keys
          .filter((key) => !optionalCallbackParameters.has(key))
          .sort();
        const callbackState = url.searchParams.get("state");
        if (
          authorizationState === null ||
          callbackState !== authorizationState
        ) {
          fail(400, "Invalid callback");
          return;
        }
        if (
          primaryKeys.join(",") === "error,state" &&
          bounded(url.searchParams.get("error"), 1, 512) &&
          bounded(callbackState, 43, 512)
        ) {
          settled = true;
          settle?.("cancelled");
          fail(200, "Authorization cancelled. You may close this tab.");
          return;
        }
        if (primaryKeys.join(",") !== "code,state") {
          fail(400, "Invalid callback");
          return;
        }
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        if (!bounded(code, 1, 8_192) || !bounded(state, 43, 512)) {
          fail(400, "Invalid callback");
          return;
        }
        settled = true;
        settle?.({ code, state });
        response.writeHead(200, fixedHeaders("text/plain; charset=utf-8"));
        response.end("Authorization complete. You may close this tab.");
      } catch {
        fail(400, "Invalid request");
      }
    });
    try {
      await listen(server, this.port, this.host);
    } catch {
      await closeServer(server).catch(() => undefined);
      throw cliError("state-busy", true);
    }
    const redirectUri = `http://${hostHeader}${CALLBACK_PATH}`;
    const startUrl = `http://${hostHeader}${START_PATH}`;
    return {
      redirectUri,
      startUrl,
      setAuthorizationUrl(value) {
        const url = new URL(value);
        const states = url.searchParams.getAll("state");
        if (
          url.protocol !== "https:" ||
          url.hash !== "" ||
          states.length !== 1 ||
          !bounded(states[0], 43, 512)
        )
          throw cliError("input-invalid");
        authorizationUrl = url.toString();
        authorizationState = states[0] ?? null;
      },
      async wait(timeoutMs) {
        if (
          !Number.isSafeInteger(timeoutMs) ||
          timeoutMs < 1_000 ||
          timeoutMs > 60 * 60_000
        )
          throw cliError("input-invalid");
        let timer: NodeJS.Timeout | undefined;
        return Promise.race([
          result,
          new Promise<"cancelled">((resolve) => {
            timer = setTimeout(() => resolve("cancelled"), timeoutMs);
            timer.unref();
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
      },
      async close() {
        await closeServer(server);
      },
    };
  }
}

export interface OAuthProvider {
  readonly id: "gmail" | "microsoft-graph";
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly scopes: readonly string[];
}

const PROVIDERS: Readonly<Record<OAuthProvider["id"], OAuthProvider>> =
  Object.freeze({
    gmail: {
      id: "gmail",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    },
    "microsoft-graph": {
      id: "microsoft-graph",
      authorizationEndpoint:
        "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      tokenEndpoint:
        "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      scopes: ["offline_access", "Mail.Read"],
    },
  });

function callbackParameters(
  provider: OAuthProvider["id"],
): ReadonlySet<string> {
  if (provider === "microsoft-graph") return new Set(["session_state"]);
  if (provider === "gmail")
    return new Set(["authuser", "hd", "prompt", "scope"]);
  throw cliError("input-invalid");
}

export class NodeOAuthCoordinator {
  constructor(
    private readonly state: NodeConnectorAuthStateStore,
    private readonly secrets: OsScopedSecretStore,
    private readonly loopback: OAuthLoopbackPort,
    private readonly browser: BrowserPort,
    private readonly fetch: typeof globalThis.fetch,
    private readonly clock: Clock = new SystemClock(),
  ) {}

  async authorize(input: {
    readonly connectorInstanceId: string;
    readonly provider: OAuthProvider["id"];
    readonly clientId: string;
  }): Promise<"cancelled" | "ready"> {
    const provider = PROVIDERS[input.provider];
    await this.#discardPending(input.connectorInstanceId);
    const session = await this.loopback.bind(provider.id);
    const manager = createOAuthManager({
      connectorInstanceId: input.connectorInstanceId,
      provider,
      clientId: input.clientId,
      state: this.state,
      secrets: this.secrets,
      fetch: this.fetch,
      clock: this.clock,
    });
    const service = new OAuthPkceService({
      connectorInstanceId: input.connectorInstanceId,
      provider: provider.id,
      clientId: input.clientId,
      authorizationEndpoint: provider.authorizationEndpoint,
      redirectUri: session.redirectUri,
      scopes: provider.scopes,
      pending: this.state,
      secrets: this.secrets,
      credentials: manager,
      codeClient: new TokenClient(
        provider.tokenEndpoint,
        input.clientId,
        this.fetch,
      ),
      versions: new NodeOAuthCredentialVersionGenerator(),
      ids: {
        generate: () => `oauth-pending:${randomBytes(16).toString("hex")}`,
      },
      crypto: NODE_PKCE_CRYPTO,
      clock: this.clock,
    });
    try {
      const started = await service.start();
      const authorization = new URL(started.authorizationUrl);
      if (provider.id === "gmail") {
        authorization.searchParams.set("access_type", "offline");
        authorization.searchParams.set("prompt", "consent");
      }
      session.setAuthorizationUrl(authorization.toString());
      await this.browser.open(session.startUrl);
      const callback = await session.wait(10 * 60_000);
      if (callback === "cancelled") {
        await this.#discardPending(input.connectorInstanceId);
        return "cancelled";
      }
      await service.complete({ pendingId: started.pendingId, ...callback });
      return "ready";
    } catch (error) {
      await this.#discardPending(input.connectorInstanceId);
      throw oauthCliError(error);
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  async #discardPending(connectorInstanceId: string): Promise<void> {
    const discarded =
      await this.state.discardConnectorPending(connectorInstanceId);
    await Promise.all(
      discarded.map(({ verifierRef }) =>
        this.secrets.delete(verifierRef).catch(() => undefined),
      ),
    );
  }
}

export function oauthCliError(error: unknown): CliRuntimeError {
  if (error instanceof CliRuntimeError) return error;
  if (!(error instanceof OAuthCredentialError)) {
    return cliError("operation-failed", true);
  }
  switch (error.code) {
    case "authentication-required":
      return cliError("connector-reauth-required");
    case "configuration-invalid":
      return cliError("input-invalid");
    case "credential-state-conflict":
      return cliError("state-busy", true);
    case "credential-store-failed":
      return cliError("credential-unavailable", error.retryable);
    case "refresh-failed":
      return cliError("oauth-operation-failed", error.retryable);
    case "token-invalid":
      return cliError("oauth-operation-failed");
  }
}

export function createOAuthManager(input: {
  readonly connectorInstanceId: string;
  readonly provider: OAuthProvider;
  readonly clientId: string;
  readonly state: NodeConnectorAuthStateStore;
  readonly secrets: OsScopedSecretStore;
  readonly fetch: typeof globalThis.fetch;
  readonly clock?: Clock;
  readonly refreshSkewMs?: number | undefined;
}): OAuthCredentialManager {
  const clock = input.clock ?? new SystemClock();
  return new OAuthCredentialManager({
    connectorInstanceId: input.connectorInstanceId,
    provider: input.provider.id,
    secrets: input.secrets,
    metadata: input.state,
    refreshClient: new RefreshTokenClient(
      input.provider.tokenEndpoint,
      input.clientId,
      input.fetch,
    ),
    versions: new NodeOAuthCredentialVersionGenerator(),
    clock,
    ...(input.refreshSkewMs === undefined
      ? {}
      : { refreshSkewMs: input.refreshSkewMs }),
  });
}

export function oauthProvider(provider: OAuthProvider["id"]): OAuthProvider {
  return PROVIDERS[provider];
}

class TokenClient implements OAuthAuthorizationCodeClient {
  constructor(
    private readonly endpoint: string,
    private readonly clientId: string,
    private readonly fetch: typeof globalThis.fetch,
  ) {}

  exchange(input: {
    readonly code: string;
    readonly verifier: Uint8Array;
    readonly redirectUri: string;
  }): Promise<OAuthTokenBundle> {
    const verifier = new TextDecoder("utf8", { fatal: true }).decode(
      input.verifier,
    );
    return requestTokens(this.fetch, this.endpoint, {
      client_id: this.clientId,
      code: input.code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: input.redirectUri,
    });
  }
}

class RefreshTokenClient implements OAuthRefreshClient {
  constructor(
    private readonly endpoint: string,
    private readonly clientId: string,
    private readonly fetch: typeof globalThis.fetch,
  ) {}

  async refresh(refreshToken: Uint8Array): Promise<OAuthTokenBundle> {
    const current = new TextDecoder("utf8", { fatal: true }).decode(
      refreshToken,
    );
    const bundle = await requestTokens(
      this.fetch,
      this.endpoint,
      {
        client_id: this.clientId,
        grant_type: "refresh_token",
        refresh_token: current,
      },
      refreshToken,
    );
    return bundle;
  }
}

async function requestTokens(
  fetch: typeof globalThis.fetch,
  endpoint: string,
  fields: Readonly<Record<string, string>>,
  priorRefresh?: Uint8Array,
): Promise<OAuthTokenBundle> {
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "manual",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 200) {
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      throw new OAuthCredentialError("refresh-failed", true);
    }
    const providerError = await readTokenProviderError(response);
    if (providerError === "invalid_grant") {
      throw new OAuthCredentialError("authentication-required", false);
    }
    throw new OAuthCredentialError("configuration-invalid", false);
  }
  const declared = Number(response.headers.get("Content-Length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_TOKEN_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new OAuthCredentialError("token-invalid", false);
  }
  const text = await readBoundedResponseText(
    response,
    MAX_TOKEN_RESPONSE_BYTES,
  );
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new OAuthCredentialError("token-invalid", false);
  }
  if (!record(value)) throw new OAuthCredentialError("token-invalid", false);
  const access = value["access_token"];
  const refresh = value["refresh_token"];
  const expiresIn = value["expires_in"];
  if (
    !bounded(access, 8, 256 * 1_024) ||
    (refresh !== undefined && !bounded(refresh, 8, 256 * 1_024)) ||
    !Number.isSafeInteger(expiresIn) ||
    (expiresIn as number) < 60 ||
    (expiresIn as number) > 31_536_000 ||
    (refresh === undefined && priorRefresh === undefined)
  )
    throw new OAuthCredentialError("token-invalid", false);
  return {
    accessToken: new TextEncoder().encode(access),
    refreshToken:
      refresh === undefined
        ? Uint8Array.from(priorRefresh as Uint8Array)
        : new TextEncoder().encode(refresh),
    expiresAt: new Date(
      Date.now() + (expiresIn as number) * 1_000,
    ).toISOString(),
  };
}

async function readTokenProviderError(
  response: Response,
): Promise<string | null> {
  const declared = Number(response.headers.get("Content-Length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_TOKEN_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new OAuthCredentialError("token-invalid", false);
  }
  const text = await readBoundedResponseText(
    response,
    MAX_TOKEN_RESPONSE_BYTES,
  );
  try {
    const value = JSON.parse(text) as unknown;
    if (!record(value)) return null;
    const code = value["error"];
    return bounded(code, 1, 128) ? code : null;
  } catch {
    return null;
  }
}

async function readBoundedResponseText(
  response: Response,
  maximumBytes: number,
): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes: Buffer | undefined;
  let total = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      chunks.push(result.value);
      total += result.value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw new OAuthCredentialError("token-invalid", false);
      }
    }
    bytes = Buffer.allocUnsafe(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf8", { fatal: true }).decode(bytes);
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof OAuthCredentialError) throw error;
    throw new OAuthCredentialError("refresh-failed", true);
  } finally {
    for (const chunk of chunks) wipeMutableBytes(chunk);
    wipeMutableBytes(bytes);
    try {
      reader.releaseLock();
    } catch {
      // Stream cleanup cannot replace the fixed token-response result.
    }
  }
}

function wipeMutableBytes(value: unknown): void {
  if (!(value instanceof Uint8Array)) return;
  try {
    Uint8Array.prototype.fill.call(value, 0);
  } catch {
    // Detached or hostile buffers must not replace a fixed CLI failure.
  }
}

export class NodeOAuthCredentialVersionGenerator implements OAuthCredentialVersionGenerator {
  constructor(
    private readonly random: (
      minimum: number,
      maximum: number,
    ) => number = randomInt,
  ) {}

  generate(): number {
    const candidate = this.random(1, 2 ** 48);
    if (!Number.isSafeInteger(candidate) || candidate <= 0) {
      throw cliError("state-invalid");
    }
    return candidate;
  }
}

class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
  sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }
}

const NODE_PKCE_CRYPTO: OAuthPkceCrypto = Object.freeze({
  randomBytes(length: number) {
    return Uint8Array.from(randomBytes(length));
  },
  async sha256(value: Uint8Array) {
    return Uint8Array.from(createHash("sha256").update(value).digest());
  },
});

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (): void => {
      server.off("listening", onListening);
      reject(cliError("state-busy", true));
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function fixedHeaders(contentType: string): Readonly<Record<string, string>> {
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'",
    "Content-Type": contentType,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}
function bounded(
  value: unknown,
  minimum: number,
  maximum: number,
): value is string {
  return (
    typeof value === "string" &&
    value.length >= minimum &&
    value.length <= maximum &&
    !value.includes("\u0000") &&
    !value.includes("\r") &&
    !value.includes("\n")
  );
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
