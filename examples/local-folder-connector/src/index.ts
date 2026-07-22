import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { TextDecoder } from "node:util";

import {
  ConnectorCursorSchema,
  SourceConnectorError,
  defineConnector,
  validateConnectorManifest,
  type AuthState,
  type ConnectorAuthorContext,
  type ConnectorAuthenticationContext,
  type ConnectorCancellationSignal,
  type ConnectorCursor,
  type ConnectorDefinition,
  type ConnectorJsonObject,
  type ConnectorJsonValue,
  type ConnectorManifest,
  type ConnectorPollContext,
  type SourceConnector,
  type SourceEvent,
  type SourcePage,
} from "@memory-cortex/connector-sdk";

export const LOCAL_FOLDER_CONNECTOR_TYPE = "example.local-folder";
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_PATH_CHARACTERS = 1_024;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

export const manifest: ConnectorManifest = validateConnectorManifest({
  manifestVersion: 1,
  connectorType: LOCAL_FOLDER_CONNECTOR_TYPE,
  sdkCompatibility: {
    minimum: "1.0.0",
    maximumExclusive: "2.0.0",
  },
  displayName: "Local folder example",
  capabilities: ["initial-sync", "incremental-sync", "deletes"],
  authType: "none",
  sourceKinds: ["local-text-file"],
  configuration: {
    schemaVersion: 1,
    jsonSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      required: [
        "allowRoot",
        "extensions",
        "pageSize",
        "maxDepth",
        "maxEntries",
        "maxFiles",
        "maxFileBytes",
        "maxTotalBytes",
      ],
      properties: {
        allowRoot: { type: "string", minLength: 1, maxLength: 4_096 },
        extensions: {
          type: "array",
          minItems: 1,
          maxItems: 32,
          uniqueItems: true,
          items: {
            type: "string",
            pattern: "^\\.[A-Za-z0-9][A-Za-z0-9._-]{0,15}$",
          },
        },
        pageSize: { type: "integer", minimum: 1, maximum: 100 },
        maxDepth: { type: "integer", minimum: 0, maximum: 16 },
        maxEntries: { type: "integer", minimum: 1, maximum: 50_000 },
        maxFiles: { type: "integer", minimum: 1, maximum: 10_000 },
        maxFileBytes: { type: "integer", minimum: 1, maximum: 4_194_304 },
        maxTotalBytes: { type: "integer", minimum: 1, maximum: 67_108_864 },
      },
    },
  },
});

export type LocalFolderSettings = ConnectorJsonObject & {
  readonly allowRoot: string;
  readonly extensions: readonly string[];
  readonly pageSize: number;
  readonly maxDepth: number;
  readonly maxEntries: number;
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
};

type InventoryEntry = ConnectorJsonObject & {
  readonly relativePath: string;
  readonly externalId: string;
  readonly revision: string;
  readonly modifiedAt: string;
  readonly size: number;
};

type ScanState = ConnectorJsonObject & {
  readonly inventory: readonly InventoryEntry[];
  readonly offset: number;
};

type CursorPosition = ConnectorJsonObject & {
  readonly version: 1;
  readonly baseline: readonly InventoryEntry[];
  readonly scan: ScanState | null;
};

type UpsertChange = {
  readonly kind: "upsert";
  readonly entry: InventoryEntry;
};

type DeleteChange = {
  readonly kind: "delete";
  readonly entry: InventoryEntry;
};

type Change = DeleteChange | UpsertChange;

class LocalFolderConnector implements SourceConnector {
  readonly connectorType = LOCAL_FOLDER_CONNECTOR_TYPE;
  readonly manifest = manifest;
  readonly #settings: LocalFolderSettings;
  readonly #author: ConnectorAuthorContext;

  constructor(
    readonly instanceId: string,
    settings: LocalFolderSettings,
    author: ConnectorAuthorContext,
  ) {
    this.#settings = settings;
    this.#author = author;
  }

  async authenticate(
    context: ConnectorAuthenticationContext,
  ): Promise<AuthState> {
    assertActive(context.cancellation);
    return Object.freeze({
      status: "ready" as const,
      secretRefs: [],
      metadata: { credentialless: true, source: "local-folder" },
    });
  }

