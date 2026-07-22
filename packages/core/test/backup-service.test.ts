import { describe, expect, it } from "vitest";

import {
  createSpaceContext,
  ledgerChainHashMaterial,
  ledgerPayloadHashMaterial,
  type Clock,
  type Compressor,
  type Hasher,
  type IdGenerator,
  type IncrementalHasher,
  type JsonValue,
  type LedgerCommandResult,
  type LedgerRead,
  type LedgerReadResult,
  type LedgerRow,
  type LedgerScan,
  type LedgerStore,
  type LedgerTransaction,
  type MigrationPlan,
  type MigrationResult,
  type ObjectMetadata,
  type ObjectReader,
  type ObjectStore,
  type ObjectWriter,
  type SpaceContext,
  type WriteOptions,
} from "@memory-cortex/contracts";

import {
  StreamingBackupService,
  type BackupServiceDependencies,
  type RestoreCommit,
  type RestorePlan,
  type ScratchRestoreSession,
  type ScratchRestoreSink,
} from "../src/backup/index.js";

const NOW = "2032-03-04T05:06:07.000Z";

class FixedClock implements Clock {
  now(): Date {
    return new Date(NOW);
  }

  async sleep(): Promise<void> {}
}

class FixedIds implements IdGenerator {
  constructor(private readonly value = "backup:/☃") {}

  generate(): string {
    return this.value;
  }
}

class CanonicalHasher implements Hasher {
  create(): IncrementalHasher {
    let hash = 2_166_136_261;
    return {
      update(chunk: Uint8Array): void {
        for (const byte of chunk) {
          hash ^= byte;
          hash = Math.imul(hash, 16_777_619);
        }
      },
      async digest(): Promise<string> {
        return hashLabel(hash);
      },
    };
  }

  async digestJson(value: JsonValue): Promise<string> {
    return digestJson(value);
  }
}

class FragmentingCompressor implements Compressor {
  compress(source: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
    return fragment(source);
  }

  decompress(source: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
    return fragment(source);
  }
}

async function* fragment(
  source: AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  for await (const chunk of source) {
    const split = Math.max(1, Math.floor(chunk.byteLength / 2));
    yield chunk.subarray(0, split);
    if (split < chunk.byteLength) yield chunk.subarray(split);
  }
}

class GeneratedLedger implements LedgerStore {
  readonly #payloadBytes: number;
  readonly #mutateAtSequence: number | undefined;
  readonly #resourceNamespace: string | undefined;
  readonly #rowFactory:
    ((sequence: number) => Pick<LedgerRow, "kind" | "payload">) | undefined;
  readonly #hashes: readonly string[];
  #visibleCount: number;
  scanCalls = 0;
  maxRequestedPage = 0;

  constructor(
    count: number,
    options: {
      readonly payloadBytes?: number;
      readonly mutateAtSequence?: number;
      readonly resourceNamespace?: string;
      readonly rowFactory?: (
        sequence: number,
      ) => Pick<LedgerRow, "kind" | "payload">;
    } = {},
  ) {
    this.#visibleCount = count;
    this.#payloadBytes = options.payloadBytes ?? 32;
    this.#mutateAtSequence = options.mutateAtSequence;
    this.#resourceNamespace = options.resourceNamespace;
    this.#rowFactory = options.rowFactory;
    const hashes: string[] = [];
    for (let sequence = 1; sequence <= count + 1; sequence += 1) {
      const previousChainHash = hashes.at(-1) ?? null;
      const row = this.#rowInput(sequence);
      const payloadHash = digestJson(
        ledgerPayloadHashMaterial(row.kind, row.payload),
      );
      hashes.push(
        digestJson(
          ledgerChainHashMaterial({
            previousChainHash,
            sequence,
            kind: row.kind,
            payloadHash,
          }),
        ),
      );
    }
    this.#hashes = hashes;
  }

  async read(
    _space: SpaceContext,
    operation: LedgerRead,
  ): Promise<LedgerReadResult> {
    if (operation.type === "get-chain-head") {
      return {
        type: "chain-head",
        revision:
          this.#visibleCount === 0
            ? null
            : resourceId(
                "revision",
                this.#visibleCount,
                this.#resourceNamespace,
              ),
        sequence: this.#visibleCount,
        hash:
          this.#visibleCount === 0
            ? null
            : this.#hashes[this.#visibleCount - 1]!,
      };
    }
    if (operation.type === "get-command-result") {
      return { type: "command-result", result: null };
    }
    return { type: "fact", fact: null };
  }

