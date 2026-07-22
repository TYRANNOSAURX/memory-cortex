import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

import type {
  InferenceProfile,
  InstallRequest,
} from "@memory-cortex/installer";

import { cliError } from "./errors.js";

const MAX_CONFIG_BYTES = 64 * 1_024;
const SECRET_KEY =
  /(?:api.?key|authorization|bearer|credential|password|private.?key|secret|token)/i;
const SECRET_VALUE = /(?:^Bearer\s|^cfut_|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

export interface CloudInstallConfig {
  readonly accountId: string;
  readonly accessDomain: string;
  readonly accessIssuer: string;
  readonly embeddingModel?: string | undefined;
  readonly endpoint: string;
  readonly extractionModel?: string | undefined;
  readonly resourcePrefix: string;
  readonly vectorDimensions?: number | undefined;
}

export interface CliInstallConfig extends InstallRequest {
  readonly format: "memory-cortex/cli-config";
  readonly version: 1;
  readonly cloud: CloudInstallConfig;
  readonly connectorConfigs: readonly ConnectorInstanceConfig[];
}

export type ConnectorInstanceConfig =
  GmailInstanceConfig | GraphInstanceConfig | ImapInstanceConfig;

export interface ConnectorInstanceBase {
  readonly connectorInstanceId: string;
  readonly spaceKey: string;
  readonly source: string;
}

export interface GmailInstanceConfig extends ConnectorInstanceBase {
  readonly kind: "gmail";
  readonly clientId: string;
  readonly userId: string;
  readonly labelId: string;
}

export interface GraphInstanceConfig extends ConnectorInstanceBase {
  readonly kind: "microsoft-graph";
  readonly clientId: string;
  readonly mailbox: "me";
  readonly folderId: string;
}

export interface ImapInstanceConfig extends ConnectorInstanceBase {
  readonly kind: "imap";
  readonly host: string;
  readonly port: number;
  readonly account: string;
  readonly folders: readonly string[];
  readonly authMode: "app-password" | "oauth2" | "password";
}

export async function readCliInstallConfig(
  path: string,
): Promise<CliInstallConfig> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      metadata.size > MAX_CONFIG_BYTES
    ) {
      throw cliError("input-invalid");
    }
    const bytes = Buffer.alloc(metadata.size + 1);
    const read = await handle.read(bytes, 0, bytes.byteLength, 0);
    if (read.bytesRead !== metadata.size) throw cliError("input-invalid");
    return parseCliInstallConfig(
      JSON.parse(bytes.subarray(0, read.bytesRead).toString("utf8")),
    );
  } catch (error) {
    if (isCliError(error)) throw error;
    throw cliError("input-invalid");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function writeCliInstallConfig(
  path: string,
  input: unknown,
): Promise<CliInstallConfig> {
  const config = parseCliInstallConfig(input);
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
    return config;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    if (isCliError(error)) throw error;
    throw cliError("state-write-failed", true);
  }
}

export function parseCliInstallConfig(value: unknown): CliInstallConfig {
  rejectEmbeddedCredential(value);
  const baseKeys = [
    "clients",
    "cloud",
    "connectors",
    "format",
    "installId",
    "profile",
    "spaceDisplayNames",
    "version",
  ];
  if (
    !record(value) ||
    (!exactKeys(value, baseKeys) &&
      !exactKeys(value, [...baseKeys, "connectorConfigs"]))
  )
    throw cliError("input-invalid");
  if (
    value["format"] !== "memory-cortex/cli-config" ||
    value["version"] !== 1 ||
    !safeId(value["installId"]) ||
    !profile(value["profile"]) ||
    !displayNameArray(value["spaceDisplayNames"]) ||
    !enumArray(
      value["connectors"],
      ["gmail", "imap", "microsoft-graph"],
      0,
      3,
    ) ||
    !enumArray(value["clients"], ["claude-code", "codex", "generic-mcp"], 1, 3)
  )
    throw cliError("input-invalid");
  const cloud = parseCloud(value["cloud"], value["profile"]);
  const connectorConfigs = parseConnectorConfigs(
    value["connectorConfigs"] ?? [],
    value["spaceDisplayNames"].length,
  );
  if (
    (value["connectors"].length === 0) !== (connectorConfigs.length === 0) ||
    (connectorConfigs.length > 0 &&
      !sameSet(
        value["connectors"],
        connectorConfigs.map(({ kind }) => kind),
      ))
  )
    throw cliError("input-invalid");
  return Object.freeze({
    format: "memory-cortex/cli-config",
    version: 1,
    installId: value["installId"],
    profile: value["profile"],
    spaceDisplayNames: Object.freeze([...value["spaceDisplayNames"]]),
    connectors: Object.freeze([...value["connectors"]]),
    clients: Object.freeze([...value["clients"]]),
    connectorConfigs,
    cloud,
  }) as CliInstallConfig;
}