  async *poll(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    assertActive(context.cancellation);
    const prior = parseCursor(cursor, this.instanceId, this.#settings);
    const root = await resolveAllowedRoot(
      this.#settings.allowRoot,
      context.cancellation,
    );
    const inventory =
      prior.position.scan?.inventory ??
      (await scanFolder(
        root,
        this.instanceId,
        this.#settings,
        this.#author,
        context.cancellation,
      ));
    await validateInventoryIdentities(
      prior.position.baseline,
      this.instanceId,
      this.#author,
      context.cancellation,
    );
    await validateInventoryIdentities(
      inventory,
      this.instanceId,
      this.#author,
      context.cancellation,
    );
    const offset = prior.position.scan?.offset ?? 0;
    const changes = diffInventories(prior.position.baseline, inventory);
    if (offset > changes.length) {
      throw new SourceConnectorError("cursor-invalid", false);
    }
    const selected = changes.slice(offset, offset + this.#settings.pageSize);
    if (selected.length === 0) return;

    const events: SourceEvent[] = [];
    for (const change of selected) {
      assertActive(context.cancellation);
      events.push(
        change.kind === "delete"
          ? await toDeleteEvent(change, this.#author)
          : await toUpsertEvent(
              root,
              change,
              this.#settings,
              this.#author,
              context.cancellation,
            ),
      );
    }

    const nextOffset = offset + selected.length;
    const nextSequence = prior.sequence + 1;
    const nextPosition: CursorPosition = {
      version: 1,
      baseline:
        nextOffset === changes.length ? inventory : prior.position.baseline,
      scan:
        nextOffset === changes.length
          ? null
          : { inventory, offset: nextOffset },
    };
    const pageIdDigest = await this.#author.hasher.digestJson(
      {
        connectorInstanceId: this.instanceId,
        priorSequence: prior.sequence,
        nextSequence,
        events: events as unknown as ConnectorJsonValue,
        nextPosition,
      },
      "sha-256",
    );
    assertActive(context.cancellation);
    yield {
      events,
      checkpoint: {
        connectorId: this.instanceId,
        cursor: {
          connectorId: this.instanceId,
          position: nextPosition,
          sequence: nextSequence,
        },
        pageId: `local-folder-page:${pageIdDigest}`,
        eventCount: events.length,
        observedAt: latestObservedAt(selected),
      },
    };
  }
}

export const connector: ConnectorDefinition<LocalFolderSettings> =
  defineConnector<LocalFolderSettings>({
    manifest,
    parseSettings,
    create: ({ instanceId, settings, context }) =>
      new LocalFolderConnector(instanceId, settings, context),
  });

function parseSettings(settings: ConnectorJsonObject): LocalFolderSettings {
  const keys = [
    "allowRoot",
    "extensions",
    "pageSize",
    "maxDepth",
    "maxEntries",
    "maxFiles",
    "maxFileBytes",
    "maxTotalBytes",
  ] as const;
  if (!hasExactKeys(settings, keys)) invalidConfiguration();
  const allowRoot = settings["allowRoot"];
  const extensions = settings["extensions"];
  const pageSize = boundedInteger(settings["pageSize"], 1, 100);
  const maxDepth = boundedInteger(settings["maxDepth"], 0, 16);
  const maxEntries = boundedInteger(settings["maxEntries"], 1, 50_000);
  const maxFiles = boundedInteger(settings["maxFiles"], 1, 10_000);
  const maxFileBytes = boundedInteger(settings["maxFileBytes"], 1, 4_194_304);
  const maxTotalBytes = boundedInteger(
    settings["maxTotalBytes"],
    1,
    67_108_864,
  );
  if (
    typeof allowRoot !== "string" ||
    allowRoot.length === 0 ||
    allowRoot.length > 4_096 ||
    allowRoot.includes("\0") ||
    !isAbsolute(allowRoot) ||
    !Array.isArray(extensions) ||
    extensions.length === 0 ||
    extensions.length > 32 ||
    pageSize === null ||
    maxDepth === null ||
    maxEntries === null ||
    maxFiles === null ||
    maxFileBytes === null ||
    maxTotalBytes === null ||
    maxTotalBytes < maxFileBytes
  ) {
    invalidConfiguration();
  }
  const parsedExtensions = extensions.map((value) => {
    if (
      typeof value !== "string" ||
      !/^\.[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/u.test(value)
    ) {
      invalidConfiguration();
    }
    return value.toLowerCase();
  });
  if (new Set(parsedExtensions).size !== parsedExtensions.length) {
    invalidConfiguration();
  }
  return {
    allowRoot: normalize(allowRoot),
    extensions: Object.freeze(parsedExtensions),
    pageSize,
    maxDepth,
    maxEntries,
    maxFiles,
    maxFileBytes,
    maxTotalBytes,
  };
}

async function resolveAllowedRoot(
  configuredRoot: string,
  cancellation: ConnectorCancellationSignal,
): Promise<string> {
  assertActive(cancellation);
  try {
    const root = await realpath(configuredRoot);
    const info = await lstat(root);
    assertActive(cancellation);
    if (!info.isDirectory()) {
      throw new SourceConnectorError("configuration-invalid", false);
    }
    return root;
  } catch (error) {
    throw mapFileSystemError(error, "configuration-invalid");
  }
}

async function scanFolder(
  root: string,
  instanceId: string,
  settings: LocalFolderSettings,
  author: ConnectorAuthorContext,
  cancellation: ConnectorCancellationSignal,
): Promise<readonly InventoryEntry[]> {
  const inventory: InventoryEntry[] = [];
  const counters = { entries: 0, bytes: 0 };

  const visit = async (directory: string, depth: number): Promise<void> => {
    assertActive(cancellation);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      throw mapFileSystemError(error, "provider-unavailable");
    }
    entries.sort((left, right) => compareText(left.name, right.name));
    for (const entry of entries) {
      assertActive(cancellation);
      counters.entries += 1;
      if (counters.entries > settings.maxEntries) tooLarge();
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (depth >= settings.maxDepth) continue;
        const child = await guardedRealPath(root, path);
        await visit(child, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!settings.extensions.includes(extname(entry.name).toLowerCase())) {
        continue;
      }
      if (inventory.length >= settings.maxFiles) tooLarge();
      const file = await guardedRealPath(root, path);
      const relativePath = portableRelativePath(root, file);
      const snapshot = await readSnapshot(
        file,
        settings.maxFileBytes,
        false,
        author,
        cancellation,
      );
      counters.bytes += snapshot.size;
      if (counters.bytes > settings.maxTotalBytes) tooLarge();
      const externalId = await externalIdForPath(
        author,
        instanceId,
        relativePath,
      );
      inventory.push({
        relativePath,
        externalId,
        revision: snapshot.revision,
        modifiedAt: snapshot.modifiedAt,
        size: snapshot.size,
      });
    }
  };

  await visit(root, 0);
  return Object.freeze(
    inventory.sort((left, right) =>
      compareText(left.relativePath, right.relativePath),
    ),
  );
}

async function toUpsertEvent(
  root: string,
  change: UpsertChange,
  settings: LocalFolderSettings,
  author: ConnectorAuthorContext,
  cancellation: ConnectorCancellationSignal,
): Promise<SourceEvent> {
  const absolutePath = await guardedRealPath(
    root,
    join(root, ...change.entry.relativePath.split("/")),
    "cursor-expired",
  );
  const currentRelativePath = portableRelativePath(root, absolutePath);
  if (currentRelativePath !== change.entry.relativePath) cursorExpired();
  const snapshot = await readSnapshot(
    absolutePath,
    settings.maxFileBytes,
    true,
    author,
    cancellation,
    "cursor-expired",
  );
  if (
    snapshot.revision !== change.entry.revision ||
    snapshot.size !== change.entry.size ||
    snapshot.body === undefined
  ) {
    cursorExpired();
  }
  return {
    type: "upsert",
    revision: change.entry.revision,
    document: {
      external_id: change.entry.externalId,
      source: "local-folder",
      timestamp: change.entry.modifiedAt,
      subject: change.entry.relativePath,
      body: snapshot.body,
      metadata: {
        connectorType: LOCAL_FOLDER_CONNECTOR_TYPE,
        relativePath: change.entry.relativePath,
        extension: extname(change.entry.relativePath).toLowerCase(),
        size: change.entry.size,
      },
    },
  };
}

async function toDeleteEvent(
  change: DeleteChange,
  author: ConnectorAuthorContext,
): Promise<SourceEvent> {
  const revision = await author.hasher.digestJson(
    {
      kind: "delete",
      externalId: change.entry.externalId,
      previousRevision: change.entry.revision,
    },
    "sha-256",
  );
  return {
    type: "delete",
    external_id: change.entry.externalId,
    revision: `deleted:${revision}`,
  };
}

async function readSnapshot(
  path: string,
  maxFileBytes: number,
  includeBody: boolean,
  author: ConnectorAuthorContext,
  cancellation: ConnectorCancellationSignal,
  missingCode?: "cursor-expired",
): Promise<{
  readonly revision: string;
  readonly modifiedAt: string;
  readonly size: number;
  readonly body?: string;
}> {
  assertActive(cancellation);
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = await handle.stat();
    if (
      !before.isFile() ||
      !Number.isSafeInteger(before.size) ||
      before.size < 0 ||
      before.size > maxFileBytes
    ) {
      tooLarge();
    }
    const hasher = author.hasher.create("sha-256");
    const chunks: Uint8Array[] = [];
    const buffer = new Uint8Array(Math.min(READ_CHUNK_BYTES, before.size + 1));
    let bytesReadTotal = 0;
    while (true) {
      assertActive(cancellation);
      const result = await handle.read(buffer, 0, buffer.byteLength, null);
      if (result.bytesRead === 0) break;
      bytesReadTotal += result.bytesRead;
      if (bytesReadTotal > maxFileBytes) tooLarge();
      const chunk = buffer.slice(0, result.bytesRead);
      hasher.update(chunk);
      if (includeBody) chunks.push(chunk);
    }
    const after = await handle.stat();
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ino !== after.ino ||
      bytesReadTotal !== before.size
    ) {
      cursorExpired();
    }
    const contentDigest = await hasher.digest();
    const revisionDigest = await author.hasher.digestJson(
      {
        contentDigest,
        modifiedMilliseconds: before.mtimeMs,
        size: before.size,
      },
      "sha-256",
    );
    let body: string | undefined;
    if (includeBody) {
      try {
        body = UTF8.decode(concatBytes(chunks, before.size));
      } catch {
        throw new SourceConnectorError("response-invalid", false);
      }
    }
    return {
      revision: `sha256:${revisionDigest}`,
      modifiedAt: before.mtime.toISOString(),
      size: before.size,
      ...(body === undefined ? {} : { body }),
    };
  } catch (error) {
    throw mapFileSystemError(error, "provider-unavailable", missingCode);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function parseCursor(
  cursor: ConnectorCursor | null,
  instanceId: string,
  settings: LocalFolderSettings,
): { readonly sequence: number; readonly position: CursorPosition } {
  if (cursor === null) {
    return {
      sequence: -1,
      position: { version: 1, baseline: [], scan: null },
    };
  }
  const parsed = ConnectorCursorSchema.safeParse(cursor);
  if (!parsed.success || parsed.data.connectorId !== instanceId)
    invalidCursor();
  const position = parsed.data.position;
  if (
    !isRecord(position) ||
    !hasExactKeys(position, ["version", "baseline", "scan"])
  ) {
    invalidCursor();
  }
  if (position["version"] !== 1) invalidCursor();
  const baseline = parseInventory(position["baseline"], settings);
  const rawScan = position["scan"];
  let scan: ScanState | null = null;
  if (rawScan !== null) {
    if (!isRecord(rawScan) || !hasExactKeys(rawScan, ["inventory", "offset"])) {
      invalidCursor();
    }
    const inventory = parseInventory(rawScan["inventory"], settings);
    const offset = boundedInteger(rawScan["offset"], 0, settings.maxFiles * 2);
    if (offset === null) invalidCursor();
    scan = { inventory, offset };
  }
  return {
    sequence: parsed.data.sequence,
    position: { version: 1, baseline, scan },
  };
}

function parseInventory(
  value: ConnectorJsonValue | undefined,
  settings: LocalFolderSettings,
): readonly InventoryEntry[] {
  if (!Array.isArray(value) || value.length > settings.maxFiles)
    invalidCursor();
  const result = value.map((item) => {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, [
        "relativePath",
        "externalId",
        "revision",
        "modifiedAt",
        "size",
      ])
    ) {
      invalidCursor();
    }
    const relativePath = requireSafeRelativePath(item["relativePath"]);
    const externalId = requireBoundedText(item["externalId"], 512);
    const revision = requireBoundedText(item["revision"], 512);
    const modifiedAt = requireTimestamp(item["modifiedAt"]);
    const size = boundedInteger(item["size"], 0, settings.maxFileBytes);
    if (size === null) invalidCursor();
    return { relativePath, externalId, revision, modifiedAt, size };
  });
  const paths = result.map(({ relativePath }) => relativePath);
  if (
    new Set(paths).size !== paths.length ||
    result.reduce((total, entry) => total + entry.size, 0) >
      settings.maxTotalBytes ||
    paths.some((path, index) => index > 0 && path <= (paths[index - 1] ?? ""))
  ) {
    invalidCursor();
  }
  return Object.freeze(result);
}

