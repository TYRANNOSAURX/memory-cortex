import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import type {
  LocalFolderApprovalToken,
  LocalFolderConfig,
  LocalFolderSchedule,
} from "@memory-cortex/local-connector-runtime";

import { cliError } from "./errors.js";

const MAX_BYTES = 128 * 1_024;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SAFE_MODEL = /^[A-Za-z0-9@/._:-]{1,255}$/u;
const UUID_V4 =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const CONFIG_CREATE_MARKER = ".owner.json";
const CONFIG_CREATE_PAYLOAD = "config.json";

interface LocalConfigCreateMarker {
  readonly format: "memory-cortex/local-runtime-config-create";
  readonly version: 1;
  readonly installId: string;
  readonly finalName: string;
  readonly nonce: string;
  readonly configSha256: string;
}

export type LocalRuntimeProfile =
  "codex-hybrid" | "exact-only" | "ollama-local" | "openai-compatible";

export interface LocalRuntimeSpaceConfig {
  readonly key: string;
  readonly displayName: string;
  readonly spaceId: string;
}

export interface LocalOllamaEmbeddingConfig {
  readonly provider: "ollama";
  readonly baseUrl: string;
  readonly model: string;
  readonly dimensions: number;
  readonly generation: number;
}

export interface LocalOpenAiCompatibleEmbeddingConfig {
  readonly provider: "openai-compatible";
  readonly baseUrl: string;
  readonly model: string;
  readonly dimensions: number;
  readonly generation: number;
  /** Opaque OS credential-store key. Secret bytes never enter this config. */
  readonly authRef?: string | undefined;
}

export type LocalEmbeddingConfig =
  LocalOllamaEmbeddingConfig | LocalOpenAiCompatibleEmbeddingConfig;

export type LocalExtractionConfig =
  | {
      readonly provider: "ollama";
      readonly baseUrl: string;
      readonly model: string;
    }
  | {
      readonly provider: "codex-cli";
      readonly model: string;
      readonly reasoningEffort: "high" | "low" | "medium" | "minimal" | "xhigh";
    }
  | {
      readonly provider: "openai-compatible";
      readonly baseUrl: string;
      readonly model: string;
      /** Opaque OS credential-store key. Secret bytes never enter this config. */
      readonly authRef?: string | undefined;
    };

/**
 * Operator-adjustable bounds for one scheduled session-spool drain. Both
 * members are optional; an absent member keeps the drainer's own default. The
 * pair is constrained so a full batch cannot outlive its lease at the
 * extractor's per-item timeout, which would let a second claim revive an item
 * that is still being processed.
 */
export interface LocalSessionDrainConfig {
  /**
   * Master switch for session mining. Absent means ENABLED, so every existing
   * config keeps today's behavior. `false` stops capture at the hook and skips
   * the drain; it never purges the spool, so re-enabling resumes the backlog.
   */
  readonly enabled?: boolean | undefined;
  readonly maxItems?: number | undefined;
  readonly leaseMilliseconds?: number | undefined;
}

/**
 * The single authority on whether session mining runs, shared by the hook
 * admission path and the maintenance drain so the two cannot disagree.
 *
 * Absence means enabled: only an explicit `false` disables. Anything else would
 * turn a partially-written config into a silent capture outage.
 */
export function localSessionMiningEnabled(
  config: InstalledLocalRuntimeConfig,
): boolean {
  return config.sessions?.enabled !== false;
}

export interface LocalFolderConnectorConfig {
  readonly spaceKey: string;
  readonly config: LocalFolderConfig;
  readonly approval: LocalFolderApprovalToken;
  readonly schedule: LocalFolderSchedule;
}

export interface InstalledLocalRuntimeConfig {
  readonly format: "memory-cortex/local-runtime-config";
  readonly version: 1;
  readonly installId: string;
  readonly profile: LocalRuntimeProfile;
  readonly dataRoot: string;
  readonly createdAt: string;
  readonly spaces: readonly LocalRuntimeSpaceConfig[];
  readonly clients: readonly ("claude-code" | "codex" | "generic-mcp")[];
  readonly embedding?: LocalEmbeddingConfig | undefined;
  readonly extraction?: LocalExtractionConfig | undefined;
  /** Empty means the hook runtime's fenced Claude defaults. */
  readonly transcriptRoots: readonly string[];
  readonly folders: readonly LocalFolderConnectorConfig[];
  /** Absent means the drainer's built-in batch and lease bounds. */
  readonly sessions?: LocalSessionDrainConfig | undefined;
}

