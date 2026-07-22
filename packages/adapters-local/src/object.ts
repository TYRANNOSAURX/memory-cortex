import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
} from "node:fs";
import { open, rename, unlink, type FileHandle } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import {
  assertSpaceContext,
  type CommitMetadata,
  type ObjectMetadata,
  type ObjectReader,
  type ObjectStore,
  type ObjectWriter,
  type SpaceContext,
  type WriteOptions,
} from "@memory-cortex/contracts";

import {
  LocalDatabase,
  asRecord,
  chmodPrivateFile,
  ensurePrivateChildDirectory,
  parseJson,
  preparePrivateDirectory,
  requiredNumber,
  requiredString,
  type LocalPersistenceOptions,
} from "./database.js";

const HASH_BUFFER_BYTES = 1024 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export interface LocalObjectStoreOptions extends LocalPersistenceOptions {
  readonly now?: () => Date;
}

export interface SupersededObjectCollectionOptions {
  /** Only immutable versions retired at or before this caller-owned cutoff. */
  readonly retiredBefore: Date;
  readonly limit?: number;
}

export interface SupersededObjectCollectionResult {
  readonly selected: number;
  readonly deleted: number;
}

interface StoredObjectRow {
  readonly path: string;
  readonly metadata: ObjectMetadata;
}

/** Streaming, versioned filesystem objects with SQLite metadata commits. */
export class LocalObjectStore implements ObjectStore {
  readonly #local: LocalDatabase;
  readonly #objectsRoot: string;
  readonly #temporaryRoot: string;
  readonly #reservations = new Set<string>();
  readonly #now: () => Date;

