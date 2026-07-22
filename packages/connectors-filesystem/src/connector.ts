import path from "node:path";

import {
  ConnectorCursorSchema,
  validateConnectorManifest,
  type AuthState,
  type ConnectorAuthenticationContext,
  type ConnectorCursor,
  type ConnectorJsonValue as JsonValue,
  type ConnectorManifest,
  type ConnectorPollContext,
  type SourceConnector,
  type SourceEvent,
  type SourcePage,
} from "@memory-cortex/connector-sdk";

import { normalizeConfig, type NormalizedFilesystemConfig } from "./config.js";
import { FilesystemConnectorError, filesystemError } from "./errors.js";
import {
  policyFingerprint,
  previewSources,
  readScannedFile,
  scanSources,
  sha256,
  type ResolvedRoot,
  type ScannedFile,
  type ScanResult,
} from "./scanner.js";
import {
  type FilesystemConnectorConfig,
  type FilesystemConnectorDependencies,
  type FilesystemChangeCounts,
  type FilesystemChangePreviewOptions,
  type FilesystemChangeProposal,
  type FilesystemChangeReason,
  type FilesystemChangeRoot,
  type FilesystemPreviewConsent,
  type FilesystemSourcePreview,
} from "./types.js";

interface SnapshotFile {
  readonly rootIndex: number;
  readonly relativePath: string;
  readonly externalId: string;
  readonly contentHash: string;
  readonly size: number;
  readonly modifiedMs: number;
}

interface SnapshotRoot {
  readonly canonicalPath: string;
  readonly device: string;
}

interface FilesystemCursorPosition {
  readonly formatVersion: 1;
  readonly kind: "root-fenced-filesystem";
  readonly policyFingerprint: string;
  readonly roots: readonly SnapshotRoot[];
  readonly files: readonly SnapshotFile[];
}

interface ParsedCursor {
  readonly sequence: number;
  readonly position: FilesystemCursorPosition | null;
}

interface DeleteOperation {
  readonly type: "delete";
  readonly before: SnapshotFile;
}

interface UpsertOperation {
  readonly type: "upsert";
  readonly after: ScannedFile;
  readonly renamedFrom?: SnapshotFile;
}

type Operation = DeleteOperation | UpsertOperation;
type OperationGroup = readonly Operation[];

export const FILESYSTEM_CONNECTOR_TYPE = "memory-cortex.filesystem";

const DEFAULT_CONTEXT = Object.freeze({
  cancellation: Object.freeze({
    cancelled: false,
    wait: () => new Promise<void>(() => undefined),
  }),
});

