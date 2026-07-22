import {
  CONNECTOR_LEDGER_PATH,
  MAX_CONNECTOR_LEDGER_REQUEST_BYTES,
} from "./connector-ledger.js";
import {
  CloudflareAccessJwtVerifier,
  RemoteCloudflareAccessJwks,
  getCloudflareAccessAssertion,
  verifiedAccessCredential,
  type CloudflareAccessClaims,
} from "@memory-cortex/adapters-cloudflare";

import {
  CloudRuntimeRequestError,
  buildSignedInternalRequest,
  parseInternalEnvelopeKeyring,
} from "./internal-envelope.js";
import {
  BACKUP_EXECUTE_PATH,
  MAX_BACKUP_COMMAND_BYTES,
} from "./backup-runtime.js";
import {
  HOOK_EXECUTE_PATH,
  HOOK_EXTRACTIONS_PATH,
  MAX_HOOK_REQUEST_BYTES,
} from "./hook-runtime.js";

export interface CoreServiceBinding {
  fetch(request: Request): Promise<Response>;
}

export interface PublicEdgeEnvironment {
  readonly CORE: CoreServiceBinding;
  readonly CF_ACCESS_ISSUER: string;
  readonly CF_ACCESS_AUDIENCE: string;
  /** Wrangler secret: one JSON keyring used only for edge-to-core HMAC. */
  readonly INTERNAL_ENVELOPE_KEY: string;
  readonly INTERNAL_ENVELOPE_ACTIVE_KEY_ID: string;
  readonly MEMORY_CORTEX_OWNERSHIP: string;
}

export interface PublicEdgeWorkerOptions {
  readonly verifyAccess?: (
    assertion: string,
    env: PublicEdgeEnvironment,
  ) => Promise<CloudflareAccessClaims>;
  readonly now?: () => number;
  /** Receives one fixed, non-secret stage when an unexpected edge failure occurs. */
  readonly reportFailure?:
    | ((
        stage: PublicEdgeFailureStage,
        reason: PublicEdgeFailureReason,
      ) => void | Promise<void>)
    | undefined;
}

export type PublicEdgeFailureStage =
  | "access-assertion"
  | "access-verification"
  | "core-binding"
  | "internal-request";

export type PublicEdgeFailureReason =
  | "access-claims-invalid"
  | "access-credential-ambiguous"
  | "access-expired"
  | "access-header-invalid"
  | "access-inactive"
  | "access-jwks-unavailable"
  | "access-malformed"
  | "access-signature-invalid"
  | "unknown";

const EDGE_ENV_KEYS = new Set([
  "CF_ACCESS_AUDIENCE",
  "CF_ACCESS_ISSUER",
  "CORE",
  "INTERNAL_ENVELOPE_ACTIVE_KEY_ID",
  "INTERNAL_ENVELOPE_KEY",
  "MEMORY_CORTEX_OWNERSHIP",
]);

let verifierCache:
  | {
      readonly audience: string;
      readonly issuer: string;
      readonly verifier: CloudflareAccessJwtVerifier;
    }
  | undefined;

export function assertPublicEdgeEnvironment(
  raw: unknown,
): asserts raw is PublicEdgeEnvironment {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw misconfigured();
  const env = raw as Readonly<Record<string, unknown>>;
  if (
    Object.keys(env).some((key) => !EDGE_ENV_KEYS.has(key)) ||
    typeof env["CORE"] !== "object" ||
    env["CORE"] === null ||
    typeof (env["CORE"] as { readonly fetch?: unknown }).fetch !== "function" ||
    typeof env["CF_ACCESS_ISSUER"] !== "string" ||
    typeof env["CF_ACCESS_AUDIENCE"] !== "string" ||
    typeof env["INTERNAL_ENVELOPE_KEY"] !== "string" ||
    typeof env["INTERNAL_ENVELOPE_ACTIVE_KEY_ID"] !== "string" ||
    typeof env["MEMORY_CORTEX_OWNERSHIP"] !== "string"
  ) {
    throw misconfigured();
  }
}