  async transact(
    _space: SpaceContext,
    _operation: LedgerTransaction,
  ): Promise<LedgerCommandResult> {
    throw new Error("Generated ledger is read-only");
  }

  async *scan(
    _space: SpaceContext,
    request: LedgerScan,
  ): AsyncIterable<LedgerRow> {
    this.scanCalls += 1;
    this.maxRequestedPage = Math.max(this.maxRequestedPage, request.limit);
    const first = (request.afterSequence ?? 0) + 1;
    const last = Math.min(this.#visibleCount, first + request.limit - 1);
    for (let sequence = first; sequence <= last; sequence += 1) {
      if (this.#mutateAtSequence === sequence) this.#visibleCount += 1;
      yield this.#row(sequence);
    }
  }

  async migrate(plan: MigrationPlan): Promise<MigrationResult> {
    return {
      fromVersion: plan.fromVersion,
      toVersion: plan.toVersion,
      appliedStepIds: plan.steps.map((step) => step.id),
    };
  }

  #row(sequence: number): LedgerRow {
    const input = this.#rowInput(sequence);
    const previousChainHash =
      sequence === 1 ? null : this.#hashes[sequence - 2]!;
    const payloadHash = digestJson(
      ledgerPayloadHashMaterial(input.kind, input.payload),
    );
    const chainHash = this.#hashes[sequence - 1]!;
    const payload =
      input.kind === "fact" && isJsonRecord(input.payload)
        ? { ...input.payload, chainHash }
        : input.payload;
    return {
      sequence,
      kind: input.kind,
      payload,
      previousChainHash,
      payloadHash,
      chainHash,
    };
  }

  #rowInput(sequence: number): Pick<LedgerRow, "kind" | "payload"> {
    return (
      this.#rowFactory?.(sequence) ?? {
        kind: "audit",
        payload: {
          entry: sequence,
          text: `${String(sequence).padStart(8, "0")}:${"x".repeat(this.#payloadBytes)}`,
          ...(sequence === 1 ? { client_secret: "[REDACTED]" } : {}),
          ...(this.#resourceNamespace === undefined
            ? {}
            : {
                auditId: resourceId("audit", sequence, this.#resourceNamespace),
              }),
        },
      }
    );
  }
}

interface StoredObject {
  bytes: Uint8Array;
  metadata: ObjectMetadata;
}