export const FILESYSTEM_CONNECTOR_MANIFEST: ConnectorManifest =
  validateConnectorManifest({
    manifestVersion: 1,
    connectorType: FILESYSTEM_CONNECTOR_TYPE,
    sdkCompatibility: {
      minimum: "1.0.0",
      maximumExclusive: "2.0.0",
    },
    displayName: "Root-fenced local filesystem",
    capabilities: ["initial-sync", "incremental-sync", "deletes"],
    authType: "none",
    sourceKinds: ["local-file"],
    configuration: {
      schemaVersion: 1,
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        required: ["source", "allowedRoots"],
        properties: {
          source: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            pattern: "^[A-Za-z0-9._~:-]{1,128}$",
          },
          allowedRoots: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            uniqueItems: true,
            items: {
              type: "string",
              minLength: 2,
              maxLength: 4096,
              pattern:
                "^/(?!/)(?!.*(?:/\\.{1,2})(?:/|$))(?!.*\\u0000).{1,4095}$",
            },
          },
          consent: {
            type: "object",
            additionalProperties: false,
            required: ["approved", "policyFingerprint"],
            properties: {
              approved: { const: true },
              policyFingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
            },
          },
          extensions: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: {
              type: "string",
              pattern:
                "^\\.(?:[aA][dD][oO][cC]|[cC][sS][vV]|[jJ][sS][oO][nN]|[lL][oO][gG]|[mM][aA][rR][kK][dD][oO][wW][nN]|[mM][dD]|[rR][sS][tT]|[tT][eE][xX][tT]|[tT][sS][vV]|[tT][xX][tT]|[yY][aA][mM][lL]|[yY][mM][lL])$",
            },
          },
          deniedPathSegments: {
            type: "array",
            maxItems: 251,
            items: {
              type: "string",
              minLength: 1,
              maxLength: 255,
              pattern: "^[^/\\\\\\u0000]{1,255}$",
            },
          },
          deniedFileNames: {
            type: "array",
            maxItems: 248,
            items: {
              type: "string",
              minLength: 1,
              maxLength: 255,
              pattern: "^[^/\\\\\\u0000]{1,255}$",
            },
          },
          maxFileBytes: { type: "integer", minimum: 1, maximum: 20_000_000 },
          maxFiles: { type: "integer", minimum: 1, maximum: 1_000_000 },
          maxTotalBytes: {
            type: "integer",
            minimum: 1,
            maximum: 10_000_000_000,
          },
          maxEventsPerPage: {
            type: "integer",
            minimum: 2,
            maximum: 1_000,
          },
          maxPreviewSamples: { type: "integer", minimum: 0, maximum: 100 },
          allowInitiallyEmptyRoots: { type: "boolean" },
          circuitBreakerMinimumFiles: {
            type: "integer",
            minimum: 1,
            maximum: 100_000,
          },
          maxDeleteFraction: {
            type: "number",
            exclusiveMinimum: 0,
            maximum: 1,
          },
          maxRewriteFraction: {
            type: "number",
            exclusiveMinimum: 0,
            maximum: 1,
          },
        },
      },
    },
  });

export class LocalFilesystemConnector implements SourceConnector {
  readonly connectorType = FILESYSTEM_CONNECTOR_TYPE;
  readonly instanceId: string;
  readonly manifest: ConnectorManifest;
  readonly #config: NormalizedFilesystemConfig;
  readonly #approvedTargetSnapshotDigest: string | null;