export function createPublicEdgeWorker(options: PublicEdgeWorkerOptions = {}) {
  return Object.freeze({
    async fetch(request: Request, rawEnv: unknown): Promise<Response> {
      let failureStage: PublicEdgeFailureStage = "access-assertion";
      try {
        assertPublicEdgeEnvironment(rawEnv);
        const env = rawEnv;
        const url = new URL(request.url);
        const mcp =
          url.pathname === "/mcp" &&
          url.search === "" &&
          ["POST", "GET", "DELETE"].includes(request.method);
        const hook =
          (url.pathname === HOOK_EXECUTE_PATH ||
            url.pathname === HOOK_EXTRACTIONS_PATH) &&
          url.search === "" &&
          request.method === "POST";
        const connectorLedger =
          url.pathname === CONNECTOR_LEDGER_PATH &&
          url.search === "" &&
          request.method === "POST";
        const backup =
          url.pathname === BACKUP_EXECUTE_PATH &&
          url.search === "" &&
          request.method === "POST";
        if (!mcp && !hook && !connectorLedger && !backup) {
          return fixedResponse(404, "not_found", "Resource is unavailable");
        }
        failureStage = "access-assertion";
        const assertion = getCloudflareAccessAssertion(request.headers);
        failureStage = "access-verification";
        const claims = await (options.verifyAccess ?? verifyAccess)(
          assertion,
          env,
        );
        failureStage = "internal-request";
        const keyring = parseInternalEnvelopeKeyring(
          env.INTERNAL_ENVELOPE_KEY,
          env.INTERNAL_ENVELOPE_ACTIVE_KEY_ID,
        );
        const internal = await buildSignedInternalRequest({
          request,
          verifiedCredential: verifiedAccessCredential(claims),
          keyring,
          ...(hook
            ? { maxBodyBytes: MAX_HOOK_REQUEST_BYTES }
            : connectorLedger
              ? { maxBodyBytes: MAX_CONNECTOR_LEDGER_REQUEST_BYTES }
              : backup
                ? { maxBodyBytes: MAX_BACKUP_COMMAND_BYTES }
                : {}),
          ...(options.now === undefined ? {} : { nowMs: options.now() }),
        });
        failureStage = "core-binding";
        const response = await env.CORE.fetch(internal);
        const headers = new Headers(response.headers);
        headers.delete("server");
        headers.delete("x-powered-by");
        headers.set("cache-control", "no-store");
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      } catch (error) {
        if (error instanceof CloudRuntimeRequestError)
          return fixedResponse(error.status, error.code, error.message);
        await reportFailure(
          options.reportFailure,
          failureStage,
          failureReason(error),
        );
        return failureStage === "access-assertion" ||
          failureStage === "access-verification"
          ? fixedResponse(401, "authentication_failed", "Unauthorized")
          : fixedResponse(503, "runtime_unavailable", "Service is unavailable");
      }
    },
  });
}

async function reportFailure(
  sink: PublicEdgeWorkerOptions["reportFailure"],
  stage: PublicEdgeFailureStage,
  reason: PublicEdgeFailureReason,
): Promise<void> {
  try {
    if (sink !== undefined) await sink(stage, reason);
    else
      globalThis.console.error(
        JSON.stringify({ event: "memory-cortex-edge-failure", reason, stage }),
      );
  } catch {
    // Diagnostics must never alter the fail-closed response.
  }
}

function failureReason(error: unknown): PublicEdgeFailureReason {
  const message = error instanceof Error ? error.message : "";
  if (
    message === "Malformed Cloudflare Access JWT" ||
    message.startsWith("Invalid JWT ") ||
    message === "Exactly one Cf-Access-Jwt-Assertion header is required"
  )
    return "access-malformed";
  if (message === "Cloudflare Access JWT must use RS256 and include a key ID")
    return "access-header-invalid";
  if (
    message === "Cloudflare Access JWT signing key is unavailable or invalid" ||
    message.startsWith("Cloudflare Access JWKS ")
  )
    return "access-jwks-unavailable";
  if (message === "Cloudflare Access JWT signature is invalid")
    return "access-signature-invalid";
  if (message === "Cloudflare Access JWT required claims are invalid")
    return "access-claims-invalid";
  if (message === "Cloudflare Access JWT has expired") return "access-expired";
  if (
    message === "Cloudflare Access JWT is not active" ||
    message === "Cloudflare Access JWT issue time is invalid"
  )
    return "access-inactive";
  if (message === "Cloudflare Access credential claims are ambiguous")
    return "access-credential-ambiguous";
  return "unknown";
}

async function verifyAccess(
  assertion: string,
  env: PublicEdgeEnvironment,
): Promise<CloudflareAccessClaims> {
  if (
    verifierCache === undefined ||
    verifierCache.issuer !== env.CF_ACCESS_ISSUER ||
    verifierCache.audience !== env.CF_ACCESS_AUDIENCE
  ) {
    verifierCache = {
      issuer: env.CF_ACCESS_ISSUER,
      audience: env.CF_ACCESS_AUDIENCE,
      verifier: new CloudflareAccessJwtVerifier(
        new RemoteCloudflareAccessJwks(env.CF_ACCESS_ISSUER),
        {
          issuer: env.CF_ACCESS_ISSUER,
          audience: env.CF_ACCESS_AUDIENCE,
        },
      ),
    };
  }
  return verifierCache.verifier.verify(assertion);
}

function fixedResponse(
  status: number,
  code: string,
  message: string,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32_001, message, data: { code } },
    }),
    {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    },
  );
}

function misconfigured(): CloudRuntimeRequestError {
  return new CloudRuntimeRequestError(
    "runtime-misconfigured",
    503,
    "Runtime configuration is unavailable",
  );
}

export default createPublicEdgeWorker();
