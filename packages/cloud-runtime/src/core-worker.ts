import { D1AccessCredentialBindingResolver } from "@memory-cortex/adapters-cloudflare";
import { createSpaceContext } from "@memory-cortex/contracts";

import { CloudflareSpaceBudgetClient } from "./budget.js";
import {
  BACKUP_EXECUTE_PATH,
  CloudBackupRuntimeError,
  MAX_BACKUP_COMMAND_BYTES,
  executeCloudBackupCommand,
} from "./backup-runtime.js";
import {
  composeSpaceRuntime,
  reconcileDueProjections,
  type CloudRuntimeCompositionEnvironment,
  type ComposedSpaceRuntime,
} from "./compose.js";
import {
  CONNECTOR_LEDGER_PATH,
  ConnectorLedgerSubmissionError,
  MAX_CONNECTOR_LEDGER_REQUEST_BYTES,
  connectorLedgerResultResponse,
  executeConnectorLedgerSubmission,
} from "./connector-ledger.js";
import {
  CloudRuntimeRequestError,
  INTERNAL_ENVELOPE_HEADER,
  INTERNAL_SIGNATURE_HEADER,
  parseInternalEnvelopeKeyring,
  sanitizedForwardHeaders,
  verifySignedInternalRequest,
} from "./internal-envelope.js";
import { sha256Bytes } from "./platform.js";
import {
  ExtractionSubmissionError,
  executeExtractionSubmission,
} from "./extraction-submission.js";
import {
  HOOK_EXECUTE_PATH,
  HOOK_EXTRACTIONS_PATH,
  MAX_HOOK_REQUEST_BYTES,
} from "./hook-runtime.js";
import { parseRuntimeProfile } from "./profile.js";
import { D1InternalNoncePersistence } from "./providers.js";
import {
  TRUSTED_CONTEXT_HEADER,
  TRUSTED_INVOCATION_HEADER,
  encodeTrustedSpace,
} from "./runtime-objects.js";

export interface McpSessionStubLike {
  fetch(request: Request): Promise<Response>;
}

export interface McpSessionNamespaceLike {
  getByName(name: string): McpSessionStubLike;
}

export interface CoreWorkerEnvironment extends CloudRuntimeCompositionEnvironment {
  readonly MCP_SESSION: McpSessionNamespaceLike;
  readonly HOOK_SESSION: McpSessionNamespaceLike;
  readonly INTERNAL_ENVELOPE_KEY: string;
  readonly INTERNAL_ENVELOPE_ACTIVE_KEY_ID: string;
  readonly ALLOWED_ORIGINS: string;
  readonly REQUESTS_PER_MINUTE: string;
  readonly MUTATIONS_PER_DAY: string;
  readonly EMBEDDINGS_PER_DAY: string;
  readonly MEMORY_CORTEX_OWNERSHIP: string;
}

export function assertCoreWorkerEnvironment(
  raw: unknown,
): asserts raw is CoreWorkerEnvironment {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw misconfigured();
  const env = raw as Readonly<Record<string, unknown>>;
  const objectBindings = [
    "BACKUPS",
    "DB",
    "HOOK_SESSION",
    "MCP_SESSION",
    "SPACE_BUDGET",
    "SPACE_WRITER",
  ];
  const stringBindings = [
    "ALLOWED_ORIGINS",
    "EMBEDDINGS_PER_DAY",
    "INTERNAL_ENVELOPE_ACTIVE_KEY_ID",
    "INTERNAL_ENVELOPE_KEY",
    "MEMORY_CORTEX_OWNERSHIP",
    "MUTATIONS_PER_DAY",
    "REQUESTS_PER_MINUTE",
    "RUNTIME_PROFILE",
  ];
  let profile;
  try {
    profile = parseRuntimeProfile(env["RUNTIME_PROFILE"]);
  } catch {
    throw misconfigured();
  }
  const semanticBindings = ["AI", "VECTOR"];
  const semanticVariables = [
    "EMBEDDING_DIMENSIONS",
    "EMBEDDING_MODEL",
    "VECTOR_GENERATION",
  ];
  const extractionVariables = ["EXTRACTION_MODEL"];
  if (
    objectBindings.some(
      (key) => typeof env[key] !== "object" || env[key] === null,
    ) ||
    stringBindings.some((key) => typeof env[key] !== "string") ||
    (profile !== "exact-only" &&
      (semanticBindings.some(
        (key) => typeof env[key] !== "object" || env[key] === null,
      ) ||
        semanticVariables.some((key) => typeof env[key] !== "string"))) ||
    (profile === "cloud-native" &&
      extractionVariables.some((key) => typeof env[key] !== "string"))
  ) {
    throw misconfigured();
  }
}