  constructor(dependencies: FilesystemConnectorDependencies) {
    if (
      typeof dependencies !== "object" ||
      dependencies === null ||
      typeof dependencies.clock?.now !== "function"
    ) {
      throw filesystemError("configuration-invalid", false);
    }
    this.#config = normalizeConfig(dependencies.config);
    this.#approvedTargetSnapshotDigest = parseApprovedChange(
      dependencies.approvedChange,
    );
    this.instanceId = this.#config.connectorInstanceId;
    this.manifest = FILESYSTEM_CONNECTOR_MANIFEST;
  }

  async authenticate(
    context: ConnectorAuthenticationContext = DEFAULT_CONTEXT,
  ): Promise<AuthState> {
    assertActive(context);
    const preview = await previewSources(this.#config, context.cancellation);
    assertActive(context);
    this.#assertConsent(preview.policyFingerprint);
    if (
      !this.#config.allowInitiallyEmptyRoots &&
      preview.roots.some((root) => root.includedFiles === 0)
    ) {
      throw filesystemError("permission-denied", false, "empty-root");
    }
    return deepFreeze({
      status: "ready" as const,
      secretRefs: [],
      metadata: {
        policyFingerprint: preview.policyFingerprint,
        rootCount: preview.roots.length,
        includedFiles: preview.roots.reduce(
          (sum, root) => sum + root.includedFiles,
          0,
        ),
        includedBytes: preview.roots.reduce(
          (sum, root) => sum + root.includedBytes,
          0,
        ),
      },
    });
  }

  poll(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext = DEFAULT_CONTEXT,
  ): AsyncIterable<SourcePage> {
    return this.#pollBoundary(cursor, context);
  }

  async *#pollBoundary(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    try {
      assertActive(context);
      for await (const page of this.#pollUnchecked(cursor, context)) {
        assertActive(context);
        yield page;
      }
    } catch (error) {
      if (error instanceof FilesystemConnectorError) throw error;
      throw filesystemError("provider-unavailable", true);
    }
  }

  async *#pollUnchecked(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    assertActive(context);
    const parsed = parseCursor(cursor, this.instanceId);
    const scan = await scanSources(this.#config, context.cancellation);
    assertActive(context);
    const fingerprint = policyFingerprint(this.#config, scan.roots);
    this.#assertConsent(fingerprint);
    if (
      parsed.position !== null &&
      parsed.position.policyFingerprint !== fingerprint
    ) {
      throw filesystemError("cursor-invalid", false);
    }
    assertRootContinuity(parsed.position, scan);

    const previous = parsed.position?.files ?? [];
    const plan = changePlan(previous, scan.files);
    const assessment = assessChanges(
      parsed,
      scan,
      plan,
      this.#config,
      false,
      0,
    );
    assertChangeAuthorized(assessment, this.#approvedTargetSnapshotDigest);

    let working = silentlyRefreshedSnapshot(previous, scan.files);
    let sequence = parsed.sequence;
    let yielded = false;
    for (const pageGroups of pagesOf(
      plan.groups,
      this.#config.maxEventsPerPage,
    )) {
      const events: SourceEvent[] = [];
      for (const group of pageGroups) {
        for (const operation of group) {
          assertActive(context);
          events.push(
            await this.#event(operation, scan.roots, context.cancellation),
          );
          assertActive(context);
          working = applyOperation(working, operation);
        }
      }
      sequence += 1;
      yielded = true;
      yield this.#page(sequence, working, scan.roots, fingerprint, events);
    }
    if (!yielded) {
      sequence += 1;
      yield this.#page(sequence, working, scan.roots, fingerprint, []);
    }
  }

  async #event(
    operation: Operation,
    roots: readonly ResolvedRoot[],
    cancellation: ConnectorPollContext["cancellation"],
  ): Promise<SourceEvent> {
    if (operation.type === "delete") {
      return deepFreeze({
        type: "delete" as const,
        external_id: operation.before.externalId,
        revision: operation.before.contentHash,
      });
    }
    const root = roots[operation.after.rootIndex];
    if (root === undefined) throw filesystemError("response-invalid", false);
    const body = await readScannedFile(
      operation.after,
      root,
      this.#config.maxFileBytes,
      cancellation,
    );
    const metadata: Record<string, JsonValue> = {
      relativePath: operation.after.relativePath,
      rootIndex: operation.after.rootIndex,
      size: operation.after.size,
      contentHash: operation.after.contentHash,
      extension: path.extname(operation.after.relativePath).toLowerCase(),
    };
    if (operation.renamedFrom !== undefined) {
      metadata["renamedFrom"] = operation.renamedFrom.relativePath;
    }
    return deepFreeze({
      type: "upsert" as const,
      revision: operation.after.contentHash,
      document: {
        external_id: operation.after.externalId,
        source: this.#config.source,
        timestamp: new Date(operation.after.modifiedMs).toISOString(),
        subject: path.basename(operation.after.relativePath),
        body,
        metadata,
      },
    });
  }

  #page(
    sequence: number,
    files: readonly SnapshotFile[],
    roots: readonly ResolvedRoot[],
    fingerprint: string,
    events: readonly SourceEvent[],
  ): SourcePage {
    const position: FilesystemCursorPosition = deepFreeze({
      formatVersion: 1 as const,
      kind: "root-fenced-filesystem" as const,
      policyFingerprint: fingerprint,
      roots: roots.map((root) => ({
        canonicalPath: root.canonicalPath,
        device: root.device,
      })),
      files: [...files].sort(compareFiles),
    });
    const identity = events.map((event) =>
      event.type === "upsert"
        ? [event.type, event.document.external_id, event.revision]
        : [event.type, event.external_id, event.revision],
    );
    const pageId = sha256(JSON.stringify({ sequence, position, identity }));
    return deepFreeze({
      events: [...events],
      checkpoint: {
        connectorId: this.instanceId,
        cursor: {
          connectorId: this.instanceId,
          position: position as unknown as JsonValue,
          sequence,
        },
        pageId,
        eventCount: events.length,
        observedAt: observedAtForEvents(events),
      },
    });
  }

  #assertConsent(fingerprint: string): void {
    if (
      this.#config.consent === undefined ||
      this.#config.consent.policyFingerprint !== fingerprint
    ) {
      throw filesystemError("permission-denied", false, "consent-required");
    }
  }
}

