import type {
  LexicalDocument,
  LexicalStore,
  ObjectStore,
  SecretRef,
  SecretStore,
  VectorStore,
} from "@memory-cortex/contracts";

import {
  assertEqual,
  assertRejects,
  syntheticSpace,
  type ContractCase,
} from "./harness.js";

export function vectorStoreConformance(
  create: () => VectorStore,
): readonly ContractCase[] {
  return [
    {
      name: "vector store ranks cosine similarity and filters metadata",
      run: async () => {
        const store = create();
        const space = syntheticSpace(1);
        await store.upsert(space, [
          vector("near", [1, 0], "keep"),
          vector("far", [-1, 0], "keep"),
          vector("filtered", [1, 0], "drop"),
        ]);
        const hits = await store.query(space, {
          values: [1, 0],
          model: "synthetic-model",
          generation: 1,
          limit: 10,
          metadata: { group: "keep" },
        });
        assertEqual(
          hits.map((hit) => hit.id),
          ["near", "far"],
        );
        assertEqual(hits[0]?.similarity, 1);
        assertEqual(hits[1]?.similarity, -1);
      },
    },
    {
      name: "vector store deletes exact ids and isolates spaces",
      run: async () => {
        const store = create();
        const left = syntheticSpace(2);
        const right = syntheticSpace(3);
        await store.upsert(left, [vector("one", [1, 0], "keep")]);
        await store.upsert(right, [vector("one", [-1, 0], "other")]);
        const rightHits = await store.query(right, {
          values: [1, 0],
          model: "synthetic-model",
          generation: 1,
          limit: 10,
        });
        assertEqual(rightHits[0]?.metadata, { group: "other" });
        const receipt = await store.deleteExact(left, ["one", "missing"]);
        assertEqual(receipt.accepted, 1);
        assertEqual(
          await store.query(left, {
            values: [1, 0],
            model: "synthetic-model",
            generation: 1,
            limit: 10,
          }),
          [],
        );
      },
    },
  ];
}

export function lexicalStoreConformance(
  create: () => LexicalStore,
): readonly ContractCase[] {
  return [
    {
      name: "lexical store ranks terms and supports replacement rebuild",
      run: async () => {
        const store = create();
        const space = syntheticSpace(4);
        await store.apply(space, {
          type: "upsert",
          documents: [
            lexical("body-match", "", "signal", "keep"),
            lexical("title-match", "signal", "other", "keep"),
            lexical("filtered", "signal", "signal", "drop"),
          ],
        });
        const hits = await store.search(space, {
          query: "signal",
          limit: 10,
          metadata: { group: "keep" },
        });
        assertEqual(
          hits.map((hit) => hit.id),
          ["title-match", "body-match"],
        );
        await store.rebuild(
          space,
          documents([lexical("replacement", "", "signal", "keep")]),
        );
        const rebuilt = await store.search(space, {
          query: "signal",
          limit: 10,
        });
        assertEqual(
          rebuilt.map((hit) => hit.id),
          ["replacement"],
        );
      },
    },
    {
      name: "lexical store deletion and indexes are space isolated",
      run: async () => {
        const store = create();
        const left = syntheticSpace(5);
        const right = syntheticSpace(6);
        await store.apply(left, {
          type: "upsert",
          documents: [lexical("one", "", "isolated", "keep")],
        });
        await store.apply(right, {
          type: "upsert",
          documents: [lexical("one", "", "other-space", "right")],
        });
        assertEqual(
          (await store.search(right, { query: "other-space", limit: 10 }))[0]
            ?.metadata,
          { group: "right" },
        );
        await store.apply(left, {
          type: "delete",
          ids: ["one"],
          generation: 1,
        });
        assertEqual(
          await store.search(left, { query: "isolated", limit: 10 }),
          [],
        );
      },
    },
  ];
}

