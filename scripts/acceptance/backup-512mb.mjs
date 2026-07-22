#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";

import {
  createSpaceContext,
  ledgerChainHashMaterial,
  ledgerPayloadHashMaterial,
} from "../../packages/contracts/dist/index.js";
import { StreamingBackupService } from "../../packages/core/dist/index.js";

const MIB = 1_024 * 1_024;
const TARGET_UNCOMPRESSED_BYTES = 512 * MIB;
const MAX_RSS_GROWTH_BYTES = 64 * MIB;
const ROW_TEXT_BYTES = 64 * 1_024;
const ROWS = 8_192;

class MemoryTracker {
  baseline = 0;
  peak = 0;

  start() {
    globalThis.gc?.();
    this.baseline = process.memoryUsage().rss;
    this.peak = this.baseline;
  }

  observe() {
    this.peak = Math.max(this.peak, process.memoryUsage().rss);
  }

  get growth() {
    return this.peak - this.baseline;
  }
}

class Sha256Hasher {
  create() {
    const digest = createHash("sha256");
    let settled = false;
    return {
      update(chunk) {
        if (settled) throw new Error("incremental hasher is settled");
        digest.update(chunk);
      },
      async digest() {
        if (settled) throw new Error("incremental hasher is settled");
        settled = true;
        return `sha256:${digest.digest("hex")}`;
      },
    };
  }

  async digestJson(value) {
    return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
  }
}

class NodeGzipCompressor {
  compress(source) {
    return transform(source, createGzip({ level: 6 }));
  }

  decompress(source) {
    return transform(source, createGunzip());
  }
}