function diffInventories(
  baseline: readonly InventoryEntry[],
  current: readonly InventoryEntry[],
): readonly Change[] {
  const previousByPath = new Map(
    baseline.map((entry) => [entry.relativePath, entry]),
  );
  const currentByPath = new Map(
    current.map((entry) => [entry.relativePath, entry]),
  );
  const paths = [
    ...new Set([...previousByPath.keys(), ...currentByPath.keys()]),
  ].sort(compareText);
  return paths.flatMap((path): Change[] => {
    const previous = previousByPath.get(path);
    const next = currentByPath.get(path);
    if (next === undefined)
      return previous === undefined
        ? []
        : [{ kind: "delete", entry: previous }];
    if (previous?.revision === next.revision) return [];
    return [{ kind: "upsert", entry: next }];
  });
}

async function guardedRealPath(
  root: string,
  candidate: string,
  missingCode?: "cursor-expired",
): Promise<string> {
  try {
    const resolved = await realpath(candidate);
    if (resolved !== root && !resolved.startsWith(`${root}${sep}`)) {
      throw new SourceConnectorError("hostile-link", false);
    }
    const info = await lstat(candidate);
    if (info.isSymbolicLink()) {
      throw new SourceConnectorError("hostile-link", false);
    }
    return resolved;
  } catch (error) {
    throw mapFileSystemError(error, "provider-unavailable", missingCode);
  }
}