const CHECKPOINT_EPOCH = "1970-01-01T00:00:00.000Z";

function observedAtForEvents(events: readonly SourceEvent[]): string {
  let observedAt = CHECKPOINT_EPOCH;
  for (const event of events) {
    if (event.type === "upsert" && event.document.timestamp > observedAt) {
      observedAt = event.document.timestamp;
    }
  }
  return observedAt;
}

export async function previewFilesystemSources(
  config: FilesystemConnectorConfig,
): Promise<FilesystemSourcePreview> {
  return previewSources(normalizeConfig(config));
}

export async function previewFilesystemChanges(
  config: FilesystemConnectorConfig,
  cursor: ConnectorCursor | null,
  options: FilesystemChangePreviewOptions = {},
): Promise<FilesystemChangeProposal> {
  const normalized = normalizeConfig(config);
  const includePathSamples = options.includePathSamples ?? false;
  const maxPathSamples = options.maxPathSamples ?? normalized.maxPreviewSamples;
  if (
    typeof includePathSamples !== "boolean" ||
    !Number.isSafeInteger(maxPathSamples) ||
    maxPathSamples < 0 ||
    maxPathSamples > 100
  ) {
    throw filesystemError("configuration-invalid", false);
  }
  const parsed = parseCursor(cursor, normalized.connectorInstanceId);
  const scan = await scanSources(normalized);
  const fingerprint = policyFingerprint(normalized, scan.roots);
  if (
    normalized.consent === undefined ||
    normalized.consent.policyFingerprint !== fingerprint
  ) {
    throw filesystemError("permission-denied", false, "consent-required");
  }
  if (
    parsed.position !== null &&
    parsed.position.policyFingerprint !== fingerprint
  ) {
    throw filesystemError("cursor-invalid", false);
  }
  assertRootContinuity(parsed.position, scan);
  const plan = changePlan(parsed.position?.files ?? [], scan.files);
  return assessChanges(
    parsed,
    scan,
    plan,
    normalized,
    includePathSamples,
    maxPathSamples,
  );
}

export function approveFilesystemPreview(
  preview: FilesystemSourcePreview,
): FilesystemPreviewConsent {
  if (!/^[a-f0-9]{64}$/u.test(preview.policyFingerprint)) {
    throw filesystemError("configuration-invalid", false);
  }
  return Object.freeze({
    approved: true as const,
    policyFingerprint: preview.policyFingerprint,
  });
}

function parseApprovedChange(
  value: FilesystemConnectorDependencies["approvedChange"],
): string | null {
  if (value === undefined) return null;
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => key !== "approved" && key !== "targetSnapshotDigest",
    ) ||
    value.approved !== true ||
    typeof value.targetSnapshotDigest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.targetSnapshotDigest)
  ) {
    throw filesystemError("configuration-invalid", false);
  }
  return value.targetSnapshotDigest;
}

function parseCursor(
  cursor: ConnectorCursor | null,
  connectorId: string,
): ParsedCursor {
  if (cursor === null) return { sequence: -1, position: null };
  const parsed = ConnectorCursorSchema.safeParse(cursor);
  if (!parsed.success || parsed.data.connectorId !== connectorId) {
    throw filesystemError("cursor-invalid", false);
  }
  const position = parsePosition(parsed.data.position);
  return { sequence: parsed.data.sequence, position };
}

function parsePosition(value: JsonValue): FilesystemCursorPosition {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        key !== "formatVersion" &&
        key !== "kind" &&
        key !== "policyFingerprint" &&
        key !== "roots" &&
        key !== "files",
    ) ||
    value["formatVersion"] !== 1 ||
    value["kind"] !== "root-fenced-filesystem" ||
    typeof value["policyFingerprint"] !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value["policyFingerprint"]) ||
    !Array.isArray(value["roots"]) ||
    !Array.isArray(value["files"])
  ) {
    throw filesystemError("cursor-invalid", false);
  }
  const roots = value["roots"].map(parseRoot);
  const files = value["files"].map((file) => parseFile(file, roots.length));
  const keys = files.map(fileKey);
  if (new Set(keys).size !== keys.length) {
    throw filesystemError("cursor-invalid", false);
  }
  return deepFreeze({
    formatVersion: 1,
    kind: "root-fenced-filesystem",
    policyFingerprint: value["policyFingerprint"],
    roots,
    files,
  });
}

