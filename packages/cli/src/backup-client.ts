import type { PersistentCredentialPort } from "./cloudflare-driver.js";
import { cliError } from "./errors.js";
import { runtimeSpace, type InstalledRuntimeConfig } from "./runtime-config.js";

const MAX_RESPONSE_BYTES = 64 * 1_024;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;

export interface BackupClientResult {
  readonly format: "memory-cortex/backup-result";
  readonly version: 1;
  readonly action: "create" | "verify-latest";
  readonly backupId: string;
  readonly records: number;
  readonly storedBytes: number;
  readonly chainHead: string | null;
  readonly manifestObjectKey?: string | undefined;
  readonly connectorAuthState?: "reauth-required" | undefined;
}

export async function executeRemoteBackup(options: {
  readonly runtime: InstalledRuntimeConfig;
  readonly spaceKey: string;
  readonly action: "create" | "verify-latest";
  readonly credentials: PersistentCredentialPort;
  readonly fetch: typeof globalThis.fetch;
  readonly timeoutMs?: number | undefined;
}): Promise<BackupClientResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 100 ||
    timeoutMs > DEFAULT_TIMEOUT_MS
  )
    throw cliError("verification-failed");
  const space = runtimeSpace(options.runtime, options.spaceKey);
  const credential = await options.credentials.get(space.credentialKeys.backup);
  try {
    const access = parseAccessCredential(credential);
    const endpoint = new URL(options.runtime.endpoint);
    endpoint.pathname = "/backups/v1/execute";
    endpoint.search = "";
    endpoint.hash = "";
    const response = await options.fetch(endpoint, {
      method: "POST",
      redirect: "manual",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "CF-Access-Client-ID": access.clientId,
        "CF-Access-Client-Secret": access.clientSecret,
      },
      body: JSON.stringify({
        format: "memory-cortex/backup-command",
        version: 1,
        action: options.action,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) throw cliError("verification-failed", true);
    const declared = Number(response.headers.get("Content-Length") ?? 0);
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES)
      throw cliError("verification-failed", true);
    const body = await response.text();
    if (new TextEncoder().encode(body).byteLength > MAX_RESPONSE_BYTES)
      throw cliError("verification-failed", true);
    return parseResult(JSON.parse(body) as unknown, options.action);
  } catch (error) {
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("verification-failed", true);
  } finally {
    credential.fill(0);
  }
}

function parseResult(
  value: unknown,
  expectedAction: BackupClientResult["action"],
): BackupClientResult {
  if (!record(value)) throw cliError("verification-failed", true);
  const keys = Object.keys(value).sort().join(",");
  const expectedKeys =
    expectedAction === "create"
      ? "action,backupId,chainHead,format,manifestObjectKey,records,storedBytes,version"
      : "action,backupId,chainHead,connectorAuthState,format,records,storedBytes,version";
  if (
    keys !== expectedKeys ||
    value["format"] !== "memory-cortex/backup-result" ||
    value["version"] !== 1 ||
    value["action"] !== expectedAction ||
    !safe(value["backupId"]) ||
    !nonnegative(value["records"]) ||
    !nonnegative(value["storedBytes"]) ||
    (value["chainHead"] !== null && !hash(value["chainHead"])) ||
    (expectedAction === "create" &&
      !safeObjectKey(value["manifestObjectKey"])) ||
    (expectedAction === "verify-latest" &&
      value["connectorAuthState"] !== "reauth-required")
  )
    throw cliError("verification-failed", true);
  return value as unknown as BackupClientResult;
}

function parseAccessCredential(value: Uint8Array): {
  readonly clientId: string;
  readonly clientSecret: string;
} {
  try {
    const parsed = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(value),
    ) as unknown;
    if (
      !record(parsed) ||
      Object.keys(parsed).sort().join(",") !== "clientId,clientSecret" ||
      !safe(parsed["clientId"]) ||
      typeof parsed["clientSecret"] !== "string" ||
      parsed["clientSecret"].length < 16 ||
      parsed["clientSecret"].length > 4_096
    )
      throw new TypeError();
    return {
      clientId: parsed["clientId"],
      clientSecret: parsed["clientSecret"],
    };
  } catch {
    throw cliError("credential-unavailable");
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safe(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(value)
  );
}

function hash(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value);
}

function safeObjectKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,511}$/u.test(value) &&
    !value.includes("//") &&
    !value.split("/").some((part) => part === "." || part === "..")
  );
}

function nonnegative(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