export async function writeLocalRuntimeConfig(
  path: string,
  config: InstalledLocalRuntimeConfig,
): Promise<void> {
  validateLocalRuntimeConfig(config);
  const stateRoot = await ensurePrivateStateDirectory(dirname(path));
  const canonicalPath = join(stateRoot, basename(path));
  const bytes = Buffer.from(`${JSON.stringify(config, null, 2)}\n`, "utf8");
  if (bytes.byteLength < 2 || bytes.byteLength > MAX_BYTES)
    throw cliError("state-invalid");
  if (await pathExists(canonicalPath)) {
    await recoverConfigCreateStages(stateRoot, canonicalPath, config.installId);
    throw cliError("client-config-conflict");
  }
  const nonce = randomUUID();
  const stage = join(
    stateRoot,
    `.local-config-create-${config.installId}-${nonce}.tmp`,
  );
  const payload = join(stage, CONFIG_CREATE_PAYLOAD);
  const marker: LocalConfigCreateMarker = {
    format: "memory-cortex/local-runtime-config-create",
    version: 1,
    installId: config.installId,
    finalName: basename(canonicalPath),
    nonce,
    configSha256: sha256(bytes),
  };
  let payloadHandle: FileHandle | undefined;
  try {
    await mkdir(stage, { mode: 0o700 });
    await assertPrivateCreateStage(stage);
    await syncDirectory(stateRoot);
    await writePrivateExclusiveFile(
      join(stage, CONFIG_CREATE_MARKER),
      Buffer.from(`${JSON.stringify(marker, null, 2)}\n`, "utf8"),
    );
    await syncDirectory(stage);
    payloadHandle = await open(
      payload,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        noFollowFlag(),
      0o600,
    );
    const staged = await payloadHandle.stat();
    assertPrivateConfigMetadata(staged);
    await payloadHandle.writeFile(bytes);
    await payloadHandle.sync();
    const complete = await payloadHandle.stat();
    const payloadPath = await lstat(payload);
    if (
      complete.dev !== staged.dev ||
      complete.ino !== staged.ino ||
      complete.size !== bytes.byteLength ||
      complete.dev !== payloadPath.dev ||
      complete.ino !== payloadPath.ino ||
      payloadPath.isSymbolicLink() ||
      sha256((await readPrivateFile(payload, MAX_BYTES, [1])).bytes) !==
        marker.configSha256
    )
      throw cliError("state-permissions");
    await syncDirectory(stage);
    await link(payload, canonicalPath);
    const committed = await lstat(canonicalPath);
    const linkedPayload = await lstat(payload);
    if (
      committed.dev !== complete.dev ||
      committed.ino !== complete.ino ||
      linkedPayload.dev !== complete.dev ||
      linkedPayload.ino !== complete.ino ||
      committed.nlink !== 2 ||
      linkedPayload.nlink !== 2
    )
      throw cliError("state-permissions");
    await syncDirectory(stateRoot);
    await payloadHandle.close();
    payloadHandle = undefined;
    await cleanupConfigCreateStage(stage, marker, canonicalPath, true);
    await recoverConfigCreateStages(stateRoot, canonicalPath, config.installId);
    const installed = await readLocalRuntimeConfig(canonicalPath);
    if (JSON.stringify(installed) !== JSON.stringify(config))
      throw cliError("client-config-conflict");
  } catch (error) {
    await payloadHandle?.close().catch(() => undefined);
    await cleanupConfigCreateStage(stage, marker, canonicalPath, true).catch(
      () => undefined,
    );
    if (isCliError(error)) throw error;
    if (isFilesystemCode(error, "EEXIST")) {
      await recoverConfigCreateStages(
        stateRoot,
        canonicalPath,
        config.installId,
      ).catch(() => undefined);
      throw cliError("client-config-conflict");
    }
    throw cliError("state-write-failed", true);
  }
}

export async function readLocalRuntimeConfig(
  path: string,
): Promise<InstalledLocalRuntimeConfig> {
  try {
    const stateRoot = await ensurePrivateStateDirectory(dirname(path));
    const canonicalPath = join(stateRoot, basename(path));
    let opened = await readConfigFile(canonicalPath, [1, 2]);
    let value = opened.value;
    validateLocalRuntimeConfig(value);
    await recoverConfigCreateStages(stateRoot, canonicalPath, value.installId);
    if (opened.metadata.nlink !== 1) {
      opened = await readConfigFile(canonicalPath, [1]);
      value = opened.value;
      validateLocalRuntimeConfig(value);
    }
    return freezeConfig(value);
  } catch (error) {
    if (isCliError(error)) throw error;
    throw cliError("state-invalid");
  }
}

/** Validates a snapshot recovery descriptor and binds it to a new data root. */
export function recoverLocalRuntimeConfig(
  value: unknown,
  dataRoot: string,
): InstalledLocalRuntimeConfig {
  validateLocalRuntimeConfig(value);
  const recovered: InstalledLocalRuntimeConfig = { ...value, dataRoot };
  validateLocalRuntimeConfig(recovered);
  return freezeConfig(recovered);
}