function parseRoot(value: JsonValue): SnapshotRoot {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => key !== "canonicalPath" && key !== "device",
    ) ||
    typeof value["canonicalPath"] !== "string" ||
    !path.isAbsolute(value["canonicalPath"]) ||
    typeof value["device"] !== "string" ||
    !/^[0-9]+$/u.test(value["device"])
  ) {
    throw filesystemError("cursor-invalid", false);
  }
  return Object.freeze({
    canonicalPath: value["canonicalPath"],
    device: value["device"],
  });
}

function parseFile(value: JsonValue, rootCount: number): SnapshotFile {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        key !== "rootIndex" &&
        key !== "relativePath" &&
        key !== "externalId" &&
        key !== "contentHash" &&
        key !== "size" &&
        key !== "modifiedMs",
    ) ||
    !Number.isSafeInteger(value["rootIndex"]) ||
    (value["rootIndex"] as number) < 0 ||
    (value["rootIndex"] as number) >= rootCount ||
    typeof value["relativePath"] !== "string" ||
    value["relativePath"].length === 0 ||
    path.isAbsolute(value["relativePath"]) ||
    value["relativePath"] === ".." ||
    value["relativePath"].startsWith(`..${path.sep}`) ||
    typeof value["externalId"] !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value["externalId"]) ||
    typeof value["contentHash"] !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value["contentHash"]) ||
    !Number.isSafeInteger(value["size"]) ||
    (value["size"] as number) < 0 ||
    typeof value["modifiedMs"] !== "number" ||
    !Number.isFinite(value["modifiedMs"])
  ) {
    throw filesystemError("cursor-invalid", false);
  }
  return Object.freeze({
    rootIndex: value["rootIndex"] as number,
    relativePath: value["relativePath"],
    externalId: value["externalId"],
    contentHash: value["contentHash"],
    size: value["size"] as number,
    modifiedMs: value["modifiedMs"],
  });
}

function assertRootContinuity(
  previous: FilesystemCursorPosition | null,
  scan: ScanResult,
): void {
  if (previous === null) return;
  if (previous.roots.length !== scan.roots.length) {
    throw filesystemError("cursor-invalid", false);
  }
  for (let index = 0; index < previous.roots.length; index += 1) {
    const before = previous.roots[index];
    const after = scan.roots[index];
    if (
      before === undefined ||
      after === undefined ||
      before.canonicalPath !== after.canonicalPath
    ) {
      throw filesystemError("cursor-invalid", false);
    }
    if (
      before.device !== after.device &&
      previous.files.some((file) => file.rootIndex === index)
    ) {
      throw filesystemError(
        "provider-unavailable",
        true,
        "root-device-changed",
      );
    }
  }
}