class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, StoredObject>();
  readonly committedKeys: string[] = [];
  maxConcurrentWrites = 0;
  #inFlightWrites = 0;

  constructor(
    private readonly options: {
      readonly failBodyAfterWrites?: number;
      readonly misreportBodySize?: boolean;
      readonly readChunkBytes?: number;
      readonly slowWrites?: boolean;
    } = {},
  ) {}

  async createWriter(
    _space: SpaceContext,
    key: string,
    options: WriteOptions,
  ): Promise<ObjectWriter> {
    const chunks: Uint8Array[] = [];
    let writes = 0;
    let settled = false;
    return {
      write: async (chunk) => {
        if (settled) throw new Error("writer already settled");
        writes += 1;
        if (
          key.includes("/objects/") &&
          this.options.failBodyAfterWrites !== undefined &&
          writes > this.options.failBodyAfterWrites
        ) {
          throw new Error("synthetic sink failure");
        }
        this.#inFlightWrites += 1;
        this.maxConcurrentWrites = Math.max(
          this.maxConcurrentWrites,
          this.#inFlightWrites,
        );
        if (this.options.slowWrites) await Promise.resolve();
        chunks.push(Uint8Array.from(chunk));
        this.#inFlightWrites -= 1;
      },
      commit: async (commit) => {
        if (settled) throw new Error("writer already settled");
        settled = true;
        if (options.expectedAbsent && this.objects.has(key)) {
          throw new Error("object already exists");
        }
        const bytes = concatenate(chunks);
        const reportedSize =
          key.includes("/objects/") && this.options.misreportBodySize
            ? bytes.byteLength + 1
            : bytes.byteLength;
        const metadata: ObjectMetadata = {
          key,
          size: reportedSize,
          checksum: commit.checksum,
          contentType: options.contentType,
          ...(options.contentEncoding === undefined
            ? {}
            : { contentEncoding: options.contentEncoding }),
          createdAt: NOW,
          metadata: options.metadata,
        };
        this.objects.set(key, { bytes, metadata });
        this.committedKeys.push(key);
        return metadata;
      },
      abort: async () => {
        settled = true;
      },
    };
  }

  async openReader(_space: SpaceContext, key: string): Promise<ObjectReader> {
    const stored = this.objects.get(key);
    if (stored === undefined) throw new Error("object missing");
    const chunkBytes = this.options.readChunkBytes ?? 97;
    return {
      async *[Symbol.asyncIterator]() {
        for (
          let offset = 0;
          offset < stored.bytes.byteLength;
          offset += chunkBytes
        ) {
          yield stored.bytes.slice(offset, offset + chunkBytes);
        }
      },
    };
  }

  async head(
    _space: SpaceContext,
    key: string,
  ): Promise<ObjectMetadata | null> {
    return this.objects.get(key)?.metadata ?? null;
  }

  async *list(
    _space: SpaceContext,
    prefix: string,
  ): AsyncIterable<ObjectMetadata> {
    for (const [key, value] of this.objects) {
      if (key.startsWith(prefix)) yield value.metadata;
    }
  }

  mutate(key: string, mutate: (bytes: Uint8Array) => Uint8Array): void {
    const stored = this.objects.get(key);
    if (stored === undefined) throw new Error("object missing");
    stored.bytes = mutate(stored.bytes);
  }

  readBytes(key: string): Uint8Array {
    const stored = this.objects.get(key);
    if (stored === undefined) throw new Error("object missing");
    return stored.bytes;
  }

  replace(key: string, bytes: Uint8Array): void {
    const stored = this.objects.get(key);
    if (stored === undefined) throw new Error("object missing");
    stored.bytes = bytes;
    stored.metadata = {
      ...stored.metadata,
      size: bytes.byteLength,
      checksum: digestBytes(bytes),
    };
  }
}

class ScratchSink implements ScratchRestoreSink {
  readonly rows: LedgerRow[] = [];
  writes = 0;
  maxConcurrentWrites = 0;
  commits: RestoreCommit[] = [];
  aborted = false;
  readonly plans: RestorePlan[] = [];

  constructor(
    private readonly options: {
      readonly empty?: boolean;
      readonly retainRows?: boolean;
      readonly slowWrites?: boolean;
    } = {},
  ) {}

  async begin(
    _space: SpaceContext,
    plan: RestorePlan,
  ): Promise<ScratchRestoreSession> {
    this.plans.push(plan);
    const staged: LedgerRow[] = [];
    let inFlight = 0;
    return {
      isEmpty: async () => this.options.empty !== false,
      write: async (row) => {
        inFlight += 1;
        this.maxConcurrentWrites = Math.max(this.maxConcurrentWrites, inFlight);
        if (this.options.slowWrites) await Promise.resolve();
        this.writes += 1;
        if (this.options.retainRows !== false) staged.push(row);
        inFlight -= 1;
      },
      commit: async (result) => {
        this.rows.push(...staged);
        this.commits.push(result);
      },
      abort: async () => {
        staged.length = 0;
        this.aborted = true;
      },
    };
  }
}

function context(spaceId = "space:one/雪"): SpaceContext {
  return createSpaceContext({
    spaceId,
    principalId: `principal:${spaceId}`,
    authority: "admin",
    capabilities: ["backup:read", "backup:write"],
  });
}

function service(
  ledger: GeneratedLedger,
  objects: MemoryObjectStore,
  space = context(),
): StreamingBackupService {
  const dependencies: BackupServiceDependencies = {
    space,
    ledger,
    objects,
    compressor: new FragmentingCompressor(),
    hasher: new CanonicalHasher(),
    clock: new FixedClock(),
    ids: new FixedIds(),
  };
  return new StreamingBackupService(dependencies);
}

async function fixture(count = 4): Promise<{
  readonly backup: StreamingBackupService;
  readonly ledger: GeneratedLedger;
  readonly objects: MemoryObjectStore;
  readonly manifestKey: string;
  readonly bodyKey: string;
}> {
  const ledger = new GeneratedLedger(count);
  const objects = new MemoryObjectStore();
  const backup = service(ledger, objects);
  const receipt = await backup.createBackup();
  return {
    backup,
    ledger,
    objects,
    manifestKey: receipt.manifestObjectKey,
    bodyKey: receipt.manifest.ledgerObjectKey,
  };
}