/** Replace an existing config only when it still matches the caller's read. */
export async function replaceLocalRuntimeConfig(
  path: string,
  expected: InstalledLocalRuntimeConfig,
  next: InstalledLocalRuntimeConfig,
): Promise<void> {
  validateLocalRuntimeConfig(expected);
  validateLocalRuntimeConfig(next);
  const stateRoot = await ensurePrivateStateDirectory(dirname(path));
  const canonicalPath = join(stateRoot, basename(path));
  const current = await readLocalRuntimeConfig(canonicalPath);
  if (JSON.stringify(current) !== JSON.stringify(expected)) {
    throw cliError("state-busy", true);
  }
  const before = await lstat(canonicalPath);
  assertPrivateConfigMetadata(before);
  const temporary = join(
    stateRoot,
    `.local-config-${next.installId}-${randomUUID()}.tmp`,
  );
  let handle;
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        noFollowFlag(),
      0o600,
    );
    assertPrivateConfigMetadata(await handle.stat());
    await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    const stillCurrent = await lstat(canonicalPath);
    if (
      before.dev !== stillCurrent.dev ||
      before.ino !== stillCurrent.ino ||
      before.mtimeMs !== stillCurrent.mtimeMs ||
      before.ctimeMs !== stillCurrent.ctimeMs ||
      before.size !== stillCurrent.size
    ) {
      throw cliError("state-busy", true);
    }
    await rename(temporary, canonicalPath);
    await syncDirectory(stateRoot);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    if (isCliError(error)) throw error;
    throw cliError("state-write-failed", true);
  }
}

/** Establish the owned, canonical trust boundary used by every local entrypoint. */
export async function ensurePrivateStateDirectory(
  path: string,
): Promise<string> {
  if (!isAbsolute(path)) throw cliError("state-permissions");
  const absolute = resolve(path);
  try {
    await mkdir(absolute, { mode: 0o700 });
  } catch (error) {
    if (!isFilesystemCode(error, "EEXIST")) throw cliError("state-permissions");
  }
  let handle;
  try {
    handle = await open(
      absolute,
      constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | noFollowFlag(),
    );
    const metadata = await handle.stat();
    const pathMetadata = await lstat(absolute);
    const canonical = await realpath(absolute);
    const canonicalMetadata = await lstat(canonical);
    if (
      !metadata.isDirectory() ||
      pathMetadata.isSymbolicLink() ||
      metadata.dev !== pathMetadata.dev ||
      metadata.ino !== pathMetadata.ino ||
      metadata.dev !== canonicalMetadata.dev ||
      metadata.ino !== canonicalMetadata.ino ||
      !isOwnedByCurrentUser(metadata.uid) ||
      !isPrivateMode(metadata.mode, 0o700)
    ) {
      throw cliError("state-permissions");
    }
    return canonical;
  } catch (error) {
    if (isCliError(error)) throw error;
    throw cliError("state-permissions");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function localRuntimeSpace(
  config: InstalledLocalRuntimeConfig,
  key: string,
): LocalRuntimeSpaceConfig {
  const found = config.spaces.find((space) => space.key === key);
  if (found === undefined) throw cliError("state-invalid");
  return found;
}

export function localRuntimeConfigPath(
  stateDirectory: string,
  installId: string,
): string {
  if (!isAbsolute(stateDirectory) || !SAFE_ID.test(installId))
    throw cliError("input-invalid");
  return `${stateDirectory}/${installId}.local.json`;
}

/** Stable, non-secret reference used to address provider auth in the OS vault. */
export function localProviderAuthRef(
  installId: string,
  target: "embedding" | "extraction",
): string {
  if (!SAFE_ID.test(installId)) throw cliError("input-invalid");
  const installDigest = createHash("sha256")
    .update(Buffer.from(installId, "utf8"))
    .digest("hex")
    .slice(0, 32);
  return `local-provider-${installDigest}-${target}`;
}

function validateLocalRuntimeConfig(
  value: unknown,
): asserts value is InstalledLocalRuntimeConfig {
  if (
    !record(value) ||
    !exactKeys(value, [
      "clients",
      "createdAt",
      "dataRoot",
      "embedding",
      "extraction",
      "folders",
      "format",
      "installId",
      "profile",
      "sessions",
      "spaces",
      "transcriptRoots",
      "version",
    ]) ||
    value["format"] !== "memory-cortex/local-runtime-config" ||
    value["version"] !== 1 ||
    !safeId(value["installId"]) ||
    !localProfile(value["profile"]) ||
    !safeAbsolutePath(value["dataRoot"]) ||
    !timestamp(value["createdAt"]) ||
    !spaces(value["spaces"]) ||
    !clients(value["clients"]) ||
    !absolutePathList(value["transcriptRoots"], 0, 16) ||
    !folders(value["folders"], value["spaces"]) ||
    !sessionDrain(value["sessions"])
  ) {
    throw cliError("state-invalid");
  }
  const embedding = parseEmbedding(value["embedding"], value["installId"]);
  const extraction = parseExtraction(value["extraction"], value["installId"]);
  if (
    (value["profile"] === "exact-only" &&
      (embedding !== undefined || extraction !== undefined)) ||
    (value["profile"] === "ollama-local" &&
      (embedding?.provider !== "ollama" ||
        extraction?.provider !== "ollama")) ||
    (value["profile"] === "codex-hybrid" &&
      (embedding?.provider !== "ollama" ||
        extraction?.provider !== "codex-cli")) ||
    (value["profile"] === "openai-compatible" &&
      (embedding?.provider !== "openai-compatible" ||
        extraction?.provider !== "openai-compatible"))
  ) {
    throw cliError("state-invalid");
  }
}

function freezeConfig(
  value: InstalledLocalRuntimeConfig,
): InstalledLocalRuntimeConfig {
  return Object.freeze({
    ...value,
    spaces: Object.freeze(
      value.spaces.map((space) => Object.freeze({ ...space })),
    ),
    clients: Object.freeze([...value.clients]),
    transcriptRoots: Object.freeze([...value.transcriptRoots]),
    ...(value.embedding === undefined
      ? {}
      : { embedding: Object.freeze({ ...value.embedding }) }),
    ...(value.extraction === undefined
      ? {}
      : { extraction: Object.freeze({ ...value.extraction }) }),
    ...(value.sessions === undefined
      ? {}
      : { sessions: Object.freeze({ ...value.sessions }) }),
    folders: Object.freeze(
      value.folders.map((folder) =>
        Object.freeze({
          ...folder,
          config: Object.freeze({
            ...folder.config,
            allowedRoots: Object.freeze([...folder.config.allowedRoots]),
            ...(folder.config.extensions === undefined
              ? {}
              : { extensions: Object.freeze([...folder.config.extensions]) }),
            ...(folder.config.deniedPathSegments === undefined
              ? {}
              : {
                  deniedPathSegments: Object.freeze([
                    ...folder.config.deniedPathSegments,
                  ]),
                }),
            ...(folder.config.deniedFileNames === undefined
              ? {}
              : {
                  deniedFileNames: Object.freeze([
                    ...folder.config.deniedFileNames,
                  ]),
                }),
          }),
          approval: Object.freeze({ ...folder.approval }),
          schedule: Object.freeze({ ...folder.schedule }),
        }),
      ),
    ),
  });
}

function spaces(value: unknown): value is readonly LocalRuntimeSpaceConfig[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32)
    return false;
  const parsed = value.every(
    (space) =>
      record(space) &&
      exactKeys(space, ["displayName", "key", "spaceId"]) &&
      safeId(space["key"]) &&
      boundedString(space["displayName"], 1, 128) &&
      boundedString(space["spaceId"], 1, 512),
  );
  if (!parsed) return false;
  const rows = value as unknown as readonly LocalRuntimeSpaceConfig[];
  return (
    new Set(rows.map(({ key }) => key)).size === rows.length &&
    new Set(rows.map(({ spaceId }) => spaceId)).size === rows.length
  );
}

function clients(
  value: unknown,
): value is InstalledLocalRuntimeConfig["clients"] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3)
    return false;
  const allowed = new Set(["claude-code", "codex", "generic-mcp"]);
  return (
    value.every((item) => typeof item === "string" && allowed.has(item)) &&
    new Set(value).size === value.length
  );
}