function changePlan(
  previous: readonly SnapshotFile[],
  current: readonly ScannedFile[],
): {
  readonly groups: readonly OperationGroup[];
  readonly added: readonly ScannedFile[];
  readonly deleted: readonly SnapshotFile[];
  readonly modified: readonly ScannedFile[];
  readonly renamedDeletes: ReadonlySet<string>;
  readonly renamedAdds: ReadonlySet<string>;
  readonly rewrittenByRoot: readonly number[];
} {
  const beforeByKey = new Map(previous.map((file) => [fileKey(file), file]));
  const afterByKey = new Map(current.map((file) => [fileKey(file), file]));
  const deleted = previous.filter((file) => !afterByKey.has(fileKey(file)));
  const added = current.filter((file) => !beforeByKey.has(fileKey(file)));
  const modified = current.filter((file) => {
    const before = beforeByKey.get(fileKey(file));
    return before !== undefined && before.contentHash !== file.contentHash;
  });
  const previousHashCounts = hashCounts(previous);
  const currentHashCounts = hashCounts(current);
  const addedByHash = uniqueByHash(added);
  const renamedDeletes = new Set<string>();
  const renamedAdds = new Set<string>();
  const groups: OperationGroup[] = [];
  for (const before of deleted) {
    const after = addedByHash.get(before.contentHash);
    if (
      after !== undefined &&
      previousHashCounts.get(before.contentHash) === 1 &&
      currentHashCounts.get(before.contentHash) === 1 &&
      before.size === after.size
    ) {
      renamedDeletes.add(fileKey(before));
      renamedAdds.add(fileKey(after));
      groups.push(
        Object.freeze([
          Object.freeze({ type: "delete" as const, before }),
          Object.freeze({
            type: "upsert" as const,
            after,
            renamedFrom: before,
          }),
        ]),
      );
    }
  }
  for (const before of deleted) {
    if (!renamedDeletes.has(fileKey(before))) {
      groups.push(
        Object.freeze([Object.freeze({ type: "delete" as const, before })]),
      );
    }
  }
  for (const after of [...added, ...modified].sort(compareFiles)) {
    if (!renamedAdds.has(fileKey(after))) {
      groups.push(
        Object.freeze([Object.freeze({ type: "upsert" as const, after })]),
      );
    }
  }
  groups.sort((left, right) =>
    operationKey(left).localeCompare(operationKey(right)),
  );
  const rootCount = Math.max(
    0,
    ...previous.map((file) => file.rootIndex + 1),
    ...current.map((file) => file.rootIndex + 1),
  );
  const rewrittenByRoot = Array.from({ length: rootCount }, () => 0);
  for (const file of modified) {
    rewrittenByRoot[file.rootIndex] =
      (rewrittenByRoot[file.rootIndex] ?? 0) + 1;
  }
  return {
    groups,
    added,
    deleted,
    modified,
    renamedDeletes,
    renamedAdds,
    rewrittenByRoot,
  };
}