  constructor(options: LocalObjectStoreOptions) {
    this.#local = new LocalDatabase(options);
    this.#objectsRoot = ensurePrivateChildDirectory(
      this.#local.root,
      "objects",
    );
    this.#temporaryRoot = ensurePrivateChildDirectory(
      this.#local.root,
      "object-tmp",
    );
    this.#now = options.now ?? (() => new Date());
    this.#local.database.exec(`
      CREATE TABLE IF NOT EXISTS local_objects (
        space_key TEXT NOT NULL,
        object_key TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        size INTEGER NOT NULL CHECK (size >= 0),
        checksum TEXT NOT NULL,
        physical_sha256 TEXT NOT NULL CHECK (
          length(physical_sha256) = 64 AND
          physical_sha256 NOT GLOB '*[^0-9a-f]*'
        ),
        content_type TEXT NOT NULL,
        content_encoding TEXT,
        created_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        PRIMARY KEY (space_key, object_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS local_superseded_objects (
        relative_path TEXT PRIMARY KEY,
        space_key TEXT NOT NULL,
        object_key TEXT NOT NULL,
        retired_at INTEGER NOT NULL CHECK (retired_at >= 0)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS local_superseded_objects_retired_idx
        ON local_superseded_objects(retired_at, relative_path);
    `);
    this.#ensurePhysicalHashes();
  }

  async createWriter(
    space: SpaceContext,
    key: string,
    options: WriteOptions,
  ): Promise<ObjectWriter> {
    assertSpaceContext(space);
    assertObjectKey(key);
    const reservation = JSON.stringify([space.spaceId, key]);
    if (this.#reservations.has(reservation)) {
      throw new Error(`An object writer is already active for ${key}`);
    }
    if (options.expectedAbsent && this.#lookup(space.spaceId, key) !== null) {
      throw new Error(`Object ${key} already exists`);
    }
    this.#reservations.add(reservation);
    const temporaryPath = join(this.#temporaryRoot, `${randomUUID()}.partial`);
    try {
      const handle = await open(temporaryPath, "wx", 0o600);
      chmodPrivateFile(temporaryPath);
      return new LocalObjectWriter({
        handle,
        temporaryPath,
        commit: async (bytes, physicalSha256, commit) =>
          this.#commitObject(
            space,
            key,
            options,
            temporaryPath,
            bytes,
            physicalSha256,
            commit,
          ),
        release: () => this.#reservations.delete(reservation),
      });
    } catch (error) {
      this.#reservations.delete(reservation);
      throw error;
    }
  }

  async openReader(space: SpaceContext, key: string): Promise<ObjectReader> {
    assertSpaceContext(space);
    assertObjectKey(key);
    const stored = this.#lookup(space.spaceId, key);
    if (stored === null) throw new Error(`Object ${key} was not found`);
    const path = safeStoredPath(this.#objectsRoot, stored.path);
    return {
      async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        for await (const chunk of createReadStream(path)) {
          yield Uint8Array.from(chunk);
        }
      },
    };
  }

  async head(space: SpaceContext, key: string): Promise<ObjectMetadata | null> {
    assertSpaceContext(space);
    assertObjectKey(key);
    const stored = this.#lookup(space.spaceId, key);
    return stored === null ? null : structuredClone(stored.metadata);
  }

  async *list(
    space: SpaceContext,
    prefix: string,
  ): AsyncIterable<ObjectMetadata> {
    assertSpaceContext(space);
    const rows = this.#local.database
      .prepare(
        `SELECT object_key, size, checksum, content_type, content_encoding,
                created_at, metadata_json
         FROM local_objects
         WHERE space_key = ? AND substr(object_key, 1, ?) = ?
         ORDER BY object_key ASC`,
      )
      .all(space.spaceId, prefix.length, prefix);
    for (const raw of rows) yield metadataFromRow(asRecord(raw));
  }

  close(): void {
    if (this.#reservations.size > 0) {
      throw new Error("Cannot close local object store with active writers");
    }
    this.#local.close();
  }

  /**
   * Explicit grace-period GC seam. Replacements never unlink old immutable
   * bytes inline, so an online SQLite snapshot can finish copying the version
   * referenced by that snapshot before the caller advances this cutoff.
   */
  async collectSupersededObjects(
    options: SupersededObjectCollectionOptions,
  ): Promise<SupersededObjectCollectionResult> {
    const cutoff = options.retiredBefore.getTime();
    const limit = options.limit ?? 100;
    if (
      !Number.isSafeInteger(cutoff) ||
      cutoff < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 10_000
    ) {
      throw new TypeError("Superseded object collection bounds are invalid");
    }
    const rows = this.#local.database
      .prepare(
        `SELECT relative_path FROM local_superseded_objects
         WHERE retired_at <= ? ORDER BY retired_at ASC, relative_path ASC
         LIMIT ?`,
      )
      .all(cutoff, limit);
    let deleted = 0;
    for (const raw of rows) {
      const relativePath = requiredString(asRecord(raw), "relative_path");
      const path = safeStoredPath(this.#objectsRoot, relativePath);
      try {
        await unlink(path);
        deleted += 1;
      } catch (error) {
        if (!isMissingFile(error)) continue;
      }
      this.#local.transaction(() => {
        this.#local.database
          .prepare(
            "DELETE FROM local_superseded_objects WHERE relative_path = ? AND retired_at <= ?",
          )
          .run(relativePath, cutoff);
      });
    }
    return { selected: rows.length, deleted };
  }

  async #commitObject(
    space: SpaceContext,
    key: string,
    options: WriteOptions,
    temporaryPath: string,
    bytes: number,
    physicalSha256: string,
    commit: CommitMetadata,
  ): Promise<ObjectMetadata> {
    const spaceDirectoryName = digest(space.spaceId);
    const spaceDirectory = join(this.#objectsRoot, spaceDirectoryName);
    mkdirSync(spaceDirectory, { recursive: true, mode: 0o700 });
    preparePrivateDirectory(spaceDirectory);
    const fileName = `${digest(key)}-${randomUUID()}.object`;
    const finalPath = join(spaceDirectory, fileName);
    const relativePath = relative(this.#objectsRoot, finalPath);
    await rename(temporaryPath, finalPath);
    chmodPrivateFile(finalPath);
    await syncDirectory(spaceDirectory);

    const metadata: ObjectMetadata = {
      key,
      size: bytes,
      checksum: commit.checksum,
      contentType: options.contentType,
      ...(options.contentEncoding === undefined
        ? {}
        : { contentEncoding: options.contentEncoding }),
      createdAt: this.#now().toISOString(),
      metadata: { ...options.metadata, ...commit.metadata },
    };
    try {
      this.#local.transaction(() => {
        // Resolve the replaced version while holding SQLite's write lock. A
        // second process may have committed after this writer was created;
        // that version must also enter the superseded set, never become an
        // untracked immutable orphan.
        const old = this.#lookup(space.spaceId, key);
        if (options.expectedAbsent && old !== null) {
          throw new Error(`Object ${key} already exists`);
        }
        if (old !== null && old.path !== relativePath) {
          this.#local.database
            .prepare(
              `INSERT OR IGNORE INTO local_superseded_objects(
                 relative_path, space_key, object_key, retired_at
               ) VALUES (?, ?, ?, ?)`,
            )
            .run(old.path, space.spaceId, key, this.#now().getTime());
        }
        this.#local.database
          .prepare(
            `INSERT INTO local_objects(
               space_key, object_key, relative_path, size, checksum, physical_sha256,
               content_type, content_encoding, created_at, metadata_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(space_key, object_key) DO UPDATE SET
               relative_path = excluded.relative_path,
               size = excluded.size,
               checksum = excluded.checksum,
               physical_sha256 = excluded.physical_sha256,
               content_type = excluded.content_type,
               content_encoding = excluded.content_encoding,
               created_at = excluded.created_at,
               metadata_json = excluded.metadata_json`,
          )
          .run(
            space.spaceId,
            key,
            relativePath,
            bytes,
            commit.checksum,
            physicalSha256,
            options.contentType,
            options.contentEncoding ?? null,
            metadata.createdAt,
            JSON.stringify(metadata.metadata),
          );
      });
    } catch (error) {
      await unlink(finalPath).catch(() => undefined);
      throw error;
    }
    return structuredClone(metadata);
  }

  /** Backfill the development-era schema without changing public checksums. */
  #ensurePhysicalHashes(): void {
    const columns = this.#local.database
      .prepare("PRAGMA table_info(local_objects)")
      .all()
      .map((raw) => requiredString(asRecord(raw), "name"));
    if (!columns.includes("physical_sha256")) {
      this.#local.transaction(() => {
        this.#local.database.exec(
          "ALTER TABLE local_objects ADD COLUMN physical_sha256 TEXT",
        );
      });
    }

    const rows = this.#local.database
      .prepare(
        `SELECT space_key, object_key, relative_path, size
         FROM local_objects
         WHERE physical_sha256 IS NULL
         ORDER BY space_key ASC, object_key ASC`,
      )
      .all();
    for (const raw of rows) {
      const row = asRecord(raw);
      const spaceKey = requiredString(row, "space_key");
      const objectKey = requiredString(row, "object_key");
      const relativePath = requiredString(row, "relative_path");
      const size = requiredNumber(row, "size");
      const physicalSha256 = hashImmutableObject(
        safeStoredPath(this.#objectsRoot, relativePath),
        size,
      );
      this.#local.transaction(() => {
        this.#local.database
          .prepare(
            `UPDATE local_objects
             SET physical_sha256 = ?
             WHERE space_key = ? AND object_key = ? AND relative_path = ?
               AND size = ? AND physical_sha256 IS NULL`,
          )
          .run(physicalSha256, spaceKey, objectKey, relativePath, size);
      });
    }

    const incomplete = asRecord(
      this.#local.database
        .prepare(
          `SELECT COUNT(*) AS count FROM local_objects
           WHERE physical_sha256 IS NULL
              OR length(physical_sha256) != 64
              OR physical_sha256 GLOB '*[^0-9a-f]*'`,
        )
        .get(),
    );
    if (requiredNumber(incomplete, "count") !== 0) {
      throw new Error("Local object physical hash migration is incomplete");
    }
    this.#local.database.exec(`
      CREATE TRIGGER IF NOT EXISTS local_objects_physical_sha256_insert
      BEFORE INSERT ON local_objects
      WHEN NEW.physical_sha256 IS NULL
        OR length(NEW.physical_sha256) != 64
        OR NEW.physical_sha256 GLOB '*[^0-9a-f]*'
      BEGIN
        SELECT RAISE(ABORT, 'local object physical SHA-256 is invalid');
      END;
      CREATE TRIGGER IF NOT EXISTS local_objects_physical_sha256_update
      BEFORE UPDATE OF physical_sha256 ON local_objects
      WHEN NEW.physical_sha256 IS NULL
        OR length(NEW.physical_sha256) != 64
        OR NEW.physical_sha256 GLOB '*[^0-9a-f]*'
      BEGIN
        SELECT RAISE(ABORT, 'local object physical SHA-256 is invalid');
      END;
    `);
  }

  #lookup(spaceId: string, key: string): StoredObjectRow | null {
    const raw = this.#local.database
      .prepare(
        `SELECT object_key, relative_path, size, checksum, content_type,
                content_encoding, created_at, metadata_json
         FROM local_objects WHERE space_key = ? AND object_key = ?`,
      )
      .get(spaceId, key);
    if (raw === undefined) return null;
    const row = asRecord(raw);
    return {
      path: requiredString(row, "relative_path"),
      metadata: metadataFromRow(row),
    };
  }
}

interface LocalObjectWriterInput {
  readonly handle: FileHandle;
  readonly temporaryPath: string;
  readonly commit: (
    bytes: number,
    physicalSha256: string,
    metadata: CommitMetadata,
  ) => Promise<ObjectMetadata>;
  readonly release: () => void;
}

class LocalObjectWriter implements ObjectWriter {
  #state: "open" | "committed" | "aborted" = "open";
  #bytes = 0;
  readonly #physicalHash = createHash("sha256");

  constructor(private readonly input: LocalObjectWriterInput) {}

  async write(chunk: Uint8Array): Promise<void> {
    this.#assertOpen();
    const copy = Uint8Array.from(chunk);
    let offset = 0;
    while (offset < copy.byteLength) {
      const { bytesWritten } = await this.input.handle.write(
        copy,
        offset,
        copy.byteLength - offset,
      );
      if (bytesWritten <= 0)
        throw new Error("Local object write made no progress");
      this.#physicalHash.update(copy.subarray(offset, offset + bytesWritten));
      this.#bytes += bytesWritten;
      offset += bytesWritten;
    }
  }

  async commit(metadata: CommitMetadata): Promise<ObjectMetadata> {
    this.#assertOpen();
    try {
      await this.input.handle.sync();
      await this.input.handle.close();
      const result = await this.input.commit(
        this.#bytes,
        this.#physicalHash.digest("hex"),
        metadata,
      );
      this.#state = "committed";
      return result;
    } catch (error) {
      this.#state = "aborted";
      await this.input.handle.close().catch(() => undefined);
      await unlink(this.input.temporaryPath).catch(() => undefined);
      throw error;
    } finally {
      this.input.release();
    }
  }

  async abort(): Promise<void> {
    if (this.#state !== "open") return;
    this.#state = "aborted";
    try {
      await this.input.handle.close();
      await unlink(this.input.temporaryPath).catch(() => undefined);
    } finally {
      this.input.release();
    }
  }

  #assertOpen(): void {
    if (this.#state !== "open") {
      throw new Error(`Object writer is ${this.#state}`);
    }
  }
}

function metadataFromRow(row: Record<string, unknown>): ObjectMetadata {
  const encoding = row["content_encoding"];
  if (encoding !== null && typeof encoding !== "string") {
    throw new Error("SQLite content_encoding is invalid");
  }
  return {
    key: requiredString(row, "object_key"),
    size: requiredNumber(row, "size"),
    checksum: requiredString(row, "checksum"),
    contentType: requiredString(row, "content_type"),
    ...(encoding === null ? {} : { contentEncoding: encoding }),
    createdAt: requiredString(row, "created_at"),
    metadata: parseJson<Record<string, string>>(
      requiredString(row, "metadata_json"),
    ),
  };
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertObjectKey(key: string): void {
  if (key.length === 0 || key.includes("\0")) {
    throw new TypeError(
      "Object key must be non-empty and contain no NUL bytes",
    );
  }
}

function safeStoredPath(root: string, stored: string): string {
  const absolute = resolve(root, stored);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!absolute.startsWith(prefix)) {
    throw new Error("Stored object path escaped the local object root");
  }
  return absolute;
}

function hashImmutableObject(path: string, expectedSize: number): string {
  const beforePath = lstatSync(path);
  if (!beforePath.isFile() || beforePath.isSymbolicLink()) {
    throw new Error("Stored object must be an immutable regular file");
  }
  const descriptor = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const before = fstatSync(descriptor);
    if (
      !before.isFile() ||
      before.dev !== beforePath.dev ||
      before.ino !== beforePath.ino ||
      before.size !== expectedSize
    ) {
      throw new Error("Stored object identity or size is invalid");
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES);
    let bytes = 0;
    for (;;) {
      const read = readSync(descriptor, buffer, 0, buffer.byteLength, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
      bytes += read;
    }
    const after = fstatSync(descriptor);
    const afterPath = lstatSync(path);
    if (
      bytes !== expectedSize ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      after.dev !== afterPath.dev ||
      after.ino !== afterPath.ino
    ) {
      throw new Error("Stored object changed while it was being hashed");
    }
    const digest = hash.digest("hex");
    if (!SHA256_PATTERN.test(digest)) {
      throw new Error("Stored object physical SHA-256 is invalid");
    }
    return digest;
  } finally {
    closeSync(descriptor);
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function isMissingFile(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & { readonly code?: unknown }).code === "ENOENT"
  );
}