interface MutableSnapshot {
  revision: string | null;
  sequence: number;
  chainHead: string | null;
}

interface MutableBackupHeader {
  spaceId: string;
  snapshot: MutableSnapshot;
}

interface MutableBackupSidecar {
  spaceId: string;
  snapshot: MutableSnapshot;
  bodyObjectChecksum: string;
  bodyObjectBytes: number;
  uncompressedBytes: number;
  manifest: {
    ledgerChecksum: string;
    chainHead?: string | null;
  };
}

interface MutableLedgerRow {
  sequence: number;
  kind: LedgerRow["kind"];
  payload: JsonValue;
  previousChainHash: string | null;
  payloadHash: string;
  chainHash: string;
}

interface MutableRowEnvelope {
  type: "ledger-row";
  row: MutableLedgerRow;
}

interface MutableBackupFooter {
  records: number;
  lastSequence: number;
  chainHead: string | null;
}

async function namespacedFixture(
  spaceId: string,
  count = 1,
  rowFactory?: (sequence: number) => Pick<LedgerRow, "kind" | "payload">,
): Promise<{
  readonly backup: StreamingBackupService;
  readonly ledger: GeneratedLedger;
  readonly objects: MemoryObjectStore;
  readonly manifestKey: string;
  readonly bodyKey: string;
}> {
  const ledger = new GeneratedLedger(count, {
    resourceNamespace: spaceResourceNamespace(spaceId),
    ...(rowFactory === undefined ? {} : { rowFactory }),
  });
  const objects = new MemoryObjectStore();
  const backup = service(ledger, objects, context(spaceId));
  const receipt = await backup.createBackup();
  return {
    backup,
    ledger,
    objects,
    manifestKey: receipt.manifestObjectKey,
    bodyKey: receipt.manifest.ledgerObjectKey,
  };
}

function repackageForSpace(
  objects: MemoryObjectStore,
  manifestKey: string,
  bodyKey: string,
  spaceId: string,
  snapshotNamespace?: string,
): void {
  const lines = decode(objects.readBytes(bodyKey)).split("\n");
  const header = JSON.parse(lines[0]!) as MutableBackupHeader;
  const sidecar = JSON.parse(
    decode(objects.readBytes(manifestKey)),
  ) as MutableBackupSidecar;
  header.spaceId = spaceId;
  sidecar.spaceId = spaceId;
  if (snapshotNamespace !== undefined && sidecar.snapshot.sequence > 0) {
    const revision = resourceId(
      "revision",
      sidecar.snapshot.sequence,
      snapshotNamespace,
    );
    header.snapshot.revision = revision;
    sidecar.snapshot.revision = revision;
  }
  lines[0] = JSON.stringify(header);
  const body = encode(lines.join("\n"));
  const bodyChecksum = digestBytes(body);
  objects.replace(bodyKey, body);
  sidecar.bodyObjectChecksum = bodyChecksum;
  sidecar.bodyObjectBytes = body.byteLength;
  sidecar.uncompressedBytes = body.byteLength;
  sidecar.manifest.ledgerChecksum = bodyChecksum;
  objects.replace(manifestKey, encode(JSON.stringify(sidecar)));
}

