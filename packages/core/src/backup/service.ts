import {
  BackupManifestSchema,
  ContractError,
  FactRecordSchema,
  LedgerRowSchema,
  assertSpaceContext,
  ledgerChainHashMaterial,
  ledgerPayloadHashMaterial,
  type BackupManifest,
  type Compressor,
  type IncrementalHasher,
  type LedgerRow,
  type ObjectMetadata,
  type ObjectWriter,
} from "@memory-cortex/contracts";

import {
  decodeNdjson,
  encodeJson,
  encodeJsonLine,
  encodeUtf8,
  readBoundedJson,
} from "./codec.js";
import {
  BACKUP_FORMAT_VERSION,
  BackupIntegrityError,
  type BackupMetrics,
  type BackupOptions,
  type BackupReceipt,
  type BackupServiceDependencies,
  type BackupSnapshot,
  type RestoreMetrics,
  type RestorePlan,
  type RestoreReceipt,
  type ScratchRestoreSession,
  type ScratchRestoreSink,
} from "./types.js";

const DEFAULT_PAGE_SIZE = 1_000;
const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_METADATA_BYTES = 128 * 1024;
const FORMAT_NAME = "memory-cortex-ledger";
const SPACE_RESOURCE_NAMESPACE_DOMAIN =
  "memory-cortex:space-resource-namespace:v1";
const SHA256_NAMESPACE_PATTERN = /^sha256:([0-9a-f]{64})$/iu;
const DECIMAL_SEQUENCE_PATTERN = /^(?:0|[1-9][0-9]*)$/u;

type SpaceResourceKind =
  | "audit"
  | "desired-work"
  | "fact"
  | "fact-uuid"
  | "revision"
  | "source-manifest";

interface BackupSidecar {
  readonly type: "memory-cortex-backup-manifest";
  readonly formatVersion: 1;
  readonly spaceId: string;
  readonly snapshot: BackupSnapshot;
  readonly bodyObjectChecksum: string;
  readonly bodyObjectBytes: number;
  readonly uncompressedBytes: number;
  readonly manifest: BackupManifest;
}

interface LatestPointer {
  readonly type: "memory-cortex-backup-latest";
  readonly formatVersion: 1;
  readonly spaceId: string;
  readonly backupId: string;
  readonly manifestObjectKey: string;
  readonly manifestObjectChecksum: string;
}

interface MutableBackupMetrics {
  ledgerRecords: number;
  uncompressedBytes: number;
  storedBytes: number;
  maxLogicalChunkBytes: number;
  maxStoredChunkBytes: number;
  maxPendingWrites: number;
}

interface MutableRestoreMetrics {
  ledgerRecords: number;
  uncompressedBytes: number;
  storedBytes: number;
  maxLineBytes: number;
  maxStoredChunkBytes: number;
  maxPendingWrites: number;
}

export class StreamingBackupService {
  readonly #dependencies: BackupServiceDependencies;
  readonly #maxLineBytes: number;

  constructor(dependencies: BackupServiceDependencies) {
    assertSpaceContext(dependencies.space);
    this.#dependencies = dependencies;
    this.#maxLineBytes =
      dependencies.maxLineBytes === undefined
        ? DEFAULT_MAX_LINE_BYTES
        : positiveInteger(dependencies.maxLineBytes, "maxLineBytes");
  }

  async createBackup(options: BackupOptions = {}): Promise<BackupReceipt> {
    this.#requireCapability("backup:write");
    const pageSize = positiveInteger(
      options.pageSize ?? DEFAULT_PAGE_SIZE,
      "pageSize",
    );
    if (pageSize > 10_000) {
      throw new TypeError("pageSize cannot exceed the LedgerStore scan limit");
    }

    const compression = options.compression ?? "gzip";
    const backupId = this.#dependencies.ids.generate("backup");
    if (backupId.trim().length === 0) {
      throw new TypeError("IdGenerator returned an empty backup ID");
    }
    const createdAt = this.#dependencies.clock.now().toISOString();
    const snapshot = await this.#readSnapshot();
    const keys = backupKeys(
      this.#dependencies.space.spaceId,
      backupId,
      compression,
    );
    const metrics: MutableBackupMetrics = {
      ledgerRecords: 0,
      uncompressedBytes: 0,
      storedBytes: 0,
      maxLogicalChunkBytes: 0,
      maxStoredChunkBytes: 0,
      maxPendingWrites: 0,
    };
    const logicalHasher = this.#dependencies.hasher.create("sha-256");
    const storedHasher = this.#dependencies.hasher.create("sha-256");
    const writer = await this.#dependencies.objects.createWriter(
      this.#dependencies.space,
      keys.body,
      {
        contentType: "application/x-ndjson",
        ...(compression === "gzip" ? { contentEncoding: "gzip" } : {}),
        expectedAbsent: true,
        metadata: {
          format: `${FORMAT_NAME}-v1`,
          backupId,
        },
      },
    );