function parseConnectorConfigs(
  value: unknown,
  spaceCount: number,
): readonly ConnectorInstanceConfig[] {
  if (!Array.isArray(value) || value.length > 32)
    throw cliError("input-invalid");
  const parsed = value.map((item) => parseConnectorConfig(item, spaceCount));
  if (
    new Set(parsed.map(({ connectorInstanceId }) => connectorInstanceId))
      .size !== parsed.length
  )
    throw cliError("input-invalid");
  return Object.freeze(parsed);
}

function parseConnectorConfig(
  value: unknown,
  spaceCount: number,
): ConnectorInstanceConfig {
  if (!record(value)) throw cliError("input-invalid");
  const base = connectorBase(value, spaceCount);
  switch (value["kind"]) {
    case "gmail":
      if (
        !exactKeys(value, [
          "clientId",
          "connectorInstanceId",
          "kind",
          "labelId",
          "source",
          "spaceKey",
          "userId",
        ]) ||
        !boundedToken(value["clientId"], 3, 512) ||
        !boundedToken(value["userId"], 1, 320) ||
        !boundedToken(value["labelId"], 1, 512)
      )
        throw cliError("input-invalid");
      return Object.freeze({
        ...base,
        kind: "gmail",
        clientId: value["clientId"],
        userId: value["userId"],
        labelId: value["labelId"],
      });
    case "microsoft-graph":
      if (
        !exactKeys(value, [
          "clientId",
          "connectorInstanceId",
          "folderId",
          "kind",
          "mailbox",
          "source",
          "spaceKey",
        ]) ||
        !boundedToken(value["clientId"], 3, 512) ||
        value["mailbox"] !== "me" ||
        !boundedToken(value["folderId"], 1, 512)
      )
        throw cliError("input-invalid");
      return Object.freeze({
        ...base,
        kind: "microsoft-graph",
        clientId: value["clientId"],
        mailbox: "me",
        folderId: value["folderId"],
      });
    case "imap": {
      if (
        !exactKeys(value, [
          "account",
          "authMode",
          "connectorInstanceId",
          "folders",
          "host",
          "kind",
          "port",
          "source",
          "spaceKey",
        ]) ||
        typeof value["host"] !== "string" ||
        !validHostname(value["host"]) ||
        !Number.isSafeInteger(value["port"]) ||
        (value["port"] as number) < 1 ||
        (value["port"] as number) > 65_535 ||
        !boundedToken(value["account"], 1, 320) ||
        !stringList(value["folders"], 1, 64, 512) ||
        (value["authMode"] !== "app-password" &&
          value["authMode"] !== "oauth2" &&
          value["authMode"] !== "password")
      )
        throw cliError("input-invalid");
      return Object.freeze({
        ...base,
        kind: "imap",
        host: value["host"],
        port: value["port"] as number,
        account: value["account"],
        folders: Object.freeze([...value["folders"]]),
        authMode: value["authMode"],
      });
    }
    default:
      throw cliError("input-invalid");
  }
}

function connectorBase(
  value: Readonly<Record<string, unknown>>,
  spaceCount: number,
): ConnectorInstanceBase {
  if (
    !boundedToken(value["connectorInstanceId"], 2, 128) ||
    !/^[a-z][a-z0-9.-]{1,127}$/.test(value["connectorInstanceId"]) ||
    typeof value["spaceKey"] !== "string" ||
    !/^space-[1-9][0-9]*$/.test(value["spaceKey"]) ||
    Number(value["spaceKey"].slice("space-".length)) > spaceCount ||
    !boundedToken(value["source"], 1, 128)
  )
    throw cliError("input-invalid");
  return {
    connectorInstanceId: value["connectorInstanceId"],
    spaceKey: value["spaceKey"],
    source: value["source"],
  };
}

function boundedToken(
  value: unknown,
  minimum: number,
  maximum: number,
): value is string {
  return (
    typeof value === "string" &&
    value.length >= minimum &&
    value.length <= maximum &&
    !hasControl(value)
  );
}

function stringList(
  value: unknown,
  minimum: number,
  maximum: number,
  maxItem: number,
): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= minimum &&
    value.length <= maximum &&
    value.every(
      (item) =>
        typeof item === "string" &&
        item.trim() === item &&
        item.length > 0 &&
        item.length <= maxItem &&
        !hasControl(item),
    ) &&
    new Set(value.map((item) => item.toLowerCase())).size === value.length
  );
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return (
    new Set(left).size === new Set(right).size &&
    [...new Set(left)].every((item) => new Set(right).has(item))
  );
}