function folders(
  value: unknown,
  configuredSpaces: readonly LocalRuntimeSpaceConfig[],
): value is readonly LocalFolderConnectorConfig[] {
  if (!Array.isArray(value) || value.length > 64) return false;
  const spaceKeys = new Set(configuredSpaces.map(({ key }) => key));
  const parsed = value.every(
    (folder) =>
      record(folder) &&
      exactKeys(folder, ["approval", "config", "schedule", "spaceKey"]) &&
      typeof folder["spaceKey"] === "string" &&
      spaceKeys.has(folder["spaceKey"]) &&
      folderConfig(folder["config"]) &&
      folderApproval(
        folder["approval"],
        folder["config"],
        configuredSpaces.find(({ key }) => key === folder["spaceKey"])?.spaceId,
      ) &&
      folderSchedule(folder["schedule"]),
  );
  if (!parsed) return false;
  const ids = value.map(
    (folder) =>
      (folder as LocalFolderConnectorConfig).config.connectorInstanceId,
  );
  return new Set(ids).size === ids.length;
}

function folderConfig(value: unknown): value is LocalFolderConfig {
  if (
    !record(value) ||
    !exactKeys(value, [
      "allowInitiallyEmptyRoots",
      "allowedRoots",
      "circuitBreakerMinimumFiles",
      "connectorInstanceId",
      "deniedFileNames",
      "deniedPathSegments",
      "extensions",
      "maxDeleteFraction",
      "maxEventsPerPage",
      "maxFileBytes",
      "maxFiles",
      "maxPreviewSamples",
      "maxRewriteFraction",
      "maxTotalBytes",
      "source",
    ]) ||
    !safeId(value["connectorInstanceId"]) ||
    !boundedString(value["source"], 1, 128) ||
    !absolutePathList(value["allowedRoots"], 1, 16) ||
    (value["extensions"] !== undefined &&
      !extensionList(value["extensions"])) ||
    (value["deniedPathSegments"] !== undefined &&
      !boundedStringList(value["deniedPathSegments"], 1, 128)) ||
    (value["deniedFileNames"] !== undefined &&
      !boundedStringList(value["deniedFileNames"], 1, 256)) ||
    !optionalInteger(value["maxFileBytes"], 1, 128 * 1_024 * 1_024) ||
    !optionalInteger(value["maxFiles"], 1, 10_000_000) ||
    !optionalInteger(value["maxTotalBytes"], 1, Number.MAX_SAFE_INTEGER) ||
    !optionalInteger(value["maxEventsPerPage"], 1, 10_000) ||
    !optionalInteger(value["maxPreviewSamples"], 1, 1_000) ||
    !optionalBoolean(value["allowInitiallyEmptyRoots"]) ||
    !optionalInteger(value["circuitBreakerMinimumFiles"], 1, 1_000_000) ||
    !optionalFraction(value["maxDeleteFraction"]) ||
    !optionalFraction(value["maxRewriteFraction"])
  )
    return false;
  return true;
}