    let bodyMetadata: ObjectMetadata;
    let logicalChecksum: string;
    let storedChecksum: string;
    try {
      const logical = this.#logicalBackupStream(
        backupId,
        snapshot,
        pageSize,
        logicalHasher,
        metrics,
      );
      const stored = transformCompression(
        this.#dependencies.compressor,
        logical,
        compression,
        "compress",
      );
      for await (const chunk of stored) {
        storedHasher.update(chunk);
        metrics.storedBytes += chunk.byteLength;
        metrics.maxStoredChunkBytes = Math.max(
          metrics.maxStoredChunkBytes,
          chunk.byteLength,
        );
        metrics.maxPendingWrites = Math.max(metrics.maxPendingWrites, 1);
        await writer.write(chunk);
      }
      logicalChecksum = await logicalHasher.digest();
      storedChecksum = await storedHasher.digest();
      const current = await this.#readSnapshot();
      if (!sameSnapshot(current, snapshot)) {
        throw new BackupIntegrityError(
          "fence-moved",
          "Ledger head moved while the backup was being captured",
        );
      }
      bodyMetadata = await writer.commit({
        checksum: storedChecksum,
        uncompressedBytes: metrics.uncompressedBytes,
        recordCount: metrics.ledgerRecords,
        metadata: { logicalChecksum },
      });
      assertCommittedObject(
        bodyMetadata,
        keys.body,
        storedChecksum,
        metrics.storedBytes,
      );
    } catch (error) {
      await abortPreserving(writer, error);
      throw error;
    }

    const manifest = BackupManifestSchema.parse({
      formatVersion: BACKUP_FORMAT_VERSION,
      backupId,
      createdAt,
      ledgerObjectKey: keys.body,
      ledgerChecksum: logicalChecksum,
      ledgerRecords: metrics.ledgerRecords,
      compression,
      chainHead: snapshot.chainHead,
    });
    const sidecar: BackupSidecar = {
      type: "memory-cortex-backup-manifest",
      formatVersion: BACKUP_FORMAT_VERSION,
      spaceId: this.#dependencies.space.spaceId,
      snapshot,
      bodyObjectChecksum: storedChecksum,
      bodyObjectBytes: bodyMetadata.size,
      uncompressedBytes: metrics.uncompressedBytes,
      manifest,
    };
    const manifestMetadata = await this.#writeSmallObject(
      keys.manifest,
      sidecar,
      true,
      "memory-cortex-backup-manifest-v1",
    );
    const pointer: LatestPointer = {
      type: "memory-cortex-backup-latest",
      formatVersion: BACKUP_FORMAT_VERSION,
      spaceId: this.#dependencies.space.spaceId,
      backupId,
      manifestObjectKey: keys.manifest,
      manifestObjectChecksum: manifestMetadata.checksum,
    };
    await this.#writeSmallObject(
      keys.latest,
      pointer,
      false,
      "memory-cortex-backup-latest-v1",
    );

    return {
      manifest,
      manifestObjectKey: keys.manifest,
      latestPointerKey: keys.latest,
      snapshot,
      metrics: freezeBackupMetrics(metrics),
    };
  }

  async restoreLatest(sink: ScratchRestoreSink): Promise<RestoreReceipt> {
    this.#requireCapability("backup:read");
    const latestKey = backupLatestKey(this.#dependencies.space.spaceId);
    const pointer = await this.#readLatestPointer(latestKey);
    return this.#restoreManifest(
      pointer.manifestObjectKey,
      pointer.manifestObjectChecksum,
      pointer.backupId,
      sink,
    );
  }

  async restoreFromManifest(
    manifestObjectKey: string,
    sink: ScratchRestoreSink,
  ): Promise<RestoreReceipt> {
    this.#requireCapability("backup:read");
    if (manifestObjectKey.trim().length === 0) {
      throw new TypeError("manifestObjectKey must not be empty");
    }
    return this.#restoreManifest(manifestObjectKey, undefined, undefined, sink);
  }

  async #restoreManifest(
    manifestObjectKey: string,
    expectedManifestChecksum: string | undefined,
    expectedBackupId: string | undefined,
    sink: ScratchRestoreSink,
  ): Promise<RestoreReceipt> {
    const sidecar = await this.#readSidecar(
      manifestObjectKey,
      expectedManifestChecksum,
    );
    if (
      expectedBackupId !== undefined &&
      sidecar.manifest.backupId !== expectedBackupId
    ) {
      throw new BackupIntegrityError(
        "manifest-invalid",
        "Latest pointer backup ID does not match its manifest",
      );
    }
    if (sidecar.spaceId !== this.#dependencies.space.spaceId) {
      throw new BackupIntegrityError(
        "wrong-space",
        "Backup belongs to a different space",
      );
    }
    const namespace = await this.#spaceResourceNamespace(sidecar.spaceId);
    assertSnapshotResourceNamespace(sidecar.snapshot, namespace);
    const bodyMetadata = await this.#dependencies.objects.head(
      this.#dependencies.space,
      sidecar.manifest.ledgerObjectKey,
    );
    if (
      bodyMetadata === null ||
      bodyMetadata.checksum !== sidecar.bodyObjectChecksum ||
      bodyMetadata.size !== sidecar.bodyObjectBytes
    ) {
      throw new BackupIntegrityError(
        "body-metadata-mismatch",
        "Backup body metadata does not match its manifest",
      );
    }

    const plan: RestorePlan = {
      backupId: sidecar.manifest.backupId,
      spaceId: sidecar.spaceId,
      snapshot: sidecar.snapshot,
      connectorAuthState: "reauth-required",
    };
    const session = await sink.begin(this.#dependencies.space, plan);
    try {
      if (!(await session.isEmpty())) {
        throw new BackupIntegrityError(
          "target-not-empty",
          "Restore target must be an empty scratch store",
        );
      }
      const metrics = await this.#streamRestore(sidecar, session, namespace);
      const result = {
        manifest: sidecar.manifest,
        snapshot: sidecar.snapshot,
        records: metrics.ledgerRecords,
        connectorAuthState: "reauth-required" as const,
      };
      await session.commit(result);
      return {
        manifest: sidecar.manifest,
        snapshot: sidecar.snapshot,
        metrics,
      };
    } catch (error) {
      await abortPreserving(session, error);
      throw error;
    }
  }

  async #streamRestore(
    sidecar: BackupSidecar,
    session: ScratchRestoreSession,
    namespace: string,
  ): Promise<RestoreMetrics> {
    const storedHasher = this.#dependencies.hasher.create("sha-256");
    const logicalHasher = this.#dependencies.hasher.create("sha-256");
    const metrics: MutableRestoreMetrics = {
      ledgerRecords: 0,
      uncompressedBytes: 0,
      storedBytes: 0,
      maxLineBytes: 0,
      maxStoredChunkBytes: 0,
      maxPendingWrites: 0,
    };
    const reader = await this.#dependencies.objects.openReader(
      this.#dependencies.space,
      sidecar.manifest.ledgerObjectKey,
    );
    const stored = tapChunks(reader, (chunk) => {
      storedHasher.update(chunk);
      metrics.storedBytes += chunk.byteLength;
      metrics.maxStoredChunkBytes = Math.max(
        metrics.maxStoredChunkBytes,
        chunk.byteLength,
      );
    });
    const logical = transformCompression(
      this.#dependencies.compressor,
      stored,
      sidecar.manifest.compression,
      "decompress",
    );
    const checkedLogical = tapChunks(logical, (chunk) => {
      logicalHasher.update(chunk);
      metrics.uncompressedBytes += chunk.byteLength;
    });

    let state: "header" | "rows" | "finished" = "header";
    let expectedSequence = 1;
    let priorChainHash: string | null = null;
    for await (const decoded of decodeNdjson(
      checkedLogical,
      this.#maxLineBytes,
    )) {
      metrics.maxLineBytes = Math.max(metrics.maxLineBytes, decoded.bytes);
      if (state === "header") {
        assertHeader(decoded.value, sidecar);
        state = "rows";
        continue;
      }
      if (state === "finished") {
        throw new BackupIntegrityError(
          "framing",
          "Backup contains records after its footer",
        );
      }
      if (isFooterCandidate(decoded.value)) {
        assertFooter(
          decoded.value,
          sidecar,
          metrics.ledgerRecords,
          expectedSequence - 1,
          priorChainHash,
        );
        state = "finished";
        continue;
      }

      const row = parseRowEnvelope(decoded.value);
      if (row.sequence !== expectedSequence) {
        throw new BackupIntegrityError(
          "sequence-mismatch",
          "Backup ledger sequence is missing, reordered, or replayed",
        );
      }
      assertRowResourceNamespace(row, namespace);
      await this.#verifyRowIntegrity(row, priorChainHash);
      if (row.sequence > sidecar.snapshot.sequence) {
        throw new BackupIntegrityError(
          "sequence-mismatch",
          "Backup ledger exceeds its snapshot fence",
        );
      }
      metrics.maxPendingWrites = Math.max(metrics.maxPendingWrites, 1);
      await session.write(row);
      metrics.ledgerRecords += 1;
      expectedSequence += 1;
      priorChainHash = row.chainHash;
    }
    if (state !== "finished") {
      throw new BackupIntegrityError(
        "truncated",
        "Backup is missing its final footer",
      );
    }
    if (metrics.uncompressedBytes !== sidecar.uncompressedBytes) {
      throw new BackupIntegrityError(
        "body-metadata-mismatch",
        "Backup uncompressed size does not match its manifest",
      );
    }
    if (metrics.storedBytes !== sidecar.bodyObjectBytes) {
      throw new BackupIntegrityError(
        "body-metadata-mismatch",
        "Backup stored size does not match its manifest",
      );
    }
    const logicalChecksum = await logicalHasher.digest();
    if (logicalChecksum !== sidecar.manifest.ledgerChecksum) {
      throw new BackupIntegrityError(
        "body-checksum-mismatch",
        "Backup logical checksum does not match its manifest",
      );
    }
    const storedChecksum = await storedHasher.digest();
    if (storedChecksum !== sidecar.bodyObjectChecksum) {
      throw new BackupIntegrityError(
        "body-checksum-mismatch",
        "Backup object checksum does not match its manifest",
      );
    }
    if (metrics.ledgerRecords !== sidecar.manifest.ledgerRecords) {
      throw new BackupIntegrityError(
        "sequence-mismatch",
        "Backup record count does not match its manifest",
      );
    }
    return Object.freeze({ ...metrics });
  }

  async *#logicalBackupStream(
    backupId: string,
    snapshot: BackupSnapshot,
    pageSize: number,
    hasher: IncrementalHasher,
    metrics: MutableBackupMetrics,
  ): AsyncIterable<Uint8Array> {
    yield this.#accountLogicalChunk(
      encodeJsonLine({
        type: "memory-cortex-backup-header",
        formatVersion: BACKUP_FORMAT_VERSION,
        backupId,
        spaceId: this.#dependencies.space.spaceId,
        snapshot,
      }),
      hasher,
      metrics,
    );

    let afterSequence = 0;
    let priorChainHash: string | null = null;
    // LedgerScan is the complete backup source by design. SecretStore and
    // ConnectorStateStore are separate ports and cannot enter this pipeline.
    while (afterSequence < snapshot.sequence) {
      let pageRows = 0;
      for await (const candidate of this.#dependencies.ledger.scan(
        this.#dependencies.space,
        { afterSequence, limit: pageSize },
      )) {
        const row = LedgerRowSchema.parse(candidate);
        if (row.sequence > snapshot.sequence) break;
        if (row.sequence !== afterSequence + 1) {
          throw new BackupIntegrityError(
            "sequence-mismatch",
            "Ledger scan is missing or reordering rows",
          );
        }
        await this.#verifyRowIntegrity(row, priorChainHash);
        yield this.#accountLogicalChunk(
          encodeJsonLine({ type: "ledger-row", row }),
          hasher,
          metrics,
        );
        afterSequence = row.sequence;
        priorChainHash = row.chainHash;
        pageRows += 1;
        metrics.ledgerRecords += 1;
        if (afterSequence === snapshot.sequence) break;
      }
      if (pageRows === 0 && afterSequence < snapshot.sequence) {
        throw new BackupIntegrityError(
          "sequence-mismatch",
          "Ledger scan ended before the snapshot fence",
        );
      }
    }
    if (priorChainHash !== snapshot.chainHead) {
      throw new BackupIntegrityError(
        "chain-mismatch",
        "Ledger scan does not end at the captured chain head",
      );
    }
    yield this.#accountLogicalChunk(
      encodeJsonLine({
        type: "memory-cortex-backup-footer",
        records: metrics.ledgerRecords,
        lastSequence: afterSequence,
        chainHead: priorChainHash,
      }),
      hasher,
      metrics,
    );
  }

  async #verifyRowIntegrity(
    row: LedgerRow,
    expectedPreviousChainHash: string | null,
  ): Promise<void> {
    if (row.previousChainHash !== expectedPreviousChainHash) {
      throw new BackupIntegrityError(
        "chain-mismatch",
        "Ledger row does not continue the preceding chain hash",
      );
    }
    const payloadHash = await this.#dependencies.hasher.digestJson(
      ledgerPayloadHashMaterial(row.kind, row.payload),
      "sha-256",
    );
    if (payloadHash !== row.payloadHash) {
      throw new BackupIntegrityError(
        "chain-mismatch",
        "Ledger row payload hash is invalid",
      );
    }
    const chainHash = await this.#dependencies.hasher.digestJson(
      ledgerChainHashMaterial({
        previousChainHash: row.previousChainHash,
        sequence: row.sequence,
        kind: row.kind,
        payloadHash: row.payloadHash,
      }),
      "sha-256",
    );
    if (chainHash !== row.chainHash) {
      throw new BackupIntegrityError(
        "chain-mismatch",
        "Ledger row chain hash is invalid",
      );
    }
  }

  async #spaceResourceNamespace(spaceId: string): Promise<string> {
    const digest = await this.#dependencies.hasher.digestJson(
      {
        domain: SPACE_RESOURCE_NAMESPACE_DOMAIN,
        spaceId,
      },
      "sha-256",
    );
    const namespace = SHA256_NAMESPACE_PATTERN.exec(digest)?.[1];
    if (namespace === undefined) {
      throw new BackupIntegrityError(
        "manifest-invalid",
        "Space resource namespace digest is invalid",
      );
    }
    return namespace.toLowerCase();
  }

  #accountLogicalChunk(
    chunk: Uint8Array,
    hasher: IncrementalHasher,
    metrics: MutableBackupMetrics,
  ): Uint8Array {
    if (chunk.byteLength > this.#maxLineBytes + 1) {
      throw new BackupIntegrityError(
        "row-invalid",
        "Ledger row exceeds the configured backup line limit",
      );
    }
    hasher.update(chunk);
    metrics.uncompressedBytes += chunk.byteLength;
    metrics.maxLogicalChunkBytes = Math.max(
      metrics.maxLogicalChunkBytes,
      chunk.byteLength,
    );
    return chunk;
  }

  async #readSnapshot(): Promise<BackupSnapshot> {
    const result = await this.#dependencies.ledger.read(
      this.#dependencies.space,
      { type: "get-chain-head" },
    );
    if (result.type !== "chain-head") {
      throw new TypeError("LedgerStore returned the wrong read result");
    }
    if (
      (result.sequence === 0 &&
        (result.hash !== null || result.revision !== null)) ||
      (result.sequence > 0 &&
        (result.hash === null || result.revision === null))
    ) {
      throw new BackupIntegrityError(
        "chain-mismatch",
        "Ledger head is internally inconsistent",
      );
    }
    return Object.freeze({
      revision: result.revision,
      sequence: result.sequence,
      chainHead: result.hash,
    });
  }

  async #writeSmallObject(
    key: string,
    value: BackupSidecar | LatestPointer,
    expectedAbsent: boolean,
    format: string,
  ): Promise<ObjectMetadata> {
    const bytes = encodeJson(value);
    if (bytes.byteLength > MAX_METADATA_BYTES) {
      throw new BackupIntegrityError(
        "manifest-invalid",
        "Backup metadata exceeds its size limit",
      );
    }
    const hasher = this.#dependencies.hasher.create("sha-256");
    hasher.update(bytes);
    const checksum = await hasher.digest();
    const writer = await this.#dependencies.objects.createWriter(
      this.#dependencies.space,
      key,
      {
        contentType: "application/json",
        expectedAbsent,
        metadata: { format },
      },
    );
    try {
      await writer.write(bytes);
      const metadata = await writer.commit({
        checksum,
        uncompressedBytes: bytes.byteLength,
        recordCount: 1,
      });
      assertCommittedObject(metadata, key, checksum, bytes.byteLength);
      return metadata;
    } catch (error) {
      await abortPreserving(writer, error);
      throw error;
    }
  }

  async #readLatestPointer(key: string): Promise<LatestPointer> {
    const { value } = await this.#readSmallObject(key, undefined);
    return parseLatestPointer(value, this.#dependencies.space.spaceId);
  }

  async #readSidecar(
    key: string,
    expectedChecksum: string | undefined,
  ): Promise<BackupSidecar> {
    const { value } = await this.#readSmallObject(key, expectedChecksum);
    return parseSidecar(value);
  }

  async #readSmallObject(
    key: string,
    expectedChecksum: string | undefined,
  ): Promise<{ readonly value: unknown; readonly checksum: string }> {
    const metadata = await this.#dependencies.objects.head(
      this.#dependencies.space,
      key,
    );
    if (metadata === null) {
      throw new BackupIntegrityError(
        "manifest-invalid",
        "Backup metadata object is missing",
      );
    }
    if (
      expectedChecksum !== undefined &&
      metadata.checksum !== expectedChecksum
    ) {
      throw new BackupIntegrityError(
        "manifest-checksum-mismatch",
        "Backup metadata checksum does not match its pointer",
      );
    }
    const hasher = this.#dependencies.hasher.create("sha-256");
    const reader = await this.#dependencies.objects.openReader(
      this.#dependencies.space,
      key,
    );
    const value = await readBoundedJson(reader, MAX_METADATA_BYTES, (chunk) => {
      hasher.update(chunk);
    });
    const checksum = await hasher.digest();
    if (
      checksum !== metadata.checksum ||
      (expectedChecksum !== undefined && checksum !== expectedChecksum)
    ) {
      throw new BackupIntegrityError(
        "manifest-checksum-mismatch",
        "Backup metadata bytes do not match their checksum",
      );
    }
    return { value, checksum };
  }

  #requireCapability(capability: "backup:read" | "backup:write"): void {
    if (!this.#dependencies.space.capabilities.has(capability)) {
      throw new ContractError({
        protocolVersion: 1,
        code: "forbidden",
        message: "Backup capability is required",
        retryable: false,
      });
    }
  }
}

