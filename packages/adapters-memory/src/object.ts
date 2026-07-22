import type {
  CommitMetadata,
  ObjectMetadata,
  ObjectReader,
  ObjectStore,
  ObjectWriter,
  SpaceContext,
  WriteOptions,
} from "@memory-cortex/contracts";

import { cloneBytes, iso, scopeKey } from "./shared.js";

interface StoredObject {
  readonly bytes: Uint8Array;
  readonly metadata: ObjectMetadata;
}

export interface InMemoryObjectStoreOptions {
  readonly now?: () => Date;
  readonly readChunkBytes?: number;
}

export class InMemoryObjectStore implements ObjectStore {
  readonly #spaces = new Map<string, Map<string, StoredObject>>();
  readonly #reservations = new Set<string>();
  readonly #now: () => Date;
  readonly #readChunkBytes: number;

  constructor(options: InMemoryObjectStoreOptions = {}) {
    this.#now = options.now ?? (() => new Date());
    this.#readChunkBytes = options.readChunkBytes ?? 64 * 1024;
    if (!Number.isInteger(this.#readChunkBytes) || this.#readChunkBytes <= 0) {
      throw new Error("readChunkBytes must be a positive integer");
    }
  }

  async createWriter(
    space: SpaceContext,
    key: string,
    options: WriteOptions,
  ): Promise<ObjectWriter> {
    const reservation = this.#reservation(space, key);
    if (this.#reservations.has(reservation)) {
      throw new Error(`An object writer is already active for ${key}`);
    }
    if (options.expectedAbsent && this.#objects(space).has(key)) {
      throw new Error(`Object ${key} already exists`);
    }
    this.#reservations.add(reservation);
    return new MemoryObjectWriter(
      key,
      options,
      (chunks, commit) => {
        if (options.expectedAbsent && this.#objects(space).has(key)) {
          throw new Error(`Object ${key} already exists`);
        }
        const size = chunks.reduce(
          (total, chunk) => total + chunk.byteLength,
          0,
        );
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const metadata: ObjectMetadata = {
          key,
          size,
          checksum: commit.checksum,
          contentType: options.contentType,
          ...(options.contentEncoding === undefined
            ? {}
            : { contentEncoding: options.contentEncoding }),
          createdAt: iso(this.#now()),
          metadata: { ...options.metadata, ...commit.metadata },
        };
        this.#objects(space).set(key, { bytes, metadata });
        return metadata;
      },
      () => this.#reservations.delete(reservation),
    );
  }

  async openReader(space: SpaceContext, key: string): Promise<ObjectReader> {
    const stored = this.#objects(space).get(key);
    if (stored === undefined) throw new Error(`Object ${key} was not found`);
    const bytes = cloneBytes(stored.bytes);
    const chunkBytes = this.#readChunkBytes;
    return {
      async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
          yield bytes.slice(
            offset,
            Math.min(offset + chunkBytes, bytes.byteLength),
          );
        }
      },
    };
  }

  async head(space: SpaceContext, key: string): Promise<ObjectMetadata | null> {
    const metadata = this.#objects(space).get(key)?.metadata;
    return metadata === undefined ? null : structuredClone(metadata);
  }

  async *list(
    space: SpaceContext,
    prefix: string,
  ): AsyncIterable<ObjectMetadata> {
    const rows = [...this.#objects(space).values()]
      .map((stored) => stored.metadata)
      .filter((metadata) => metadata.key.startsWith(prefix))
      .sort((left, right) => left.key.localeCompare(right.key));
    for (const row of rows) yield structuredClone(row);
  }

  #objects(space: SpaceContext): Map<string, StoredObject> {
    const key = scopeKey(space);
    const existing = this.#spaces.get(key);
    if (existing !== undefined) return existing;
    const created = new Map<string, StoredObject>();
    this.#spaces.set(key, created);
    return created;
  }

  #reservation(space: SpaceContext, key: string): string {
    return JSON.stringify([scopeKey(space), key]);
  }
}

class MemoryObjectWriter implements ObjectWriter {
  readonly #chunks: Uint8Array[] = [];
  #state: "open" | "committed" | "aborted" = "open";

  constructor(
    private readonly key: string,
    private readonly options: WriteOptions,
    private readonly persist: (
      chunks: readonly Uint8Array[],
      commit: CommitMetadata,
    ) => ObjectMetadata,
    private readonly release: () => void,
  ) {}

  async write(chunk: Uint8Array): Promise<void> {
    this.#assertOpen();
    this.#chunks.push(cloneBytes(chunk));
  }

  async commit(metadata: CommitMetadata): Promise<ObjectMetadata> {
    this.#assertOpen();
    try {
      const result = this.persist(this.#chunks, metadata);
      this.#state = "committed";
      return structuredClone(result);
    } catch (error) {
      this.#state = "aborted";
      throw error;
    } finally {
      this.release();
    }
  }

  async abort(): Promise<void> {
    if (this.#state !== "open") return;
    this.#state = "aborted";
    this.#chunks.length = 0;
    this.release();
  }

  #assertOpen(): void {
    if (this.#state !== "open") {
      throw new Error(`Object writer for ${this.key} is ${this.#state}`);
    }
    if (this.options.contentType.length === 0) {
      throw new Error("contentType is required");
    }
  }
}