function folderApproval(
  value: unknown,
  config: LocalFolderConfig,
  spaceId: string | undefined,
): value is LocalFolderApprovalToken {
  return (
    spaceId !== undefined &&
    record(value) &&
    exactKeys(value, [
      "approvalId",
      "approved",
      "bindingDigest",
      "connectorInstanceId",
      "formatVersion",
      "policyFingerprint",
      "source",
      "spaceId",
    ]) &&
    value["formatVersion"] === 1 &&
    value["approved"] === true &&
    typeof value["approvalId"] === "string" &&
    /^[a-f0-9]{48}$/u.test(value["approvalId"]) &&
    value["spaceId"] === spaceId &&
    value["connectorInstanceId"] === config.connectorInstanceId &&
    value["source"] === config.source &&
    typeof value["policyFingerprint"] === "string" &&
    /^[a-f0-9]{64}$/u.test(value["policyFingerprint"]) &&
    typeof value["bindingDigest"] === "string" &&
    /^[a-f0-9]{64}$/u.test(value["bindingDigest"])
  );
}

function folderSchedule(value: unknown): value is LocalFolderSchedule {
  return (
    record(value) &&
    exactKeys(value, ["enabled", "intervalMs", "revision"]) &&
    typeof value["enabled"] === "boolean" &&
    safeInteger(value["intervalMs"], 1_000, 604_800_000) &&
    (value["revision"] === undefined ||
      safeInteger(value["revision"], 0, Number.MAX_SAFE_INTEGER))
  );
}

function parseEmbedding(
  value: unknown,
  installId: string,
): LocalEmbeddingConfig | undefined {
  if (value === undefined) return undefined;
  if (!record(value)) throw cliError("state-invalid");
  if (value["provider"] === "ollama") {
    if (
      !exactKeys(value, [
        "baseUrl",
        "dimensions",
        "generation",
        "model",
        "provider",
      ]) ||
      !loopbackOllamaUrl(value["baseUrl"]) ||
      !model(value["model"]) ||
      !safeInteger(value["dimensions"], 1, 65_536) ||
      !safeInteger(value["generation"], 0, Number.MAX_SAFE_INTEGER)
    ) {
      throw cliError("state-invalid");
    }
    return value as unknown as LocalOllamaEmbeddingConfig;
  }
  if (
    value["provider"] === "openai-compatible" &&
    exactKeys(value, [
      "authRef",
      "baseUrl",
      "dimensions",
      "generation",
      "model",
      "provider",
    ]) &&
    openAiCompatibleUrl(value["baseUrl"]) &&
    model(value["model"]) &&
    safeInteger(value["dimensions"], 1, 65_536) &&
    safeInteger(value["generation"], 0, Number.MAX_SAFE_INTEGER) &&
    providerAuthRef(
      value["authRef"],
      installId,
      "embedding",
      remoteProviderUrl(value["baseUrl"]),
    )
  ) {
    return value as unknown as LocalOpenAiCompatibleEmbeddingConfig;
  }
  throw cliError("state-invalid");
}

