import { describe, expect, it } from "vitest";
import {
  CloudflareAccessAuthProvider,
  CloudflareAccessJwtVerifier,
  RemoteCloudflareAccessJwks,
  CloudflareVectorStore,
  CLOUDFLARE_BASE_SCHEMA_SQL,
  D1LedgerStore,
  D1LexicalStore,
  R2ObjectStore,
  R2_MULTIPART_PART_BYTES,
  WorkersAiEmbedder,
  createCloudflarePrerequisiteReport,
  probeBoundCloudflareRuntime,
  verifiedAccessCredential,
  type AccessJwkProvider,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1ResultLike,
  type D1Value,
  type R2BucketLike,
  type R2ListResultLike,
  type R2MultipartUploadLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
  type R2UploadedPartLike,
  type VectorizeIndexLike,
  type VectorizeMatchLike,
  type VectorizeVectorLike,
  type WorkersAiLike,
} from "../src/index.js";
import {
  createSpaceContext,
  type LedgerCommandResult,
  type LedgerTransaction,
  type SpaceContext,
} from "@memory-cortex/contracts";

function space(spaceId: string): SpaceContext {
  return createSpaceContext({
    spaceId,
    principalId: `principal-${spaceId}`,
    authority: "interactive",
    capabilities: ["memory:read", "memory:write"],
  });
}

class MockVectorize implements VectorizeIndexLike {
  readonly upserts: VectorizeVectorLike[][] = [];
  readonly deletes: string[][] = [];
  readonly queries: unknown[] = [];
  matches: readonly VectorizeMatchLike[] = [];

  async upsert(vectors: readonly VectorizeVectorLike[]) {
    this.upserts.push([...vectors]);
    return { count: vectors.length, mutationId: "synthetic-mutation" };
  }

  async deleteByIds(ids: readonly string[]) {
    this.deletes.push([...ids]);
    return { count: ids.length };
  }

  async query(
    vector: readonly number[] | Float32Array | Float64Array,
    options: unknown,
  ) {
    this.queries.push({ vector, options });
    return { count: this.matches.length, matches: this.matches };
  }

  async describe() {
    return { dimensions: 3, metric: "cosine" as const };
  }
}