function backupKeys(
  spaceId: string,
  backupId: string,
  compression: "gzip" | "none",
): {
  readonly body: string;
  readonly manifest: string;
  readonly latest: string;
} {
  const prefix = backupPrefix(spaceId);
  const safeId = safeKeyComponent(backupId);
  return {
    body: `${prefix}/objects/${safeId}.ledger.ndjson${compression === "gzip" ? ".gz" : ""}`,
    manifest: `${prefix}/manifests/${safeId}.json`,
    latest: `${prefix}/latest.json`,
  };
}

function backupLatestKey(spaceId: string): string {
  return `${backupPrefix(spaceId)}/latest.json`;
}

function backupPrefix(spaceId: string): string {
  return `memory-cortex/backups/v1/${safeKeyComponent(spaceId)}`;
}

/** UTF-8 hex is deterministic and uses only provider-portable key characters. */
function safeKeyComponent(value: string): string {
  const bytes = encodeUtf8(value);
  let encoded = "";
  for (const byte of bytes) encoded += byte.toString(16).padStart(2, "0");
  return encoded;
}

async function* transformCompression(
  compressor: Compressor,
  source: AsyncIterable<Uint8Array>,
  compression: "gzip" | "none",
  direction: "compress" | "decompress",
): AsyncIterable<Uint8Array> {
  if (compression === "none") {
    for await (const chunk of source) yield chunk;
    return;
  }
  const transformed =
    direction === "compress"
      ? compressor.compress(source, "gzip")
      : compressor.decompress(source, "gzip");
  for await (const chunk of transformed) yield chunk;
}