function parseExtraction(
  value: unknown,
  installId: string,
): LocalExtractionConfig | undefined {
  if (value === undefined) return undefined;
  if (!record(value) || !model(value["model"])) throw cliError("state-invalid");
  if (
    value["provider"] === "ollama" &&
    exactKeys(value, ["baseUrl", "model", "provider"]) &&
    loopbackOllamaUrl(value["baseUrl"])
  ) {
    return value as unknown as LocalExtractionConfig;
  }
  if (
    value["provider"] === "codex-cli" &&
    exactKeys(value, ["model", "provider", "reasoningEffort"]) &&
    ["minimal", "low", "medium", "high", "xhigh"].includes(
      String(value["reasoningEffort"]),
    )
  ) {
    return value as unknown as LocalExtractionConfig;
  }
  if (
    value["provider"] === "openai-compatible" &&
    exactKeys(value, ["authRef", "baseUrl", "model", "provider"]) &&
    openAiCompatibleUrl(value["baseUrl"]) &&
    providerAuthRef(
      value["authRef"],
      installId,
      "extraction",
      remoteProviderUrl(value["baseUrl"]),
    )
  ) {
    return value as unknown as LocalExtractionConfig;
  }
  throw cliError("state-invalid");
}

function providerAuthRef(
  value: unknown,
  installId: string,
  target: "embedding" | "extraction",
  required: boolean,
): boolean {
  return value === undefined
    ? !required
    : value === localProviderAuthRef(installId, target);
}

function extensionList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 64 &&
    value.every(
      (item) =>
        typeof item === "string" && /^\.[a-z0-9][a-z0-9._-]{0,15}$/u.test(item),
    ) &&
    new Set(value).size === value.length
  );
}

function absolutePathList(
  value: unknown,
  minimum: number,
  maximum: number,
): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length >= minimum &&
    value.length <= maximum &&
    value.every((item) => safeAbsolutePath(item)) &&
    new Set(value).size === value.length
  );
}

function boundedStringList(
  value: unknown,
  minimum: number,
  maximumBytes: number,
): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length >= minimum &&
    value.length <= 256 &&
    value.every(
      (item) => boundedString(item, 1, maximumBytes) && !/[\\/]/u.test(item),
    ) &&
    new Set(value).size === value.length
  );
}

function optionalInteger(
  value: unknown,
  minimum: number,
  maximum: number,
): boolean {
  return value === undefined || safeInteger(value, minimum, maximum);
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function optionalFraction(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= 1)
  );
}

function loopbackOllamaUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === "" &&
      url.toString() === value
    );
  } catch {
    return false;
  }
}

function openAiCompatibleUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2_048) return false;
  try {
    const url = new URL(value);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    return (
      (url.protocol === "https:" || (loopback && url.protocol === "http:")) &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === "" &&
      url.pathname.endsWith("/") &&
      url.toString() === value
    );
  } catch {
    return false;
  }
}

function remoteProviderUrl(value: unknown): boolean {
  if (!openAiCompatibleUrl(value)) return true;
  return !["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname);
}

function timestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function safeAbsolutePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    isAbsolute(value) &&
    value.length <= 4_096 &&
    !value.includes("\0") &&
    !value.includes("\r") &&
    !value.includes("\n")
  );
}

function model(value: unknown): value is string {
  return typeof value === "string" && SAFE_MODEL.test(value);
}

function safeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID.test(value);
}

function localProfile(value: unknown): value is LocalRuntimeProfile {
  return (
    value === "codex-hybrid" ||
    value === "exact-only" ||
    value === "ollama-local" ||
    value === "openai-compatible"
  );
}

function boundedString(
  value: unknown,
  minimum: number,
  maximum: number,
): value is string {
  return (
    typeof value === "string" &&
    value.length >= minimum &&
    value.length <= maximum &&
    value.trim() === value &&
    !value.includes("\0")
  );
}

/**
 * Mirrors LocalSessionSpoolDrainer's own bounds and the codex extractor's
 * per-item timeout. The invariant below is what keeps a batch inside its lease:
 * if maxItems items each burn the full timeout, the last completion must still
 * hold a live claim.
 */
const SESSION_DRAIN_DEFAULT_MAX_ITEMS = 12;
const SESSION_DRAIN_DEFAULT_LEASE_MS = 30 * 60_000;
const SESSION_DRAIN_ITEM_TIMEOUT_MS = 120_000;
const SESSION_DRAIN_MAX_ITEMS_CEILING = 100;
const SESSION_DRAIN_MIN_LEASE_MS = 1_000;
const SESSION_DRAIN_MAX_LEASE_MS = 60 * 60_000;

function sessionDrain(value: unknown): boolean {
  if (value === undefined) return true;
  if (
    !record(value) ||
    !exactKeys(value, ["enabled", "leaseMilliseconds", "maxItems"]) ||
    (value["enabled"] !== undefined && typeof value["enabled"] !== "boolean") ||
    (value["maxItems"] !== undefined &&
      !safeInteger(value["maxItems"], 1, SESSION_DRAIN_MAX_ITEMS_CEILING)) ||
    (value["leaseMilliseconds"] !== undefined &&
      !safeInteger(
        value["leaseMilliseconds"],
        SESSION_DRAIN_MIN_LEASE_MS,
        SESSION_DRAIN_MAX_LEASE_MS,
      ))
  ) {
    return false;
  }
  const maxItems = (value["maxItems"] ??
    SESSION_DRAIN_DEFAULT_MAX_ITEMS) as number;
  const leaseMilliseconds = (value["leaseMilliseconds"] ??
    SESSION_DRAIN_DEFAULT_LEASE_MS) as number;
  return maxItems * SESSION_DRAIN_ITEM_TIMEOUT_MS <= leaseMilliseconds;
}