function assessChanges(
  parsed: ParsedCursor,
  scan: ScanResult,
  plan: ReturnType<typeof changePlan>,
  config: NormalizedFilesystemConfig,
  includePathSamples: boolean,
  maxPathSamples: number,
): FilesystemChangeProposal {
  const before = parsed.position?.files ?? [];
  const currentKeys = new Set(scan.files.map(fileKey));
  const roots: FilesystemChangeRoot[] = [];
  const allReasons = new Set<FilesystemChangeReason>();
  for (let rootIndex = 0; rootIndex < scan.roots.length; rootIndex += 1) {
    const previousFiles = before.filter((file) => file.rootIndex === rootIndex);
    const currentCount = scan.countsByRoot[rootIndex] ?? 0;
    if (parsed.position === null && currentCount === 0) {
      if (!config.allowInitiallyEmptyRoots) {
        throw filesystemError("permission-denied", false, "empty-root");
      }
    }
    const reasons: FilesystemChangeReason[] = [];
    const deletes = previousFiles.filter(
      (file) =>
        !currentKeys.has(fileKey(file)) &&
        !plan.renamedDeletes.has(fileKey(file)),
    ).length;
    const rewrites = plan.modified.filter(
      (file) => file.rootIndex === rootIndex,
    ).length;
    const added = plan.added.filter(
      (file) =>
        file.rootIndex === rootIndex && !plan.renamedAdds.has(fileKey(file)),
    ).length;
    const renamed = plan.added.filter(
      (file) =>
        file.rootIndex === rootIndex && plan.renamedAdds.has(fileKey(file)),
    ).length;
    if (previousFiles.length > 0 && currentCount === 0) {
      reasons.push("delete-circuit-breaker");
    } else if (previousFiles.length >= config.circuitBreakerMinimumFiles) {
      if (deletes / previousFiles.length > config.maxDeleteFraction) {
        reasons.push("delete-circuit-breaker");
      }
      if (rewrites / previousFiles.length > config.maxRewriteFraction) {
        reasons.push("rewrite-circuit-breaker");
      }
    }
    for (const reason of reasons) allReasons.add(reason);
    roots.push(
      Object.freeze({
        rootIndex,
        beforeFiles: previousFiles.length,
        afterFiles: currentCount,
        addedFiles: added,
        deletedFiles: deletes,
        rewrittenFiles: rewrites,
        renamedFiles: renamed,
        deleteFraction:
          previousFiles.length === 0 ? 0 : deletes / previousFiles.length,
        rewriteFraction:
          previousFiles.length === 0 ? 0 : rewrites / previousFiles.length,
        reasons: Object.freeze(reasons),
      }),
    );
  }
  const counts = sumChangeCounts(roots);
  const reasons = Object.freeze(
    [...allReasons].sort(),
  ) as readonly FilesystemChangeReason[];
  const targetSnapshotDigest = snapshotDigest(
    scan,
    config.connectorInstanceId,
    scan.roots.length === 0 ? "" : policyFingerprint(config, scan.roots),
  );
  const digestMaterial = {
    formatVersion: 1,
    kind: "memory-cortex-filesystem-change",
    connectorInstanceId: config.connectorInstanceId,
    policyFingerprint: policyFingerprint(config, scan.roots),
    baselineSequence: parsed.position === null ? null : parsed.sequence,
    targetSnapshotDigest,
    reasons,
    counts,
    roots,
  };
  const pathSamples = includePathSamples
    ? Object.freeze({
        added: samplePaths(
          plan.added.filter((file) => !plan.renamedAdds.has(fileKey(file))),
          maxPathSamples,
        ),
        deleted: samplePaths(
          plan.deleted.filter(
            (file) => !plan.renamedDeletes.has(fileKey(file)),
          ),
          maxPathSamples,
        ),
        rewritten: samplePaths(plan.modified, maxPathSamples),
        renamed: samplePaths(
          plan.added.filter((file) => plan.renamedAdds.has(fileKey(file))),
          maxPathSamples,
        ),
      })
    : undefined;
  return deepFreeze({
    formatVersion: 1 as const,
    connectorInstanceId: config.connectorInstanceId,
    policyFingerprint: digestMaterial.policyFingerprint,
    baselineSequence: digestMaterial.baselineSequence,
    targetSnapshotDigest,
    proposalDigest: sha256(JSON.stringify(digestMaterial)),
    requiresApproval: reasons.length > 0,
    reasons,
    counts,
    roots,
    ...(pathSamples === undefined ? {} : { pathSamples }),
  });
}

function assertChangeAuthorized(
  proposal: FilesystemChangeProposal,
  approvedTargetSnapshotDigest: string | null,
): void {
  if (approvedTargetSnapshotDigest !== null) {
    if (proposal.targetSnapshotDigest !== approvedTargetSnapshotDigest) {
      throw filesystemError(
        "response-invalid",
        false,
        "change-approval-mismatch",
      );
    }
    return;
  }
  const reason = proposal.reasons[0];
  if (reason === undefined) return;
  const emptiedRoot = proposal.roots.some(
    (root) =>
      root.beforeFiles > 0 &&
      root.afterFiles === 0 &&
      root.reasons.includes("delete-circuit-breaker"),
  );
  throw filesystemError(
    reason === "delete-circuit-breaker" && emptiedRoot
      ? "provider-unavailable"
      : "response-too-large",
    reason === "delete-circuit-breaker" && emptiedRoot,
    reason,
  );
}

function snapshotDigest(
  scan: ScanResult,
  connectorInstanceId: string,
  fingerprint: string,
): string {
  return sha256(
    JSON.stringify({
      formatVersion: 1,
      kind: "memory-cortex-filesystem-target",
      connectorInstanceId,
      policyFingerprint: fingerprint,
      roots: scan.roots.map((root) => ({
        canonicalPath: root.canonicalPath,
        device: root.device,
      })),
      files: scan.files.map(snapshot).sort(compareFiles),
    }),
  );
}

