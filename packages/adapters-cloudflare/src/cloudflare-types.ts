/**
 * Minimal structural types for Worker bindings. Cloudflare runtime types stay
 * inside this package; composition roots may pass generated Wrangler bindings.
 */

export type D1Value = ArrayBuffer | boolean | number | string | null;

export interface D1ResultLike<T = Record<string, unknown>> {
  readonly success: boolean;
  readonly results?: readonly T[];
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface D1PreparedStatementLike {
  bind(...values: readonly D1Value[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  raw<T = unknown[]>(options?: {
    readonly columnNames?: boolean;
  }): Promise<T[]>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatementLike[],
  ): Promise<readonly D1ResultLike<T>[]>;
  exec(
    query: string,
  ): Promise<{ readonly count: number; readonly duration: number }>;
}

export interface VectorizeVectorLike {
  readonly id: string;
  readonly namespace?: string;
  readonly values: readonly number[] | Float32Array | Float64Array;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface VectorizeMutationLike {
  readonly count?: number;
  readonly mutationId?: string;
}

export interface VectorizeMatchLike {
  readonly id: string;
  readonly score: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface VectorizeMatchesLike {
  readonly count: number;
  readonly matches: readonly VectorizeMatchLike[];
}

export interface VectorizeIndexLike {
  upsert(
    vectors: readonly VectorizeVectorLike[],
  ): Promise<VectorizeMutationLike>;
  deleteByIds(ids: readonly string[]): Promise<VectorizeMutationLike>;
  query(
    vector: readonly number[] | Float32Array | Float64Array,
    options: {
      readonly topK: number;
      readonly namespace: string;
      readonly returnValues: false;
      readonly returnMetadata: "all";
      readonly filter?: unknown;
    },
  ): Promise<VectorizeMatchesLike>;
  /**
   * Cloudflare has shipped three compatible describe shapes: the legacy
   * top-level metric shape, the beta `config` shape, and the current async
   * binding shape which omits metric because it was fixed at provisioning.
   */
  describe(): Promise<{
    readonly dimensions?: number;
    readonly metric?: "cosine" | "euclidean" | "dot-product";
    readonly config?: {
      readonly dimensions?: number;
      readonly metric?: "cosine" | "euclidean" | "dot-product";
    };
    readonly vectorCount?: number;
    readonly vectorsCount?: number;
    readonly processedUpToDatetime?: number | string;
    readonly processedUpToMutation?: number | string;
  }>;
}

export interface WorkersAiLike {
  run(
    model: string,
    input: Readonly<Record<string, unknown>>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface R2ObjectLike {
  readonly key: string;
  readonly size: number;
  readonly uploaded: Date;
  readonly httpEtag?: string;
  readonly customMetadata?: Readonly<Record<string, string>>;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  readonly body: ReadableStream<Uint8Array>;
  text(): Promise<string>;
}

export interface R2UploadedPartLike {
  readonly partNumber: number;
  readonly etag: string;
}

export interface R2MultipartUploadLike {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(
    partNumber: number,
    value: ArrayBuffer | ArrayBufferView | Blob | ReadableStream | string,
  ): Promise<R2UploadedPartLike>;
  complete(parts: readonly R2UploadedPartLike[]): Promise<R2ObjectLike>;
  abort(): Promise<void>;
}

export interface R2ListResultLike {
  readonly objects: readonly R2ObjectLike[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | Blob | ReadableStream | string,
    options?: {
      readonly httpMetadata?: Readonly<Record<string, string>>;
      readonly customMetadata?: Readonly<Record<string, string>>;
      readonly onlyIf?: { readonly etagDoesNotMatch: string };
    },
  ): Promise<R2ObjectLike | null>;
  delete(keys: string | readonly string[]): Promise<void>;
  list(options?: {
    readonly prefix?: string;
    readonly cursor?: string;
    readonly limit?: number;
    readonly include?: readonly ("httpMetadata" | "customMetadata")[];
  }): Promise<R2ListResultLike>;
  createMultipartUpload(
    key: string,
    options?: {
      readonly httpMetadata?: Readonly<Record<string, string>>;
      readonly customMetadata?: Readonly<Record<string, string>>;
    },
  ): Promise<R2MultipartUploadLike>;
}