export function createCoreWorker(
  options: {
    readonly now?: () => number;
    readonly compose?: (
      environment: CloudRuntimeCompositionEnvironment,
      space: ReturnType<typeof createSpaceContext>,
    ) => Pick<ComposedSpaceRuntime, "writer">;
    readonly executeBackup?: typeof executeCloudBackupCommand;
  } = {},
) {
  return Object.freeze({
    async scheduled(
      controller: { readonly scheduledTime?: number },
      rawEnv: unknown,
    ): Promise<void> {
      assertCoreWorkerEnvironment(rawEnv);
      const scheduledTime = controller.scheduledTime;
      const now =
        scheduledTime !== undefined &&
        Number.isFinite(scheduledTime) &&
        scheduledTime >= 0
          ? Math.floor(scheduledTime)
          : (options.now?.() ?? Date.now());
      await reconcileDueProjections(rawEnv, { now });
    },
    async fetch(request: Request, rawEnv: unknown): Promise<Response> {
      try {
        assertCoreWorkerEnvironment(rawEnv);
        const env = rawEnv;
        const url = new URL(request.url);
        const mcp = url.pathname === "/mcp" && url.search === "";
        const hookExecute =
          url.pathname === HOOK_EXECUTE_PATH &&
          url.search === "" &&
          request.method === "POST";
        const extraction =
          url.pathname === HOOK_EXTRACTIONS_PATH &&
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
        if (!mcp && !hookExecute && !extraction && !connectorLedger && !backup)
          return fixedResponse(404, "not_found", "Resource is unavailable");
        const keyring = parseInternalEnvelopeKeyring(
          env.INTERNAL_ENVELOPE_KEY,
          env.INTERNAL_ENVELOPE_ACTIVE_KEY_ID,
        );
        const verified = await verifySignedInternalRequest({
          request,
          keyring,
          nonces: new D1InternalNoncePersistence(env.DB),
          ...(hookExecute || extraction
            ? { maxBodyBytes: MAX_HOOK_REQUEST_BYTES }
            : connectorLedger
              ? { maxBodyBytes: MAX_CONNECTOR_LEDGER_REQUEST_BYTES }
              : backup
                ? { maxBodyBytes: MAX_BACKUP_COMMAND_BYTES }
                : {}),
          ...(options.now === undefined ? {} : { nowMs: options.now() }),
        });
        const identity = await new D1AccessCredentialBindingResolver(
          env.DB,
        ).resolveCredential(verified.credential);
        const space = createSpaceContext({
          spaceId: identity.spaceId,
          principalId: identity.principalId,
          authority: identity.authority,
          capabilities: identity.capabilities,
        });
        await new CloudflareSpaceBudgetClient(env.SPACE_BUDGET).consume(
          space,
          "request",
          1,
        );
        const headers = sanitizedForwardHeaders(request.headers);
        headers.delete(INTERNAL_ENVELOPE_HEADER);
        headers.delete(INTERNAL_SIGNATURE_HEADER);
        headers.set(TRUSTED_CONTEXT_HEADER, encodeTrustedSpace(space));
        headers.set(TRUSTED_INVOCATION_HEADER, verified.nonce);
        const internalRequest = new Request(request, { headers });
        if (hookExecute) {
          if (!space.capabilities.has("memory:read"))
            return fixedResponse(403, "hook-forbidden", "Forbidden");
          return env.HOOK_SESSION.getByName(
            await sessionObjectName("hook", identity.subject),
          ).fetch(internalRequest);
        }
        if (extraction) {
          const result = await executeExtractionSubmission(
            env,
            space,
            await internalRequest.json(),
          );
          return Response.json(result, {
            headers: { "cache-control": "no-store" },
          });
        }
        if (connectorLedger) {
          if (!isJsonContentType(internalRequest.headers)) {
            throw new ConnectorLedgerSubmissionError(
              "connector-ledger-invalid",
              400,
            );
          }
          let input: unknown;
          try {
            input = await internalRequest.json();
          } catch {
            throw new ConnectorLedgerSubmissionError(
              "connector-ledger-invalid",
              400,
            );
          }
          const result = await executeConnectorLedgerSubmission(
            env,
            space,
            input,
            { compose: options.compose ?? composeSpaceRuntime },
          );
          return connectorLedgerResultResponse(result);
        }
        if (backup) {
          if (!isJsonContentType(internalRequest.headers))
            throw new CloudBackupRuntimeError("backup-invalid", 400);
          let input: unknown;
          try {
            input = await internalRequest.json();
          } catch {
            throw new CloudBackupRuntimeError("backup-invalid", 400);
          }
          const result = await (
            options.executeBackup ?? executeCloudBackupCommand
          )(env, space, input);
          return Response.json(result, {
            headers: { "cache-control": "no-store" },
          });
        }
        return env.MCP_SESSION.getByName(
          await sessionObjectName("mcp", identity.subject),
        ).fetch(internalRequest);
      } catch (error) {
        if (error instanceof CloudRuntimeRequestError)
          return fixedResponse(error.status, error.code, error.message);
        if (error instanceof ExtractionSubmissionError)
          return fixedResponse(error.status, error.code, error.message);
        if (error instanceof ConnectorLedgerSubmissionError)
          return fixedResponse(error.status, error.code, error.message);
        if (error instanceof CloudBackupRuntimeError)
          return fixedResponse(error.status, error.code, error.message);
        if (
          typeof error === "object" &&
          error !== null &&
          "error" in error &&
          typeof error.error === "object" &&
          error.error !== null &&
          "code" in error.error &&
          error.error.code === "rate_limited"
        ) {
          return fixedResponse(
            429,
            "rate_limited",
            "Space budget was exhausted",
          );
        }
        return fixedResponse(401, "authorization_failed", "Unauthorized");
      }
    },
  });
}

function isJsonContentType(headers: Headers): boolean {
  const value = headers.get("content-type");
  return (
    value !== null &&
    /^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(value.trim())
  );
}

async function sessionObjectName(
  kind: "hook" | "mcp",
  subject: string,
): Promise<string> {
  return (
    await sha256Bytes(
      new TextEncoder().encode(
        `memory-cortex:${kind}-session-owner:v1\0${subject}`,
      ),
    )
  ).slice("sha256:".length);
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

export default createCoreWorker();
