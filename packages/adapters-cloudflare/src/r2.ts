import {
  CommitMetadataSchema,
  ObjectMetadataSchema,
  WriteOptionsSchema,
  assertSpaceContext,
  type CommitMetadata,
  type ObjectMetadata,
  type ObjectReader,
  type ObjectStore,
  type ObjectWriter,
  type SpaceContext,
  type WriteOptions,
} from "@memory-cortex/contracts";
import type {
  R2BucketLike,
  R2MultipartUploadLike,
  R2ObjectLike,
  R2UploadedPartLike,
} from "./cloudflare-types.js";
import { sha256Hex } from "./util.js";

const MULTIPART_PART_BYTES = 5 * 1_024 * 1_024;
const MAX_MULTIPART_PARTS = 10_000;
const METADATA_SUFFIX = ".__mc_meta";
const RESERVATION_SUFFIX = ".__mc_reservation";
const EMPTY = new Uint8Array();

class ByteAccumulator {
  readonly #chunks: Uint8Array[] = [];
  #size = 0;

  get size(): number {
    return this.#size;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.#chunks.push(chunk.slice());
    this.#size += chunk.byteLength;
  }

  take(bytes: number): Uint8Array {
    if (bytes < 0 || bytes > this.#size)
      throw new RangeError("Accumulator underflow");
    const output = new Uint8Array(bytes);
    let offset = 0;
    while (offset < bytes) {
      const first = this.#chunks[0];
      if (!first)
        throw new RangeError("Accumulator chunk state is inconsistent");
      const remaining = bytes - offset;
      const take = Math.min(first.byteLength, remaining);
      output.set(first.subarray(0, take), offset);
      offset += take;
      if (take === first.byteLength) this.#chunks.shift();
      else this.#chunks[0] = first.subarray(take);
    }
    this.#size -= bytes;
    return output;
  }

  clear(): void {
    this.#chunks.length = 0;
    this.#size = 0;
  }
}

function assertLogicalKey(key: string, allowEmpty = false): void {
  if (
    (allowEmpty && key === "") ||
    (/^[A-Za-z0-9][A-Za-z0-9._/-]{0,511}$/.test(key) &&
      !key.includes("//") &&
      !key.split("/").some((part) => part === "." || part === "..") &&
      !key.endsWith(METADATA_SUFFIX) &&
      !key.endsWith(RESERVATION_SUFFIX))
  )
    return;
  throw new TypeError(
    "Object key must be a safe relative key without dot segments or reserved suffixes",
  );
}

function objectHttpMetadata(
  options: WriteOptions,
): Readonly<Record<string, string>> {
  return {
    contentType: options.contentType,
    ...(options.contentEncoding === undefined
      ? {}
      : { contentEncoding: options.contentEncoding }),
  };
}

class R2StreamingWriter implements ObjectWriter {
  readonly #bucket: R2BucketLike;
  readonly #logicalKey: string;
  readonly #physicalKey: string;
  readonly #reservationKey: string | null;
  readonly #options: WriteOptions;
  readonly #buffer = new ByteAccumulator();
  readonly #parts: R2UploadedPartLike[] = [];
  #multipart: R2MultipartUploadLike | null = null;
  #state: "open" | "committing" | "committed" | "aborted" = "open";
  #tail: Promise<void> = Promise.resolve();

  constructor(
    bucket: R2BucketLike,
    logicalKey: string,
    physicalKey: string,
    reservationKey: string | null,
    options: WriteOptions,
  ) {
    this.#bucket = bucket;
    this.#logicalKey = logicalKey;
    this.#physicalKey = physicalKey;
    this.#reservationKey = reservationKey;
    this.#options = options;
  }

  write(chunk: Uint8Array): Promise<void> {
    if (this.#state !== "open")
      return Promise.reject(new Error("Object writer is no longer open"));
    if (!(chunk instanceof Uint8Array))
      return Promise.reject(
        new TypeError("Object writer accepts Uint8Array chunks"),
      );
    this.#tail = this.#tail.then(async () => {
      this.#buffer.push(chunk);
      while (this.#buffer.size >= MULTIPART_PART_BYTES) {
        await this.#uploadPart(this.#buffer.take(MULTIPART_PART_BYTES));
      }
    });
    return this.#tail;
  }