function rewriteBackupRows(
  objects: MemoryObjectStore,
  manifestKey: string,
  bodyKey: string,
  mutate: (row: MutableLedgerRow) => void,
): void {
  const lines = decode(objects.readBytes(bodyKey)).trimEnd().split("\n");
  const header = JSON.parse(lines[0]!) as MutableBackupHeader;
  const footer = JSON.parse(lines.at(-1)!) as MutableBackupFooter;
  let previousChainHash: string | null = null;
  for (let index = 1; index < lines.length - 1; index += 1) {
    const envelope = JSON.parse(lines[index]!) as MutableRowEnvelope;
    mutate(envelope.row);
    envelope.row.previousChainHash = previousChainHash;
    envelope.row.payloadHash = digestJson(
      ledgerPayloadHashMaterial(envelope.row.kind, envelope.row.payload),
    );
    envelope.row.chainHash = digestJson(
      ledgerChainHashMaterial({
        previousChainHash,
        sequence: envelope.row.sequence,
        kind: envelope.row.kind,
        payloadHash: envelope.row.payloadHash,
      }),
    );
    if (envelope.row.kind === "fact" && isJsonRecord(envelope.row.payload)) {
      envelope.row.payload = {
        ...envelope.row.payload,
        chainHash: envelope.row.chainHash,
      };
    }
    previousChainHash = envelope.row.chainHash;
    lines[index] = JSON.stringify(envelope);
  }
  header.snapshot.chainHead = previousChainHash;
  footer.chainHead = previousChainHash;
  lines[0] = JSON.stringify(header);
  lines[lines.length - 1] = JSON.stringify(footer);
  const body = encode(`${lines.join("\n")}\n`);
  const checksum = digestBytes(body);
  objects.replace(bodyKey, body);

  const sidecar = JSON.parse(
    decode(objects.readBytes(manifestKey)),
  ) as MutableBackupSidecar;
  sidecar.snapshot.chainHead = previousChainHash;
  sidecar.bodyObjectChecksum = checksum;
  sidecar.bodyObjectBytes = body.byteLength;
  sidecar.uncompressedBytes = body.byteLength;
  sidecar.manifest.ledgerChecksum = checksum;
  sidecar.manifest.chainHead = previousChainHash;
  objects.replace(manifestKey, encode(JSON.stringify(sidecar)));
}