function portableRelativePath(root: string, absolutePath: string): string {
  const value = relative(root, absolutePath).split(sep).join("/");
  return requireSafeRelativePath(value);
}

function requireSafeRelativePath(
  value: ConnectorJsonValue | undefined,
): string {
  const text = requireBoundedText(value, MAX_PATH_CHARACTERS);
  if (
    text.startsWith("/") ||
    text.startsWith("../") ||
    text.includes("/../") ||
    text.includes("\\") ||
    text.includes("\0") ||
    text.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    invalidCursor();
  }
  return text;
}

async function externalIdForPath(
  author: ConnectorAuthorContext,
  instanceId: string,
  relativePath: string,
): Promise<string> {
  const digest = await author.hasher.digestJson(
    { connectorInstanceId: instanceId, relativePath },
    "sha-256",
  );
  return `local-folder:${digest}`;
}

async function validateInventoryIdentities(
  inventory: readonly InventoryEntry[],
  instanceId: string,
  author: ConnectorAuthorContext,
  cancellation: ConnectorCancellationSignal,
): Promise<void> {
  for (const entry of inventory) {
    assertActive(cancellation);
    const expected = await externalIdForPath(
      author,
      instanceId,
      entry.relativePath,
    );
    if (entry.externalId !== expected) invalidCursor();
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function latestObservedAt(changes: readonly Change[]): string {
  const latest = changes
    .map(({ entry }) => entry.modifiedAt)
    .sort()
    .at(-1);
  if (latest === undefined)
    throw new SourceConnectorError("response-invalid", false);
  return latest;
}

function concatBytes(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function mapFileSystemError(
  error: unknown,
  fallback: "configuration-invalid" | "provider-unavailable",
  missingCode?: "cursor-expired",
): SourceConnectorError {
  if (error instanceof SourceConnectorError) return error;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { readonly code?: unknown }).code)
      : "";
  if (code === "EACCES" || code === "EPERM") {
    return new SourceConnectorError("permission-denied", false);
  }
  if (code === "ENOENT" && missingCode === "cursor-expired") {
    return new SourceConnectorError("cursor-expired", false);
  }
  if (code === "ELOOP") return new SourceConnectorError("hostile-link", false);
  return new SourceConnectorError(
    fallback,
    fallback === "provider-unavailable",
  );
}

function isRecord(value: unknown): value is ConnectorJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: ConnectorJsonObject,
  allowed: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === allowed.length && keys.every((key) => allowed.includes(key))
  );
}