async function* tapChunks(
  source: AsyncIterable<Uint8Array>,
  tap: (chunk: Uint8Array) => void,
): AsyncIterable<Uint8Array> {
  for await (const chunk of source) {
    tap(chunk);
    yield chunk;
  }
}

function assertHeader(value: unknown, sidecar: BackupSidecar): void {
  const record = strictRecord(value, [
    "type",
    "formatVersion",
    "backupId",
    "spaceId",
    "snapshot",
  ]);
  if (
    record["type"] !== "memory-cortex-backup-header" ||
    record["formatVersion"] !== BACKUP_FORMAT_VERSION ||
    record["backupId"] !== sidecar.manifest.backupId ||
    record["spaceId"] !== sidecar.spaceId ||
    !snapshotMatchesUnknown(sidecar.snapshot, record["snapshot"])
  ) {
    throw new BackupIntegrityError(
      "manifest-invalid",
      "Backup header does not match its manifest",
    );
  }
}

function parseRowEnvelope(value: unknown): LedgerRow {
  const record = strictRecord(value, ["type", "row"]);
  if (record["type"] !== "ledger-row") {
    throw new BackupIntegrityError("framing", "Unknown backup record type");
  }
  const parsed = LedgerRowSchema.safeParse(record["row"]);
  if (!parsed.success) {
    throw new BackupIntegrityError(
      "row-invalid",
      "Backup ledger row is invalid",
    );
  }
  return parsed.data;
}