describe("CloudflareVectorStore", () => {
  it("hashes physical IDs, namespaces spaces, and restores provider-neutral hits", async () => {
    const binding = new MockVectorize();
    const store = new CloudflareVectorStore(binding, {
      model: "synthetic-embedding-model",
      dimensions: 3,
      generation: 4,
      metadataFilterMap: { category: "category" },
    });
    await store.upsert(space("space-a"), [
      {
        id: "document-1",
        values: [0.1, 0.2, 0.3],
        model: "synthetic-embedding-model",
        generation: 4,
        metadata: { category: "notes" },
      },
    ]);
    await store.upsert(space("space-b"), [
      {
        id: "document-1",
        values: [0.1, 0.2, 0.3],
        model: "synthetic-embedding-model",
        generation: 4,
        metadata: { category: "notes" },
      },
    ]);
    expect(binding.upserts[0]?.[0]?.id).toMatch(/^[a-f0-9]{64}$/);
    expect(binding.upserts[0]?.[0]?.id).not.toBe(binding.upserts[1]?.[0]?.id);
    expect(binding.upserts[0]?.[0]?.namespace).not.toBe(
      binding.upserts[1]?.[0]?.namespace,
    );
    await store.deleteExact(space("space-a"), ["document-1"]);
    expect(binding.deletes[0]).toEqual([binding.upserts[0]![0]!.id]);

    binding.matches = [
      {
        id: binding.upserts[0]![0]!.id,
        score: 0.75,
        metadata: {
          mc_id: "document-1",
          mc_model: "synthetic-embedding-model",
          mc_generation: 4,
          mc_user: { category: "notes" },
        },
      },
    ];
    const hits = await store.query(space("space-a"), {
      values: [0.1, 0.2, 0.3],
      model: "synthetic-embedding-model",
      generation: 4,
      limit: 5,
      metadata: { category: "notes" },
    });
    const queryCall = binding.queries[0] as {
      readonly options: { readonly filter: Readonly<Record<string, unknown>> };
    };
    expect(queryCall.options.filter).toEqual({
      mc_model: { $eq: "synthetic-embedding-model" },
      mc_generation: { $eq: 4 },
      category: { $eq: "notes" },
    });
    expect(hits).toEqual([
      expect.objectContaining({
        id: "document-1",
        similarity: 0.75,
        distance: 0.25,
        metadata: { category: "notes" },
      }),
    ]);
  });

  it("enforces current Worker API limits rather than silently truncating", async () => {
    const store = new CloudflareVectorStore(new MockVectorize(), {
      model: "synthetic-embedding-model",
      dimensions: 3,
      generation: 1,
    });
    await expect(
      store.query(space("space-a"), {
        values: [1, 2, 3],
        model: "synthetic-embedding-model",
        generation: 1,
        limit: 51,
      }),
    ).rejects.toThrow("limited to 50");
  });

  it("accepts the current async describe shape after provisioning pinned cosine", async () => {
    const binding: VectorizeIndexLike = {
      upsert: async () => ({ mutationId: "mutation-upsert" }),
      deleteByIds: async () => ({ mutationId: "mutation-delete" }),
      query: async () => ({ count: 0, matches: [] }),
      describe: async () => ({
        dimensions: 3,
        vectorCount: 0,
        processedUpToDatetime: "2032-03-04T05:06:07.000Z",
        processedUpToMutation: "mutation-current",
      }),
    };
    const store = new CloudflareVectorStore(binding, {
      model: "synthetic-embedding-model",
      dimensions: 3,
      generation: 1,
    });

    await expect(store.describe(space("space-a"))).resolves.toEqual({
      model: "synthetic-embedding-model",
      dimensions: 3,
      metric: "cosine",
      generation: 1,
      visibility: "eventual",
    });
  });

  it("still rejects an observable non-cosine or dimension mismatch", async () => {
    const binding: VectorizeIndexLike = {
      upsert: async () => ({}),
      deleteByIds: async () => ({}),
      query: async () => ({ count: 0, matches: [] }),
      describe: async () => ({
        config: { dimensions: 4, metric: "euclidean" },
      }),
    };
    const store = new CloudflareVectorStore(binding, {
      model: "synthetic-embedding-model",
      dimensions: 3,
      generation: 1,
    });

    await expect(store.describe(space("space-a"))).rejects.toThrow(
      "configuration mismatch",
    );
  });
});

