import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

import { cliError } from "./errors.js";

const MAX_BYTES = 16 * 1_024;

export interface InstalledRuntimeConfig {
  readonly format: "memory-cortex/runtime-config";
  readonly version: 2;
  readonly accessDomain: string;
  readonly installId: string;
  readonly endpoint: string;
  readonly extractionModel?: string | undefined;
  readonly profile: "cloud-native" | "codex-hybrid" | "exact-only";
  readonly spaces: readonly InstalledRuntimeSpace[];
}

export interface InstalledRuntimeSpace {
  readonly key: string;
  readonly displayName: string;
  readonly credentialKeys: {
    readonly backup: string;
    readonly ingest?: string | undefined;
    readonly installAdmin: string;
    readonly interactive: string;
    readonly sessionMiner?: string | undefined;
  };
}

export async function writeRuntimeConfig(
  path: string,
  config: InstalledRuntimeConfig,
): Promise<void> {
  validate(config);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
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
    await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
  } catch {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw cliError("state-write-failed", true);
  }
}

export async function readRuntimeConfig(
  path: string,
): Promise<InstalledRuntimeConfig> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o777) !== 0o600 ||
      metadata.size > MAX_BYTES
    )
      throw cliError("state-permissions");
    const buffer = Buffer.alloc(metadata.size + 1);
    const result = await handle.read(buffer, 0, buffer.byteLength, 0);
    if (result.bytesRead !== metadata.size) throw cliError("state-invalid");
    const value = JSON.parse(
      buffer.subarray(0, result.bytesRead).toString("utf8"),
    ) as unknown;
    validate(value);
    return value;
  } catch (error) {
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("state-invalid");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function validate(value: unknown): asserts value is InstalledRuntimeConfig {
  if (
    !record(value) ||
    !runtimeKeys(value) ||
    value["format"] !== "memory-cortex/runtime-config" ||
    value["version"] !== 2 ||
    typeof value["accessDomain"] !== "string" ||
    !hostname(value["accessDomain"]) ||
    !safe(value["installId"]) ||
    typeof value["endpoint"] !== "string" ||
    !exactHttps(value["endpoint"]) ||
    value["endpoint"] !== `https://${value["accessDomain"]}/mcp` ||
    (value["profile"] !== "cloud-native" &&
      value["profile"] !== "codex-hybrid" &&
      value["profile"] !== "exact-only") ||
    (value["profile"] === "exact-only"
      ? value["extractionModel"] !== undefined
      : !model(value["extractionModel"])) ||
    !Array.isArray(value["spaces"]) ||
    value["spaces"].length < 1 ||
    value["spaces"].length > 32 ||
    !value["spaces"].every(installedSpace) ||
    new Set(
      value["spaces"].map((space) => (space as InstalledRuntimeSpace).key),
    ).size !== value["spaces"].length
  )
    throw cliError("state-invalid");
}

function installedSpace(value: unknown): value is InstalledRuntimeSpace {
  if (
    !record(value) ||
    Object.keys(value).sort().join(",") !== "credentialKeys,displayName,key" ||
    !safe(value["key"]) ||
    typeof value["displayName"] !== "string" ||
    value["displayName"].length < 1 ||
    value["displayName"].length > 128 ||
    value["displayName"].trim() !== value["displayName"] ||
    !record(value["credentialKeys"])
  )
    return false;
  const credentials = value["credentialKeys"];
  const keys = Object.keys(credentials).sort().join(",");
  if (!credentialKeys(keys)) return false;
  return (
    safe(credentials["backup"]) &&
    safe(credentials["installAdmin"]) &&
    safe(credentials["interactive"]) &&
    (credentials["sessionMiner"] === undefined ||
      safe(credentials["sessionMiner"])) &&
    (credentials["ingest"] === undefined || safe(credentials["ingest"])) &&
    new Set(Object.values(credentials)).size ===
      Object.values(credentials).length
  );
}

function runtimeKeys(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value).sort().join(",");
  return (
    keys === "accessDomain,endpoint,format,installId,profile,spaces,version" ||
    keys ===
      "accessDomain,endpoint,extractionModel,format,installId,profile,spaces,version"
  );
}

function credentialKeys(keys: string): boolean {
  return new Set([
    "backup,installAdmin,interactive",
    "backup,ingest,installAdmin,interactive",
    "backup,installAdmin,interactive,sessionMiner",
    "backup,ingest,installAdmin,interactive,sessionMiner",
  ]).has(keys);
}

function model(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 3 &&
    value.length <= 255 &&
    /^[A-Za-z0-9@/._:-]+$/.test(value)
  );
}

export function runtimeSpace(
  config: InstalledRuntimeConfig,
  key: string,
): InstalledRuntimeSpace {
  const found = config.spaces.find((space) => space.key === key);
  if (found === undefined) throw cliError("state-invalid");
  return found;
}
function safe(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  );
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function exactHttps(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.hash === "" &&
      url.toString() === value
    );
  } catch {
    return false;
  }
}

function hostname(value: string): boolean {
  return (
    value.length >= 3 &&
    value.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])$/.test(value) &&
    value.includes(".") &&
    !value.includes("..")
  );
}