function safeInteger(
  value: unknown,
  minimum: number,
  maximum: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= maximum
  );
}

function exactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].filter((key) => value[key] !== undefined).sort();
  return actual.join(",") === wanted.join(",");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function noFollowFlag(): number {
  return process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
}

function isCliError(error: unknown): error is Error {
  return error instanceof Error && error.name === "CliRuntimeError";
}

async function readConfigFile(
  path: string,
  allowedLinks: readonly number[],
): Promise<{ readonly value: unknown; readonly metadata: Stats }> {
  const opened = await readPrivateFile(path, MAX_BYTES, allowedLinks);
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(opened.bytes),
    ) as unknown;
  } catch {
    throw cliError("state-invalid");
  }
  return { value, metadata: opened.metadata };
}

async function readPrivateFile(
  path: string,
  maximumBytes: number,
  allowedLinks: readonly number[],
): Promise<{ readonly bytes: Uint8Array; readonly metadata: Stats }> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | noFollowFlag());
    const metadata = await handle.stat();
    assertPrivateConfigMetadata(metadata, allowedLinks);
    if (metadata.size < 1 || metadata.size > maximumBytes)
      throw cliError("state-permissions");
    const buffer = Buffer.alloc(metadata.size);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const result = await handle.read(
        buffer,
        offset,
        buffer.byteLength - offset,
        offset,
      );
      if (result.bytesRead === 0) throw cliError("state-invalid");
      offset += result.bytesRead;
    }
    const after = await handle.stat();
    const pathAfter = await lstat(path);
    assertPrivateConfigMetadata(after, allowedLinks);
    if (
      pathAfter.isSymbolicLink() ||
      metadata.dev !== after.dev ||
      metadata.ino !== after.ino ||
      metadata.size !== after.size ||
      metadata.mtimeMs !== after.mtimeMs ||
      metadata.ctimeMs !== after.ctimeMs ||
      after.dev !== pathAfter.dev ||
      after.ino !== pathAfter.ino ||
      after.nlink !== pathAfter.nlink
    )
      throw cliError("state-permissions");
    return { bytes: Uint8Array.from(buffer), metadata: after };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writePrivateExclusiveFile(
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        noFollowFlag(),
      0o600,
    );
    assertPrivateConfigMetadata(await handle.stat());
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function assertPrivateCreateStage(path: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | noFollowFlag(),
    );
    const metadata = await handle.stat();
    const current = await lstat(path);
    if (
      !metadata.isDirectory() ||
      current.isSymbolicLink() ||
      metadata.dev !== current.dev ||
      metadata.ino !== current.ino ||
      !isOwnedByCurrentUser(metadata.uid) ||
      !isPrivateMode(metadata.mode, 0o700)
    )
      throw cliError("state-permissions");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function recoverConfigCreateStages(
  stateRoot: string,
  canonicalPath: string,
  installId: string,
): Promise<void> {
  if (!(await pathExists(canonicalPath))) return;
  const prefix = `.local-config-create-${installId}-`;
  const entries = await readdir(stateRoot, { withFileTypes: true });
  for (const entry of entries) {
    const nonce = entry.name.startsWith(prefix)
      ? entry.name.slice(prefix.length, -".tmp".length)
      : "";
    if (
      !entry.name.startsWith(prefix) ||
      !entry.name.endsWith(".tmp") ||
      !UUID_V4.test(nonce)
    )
      continue;
    const stage = join(stateRoot, entry.name);
    let names: string[];
    try {
      await assertPrivateCreateStage(stage);
      names = await readdir(stage);
    } catch {
      continue;
    }
    // Without a valid marker this directory is foreign, even if it is empty.
    if (names.length === 0) continue;
    const marker = await readConfigCreateMarker(
      stage,
      installId,
      basename(canonicalPath),
    ).catch(() => undefined);
    if (marker === undefined) continue;
    await cleanupConfigCreateStage(stage, marker, canonicalPath, false);
  }
  await syncDirectory(stateRoot);
}