async function* transform(source, stream) {
  Readable.from(source).pipe(stream);
  for await (const chunk of stream) {
    yield new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
}

class GeneratedLedger {
  constructor(count, text, hasher, tracker) {
    this.count = count;
    this.text = text;
    this.hasher = hasher;
    this.tracker = tracker;
    this.hashes = [];
    this.head = null;
  }

  async initialize() {
    let previous = null;
    for (let sequence = 1; sequence <= this.count; sequence += 1) {
      previous = (await this.row(sequence, previous)).chainHash;
      this.hashes.push(previous);
      this.tracker.observe();
    }
    this.head = previous;
  }

  async read(_space, operation) {
    if (operation.type === "get-chain-head") {
      return {
        type: "chain-head",
        revision: `revision:${this.count}`,
        sequence: this.count,
        hash: this.head,
      };
    }
    if (operation.type === "get-command-result") {
      return { type: "command-result", result: null };
    }
    return { type: "fact", fact: null };
  }

  async transact() {
    throw new Error("acceptance ledger is read-only");
  }

  async *scan(_space, request) {
    const previousSequence = request.afterSequence ?? 0;
    let previous =
      previousSequence === 0 ? null : this.hashes[previousSequence - 1];
    const first = (request.afterSequence ?? 0) + 1;
    const last = Math.min(this.count, first + request.limit - 1);
    for (let sequence = first; sequence <= last; sequence += 1) {
      const row = await this.row(sequence, previous);
      previous = row.chainHash;
      this.tracker.observe();
      yield row;
    }
  }

  async migrate(plan) {
    return {
      fromVersion: plan.fromVersion,
      toVersion: plan.toVersion,
      appliedStepIds: plan.steps.map((step) => step.id),
    };
  }

  async row(sequence, previousChainHash) {
    const payload = { entry: sequence, text: this.text };
    const payloadHash = await this.hasher.digestJson(
      ledgerPayloadHashMaterial("audit", payload),
      "sha-256",
    );
    const chainHash = await this.hasher.digestJson(
      ledgerChainHashMaterial({
        previousChainHash,
        sequence,
        kind: "audit",
        payloadHash,
      }),
      "sha-256",
    );
    return {
      sequence,
      kind: "audit",
      payload,
      previousChainHash,
      payloadHash,
      chainHash,
    };
  }
}

class FileObjectStore {
  constructor(directory, tracker) {
    this.directory = directory;
    this.tracker = tracker;
    this.metadata = new Map();
  }

  path(key) {
    return join(this.directory, createHash("sha256").update(key).digest("hex"));
  }

  async createWriter(_space, key, options) {
    const destination = this.path(key);
    if (
      options.expectedAbsent &&
      (this.metadata.has(key) || existsSync(destination))
    ) {
      throw new Error("acceptance object already exists");
    }
    const temporary = `${destination}.${randomUUID()}.partial`;
    const stream = createWriteStream(temporary, { flags: "wx", mode: 0o600 });
    let settled = false;
    const waitDrain = () =>
      new Promise((resolve, reject) => {
        stream.once("drain", resolve);
        stream.once("error", reject);
      });
    return {
      write: async (chunk) => {
        if (settled) throw new Error("acceptance writer is settled");
        this.tracker.observe();
        if (!stream.write(chunk)) await waitDrain();
      },
      commit: async (commit) => {
        if (settled) throw new Error("acceptance writer is settled");
        settled = true;
        await new Promise((resolve, reject) => {
          stream.once("error", reject);
          stream.end(resolve);
        });
        await rename(temporary, destination);
        const actual = await stat(destination);
        const value = Object.freeze({
          key,
          size: actual.size,
          checksum: commit.checksum,
          contentType: options.contentType,
          ...(options.contentEncoding === undefined
            ? {}
            : { contentEncoding: options.contentEncoding }),
          createdAt: "2032-03-04T05:06:07.000Z",
          metadata: Object.freeze({
            ...options.metadata,
            ...(commit.metadata ?? {}),
          }),
        });
        this.metadata.set(key, value);
        return value;
      },
      abort: async () => {
        if (settled) return;
        settled = true;
        stream.destroy();
        await unlink(temporary).catch(() => undefined);
      },
    };
  }

  async openReader(_space, key) {
    if (!this.metadata.has(key)) throw new Error("acceptance object missing");
    const path = this.path(key);
    const tracker = this.tracker;
    return {
      async *[Symbol.asyncIterator]() {
        for await (const chunk of createReadStream(path, {
          highWaterMark: 64 * 1_024,
        })) {
          tracker.observe();
          yield new Uint8Array(
            chunk.buffer,
            chunk.byteOffset,
            chunk.byteLength,
          );
        }
      },
    };
  }

  async head(_space, key) {
    return this.metadata.get(key) ?? null;
  }

  async *list(_space, prefix) {
    for (const [key, value] of this.metadata) {
      if (key.startsWith(prefix)) yield value;
    }
  }
}

class CountingRestoreSink {
  constructor(tracker) {
    this.tracker = tracker;
    this.records = 0;
    this.committed = false;
  }

  async begin() {
    let staged = 0;
    return {
      isEmpty: async () => true,
      write: async () => {
        staged += 1;
        this.tracker.observe();
      },
      commit: async (result) => {
        if (result.records !== staged)
          throw new Error("restore count mismatch");
        this.records = staged;
        this.committed = true;
      },
      abort: async () => {
        staged = 0;
      },
    };
  }
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
    .join(",")}}`;
}

function mib(bytes) {
  return Math.round((bytes / MIB) * 100) / 100;
}

const tracker = new MemoryTracker();
const directory = await mkdtemp(join(tmpdir(), "memory-cortex-backup-"));
try {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const hasher = new Sha256Hasher();
  const ledger = new GeneratedLedger(
    ROWS,
    "x".repeat(ROW_TEXT_BYTES),
    hasher,
    tracker,
  );
  await ledger.initialize();
  tracker.start();

  const space = createSpaceContext({
    spaceId: "acceptance-space",
    principalId: "acceptance-principal",
    authority: "admin",
    capabilities: ["backup:read", "backup:write"],
  });
  const objects = new FileObjectStore(directory, tracker);
  const service = new StreamingBackupService({
    space,
    ledger,
    objects,
    compressor: new NodeGzipCompressor(),
    hasher,
    clock: {
      now: () => new Date("2032-03-04T05:06:07.000Z"),
      sleep: async () => undefined,
    },
    ids: { generate: () => "acceptance-backup" },
    maxLineBytes: 2 * MIB,
  });

  const backup = await service.createBackup({ pageSize: 1_000 });
  const sink = new CountingRestoreSink(tracker);
  const restore = await service.restoreLatest(sink);
  tracker.observe();

  if (backup.metrics.uncompressedBytes < TARGET_UNCOMPRESSED_BYTES) {
    throw new Error("backup corpus did not reach 512 MiB");
  }
  if (
    backup.metrics.ledgerRecords !== ROWS ||
    restore.metrics.ledgerRecords !== ROWS ||
    sink.records !== ROWS ||
    !sink.committed
  ) {
    throw new Error("backup round-trip did not preserve every row");
  }
  if (
    backup.metrics.maxPendingWrites !== 1 ||
    restore.metrics.maxPendingWrites !== 1
  ) {
    throw new Error("backup or restore accumulated pending writes");
  }
  if (tracker.growth >= MAX_RSS_GROWTH_BYTES) {
    throw new Error(
      `RSS grew ${mib(tracker.growth)} MiB; limit is below ${mib(MAX_RSS_GROWTH_BYTES)} MiB`,
    );
  }

  process.stdout.write(
    `${JSON.stringify({
      status: "passed",
      ledgerRecords: ROWS,
      uncompressedMiB: mib(backup.metrics.uncompressedBytes),
      storedMiB: mib(backup.metrics.storedBytes),
      peakRssGrowthMiB: mib(tracker.growth),
      maxLogicalChunkMiB: mib(backup.metrics.maxLogicalChunkBytes),
      maxStoredChunkMiB: mib(backup.metrics.maxStoredChunkBytes),
      maxPendingWrites: backup.metrics.maxPendingWrites,
      restoreRecords: restore.metrics.ledgerRecords,
    })}\n`,
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