function assertSnapshotResourceNamespace(
  snapshot: BackupSnapshot,
  namespace: string,
): void {
  if (snapshot.sequence === 0) return;
  if (
    resourceSequence(snapshot.revision, "revision", namespace) !==
    snapshot.sequence
  ) {
    throw new BackupIntegrityError(
      "manifest-invalid",
      "Backup snapshot revision is invalid for its space",
    );
  }
}

function assertRowResourceNamespace(row: LedgerRow, namespace: string): void {
  if (row.kind === "fact") {
    const parsed = FactRecordSchema.safeParse(row.payload);
    if (!parsed.success) throwInvalidRowResource();
    if (parsed.data.chainSequence !== row.sequence) throwInvalidRowResource();
    assertPrimaryResource(parsed.data.factId, "fact", namespace, row.sequence);
    assertPrimaryResource(
      parsed.data.factUuid,
      "fact-uuid",
      namespace,
      row.sequence,
    );
    if (parsed.data.replacesFactId !== undefined) {
      assertResourceReference(parsed.data.replacesFactId, "fact", namespace);
    }
    if (parsed.data.provenance.parentFactId !== undefined) {
      assertResourceReference(
        parsed.data.provenance.parentFactId,
        "fact",
        namespace,
      );
    }
    return;
  }

  if (!isRecord(row.payload)) throwInvalidRowResource();
  if (row.kind === "source-manifest") {
    assertPrimaryResource(
      row.payload["manifestId"],
      "source-manifest",
      namespace,
      row.sequence,
    );
    return;
  }
  if (row.kind === "desired-work") {
    assertPrimaryResource(
      row.payload["workId"],
      "desired-work",
      namespace,
      row.sequence,
    );
    assertResourceReference(
      row.payload["sourceManifestId"],
      "source-manifest",
      namespace,
    );
    return;
  }

  const hasAuditId = Object.hasOwn(row.payload, "auditId");
  const hasSourceManifestId = Object.hasOwn(row.payload, "sourceManifestId");
  // Pre-resource-ID audit payloads remain restorable. Once either modern
  // system field is present, the row must carry a complete, valid identity.
  if (!hasAuditId && !hasSourceManifestId) return;
  assertPrimaryResource(
    row.payload["auditId"],
    "audit",
    namespace,
    row.sequence,
  );
  if (hasSourceManifestId) {
    assertResourceReference(
      row.payload["sourceManifestId"],
      "source-manifest",
      namespace,
    );
  }
}