describe("StreamingBackupService", () => {
  it("streams immutable objects, commits latest last, and round-trips redacted business metadata", async () => {
    const ledger = new GeneratedLedger(12);
    const objects = new MemoryObjectStore({ slowWrites: true });
    const backup = service(ledger, objects);
    const receipt = await backup.createBackup({ pageSize: 3 });

    expect(receipt.manifest.ledgerRecords).toBe(12);
    expect(objects.committedKeys).toEqual([
      receipt.manifest.ledgerObjectKey,
      receipt.manifestObjectKey,
      receipt.latestPointerKey,
    ]);
    expect(receipt.manifest.ledgerObjectKey).toMatch(/^[a-z0-9/._-]+$/);
    expect(receipt.manifest.ledgerObjectKey).not.toContain("%");
    expect(objects.maxConcurrentWrites).toBe(1);
    expect(receipt.metrics.maxPendingWrites).toBe(1);

    const sink = new ScratchSink({ slowWrites: true });
    const restored = await backup.restoreLatest(sink);
    expect(restored.metrics.ledgerRecords).toBe(12);
    expect(sink.rows[0]?.payload).toMatchObject({
      client_secret: "[REDACTED]",
    });
    expect(sink.commits).toHaveLength(1);
    expect(sink.plans[0]?.connectorAuthState).toBe("reauth-required");
    expect(sink.commits[0]?.connectorAuthState).toBe("reauth-required");
    expect(sink.maxConcurrentWrites).toBe(1);
    expect(restored.metrics.maxPendingWrites).toBe(1);
  });

  it("never advertises a midstream failure or a moved snapshot fence", async () => {
    const failedObjects = new MemoryObjectStore({ failBodyAfterWrites: 3 });
    await expect(
      service(new GeneratedLedger(20), failedObjects).createBackup(),
    ).rejects.toThrow("synthetic sink failure");
    expect(failedObjects.committedKeys).toEqual([]);

    const movedObjects = new MemoryObjectStore();
    await expect(
      service(
        new GeneratedLedger(8, { mutateAtSequence: 2 }),
        movedObjects,
      ).createBackup(),
    ).rejects.toMatchObject({ code: "fence-moved" });
    expect(movedObjects.committedKeys).toEqual([]);
  });

  it("refuses an object-store commit receipt with the wrong physical size", async () => {
    const objects = new MemoryObjectStore({ misreportBodySize: true });
    await expect(
      service(new GeneratedLedger(3), objects).createBackup(),
    ).rejects.toMatchObject({ code: "object-commit-mismatch" });
    expect(
      objects.committedKeys.some((key) => key.endsWith("latest.json")),
    ).toBe(false);
    expect(
      objects.committedKeys.some((key) => key.includes("/manifests/")),
    ).toBe(false);
  });

  it("rejects corruption, truncation, and replay before scratch commit", async () => {
    const corrupted = await fixture();
    corrupted.objects.mutate(corrupted.bodyKey, (bytes) => {
      const text = decode(bytes).replace('"entry":2', '"entry":9');
      return encode(text);
    });
    const corruptionSink = new ScratchSink();
    await expect(
      corrupted.backup.restoreFromManifest(
        corrupted.manifestKey,
        corruptionSink,
      ),
    ).rejects.toMatchObject({ code: "chain-mismatch" });
    expect(corruptionSink.commits).toEqual([]);
    expect(corruptionSink.aborted).toBe(true);

    const truncated = await fixture();
    truncated.objects.mutate(truncated.bodyKey, (bytes) => {
      const lines = decode(bytes).split("\n");
      return encode(`${lines.slice(0, -2).join("\n")}\n`);
    });
    await expect(
      truncated.backup.restoreFromManifest(
        truncated.manifestKey,
        new ScratchSink(),
      ),
    ).rejects.toMatchObject({ code: "truncated" });

    const replayed = await fixture();
    replayed.objects.mutate(replayed.bodyKey, (bytes) => {
      const lines = decode(bytes).split("\n");
      lines[2] = lines[1]!;
      return encode(lines.join("\n"));
    });
    await expect(
      replayed.backup.restoreFromManifest(
        replayed.manifestKey,
        new ScratchSink(),
      ),
    ).rejects.toMatchObject({ code: "sequence-mismatch" });
  });

  it("rejects a malformed fact payload at restore even if framing is valid", async () => {
    const malformed = await fixture();
    malformed.objects.mutate(malformed.bodyKey, (bytes) => {
      const lines = decode(bytes).split("\n");
      const envelope = JSON.parse(lines[1]!) as {
        type: string;
        row: Record<string, unknown>;
      };
      envelope.row["kind"] = "fact";
      envelope.row["payload"] = {
        arbitrary: "not-a-FactRecord",
        chainHash: envelope.row["chainHash"],
      };
      lines[1] = JSON.stringify(envelope);
      return encode(lines.join("\n"));
    });
    await expect(
      malformed.backup.restoreFromManifest(
        malformed.manifestKey,
        new ScratchSink(),
      ),
    ).rejects.toMatchObject({ code: "row-invalid" });
  });

  it("rejects a wrong-space backup and a nonempty restore target", async () => {
    const source = await fixture();
    const other = service(
      new GeneratedLedger(0),
      source.objects,
      context("space-other"),
    );
    await expect(
      other.restoreFromManifest(source.manifestKey, new ScratchSink()),
    ).rejects.toMatchObject({ code: "wrong-space" });

    const sink = new ScratchSink({ empty: false });
    await expect(
      source.backup.restoreFromManifest(source.manifestKey, sink),
    ).rejects.toMatchObject({ code: "target-not-empty" });
    expect(sink.aborted).toBe(true);
  });

  it("rejects a repackaged foreign snapshot revision before opening scratch state", async () => {
    const source = await namespacedFixture("space:foreign-snapshot");
    const targetSpaceId = "space:target-snapshot";
    repackageForSpace(
      source.objects,
      source.manifestKey,
      source.bodyKey,
      targetSpaceId,
    );
    const sink = new ScratchSink();
    await expect(
      service(
        new GeneratedLedger(0),
        source.objects,
        context(targetSpaceId),
      ).restoreFromManifest(source.manifestKey, sink),
    ).rejects.toMatchObject({ code: "manifest-invalid" });
    expect(sink.plans).toEqual([]);
    expect(sink.writes).toBe(0);
    expect(sink.aborted).toBe(false);
  });

  it("rejects a repackaged foreign row ID before writing that row", async () => {
    const source = await namespacedFixture("space:foreign-row");
    const targetSpaceId = "space:target-row";
    repackageForSpace(
      source.objects,
      source.manifestKey,
      source.bodyKey,
      targetSpaceId,
      spaceResourceNamespace(targetSpaceId),
    );
    const sink = new ScratchSink();
    await expect(
      service(
        new GeneratedLedger(0),
        source.objects,
        context(targetSpaceId),
      ).restoreFromManifest(source.manifestKey, sink),
    ).rejects.toMatchObject({ code: "row-invalid" });
    expect(sink.writes).toBe(0);
    expect(sink.commits).toEqual([]);
    expect(sink.aborted).toBe(true);
  });

  it("rejects foreign source and fact references before writing their rows", async () => {
    const targetSpaceId = "space:target-references";
    const targetNamespace = spaceResourceNamespace(targetSpaceId);
    const foreignNamespace = spaceResourceNamespace("space:foreign-references");
    const source = await namespacedFixture(targetSpaceId, 4, (sequence) => {
      if (sequence === 1) {
        return {
          kind: "source-manifest",
          payload: {
            manifestId: resourceId(
              "source-manifest",
              sequence,
              targetNamespace,
            ),
          },
        };
      }
      if (sequence === 2) {
        return {
          kind: "audit",
          payload: {
            auditId: resourceId("audit", sequence, targetNamespace),
            sourceManifestId: resourceId("source-manifest", 1, targetNamespace),
          },
        };
      }
      if (sequence === 3) {
        return {
          kind: "fact",
          payload: factPayload(sequence, targetNamespace, {
            parentFactId: resourceId("fact", 1, targetNamespace),
          }),
        };
      }
      return {
        kind: "desired-work",
        payload: {
          workId: resourceId("desired-work", sequence, targetNamespace),
          sourceManifestId: resourceId("source-manifest", 1, foreignNamespace),
        },
      };
    });
    const sink = new ScratchSink();
    await expect(
      source.backup.restoreFromManifest(source.manifestKey, sink),
    ).rejects.toMatchObject({ code: "row-invalid" });
    expect(sink.writes).toBe(3);
    expect(sink.commits).toEqual([]);
    expect(sink.aborted).toBe(true);

    const foreignFact = await namespacedFixture(
      targetSpaceId,
      1,
      (sequence) => ({
        kind: "fact",
        payload: factPayload(sequence, targetNamespace, {
          parentFactId: resourceId("fact", 1, foreignNamespace),
        }),
      }),
    );
    const factSink = new ScratchSink();
    await expect(
      foreignFact.backup.restoreFromManifest(foreignFact.manifestKey, factSink),
    ).rejects.toMatchObject({ code: "row-invalid" });
    expect(factSink.writes).toBe(0);
    expect(factSink.commits).toEqual([]);
  });

  it("rejects a rechained fact whose embedded sequence disagrees with its row", async () => {
    const spaceId = "space:fact-sequence";
    const namespace = spaceResourceNamespace(spaceId);
    const source = await namespacedFixture(spaceId, 1, (sequence) => ({
      kind: "fact",
      payload: factPayload(sequence, namespace),
    }));
    rewriteBackupRows(
      source.objects,
      source.manifestKey,
      source.bodyKey,
      (row) => {
        if (row.kind === "fact" && isJsonRecord(row.payload)) {
          row.payload = { ...row.payload, chainSequence: row.sequence + 1 };
        }
      },
    );
    const sink = new ScratchSink();
    await expect(
      source.backup.restoreFromManifest(source.manifestKey, sink),
    ).rejects.toMatchObject({ code: "row-invalid" });
    expect(sink.writes).toBe(0);
    expect(sink.commits).toEqual([]);
  });

  it("restores legacy two-part resource IDs", async () => {
    const ledger = new GeneratedLedger(3, {
      rowFactory: (sequence) => {
        if (sequence === 1) {
          return {
            kind: "source-manifest",
            payload: { manifestId: resourceId("source-manifest", sequence) },
          };
        }
        if (sequence === 2) {
          return {
            kind: "audit",
            payload: {
              auditId: resourceId("audit", sequence),
              sourceManifestId: resourceId("source-manifest", 1),
            },
          };
        }
        return {
          kind: "desired-work",
          payload: {
            workId: resourceId("desired-work", sequence),
            sourceManifestId: resourceId("source-manifest", 1),
          },
        };
      },
    });
    const objects = new MemoryObjectStore();
    const backup = service(ledger, objects);
    const created = await backup.createBackup();
    const sink = new ScratchSink();
    const restored = await backup.restoreFromManifest(
      created.manifestObjectKey,
      sink,
    );
    expect(restored.metrics.ledgerRecords).toBe(3);
    expect(sink.writes).toBe(3);
    expect(sink.commits).toHaveLength(1);
  });

  it("keeps a multi-megabyte generated corpus bounded by one row and one awaited write", async () => {
    const ledger = new GeneratedLedger(1_000, { payloadBytes: 4_096 });
    const objects = new MemoryObjectStore({
      readChunkBytes: 97,
      slowWrites: true,
    });
    const backup = service(ledger, objects);
    const created = await backup.createBackup({ pageSize: 37 });
    expect(created.metrics.uncompressedBytes).toBeGreaterThan(4_000_000);
    expect(created.metrics.maxLogicalChunkBytes).toBeLessThan(5_000);
    expect(created.metrics.maxStoredChunkBytes).toBeLessThan(2_500);
    expect(created.metrics.maxPendingWrites).toBe(1);
    expect(ledger.maxRequestedPage).toBe(37);
    expect(ledger.scanCalls).toBeGreaterThan(20);

    const sink = new ScratchSink({
      retainRows: false,
      slowWrites: true,
    });
    const restored = await backup.restoreLatest(sink);
    expect(restored.metrics.ledgerRecords).toBe(1_000);
    expect(restored.metrics.maxLineBytes).toBeLessThan(5_000);
    expect(restored.metrics.maxStoredChunkBytes).toBe(97);
    expect(restored.metrics.maxPendingWrites).toBe(1);
    expect(sink.writes).toBe(1_000);
  });

  it("uses typed, row-bounded buffers for a large individual record", async () => {
    const ledger = new GeneratedLedger(1, { payloadBytes: 2 * 1024 * 1024 });
    const objects = new MemoryObjectStore({ readChunkBytes: 1_021 });
    const backup = service(ledger, objects);
    const created = await backup.createBackup();
    expect(created.metrics.maxLogicalChunkBytes).toBeGreaterThan(2_000_000);
    expect(created.metrics.maxLogicalChunkBytes).toBeLessThan(2_100_000);

    const restored = await backup.restoreLatest(
      new ScratchSink({ retainRows: false }),
    );
    expect(restored.metrics.maxLineBytes).toBeGreaterThan(2_000_000);
    expect(restored.metrics.maxLineBytes).toBeLessThan(2_100_000);
    expect(restored.metrics.maxStoredChunkBytes).toBe(1_021);
  });
});