export function objectStoreConformance(
  create: () => ObjectStore,
): readonly ContractCase[] {
  return [
    {
      name: "object store streams bytes, metadata, and ordered listings",
      run: async () => {
        const store = create();
        const space = syntheticSpace(7);
        await writeObject(store, space, "backups/b", [[3], [4]]);
        const metadata = await writeObject(store, space, "backups/a", [
          [1, 2],
          [3],
        ]);
        assertEqual(metadata.size, 3);
        const reader = await store.openReader(space, "backups/a");
        const bytes: number[] = [];
        for await (const chunk of reader) bytes.push(...chunk);
        assertEqual(bytes, [1, 2, 3]);
        const listed = [];
        for await (const row of store.list(space, "backups/"))
          listed.push(row.key);
        assertEqual(listed, ["backups/a", "backups/b"]);
      },
    },
    {
      name: "object store honors expected-absent and space isolation",
      run: async () => {
        const store = create();
        const left = syntheticSpace(8);
        const right = syntheticSpace(9);
        await writeObject(store, left, "backup", [[1]]);
        await writeObject(store, right, "backup", [[2]]);
        const reader = await store.openReader(right, "backup");
        const rightBytes: number[] = [];
        for await (const chunk of reader) rightBytes.push(...chunk);
        assertEqual(rightBytes, [2]);
        await assertRejects(async () => {
          await store.createWriter(left, "backup", {
            contentType: "application/octet-stream",
            expectedAbsent: true,
            metadata: {},
          });
        });
      },
    },
  ];
}

export function secretStoreConformance(
  create: () => SecretStore,
): readonly ContractCase[] {
  return [
    {
      name: "secret store copies bytes and deletes values",
      run: async () => {
        const store = create();
        const space = syntheticSpace(10);
        const ref = secretRef();
        const input = Uint8Array.from([5, 6, 7]);
        await store.put(space, ref, input);
        input[0] = 99;
        const first = await store.get(space, ref);
        assertEqual([...first], [5, 6, 7]);
        first[1] = 99;
        assertEqual([...(await store.get(space, ref))], [5, 6, 7]);
        await store.delete(space, ref);
        await assertRejects(() => store.get(space, ref));
      },
    },
    {
      name: "secret store never crosses ambient spaces",
      run: async () => {
        const store = create();
        const ref = secretRef();
        await store.put(syntheticSpace(11), ref, Uint8Array.from([1]));
        await store.put(syntheticSpace(12), ref, Uint8Array.from([2]));
        assertEqual([...(await store.get(syntheticSpace(11), ref))], [1]);
        assertEqual([...(await store.get(syntheticSpace(12), ref))], [2]);
      },
    },
  ];
}

function vector(id: string, values: number[], group: string) {
  return {
    id,
    values,
    model: "synthetic-model",
    generation: 1,
    metadata: { group },
  };
}

function lexical(
  id: string,
  title: string,
  body: string,
  group: string,
): LexicalDocument {
  return { id, title, body, generation: 1, metadata: { group } };
}

async function* documents(
  rows: readonly LexicalDocument[],
): AsyncIterable<LexicalDocument> {
  for (const row of rows) yield row;
}

async function writeObject(
  store: ObjectStore,
  space: ReturnType<typeof syntheticSpace>,
  key: string,
  chunks: readonly (readonly number[])[],
) {
  const writer = await store.createWriter(space, key, {
    contentType: "application/octet-stream",
    expectedAbsent: true,
    metadata: { fixture: "synthetic" },
  });
  for (const chunk of chunks) await writer.write(Uint8Array.from(chunk));
  return writer.commit({
    checksum: `sha256:${key.replaceAll("/", "-")}`,
    uncompressedBytes: chunks.flat().length,
    recordCount: 1,
  });
}

function secretRef(): SecretRef {
  return {
    connectorInstanceId: "connector-instance",
    provider: "synthetic-provider",
    credentialVersion: 1,
    name: "access-token",
  };
}