function assertPrimaryResource(
  value: unknown,
  kind: SpaceResourceKind,
  namespace: string,
  sequence: number,
): void {
  if (resourceSequence(value, kind, namespace) !== sequence) {
    throwInvalidRowResource();
  }
}

function assertResourceReference(
  value: unknown,
  kind: SpaceResourceKind,
  namespace: string,
): void {
  const sequence = resourceSequence(value, kind, namespace);
  if (sequence === null || sequence === 0) throwInvalidRowResource();
}

/** Accept legacy kind:sequence only as transition backup input. */
function resourceSequence(
  value: unknown,
  kind: SpaceResourceKind,
  namespace: string,
): number | null {
  if (typeof value !== "string") return null;
  const prefix = `${kind}:`;
  if (!value.startsWith(prefix)) return null;
  const suffix = value.slice(prefix.length);
  const separator = suffix.indexOf(":");
  const encodedSequence =
    separator === -1
      ? suffix
      : suffix.indexOf(":", separator + 1) === -1 &&
          suffix.slice(0, separator) === namespace
        ? suffix.slice(separator + 1)
        : null;
  if (
    encodedSequence === null ||
    !DECIMAL_SEQUENCE_PATTERN.test(encodedSequence)
  ) {
    return null;
  }
  const sequence = Number(encodedSequence);
  return Number.isSafeInteger(sequence) ? sequence : null;
}