describe("WorkersAiEmbedder", () => {
  it("dimension-probes and rejects drift", async () => {
    let dimensions = 3;
    const binding = {
      async run(_model: string, input: Readonly<Record<string, unknown>>) {
        const text = input["text"] as readonly string[];
        return {
          shape: [text.length, dimensions],
          data: text.map(() => Array(dimensions).fill(0.25)),
        };
      },
    };
    const embedder = new WorkersAiEmbedder(binding, {
      model: "synthetic-embedding-model",
      expectedDimensions: 3,
    });
    await expect(embedder.identity()).resolves.toEqual({
      model: "synthetic-embedding-model",
      dimensions: 3,
      metric: "cosine",
    });
    const vectors = await embedder.embed(["alpha", "beta"]);
    expect(vectors).toHaveLength(2);
    dimensions = 2;
    await expect(embedder.embed(["gamma"])).rejects.toThrow("dimension drift");
  });
});

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function encodedJson(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

describe("Cloudflare Access verification", () => {
  it("coalesces concurrent JWKS refreshes for one signing key", async () => {
    let fetches = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const keys = new RemoteCloudflareAccessJwks(
      "https://synthetic-team.cloudflareaccess.com",
      {
        fetch: async function (this: unknown, _input, init) {
          expect(this).toBeUndefined();
          expect(init?.redirect).toBe("manual");
          fetches += 1;
          await gate;
          return Response.json({
            keys: [{ kid: "synthetic-key", kty: "RSA", alg: "RS256" }],
          });
        },
      },
    );

    const first = keys.get("synthetic-key");
    const second = keys.get("synthetic-key");
    await Promise.resolve();
    expect(fetches).toBe(1);
    release?.();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { kid: "synthetic-key", kty: "RSA", alg: "RS256" },
      { kid: "synthetic-key", kty: "RSA", alg: "RS256" },
    ]);
  });

  it("verifies RS256, issuer, audience and time before resolving one space", async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const keys: AccessJwkProvider = {
      async get(kid) {
        return kid === "synthetic-key" ? publicJwk : null;
      },
    };
    const now = 2_000_000_000;
    const verifier = new CloudflareAccessJwtVerifier(keys, {
      issuer: "https://synthetic-team.cloudflareaccess.com",
      audience: "synthetic-audience",
      clockSkewSeconds: 0,
      now: () => now,
    });
    const header = encodedJson({
      alg: "RS256",
      kid: "synthetic-key",
      typ: "JWT",
    });
    const signPayload = async (value: unknown): Promise<string> => {
      const encoded = encodedJson(value);
      const input = `${header}.${encoded}`;
      const signed = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        keyPair.privateKey,
        new TextEncoder().encode(input),
      );
      return `${input}.${base64Url(new Uint8Array(signed))}`;
    };
    const payload = encodedJson({
      iss: "https://synthetic-team.cloudflareaccess.com",
      aud: ["synthetic-audience"],
      sub: "synthetic-subject",
      type: "app",
      exp: now + 60,
      iat: now - 1,
    });
    const signingInput = `${header}.${payload}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keyPair.privateKey,
      new TextEncoder().encode(signingInput),
    );
    const token = `${signingInput}.${base64Url(new Uint8Array(signature))}`;
    const provider = new CloudflareAccessAuthProvider(verifier, (claims) => ({
      principalId: "principal-1",
      subject: claims.sub,
      authority: "interactive",
      capabilities: ["memory:read"],
      spaceId: "space-a",
    }));
    const principal = await provider.authenticate({
      kind: "bearer",
      credential: token,
    });
    await expect(provider.resolveSpace(principal)).resolves.toMatchObject({
      spaceId: "space-a",
    });

    const clientId = "service-client-id.access";
    const serviceClaims = await verifier.verify(
      await signPayload({
        iss: "https://synthetic-team.cloudflareaccess.com",
        aud: ["synthetic-audience"],
        sub: "",
        common_name: clientId,
        type: "app",
        exp: now + 60,
        iat: now - 1,
      }),
    );
    expect(verifiedAccessCredential(serviceClaims)).toEqual({
      kind: "service-token",
      id: clientId,
    });
    await expect(
      verifier.verify(
        await signPayload({
          iss: "https://synthetic-team.cloudflareaccess.com",
          aud: ["synthetic-audience"],
          sub: "",
          common_name: clientId,
          email: "ambiguous-identity-claim",
          type: "app",
          exp: now + 60,
          iat: now - 1,
        }),
      ),
    ).rejects.toThrow("ambiguous");
    await expect(
      verifier.verify(
        await signPayload({
          iss: "https://synthetic-team.cloudflareaccess.com",
          aud: ["synthetic-audience"],
          sub: "human-subject",
          common_name: clientId,
          type: "app",
          exp: now + 60,
          iat: now - 1,
        }),
      ),
    ).rejects.toThrow("ambiguous");

    const wrongPayload = encodedJson({
      iss: "https://synthetic-team.cloudflareaccess.com",
      aud: "other-audience",
      sub: "synthetic-subject",
      type: "app",
      exp: now + 60,
      iat: now - 1,
    });
    const wrongInput = `${header}.${wrongPayload}`;
    const wrongSignature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keyPair.privateKey,
      new TextEncoder().encode(wrongInput),
    );
    await expect(
      verifier.verify(
        `${wrongInput}.${base64Url(new Uint8Array(wrongSignature))}`,
      ),
    ).rejects.toThrow("required claims are invalid");
  });
});

class MemoryR2Object implements R2ObjectBodyLike {
  readonly key: string;
  readonly size: number;
  readonly uploaded = new Date("2026-01-01T00:00:00.000Z");
  readonly body: ReadableStream<Uint8Array>;
  readonly #bytes: Uint8Array;

  constructor(key: string, bytes: Uint8Array) {
    this.key = key;
    this.#bytes = bytes.slice();
    this.size = bytes.byteLength;
    this.body = new ReadableStream({
      start: (controller) => {
        controller.enqueue(this.#bytes.slice());
        controller.close();
      },
    });
  }

  async text(): Promise<string> {
    return new TextDecoder().decode(this.#bytes);
  }
}

class MemoryMultipart implements R2MultipartUploadLike {
  readonly uploadId = "synthetic-upload";
  readonly parts = new Map<number, Uint8Array>();

  constructor(
    readonly key: string,
    readonly bucket: MemoryR2,
  ) {}

  async uploadPart(
    partNumber: number,
    value: ArrayBuffer | ArrayBufferView | Blob | ReadableStream | string,
  ) {
    if (!(value instanceof Uint8Array))
      throw new TypeError("Synthetic multipart accepts Uint8Array");
    this.parts.set(partNumber, value.slice());
    return { partNumber, etag: `synthetic-${partNumber}` };
  }

  async complete(parts: readonly R2UploadedPartLike[]): Promise<R2ObjectLike> {
    const size = parts.reduce(
      (sum, part) => sum + this.parts.get(part.partNumber)!.byteLength,
      0,
    );
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      const chunk = this.parts.get(part.partNumber)!;
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const object = new MemoryR2Object(this.key, bytes);
    this.bucket.objects.set(this.key, object);
    return object;
  }

  async abort(): Promise<void> {
    this.parts.clear();
  }
}

class MemoryR2 implements R2BucketLike {
  readonly objects = new Map<string, MemoryR2Object>();
  readonly multiparts: MemoryMultipart[] = [];

  async head(key: string) {
    return this.objects.get(key) ?? null;
  }
  async get(key: string) {
    return this.objects.get(key) ?? null;
  }
  async put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | Blob | ReadableStream | string,
    options?: { readonly onlyIf?: { readonly etagDoesNotMatch: string } },
  ) {
    if (options?.onlyIf?.etagDoesNotMatch === "*" && this.objects.has(key))
      return null;
    const bytes =
      typeof value === "string"
        ? new TextEncoder().encode(value)
        : value instanceof Uint8Array
          ? value
          : new Uint8Array(value as ArrayBuffer);
    const object = new MemoryR2Object(key, bytes);
    this.objects.set(key, object);
    return object;
  }
  async delete(keys: string | readonly string[]) {
    for (const key of typeof keys === "string" ? [keys] : keys)
      this.objects.delete(key);
  }
  async list(options?: {
    readonly prefix?: string;
  }): Promise<R2ListResultLike> {
    return {
      objects: [...this.objects.values()].filter((object) =>
        object.key.startsWith(options?.prefix ?? ""),
      ),
      truncated: false,
    };
  }
  async createMultipartUpload(key: string): Promise<R2MultipartUploadLike> {
    const upload = new MemoryMultipart(key, this);
    this.multiparts.push(upload);
    return upload;
  }
}

describe("R2ObjectStore", () => {
  it("streams uniform multipart chunks and isolates object prefixes by space", async () => {
    const bucket = new MemoryR2();
    const store = new R2ObjectStore(bucket);
    const writer = await store.createWriter(
      space("space-a"),
      "backups/synthetic.ndjson.gz",
      {
        contentType: "application/x-ndjson",
        contentEncoding: "gzip",
        expectedAbsent: true,
        metadata: { kind: "synthetic" },
      },
    );
    await writer.write(new Uint8Array(R2_MULTIPART_PART_BYTES + 7).fill(9));
    const committed = await writer.commit({
      checksum: "sha256:synthetic",
      uncompressedBytes: R2_MULTIPART_PART_BYTES + 7,
      recordCount: 2,
    });
    expect(committed.size).toBe(R2_MULTIPART_PART_BYTES + 7);
    expect(bucket.multiparts[0]?.parts.get(1)?.byteLength).toBe(
      R2_MULTIPART_PART_BYTES,
    );
    expect(bucket.multiparts[0]?.parts.get(2)?.byteLength).toBe(7);
    await expect(
      store.head(space("space-b"), "backups/synthetic.ndjson.gz"),
    ).resolves.toBeNull();
    await expect(
      store.head(space("space-a"), "backups/synthetic.ndjson.gz"),
    ).resolves.toMatchObject({
      checksum: "sha256:synthetic",
    });
  });

  it("round-trips small objects as streams, lists metadata, and refuses collisions", async () => {
    const bucket = new MemoryR2();
    const store = new R2ObjectStore(bucket);
    const writer = await store.createWriter(
      space("space-a"),
      "exports/small.ndjson",
      {
        contentType: "application/x-ndjson",
        expectedAbsent: true,
        metadata: {},
      },
    );
    await writer.write(new TextEncoder().encode('{"synthetic":true}\n'));
    await writer.commit({
      checksum: "sha256:small",
      uncompressedBytes: 19,
      recordCount: 1,
    });
    const chunks: Uint8Array[] = [];
    for await (const chunk of await store.openReader(
      space("space-a"),
      "exports/small.ndjson",
    )) {
      chunks.push(chunk);
    }
    expect(new TextDecoder().decode(chunks[0])).toBe('{"synthetic":true}\n');
    const listed: string[] = [];
    for await (const metadata of store.list(space("space-a"), "exports/")) {
      listed.push(metadata.key);
    }
    expect(listed).toEqual(["exports/small.ndjson"]);
    await expect(
      store.createWriter(space("space-a"), "exports/small.ndjson", {
        contentType: "application/x-ndjson",
        expectedAbsent: true,
        metadata: {},
      }),
    ).rejects.toThrow("already exists");
  });
});

type D1Handler = (
  sql: string,
  values: readonly D1Value[],
  mode: "all" | "exec" | "first" | "run",
) =>
  | D1ResultLike
  | readonly Record<string, unknown>[]
  | Record<string, unknown>
  | null;

class MockStatement implements D1PreparedStatementLike {
  values: readonly D1Value[] = [];
  constructor(
    readonly sql: string,
    readonly handler: D1Handler,
  ) {}
  bind(...values: readonly D1Value[]) {
    this.values = values;
    return this;
  }
  async first<T = Record<string, unknown>>(
    _column?: string,
  ): Promise<T | null> {
    const value = this.handler(this.sql, this.values, "first");
    return value as T | null;
  }
  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    const value = this.handler(this.sql, this.values, "all");
    return (
      Array.isArray(value) ? { success: true, results: value } : value
    ) as D1ResultLike<T>;
  }
  async run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    return this.handler(this.sql, this.values, "run") as D1ResultLike<T>;
  }
  async raw<T = unknown[]>(): Promise<T[]> {
    return [];
  }
}

class MockD1 implements D1DatabaseLike {
  readonly statements: MockStatement[] = [];
  constructor(readonly handler: D1Handler) {}
  prepare(sql: string) {
    const statement = new MockStatement(sql, this.handler);
    this.statements.push(statement);
    return statement;
  }
  async batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatementLike[],
  ) {
    return Promise.all(statements.map((statement) => statement.run<T>()));
  }
  async exec(sql: string) {
    this.handler(sql, [], "exec");
    return { count: 1, duration: 0 };
  }
}

describe("D1 adapters", () => {
  it("declares same-space fact integrity and idempotency collision data", () => {
    expect(CLOUDFLARE_BASE_SCHEMA_SQL).toContain("PRAGMA foreign_keys = ON");
    expect(CLOUDFLARE_BASE_SCHEMA_SQL).toMatch(
      /FOREIGN KEY \(space_id, fact_id\)\s+REFERENCES mc_facts\(space_id, fact_id\)/,
    );
    expect(CLOUDFLARE_BASE_SCHEMA_SQL).toMatch(
      /mc_command_results[\s\S]+envelope_hash TEXT NOT NULL/,
    );
    expect(CLOUDFLARE_BASE_SCHEMA_SQL).toMatch(
      /ON mc_facts\(space_id, dedupe_fingerprint\)\s+WHERE dedupe_fingerprint IS NOT NULL/,
    );
    expect(CLOUDFLARE_BASE_SCHEMA_SQL).toContain(
      "expected_sequence INTEGER NOT NULL CHECK(expected_sequence >= 0)",
    );
    expect(CLOUDFLARE_BASE_SCHEMA_SQL).not.toContain("CREATE TRIGGER");
  });

  it("binds the space on every lexical statement and parses synthetic hits", async () => {
    const database = new MockD1((sql, values, mode) => {
      if (mode === "run") return { success: true };
      if (mode === "all" && sql.includes("bm25")) {
        expect(values[0]).toBe("space-a");
        return [
          { document_id: "doc-1", metadata_json: '{"kind":"note"}', score: -2 },
        ];
      }
      if (mode === "all") return [];
      return null;
    });
    const store = new D1LexicalStore(database);
    await store.apply(space("space-a"), {
      type: "upsert",
      documents: [
        {
          id: "doc-1",
          title: "Synthetic",
          body: "alpha beta",
          metadata: { kind: "note" },
          generation: 1,
        },
      ],
    });
    const writes = database.statements.filter((statement) =>
      statement.sql.includes("mc_lexical"),
    );
    expect(
      writes
        .slice(0, 3)
        .every((statement) => statement.values[0] === "space-a"),
    ).toBe(true);
    const hits = await store.search(space("space-a"), {
      query: "alpha",
      limit: 5,
    });
    expect(hits).toEqual([
      {
        id: "doc-1",
        rank: 1,
        score: 2,
        matchedTerms: ["alpha"],
        metadata: { kind: "note" },
      },
    ]);
  });

  it("delegates the serialized transaction but owns scoped D1 reads", async () => {
    const database = new MockD1((sql, values, mode) => {
      if (mode === "first" && sql.includes("mc_chain_state")) {
        expect(values).toEqual(["space-a"]);
        return { revision: "revision-1", sequence: 4, hash: "sha256:head" };
      }
      return mode === "run" ? { success: true } : null;
    });
    let delegated = false;
    const store = new D1LedgerStore(
      database,
      {
        async transact(
          _database,
          scopedSpace,
          operation: LedgerTransaction,
        ): Promise<LedgerCommandResult> {
          delegated =
            scopedSpace.spaceId === "space-a" &&
            operation.type === "apply-command";
          return {
            protocolVersion: 1,
            status: "idempotent-replay",
            commandId: operation.envelope.commandId,
            revision: "revision-1",
          };
        },
      },
      [],
    );
    await expect(
      store.read(space("space-a"), { type: "get-chain-head" }),
    ).resolves.toEqual({
      type: "chain-head",
      revision: "revision-1",
      sequence: 4,
      hash: "sha256:head",
    });
    await store.transact(space("space-a"), {
      type: "apply-command",
      envelope: {
        protocolVersion: 1,
        commandId: "command-1",
        idempotencyKey: "dedupe-1",
        issuedAt: "2026-01-01T00:00:00.000Z",
        command: {
          type: "purge-source",
          connectorInstanceId: "connector-1",
          externalId: "external-1",
          reason: "synthetic test",
        },
      },
    });
    expect(delegated).toBe(true);
  });

  it("round-trips canonical ledger integrity columns from D1 scans", async () => {
    const database = new MockD1((sql, values, mode) => {
      if (mode === "all" && sql.includes("mc_ledger_rows")) {
        expect(values).toEqual(["space-a", 0, 5]);
        expect(sql).toContain("previous_chain_hash");
        expect(sql).toContain("payload_hash");
        return [
          {
            sequence: 1,
            kind: "audit",
            payload_json: '{"action":"synthetic"}',
            previous_chain_hash: null,
            payload_hash: "sha256:payload",
            chain_hash: "sha256:chain",
          },
        ];
      }
      return null;
    });
    const store = new D1LedgerStore(
      database,
      {
        async transact(): Promise<LedgerCommandResult> {
          throw new Error("not used");
        },
      },
      [],
    );
    const rows = [];
    for await (const row of store.scan(space("space-a"), { limit: 5 })) {
      rows.push(row);
    }
    expect(rows).toEqual([
      {
        sequence: 1,
        kind: "audit",
        payload: { action: "synthetic" },
        previousChainHash: null,
        payloadHash: "sha256:payload",
        chainHash: "sha256:chain",
      },
    ]);
    expect(CLOUDFLARE_BASE_SCHEMA_SQL).toContain("previous_chain_hash TEXT");
    expect(CLOUDFLARE_BASE_SCHEMA_SQL).toContain("payload_hash TEXT NOT NULL");
  });

  it("requires migration catalog checksum agreement", async () => {
    const executed: string[] = [];
    const markers: { version: number; step_id: string; checksum: string }[] =
      [];
    const database = new MockD1((sql, values, mode) => {
      if (mode === "all" && sql.includes("mc_schema_migrations")) {
        return { success: true, results: [...markers] };
      }
      if (mode === "run") {
        if (sql.startsWith("INSERT INTO mc_schema_migrations")) {
          markers.push({
            version: Number(values[0]),
            step_id: String(values[1]),
            checksum: String(values[2]),
          });
        } else if (
          !sql.startsWith("CREATE TABLE IF NOT EXISTS mc_schema_migrations")
        ) {
          executed.push(sql);
        }
        return { success: true };
      }
      return null;
    });
    const store = new D1LedgerStore(
      database,
      {
        async transact(): Promise<LedgerCommandResult> {
          throw new Error("not used");
        },
      },
      [
        {
          id: "base",
          checksum: "sha256:base",
          statements: ["CREATE TABLE synthetic(id TEXT);"],
        },
      ],
    );
    await expect(
      store.migrate({
        fromVersion: 0,
        toVersion: 1,
        steps: [{ id: "base", checksum: "sha256:drifted" }],
      }),
    ).rejects.toThrow(/checksum mismatch/);
    expect(executed).toEqual([]);
    await expect(
      store.migrate({
        fromVersion: 0,
        toVersion: 1,
        steps: [{ id: "base", checksum: "sha256:base" }],
      }),
    ).resolves.toEqual({
      fromVersion: 0,
      toVersion: 1,
      appliedStepIds: ["base"],
    });
    expect(executed).toContain("CREATE TABLE synthetic(id TEXT);");
    await expect(
      store.migrate({
        fromVersion: 0,
        toVersion: 1,
        steps: [{ id: "base", checksum: "sha256:base" }],
      }),
    ).resolves.toMatchObject({ appliedStepIds: ["base"] });
    expect(executed).toEqual(["CREATE TABLE synthetic(id TEXT);"]);
    await expect(
      store.migrate({
        fromVersion: 0,
        toVersion: 1,
        steps: [{ id: "base", checksum: "sha256:other" }],
      }),
    ).rejects.toThrow("D1 migration failed");
  });
});

describe("prerequisite inventory", () => {
  it("is fail-closed when capabilities were not observed", () => {
    const report = createCloudflarePrerequisiteReport([
      { id: "d1-write", status: "available" },
    ]);
    expect(report.ready).toBe(false);
    expect(
      report.capabilities.find((item) => item.id === "d1-write")?.status,
    ).toBe("available");
    expect(
      report.capabilities.find((item) => item.id === "r2-write")?.status,
    ).toBe("unknown");
  });

  it("returns only fixed probe details when providers throw sensitive text", async () => {
    const providerCanary = "private-provider-prerequisite-canary";
    const failingD1: D1DatabaseLike = {
      prepare() {
        const statement: D1PreparedStatementLike = {
          bind: () => statement,
          first: async () => {
            throw new Error(providerCanary);
          },
          all: async () => ({ success: false }),
          run: async () => ({ success: false }),
          raw: async () => [],
        };
        return statement;
      },
      batch: async () => [],
      exec: async () => ({ count: 0, duration: 0 }),
    };
    const failingVectorize: VectorizeIndexLike = {
      upsert: async () => ({}),
      deleteByIds: async () => ({}),
      query: async () => ({ count: 0, matches: [] }),
      describe: async () => {
        throw new Error(providerCanary);
      },
    };
    const failingR2: R2BucketLike = {
      head: async () => {
        throw new Error(providerCanary);
      },
      get: async () => null,
      put: async () => null,
      delete: async () => undefined,
      list: async () => ({ objects: [], truncated: false }),
      createMultipartUpload: async () => {
        throw new Error(providerCanary);
      },
    };
    const failingAi: WorkersAiLike = {
      run: async () => {
        throw new Error(providerCanary);
      },
    };
    const observations = await probeBoundCloudflareRuntime({
      d1: failingD1,
      vectorize: failingVectorize,
      r2: failingR2,
      ai: failingAi,
      embeddingModel: "synthetic-model",
      expectedR2SentinelKey: "synthetic-sentinel",
    });
    expect(observations.map((observation) => observation.detail)).toEqual([
      "d1-binding-probe-failed",
      "vectorize-binding-probe-failed",
      "r2-binding-probe-failed",
      "workers-ai-binding-probe-failed",
    ]);
    expect(JSON.stringify(observations)).not.toContain(providerCanary);
  });
});