function sumChangeCounts(
  roots: readonly FilesystemChangeRoot[],
): FilesystemChangeCounts {
  return Object.freeze(
    roots.reduce<FilesystemChangeCounts>(
      (sum, root) => ({
        beforeFiles: sum.beforeFiles + root.beforeFiles,
        afterFiles: sum.afterFiles + root.afterFiles,
        addedFiles: sum.addedFiles + root.addedFiles,
        deletedFiles: sum.deletedFiles + root.deletedFiles,
        rewrittenFiles: sum.rewrittenFiles + root.rewrittenFiles,
        renamedFiles: sum.renamedFiles + root.renamedFiles,
      }),
      {
        beforeFiles: 0,
        afterFiles: 0,
        addedFiles: 0,
        deletedFiles: 0,
        rewrittenFiles: 0,
        renamedFiles: 0,
      },
    ),
  );
}

function samplePaths(
  files: readonly (SnapshotFile | ScannedFile)[],
  limit: number,
): readonly string[] {
  return Object.freeze(
    files
      .map((file) => `${file.rootIndex}:${file.relativePath}`)
      .sort()
      .slice(0, limit),
  );
}

function silentlyRefreshedSnapshot(
  previous: readonly SnapshotFile[],
  current: readonly ScannedFile[],
): SnapshotFile[] {
  const currentByKey = new Map(current.map((file) => [fileKey(file), file]));
  return previous.map((file) => {
    const after = currentByKey.get(fileKey(file));
    return after !== undefined && after.contentHash === file.contentHash
      ? snapshot(after)
      : file;
  });
}

function applyOperation(
  files: readonly SnapshotFile[],
  operation: Operation,
): SnapshotFile[] {
  const key =
    operation.type === "delete"
      ? fileKey(operation.before)
      : fileKey(operation.after);
  const filtered = files.filter((file) => fileKey(file) !== key);
  if (operation.type === "upsert") filtered.push(snapshot(operation.after));
  return filtered.sort(compareFiles);
}

function snapshot(file: ScannedFile): SnapshotFile {
  return Object.freeze({
    rootIndex: file.rootIndex,
    relativePath: file.relativePath,
    externalId: file.externalId,
    contentHash: file.contentHash,
    size: file.size,
    modifiedMs: file.modifiedMs,
  });
}

function pagesOf(
  groups: readonly OperationGroup[],
  maximumEvents: number,
): readonly (readonly OperationGroup[])[] {
  const pages: OperationGroup[][] = [];
  let page: OperationGroup[] = [];
  let count = 0;
  for (const group of groups) {
    if (group.length > maximumEvents) {
      throw filesystemError("response-too-large", false);
    }
    if (count > 0 && count + group.length > maximumEvents) {
      pages.push(page);
      page = [];
      count = 0;
    }
    page.push(group);
    count += group.length;
  }
  if (page.length > 0) pages.push(page);
  return pages;
}

function hashCounts(
  files: readonly (ScannedFile | SnapshotFile)[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of files) {
    counts.set(file.contentHash, (counts.get(file.contentHash) ?? 0) + 1);
  }
  return counts;
}

function uniqueByHash(files: readonly ScannedFile[]): Map<string, ScannedFile> {
  const result = new Map<string, ScannedFile>();
  const duplicates = new Set<string>();
  for (const file of files) {
    if (result.has(file.contentHash)) duplicates.add(file.contentHash);
    else result.set(file.contentHash, file);
  }
  for (const duplicate of duplicates) result.delete(duplicate);
  return result;
}

function operationKey(group: OperationGroup): string {
  const first = group[0];
  if (first === undefined) return "";
  return first.type === "delete" ? fileKey(first.before) : fileKey(first.after);
}

function fileKey(
  file: Pick<SnapshotFile, "rootIndex" | "relativePath">,
): string {
  return `${file.rootIndex}\u0000${file.relativePath}`;
}

function compareFiles(
  left: Pick<SnapshotFile, "rootIndex" | "relativePath">,
  right: Pick<SnapshotFile, "rootIndex" | "relativePath">,
): number {
  return (
    left.rootIndex - right.rootIndex ||
    left.relativePath.localeCompare(right.relativePath, "en")
  );
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertActive(
  context: ConnectorAuthenticationContext | ConnectorPollContext,
): void {
  if (context.cancellation.cancelled) {
    throw filesystemError("cancelled", false);
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