export function rejectEmbeddedCredential(value: unknown): void {
  const visit = (candidate: unknown): void => {
    if (typeof candidate === "string") {
      if (SECRET_VALUE.test(candidate)) throw cliError("input-invalid");
      return;
    }
    if (Array.isArray(candidate)) {
      for (const item of candidate) visit(item);
      return;
    }
    if (!record(candidate)) return;
    for (const [key, nested] of Object.entries(candidate)) {
      if (SECRET_KEY.test(key)) throw cliError("input-invalid");
      visit(nested);
    }
  };
  visit(value);
}

function parseCloud(
  value: unknown,
  runtimeProfile: InferenceProfile,
): CloudInstallConfig {
  const semantic = runtimeProfile !== "exact-only";
  const extraction = runtimeProfile !== "exact-only";
  const keys = [
    "accessDomain",
    "accessIssuer",
    "accountId",
    "endpoint",
    "resourcePrefix",
    ...(semantic ? ["embeddingModel", "vectorDimensions"] : []),
    ...(extraction ? ["extractionModel"] : []),
  ];
  if (!record(value) || !exactKeys(value, keys))
    throw cliError("input-invalid");
  if (
    typeof value["accountId"] !== "string" ||
    !/^[a-f0-9]{32}$/.test(value["accountId"]) ||
    typeof value["accessDomain"] !== "string" ||
    !validHostname(value["accessDomain"]) ||
    typeof value["resourcePrefix"] !== "string" ||
    !/^[a-z][a-z0-9-]{2,39}$/.test(value["resourcePrefix"]) ||
    (semantic &&
      (!Number.isSafeInteger(value["vectorDimensions"]) ||
        (value["vectorDimensions"] as number) < 1 ||
        (value["vectorDimensions"] as number) > 1_536)) ||
    typeof value["endpoint"] !== "string" ||
    !exactHttpsUrl(value["endpoint"]) ||
    value["endpoint"] !== `https://${value["accessDomain"]}/mcp` ||
    typeof value["accessIssuer"] !== "string" ||
    !validAccessIssuer(value["accessIssuer"]) ||
    (semantic && !model(value["embeddingModel"])) ||
    (extraction && !model(value["extractionModel"]))
  )
    throw cliError("input-invalid");
  return Object.freeze({
    accountId: value["accountId"],
    accessDomain: value["accessDomain"],
    accessIssuer: value["accessIssuer"],
    endpoint: value["endpoint"],
    resourcePrefix: value["resourcePrefix"],
    ...(semantic
      ? {
          embeddingModel: value["embeddingModel"] as string,
          vectorDimensions: value["vectorDimensions"] as number,
        }
      : {}),
    ...(extraction
      ? { extractionModel: value["extractionModel"] as string }
      : {}),
  }) as CloudInstallConfig;
}

function exactHttpsUrl(value: string): boolean {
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

function validHostname(value: string): boolean {
  return (
    value.length <= 253 &&
    value.split(".").length >= 2 &&
    value
      .split(".")
      .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  );
}

function validAccessIssuer(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.hash === "" &&
      url.search === "" &&
      url.pathname === "/" &&
      url.hostname.endsWith(".cloudflareaccess.com") &&
      validHostname(url.hostname) &&
      url.toString() === value
    );
  } catch {
    return false;
  }
}

function profile(value: unknown): value is InferenceProfile {
  return (
    value === "bring-your-own" ||
    value === "cloud-native" ||
    value === "codex-hybrid" ||
    value === "exact-only"
  );
}

function model(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 3 &&
    value.length <= 255 &&
    /^[A-Za-z0-9@/._:-]+$/.test(value)
  );
}

function safeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  );
}

function displayName(value: string): boolean {
  return (
    value.trim() === value &&
    value.length >= 1 &&
    value.length <= 128 &&
    !hasControl(value)
  );
}

function stringArray(
  value: unknown,
  min: number,
  max: number,
  check: (value: string) => boolean,
): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= min &&
    value.length <= max &&
    new Set(value).size === value.length &&
    value.every((item) => typeof item === "string" && check(item))
  );
}

function displayNameArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 32 &&
    value.every((item) => typeof item === "string" && displayName(item))
  );
}

function enumArray<T extends string>(
  value: unknown,
  allowed: readonly T[],
  min: number,
  max: number,
): value is T[] {
  return stringArray(value, min, max, (item) => allowed.includes(item as T));
}

function exactKeys(
  value: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

function record(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCliError(value: unknown): boolean {
  return value instanceof Error && value.name === "CliRuntimeError";
}

function hasControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}