type FixtureResourceKind =
  | "audit"
  | "desired-work"
  | "fact"
  | "fact-uuid"
  | "revision"
  | "source-manifest";

function resourceId(
  kind: FixtureResourceKind,
  sequence: number,
  namespace?: string,
): string {
  return `${kind}:${namespace === undefined ? "" : `${namespace}:`}${sequence}`;
}

function spaceResourceNamespace(spaceId: string): string {
  const digest = digestJson({
    domain: "memory-cortex:space-resource-namespace:v1",
    spaceId,
  });
  const namespace = /^sha256:([0-9a-f]{64})$/u.exec(digest)?.[1];
  if (namespace === undefined) throw new Error("invalid fixture namespace");
  return namespace;
}

function factPayload(
  sequence: number,
  namespace: string,
  options: {
    readonly replacesFactId?: string;
    readonly parentFactId?: string;
    readonly chainSequence?: number;
  } = {},
): JsonValue {
  return {
    factId: resourceId("fact", sequence, namespace),
    factUuid: resourceId("fact-uuid", sequence, namespace),
    entityId: "entity:fixture",
    path: "/fixture",
    attribute: `value-${sequence}`,
    value: { type: "string", value: `fixture-${sequence}` },
    valueHash: digestJson(`fixture-${sequence}`),
    authority: "interactive",
    confidence: 1,
    assertedAt: NOW,
    provenance: {
      kind: "interactive",
      sourceId: "backup-namespace-fixture",
      observedAt: NOW,
      ...(options.parentFactId === undefined
        ? {}
        : { parentFactId: options.parentFactId }),
    },
    ...(options.replacesFactId === undefined
      ? {}
      : { replacesFactId: options.replacesFactId }),
    tombstone: false,
    chainSequence: options.chainSequence ?? sequence,
  };
}

function isJsonRecord(
  value: JsonValue,
): value is { readonly [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digestJson(value: JsonValue): string {
  return digestBytes(encode(canonicalJson(value)));
}

function digestBytes(bytes: Uint8Array): string {
  let hash = 2_166_136_261;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 16_777_619);
  }
  return hashLabel(hash);
}

function hashLabel(hash: number): string {
  const word = (hash >>> 0).toString(16).padStart(8, "0");
  return `sha256:${word.repeat(8)}`;
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
}

function concatenate(chunks: readonly Uint8Array[]): Uint8Array {
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function encode(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function decode(value: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(value);
}