async function readConfigCreateMarker(
  stage: string,
  installId: string,
  finalName: string,
): Promise<LocalConfigCreateMarker> {
  const opened = await readPrivateFile(
    join(stage, CONFIG_CREATE_MARKER),
    16 * 1_024,
    [1],
  );
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(opened.bytes),
    ) as unknown;
  } catch {
    throw cliError("state-permissions");
  }
  if (
    !record(value) ||
    Object.keys(value).sort().join(",") !==
      "configSha256,finalName,format,installId,nonce,version" ||
    value["format"] !== "memory-cortex/local-runtime-config-create" ||
    value["version"] !== 1 ||
    value["installId"] !== installId ||
    value["finalName"] !== finalName ||
    typeof value["nonce"] !== "string" ||
    !UUID_V4.test(value["nonce"]) ||
    basename(stage) !==
      `.local-config-create-${installId}-${value["nonce"]}.tmp` ||
    typeof value["configSha256"] !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(value["configSha256"])
  )
    throw cliError("state-permissions");
  return value as unknown as LocalConfigCreateMarker;
}

async function cleanupConfigCreateStage(
  stage: string,
  expected: LocalConfigCreateMarker,
  canonicalPath: string,
  allowWithoutFinal: boolean,
): Promise<void> {
  try {
    await assertPrivateCreateStage(stage);
    let names = await readdir(stage);
    if (names.length === 0) {
      await rmdir(stage);
      await syncDirectory(dirname(stage));
      return;
    }
    const marker = await readConfigCreateMarker(
      stage,
      expected.installId,
      expected.finalName,
    );
    if (JSON.stringify(marker) !== JSON.stringify(expected))
      throw cliError("state-permissions");
    const payload = join(stage, CONFIG_CREATE_PAYLOAD);
    if (names.includes(CONFIG_CREATE_PAYLOAD)) {
      const payloadMetadata = await inspectPrivateConfigFile(payload, [1, 2]);
      if (payloadMetadata.nlink === 2) {
        const finalMetadata = await lstat(canonicalPath).catch(() => undefined);
        if (
          finalMetadata === undefined ||
          finalMetadata.isSymbolicLink() ||
          finalMetadata.dev !== payloadMetadata.dev ||
          finalMetadata.ino !== payloadMetadata.ino ||
          sha256((await readPrivateFile(payload, MAX_BYTES, [2])).bytes) !==
            marker.configSha256
        )
          throw cliError("state-permissions");
      } else if (!allowWithoutFinal && !(await pathExists(canonicalPath))) {
        return;
      }
      await unlink(payload);
      await syncDirectory(stage);
    }
    names = await readdir(stage);
    if (names.some((name) => name !== CONFIG_CREATE_MARKER)) return;
    await unlink(join(stage, CONFIG_CREATE_MARKER));
    await syncDirectory(stage);
    await rmdir(stage);
    await syncDirectory(dirname(stage));
  } catch (error) {
    if (
      (isFilesystemCode(error, "ENOENT") ||
        (isCliError(error) &&
          "code" in error &&
          error.code === "state-permissions")) &&
      (await publishedConfigMatches(canonicalPath, expected, true))
    )
      return;
    throw error;
  }
}

async function publishedConfigMatches(
  canonicalPath: string,
  expected: LocalConfigCreateMarker,
  requireSingleLink = false,
): Promise<boolean> {
  try {
    const opened = await readPrivateFile(canonicalPath, MAX_BYTES, [1, 2]);
    if (
      sha256(opened.bytes) !== expected.configSha256 ||
      (requireSingleLink && opened.metadata.nlink !== 1)
    )
      return false;
    const value = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(opened.bytes),
    ) as unknown;
    validateLocalRuntimeConfig(value);
    return (
      value.installId === expected.installId &&
      basename(canonicalPath) === expected.finalName
    );
  } catch {
    return false;
  }
}

async function inspectPrivateConfigFile(
  path: string,
  allowedLinks: readonly number[],
): Promise<Stats> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | noFollowFlag());
    const metadata = await handle.stat();
    assertPrivateConfigMetadata(metadata, allowedLinks);
    if (metadata.size > MAX_BYTES) throw cliError("state-permissions");
    const current = await lstat(path);
    if (
      current.isSymbolicLink() ||
      current.dev !== metadata.dev ||
      current.ino !== metadata.ino ||
      current.nlink !== metadata.nlink
    )
      throw cliError("state-permissions");
    return metadata;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isFilesystemCode(error, "ENOENT")) return false;
    throw error;
  }
}

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function assertPrivateConfigMetadata(
  metadata: Stats,
  allowedLinks: readonly number[] = [1],
): void {
  if (
    !metadata.isFile() ||
    !allowedLinks.includes(metadata.nlink) ||
    !isOwnedByCurrentUser(metadata.uid) ||
    !isPrivateMode(metadata.mode, 0o600)
  ) {
    throw cliError("state-permissions");
  }
}

function isOwnedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== "function" || uid === process.getuid();
}

function isPrivateMode(mode: number, expected: number): boolean {
  return process.platform === "win32" || (mode & 0o777) === expected;
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | noFollowFlag(),
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function isFilesystemCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}