  async commit(rawMetadata: CommitMetadata): Promise<ObjectMetadata> {
    if (this.#state !== "open")
      throw new Error("Object writer cannot be committed in its current state");
    this.#state = "committing";
    const metadata = CommitMetadataSchema.parse(rawMetadata);
    let object: R2ObjectLike | null = null;
    try {
      await this.#tail;
      if (this.#multipart) {
        if (this.#buffer.size > 0)
          await this.#uploadPart(this.#buffer.take(this.#buffer.size));
        object = await this.#multipart.complete(this.#parts);
      } else {
        object = await this.#bucket.put(
          this.#physicalKey,
          this.#buffer.take(this.#buffer.size),
          {
            httpMetadata: objectHttpMetadata(this.#options),
            customMetadata: this.#options.metadata,
          },
        );
        if (!object) throw new Error("R2 rejected the object write");
      }
      const result = ObjectMetadataSchema.parse({
        key: this.#logicalKey,
        size: object.size,
        checksum: metadata.checksum,
        contentType: this.#options.contentType,
        ...(this.#options.contentEncoding === undefined
          ? {}
          : { contentEncoding: this.#options.contentEncoding }),
        createdAt: object.uploaded.toISOString(),
        metadata: { ...this.#options.metadata, ...(metadata.metadata ?? {}) },
      });
      const sidecar = await this.#bucket.put(
        `${this.#physicalKey}${METADATA_SUFFIX}`,
        JSON.stringify(result),
        { httpMetadata: { contentType: "application/json" } },
      );
      if (!sidecar) throw new Error("R2 rejected the metadata sidecar write");
      if (this.#reservationKey) await this.#bucket.delete(this.#reservationKey);
      this.#buffer.clear();
      this.#state = "committed";
      return result;
    } catch (error) {
      if (this.#multipart && object === null)
        await this.#multipart.abort().catch(() => undefined);
      if (object !== null)
        await this.#bucket
          .delete([this.#physicalKey, `${this.#physicalKey}${METADATA_SUFFIX}`])
          .catch(() => undefined);
      if (this.#reservationKey)
        await this.#bucket.delete(this.#reservationKey).catch(() => undefined);
      this.#state = "aborted";
      throw error;
    }
  }

  async abort(): Promise<void> {
    if (this.#state === "committed" || this.#state === "aborted") return;
    this.#state = "aborted";
    await this.#tail.catch(() => undefined);
    this.#buffer.clear();
    if (this.#multipart) await this.#multipart.abort().catch(() => undefined);
    if (this.#reservationKey)
      await this.#bucket.delete(this.#reservationKey).catch(() => undefined);
  }

  async #uploadPart(bytes: Uint8Array): Promise<void> {
    if (!this.#multipart) {
      this.#multipart = await this.#bucket.createMultipartUpload(
        this.#physicalKey,
        {
          httpMetadata: objectHttpMetadata(this.#options),
          customMetadata: this.#options.metadata,
        },
      );
    }
    const partNumber = this.#parts.length + 1;
    if (partNumber > MAX_MULTIPART_PARTS)
      throw new RangeError(
        `R2 multipart uploads support at most ${MAX_MULTIPART_PARTS} parts`,
      );
    this.#parts.push(await this.#multipart.uploadPart(partNumber, bytes));
  }
}

export class R2ObjectStore implements ObjectStore {
  readonly #bucket: R2BucketLike;

  constructor(bucket: R2BucketLike) {
    this.#bucket = bucket;
  }

  async createWriter(
    space: SpaceContext,
    key: string,
    rawOptions: WriteOptions,
  ): Promise<ObjectWriter> {
    assertSpaceContext(space);
    assertLogicalKey(key);
    const options = WriteOptionsSchema.parse(rawOptions);
    const physicalKey = await this.#physicalKey(space.spaceId, key);
    let reservationKey: string | null = null;
    if (options.expectedAbsent) {
      const [object, metadata] = await Promise.all([
        this.#bucket.head(physicalKey),
        this.#bucket.head(`${physicalKey}${METADATA_SUFFIX}`),
      ]);
      if (object || metadata) throw new Error("Object already exists");
      reservationKey = `${physicalKey}${RESERVATION_SUFFIX}`;
      const reservation = await this.#bucket.put(reservationKey, EMPTY, {
        customMetadata: { createdAt: new Date().toISOString() },
        onlyIf: { etagDoesNotMatch: "*" },
      });
      if (!reservation)
        throw new Error("Object key is reserved by another writer");
    }
    return new R2StreamingWriter(
      this.#bucket,
      key,
      physicalKey,
      reservationKey,
      options,
    );
  }

  async openReader(space: SpaceContext, key: string): Promise<ObjectReader> {
    assertSpaceContext(space);
    assertLogicalKey(key);
    const object = await this.#bucket.get(
      await this.#physicalKey(space.spaceId, key),
    );
    if (!object) throw new Error("Object not found");
    return {
      async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        const reader = object.body.getReader();
        try {
          while (true) {
            const next = await reader.read();
            if (next.done) return;
            yield next.value;
          }
        } finally {
          reader.releaseLock();
        }
      },
    };
  }

  async head(space: SpaceContext, key: string): Promise<ObjectMetadata | null> {
    assertSpaceContext(space);
    assertLogicalKey(key);
    const sidecar = await this.#bucket.get(
      `${await this.#physicalKey(space.spaceId, key)}${METADATA_SUFFIX}`,
    );
    if (!sidecar) return null;
    const metadata = ObjectMetadataSchema.parse(
      JSON.parse(await sidecar.text()) as unknown,
    );
    if (metadata.key !== key)
      throw new Error("R2 metadata sidecar key mismatch");
    return metadata;
  }

  async *list(
    space: SpaceContext,
    prefix: string,
  ): AsyncIterable<ObjectMetadata> {
    assertSpaceContext(space);
    assertLogicalKey(prefix, true);
    const root = await this.#spaceRoot(space.spaceId);
    let cursor: string | undefined;
    do {
      const page = await this.#bucket.list({
        prefix: `${root}${prefix}`,
        ...(cursor === undefined ? {} : { cursor }),
        limit: 1_000,
      });
      for (const object of page.objects) {
        if (
          object.key.endsWith(METADATA_SUFFIX) ||
          object.key.endsWith(RESERVATION_SUFFIX)
        )
          continue;
        const logicalKey = object.key.slice(root.length);
        const metadata = await this.head(space, logicalKey);
        if (metadata) yield metadata;
      }
      cursor = page.truncated ? page.cursor : undefined;
      if (page.truncated && !cursor)
        throw new Error("R2 returned a truncated list without a cursor");
    } while (cursor !== undefined);
  }

  async #spaceRoot(spaceId: string): Promise<string> {
    return `spaces/${await sha256Hex(`space\0${spaceId}`)}/objects/`;
  }

  async #physicalKey(spaceId: string, logicalKey: string): Promise<string> {
    return `${await this.#spaceRoot(spaceId)}${logicalKey}`;
  }
}

export const R2_MULTIPART_PART_BYTES = MULTIPART_PART_BYTES;