function throwInvalidRowResource(): never {
  throw new BackupIntegrityError(
    "row-invalid",
    "Backup ledger resource identity is invalid for its space",
  );
}

function isFooterCandidate(value: unknown): boolean {
  return isRecord(value) && value["type"] === "memory-cortex-backup-footer";
}

function assertFooter(
  value: unknown,
  sidecar: BackupSidecar,
  records: number,
  lastSequence: number,
  chainHead: string | null,
): void {
  const footer = strictRecord(value, [
    "type",
    "records",
    "lastSequence",
    "chainHead",
  ]);
  if (
    footer["type"] !== "memory-cortex-backup-footer" ||
    footer["records"] !== records ||
    footer["records"] !== sidecar.manifest.ledgerRecords ||
    footer["lastSequence"] !== lastSequence ||
    footer["lastSequence"] !== sidecar.snapshot.sequence ||
    footer["chainHead"] !== chainHead ||
    footer["chainHead"] !== sidecar.snapshot.chainHead ||
    footer["chainHead"] !== sidecar.manifest.chainHead
  ) {
    throw new BackupIntegrityError(
      "chain-mismatch",
      "Backup footer does not match its manifest or ledger chain",
    );
  }
}

function parseLatestPointer(value: unknown, spaceId: string): LatestPointer {
  const pointer = strictRecord(value, [
    "type",
    "formatVersion",
    "spaceId",
    "backupId",
    "manifestObjectKey",
    "manifestObjectChecksum",
  ]);
  if (
    pointer["type"] !== "memory-cortex-backup-latest" ||
    pointer["formatVersion"] !== BACKUP_FORMAT_VERSION ||
    pointer["spaceId"] !== spaceId ||
    !isNonEmptyString(pointer["backupId"]) ||
    !isNonEmptyString(pointer["manifestObjectKey"]) ||
    !isNonEmptyString(pointer["manifestObjectChecksum"])
  ) {
    throw new BackupIntegrityError(
      pointer["spaceId"] === spaceId ? "manifest-invalid" : "wrong-space",
      "Latest backup pointer is invalid",
    );
  }
  return {
    type: "memory-cortex-backup-latest",
    formatVersion: BACKUP_FORMAT_VERSION,
    spaceId,
    backupId: pointer["backupId"],
    manifestObjectKey: pointer["manifestObjectKey"],
    manifestObjectChecksum: pointer["manifestObjectChecksum"],
  };
}