function boundedInteger(
  value: ConnectorJsonValue | undefined,
  minimum: number,
  maximum: number,
): number | null {
  return Number.isSafeInteger(value) &&
    Number(value) >= minimum &&
    Number(value) <= maximum
    ? Number(value)
    : null;
}

function requireBoundedText(
  value: ConnectorJsonValue | undefined,
  maximum: number,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximum
  ) {
    invalidCursor();
  }
  return value;
}

function requireTimestamp(value: ConnectorJsonValue | undefined): string {
  const text = requireBoundedText(value, 128);
  const milliseconds = Date.parse(text);
  if (
    !Number.isFinite(milliseconds) ||
    new Date(milliseconds).toISOString() !== text
  ) {
    invalidCursor();
  }
  return text;
}

function assertActive(cancellation: ConnectorCancellationSignal): void {
  if (cancellation.cancelled) {
    throw new SourceConnectorError("cancelled", false);
  }
}

function invalidConfiguration(): never {
  throw new SourceConnectorError("configuration-invalid", false);
}

function invalidCursor(): never {
  throw new SourceConnectorError("cursor-invalid", false);
}

function cursorExpired(): never {
  throw new SourceConnectorError("cursor-expired", false);
}

function tooLarge(): never {
  throw new SourceConnectorError("response-too-large", false);
}