function parseSidecar(value: unknown): BackupSidecar {
  const sidecar = strictRecord(value, [
    "type",
    "formatVersion",
    "spaceId",
    "snapshot",
    "bodyObjectChecksum",
    "bodyObjectBytes",
    "uncompressedBytes",
    "manifest",
  ]);
  const manifest = BackupManifestSchema.safeParse(sidecar["manifest"]);
  const snapshot = parseSnapshot(sidecar["snapshot"]);
  if (
    sidecar["type"] !== "memory-cortex-backup-manifest" ||
    sidecar["formatVersion"] !== BACKUP_FORMAT_VERSION ||
    !isNonEmptyString(sidecar["spaceId"]) ||
    !isNonEmptyString(sidecar["bodyObjectChecksum"]) ||
    !isNonNegativeInteger(sidecar["bodyObjectBytes"]) ||
    !isNonNegativeInteger(sidecar["uncompressedBytes"]) ||
    !manifest.success ||
    snapshot === null ||
    manifest.data.chainHead !== snapshot.chainHead ||
    manifest.data.ledgerRecords !== snapshot.sequence
  ) {
    throw new BackupIntegrityError(
      "manifest-invalid",
      "Backup manifest is invalid or internally inconsistent",
    );
  }
  return {
    type: "memory-cortex-backup-manifest",
    formatVersion: BACKUP_FORMAT_VERSION,
    spaceId: sidecar["spaceId"],
    snapshot,
    bodyObjectChecksum: sidecar["bodyObjectChecksum"],
    bodyObjectBytes: sidecar["bodyObjectBytes"],
    uncompressedBytes: sidecar["uncompressedBytes"],
    manifest: manifest.data,
  };
}

function parseSnapshot(value: unknown): BackupSnapshot | null {
  if (!isRecord(value)) return null;
  if (!sameKeys(value, ["revision", "sequence", "chainHead"])) return null;
  const revision = value["revision"];
  const sequence = value["sequence"];
  const chainHead = value["chainHead"];
  if (
    (revision !== null && !isNonEmptyString(revision)) ||
    !isNonNegativeInteger(sequence) ||
    (chainHead !== null && !isNonEmptyString(chainHead)) ||
    (sequence === 0 && (revision !== null || chainHead !== null)) ||
    (sequence > 0 && (revision === null || chainHead === null))
  ) {
    return null;
  }
  return { revision, sequence, chainHead };
}

function snapshotMatchesUnknown(
  expected: BackupSnapshot,
  value: unknown,
): boolean {
  const parsed = parseSnapshot(value);
  return parsed !== null && sameSnapshot(expected, parsed);
}

function sameSnapshot(left: BackupSnapshot, right: BackupSnapshot): boolean {
  return (
    left.revision === right.revision &&
    left.sequence === right.sequence &&
    left.chainHead === right.chainHead
  );
}

function strictRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value) || !sameKeys(value, keys)) {
    throw new BackupIntegrityError("framing", "Backup record shape is invalid");
  }
  return value;
}

function sameKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function assertCommittedObject(
  metadata: ObjectMetadata,
  expectedKey: string,
  expectedChecksum: string,
  expectedSize: number,
): void {
  if (
    metadata.key !== expectedKey ||
    metadata.checksum !== expectedChecksum ||
    metadata.size !== expectedSize
  ) {
    throw new BackupIntegrityError(
      "object-commit-mismatch",
      "Object store commit receipt is inconsistent",
    );
  }
}

function freezeBackupMetrics(metrics: MutableBackupMetrics): BackupMetrics {
  return Object.freeze({ ...metrics });
}

async function abortPreserving(
  target: ObjectWriter | ScratchRestoreSession,
  reason: unknown,
): Promise<void> {
  try {
    await target.abort(reason);
  } catch {
    // The original stream or validation error remains the actionable failure.
  }
}
