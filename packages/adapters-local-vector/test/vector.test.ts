import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  runConformanceSuite,
  syntheticSpace,
  vectorStoreConformance,
} from "@memory-cortex/conformance";
import { afterEach, describe, expect, it } from "vitest";
import { getLoadablePath } from "sqlite-vec";

import { SqliteVecVectorStore } from "../src/index.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function root(): string {
  const created = mkdtempSync(join(tmpdir(), "memory-cortex-vector-test-"));
  roots.push(created);
  return created;
}

describe("SqliteVecVectorStore conformance", () => {
  it("passes the shared vector contract", async () => {
    await runConformanceSuite(
      vectorStoreConformance(
        () =>
          new SqliteVecVectorStore({
            root: root(),
            model: "synthetic-model",
            dimensions: 2,
            generation: 1,
          }),
      ),
    );
  });
});

describe("SqliteVecVectorStore lifecycle", () => {
  it("proves exact canonical vector coverage and resets only the selected space", async () => {
    const directory = root();
    const space = syntheticSpace(44);
    const other = syntheticSpace(45);
    const canonical = new DatabaseSync(join(directory, "cortex.sqlite"));
    canonical.exec(`
      CREATE TABLE local_search_documents(
        space_key TEXT NOT NULL,
        document_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        current INTEGER NOT NULL
      ) STRICT;
    `);
    const insert = canonical.prepare(
      `INSERT INTO local_search_documents(
         space_key, document_id, generation, current
       ) VALUES (?, ?, ?, 1)`,
    );
    insert.run(space.spaceId, "document-a", 3);
    insert.run(space.spaceId, "document-b", 3);
    insert.run(other.spaceId, "other-document", 3);
    canonical.close();

    const store = new SqliteVecVectorStore({
      root: directory,
      model: "model-a",
      dimensions: 2,
      generation: 3,
    });
    await store.upsert(space, [
      vectorRecord("document-a", 3),
      vectorRecord("ghost-document", 3),
    ]);
    await store.upsert(other, [vectorRecord("other-document", 3)]);
    await store.prepareGeneration(space, {
      model: "model-a",
      dimensions: 2,
      generation: 4,
    });
    await store.upsert(space, [vectorRecord("stale-generation", 4)]);
    await expect(store.projectionCoverage(space, 3)).resolves.toEqual({
      generation: 3,
      expectedDocuments: 2,
      records: 2,
      missingDocuments: 1,
      extraneousRecords: 1,
      staleGenerationRecords: 1,
    });

    const rebuildId = `sha256:${"a".repeat(64)}`;
    await store.resetProjectionSpace(space, 3, rebuildId);
    await expect(store.projectionCoverage(space, 3)).resolves.toMatchObject({
      expectedDocuments: 2,
      records: 0,
      missingDocuments: 2,
      extraneousRecords: 0,
      staleGenerationRecords: 0,
    });
    await expect(store.projectionCoverage(other, 3)).resolves.toMatchObject({
      expectedDocuments: 1,
      records: 1,
      missingDocuments: 0,
      extraneousRecords: 0,
    });
    await store.upsert(space, [
      vectorRecord("document-a", 3),
      vectorRecord("document-b", 3),
    ]);
    store.close();
    const reopened = new SqliteVecVectorStore({
      root: directory,
      model: "model-a",
      dimensions: 2,
      generation: 3,
    });
    await reopened.resetProjectionSpace(space, 3, rebuildId);
    await expect(reopened.projectionCoverage(space, 3)).resolves.toEqual({
      generation: 3,
      expectedDocuments: 2,
      records: 2,
      missingDocuments: 0,
      extraneousRecords: 0,
      staleGenerationRecords: 0,
    });
    reopened.close();
  });

  it("preserves arbitrary exact JSON filters across reopen", async () => {
    const directory = root();
    const space = syntheticSpace(41);
    let store = new SqliteVecVectorStore({
      root: directory,
      model: "model-a",
      dimensions: 3,
      generation: 1,
    });
    await store.upsert(space, [
      {
        id: "nested-match",
        values: [1, 0, 0],
        model: "model-a",
        generation: 1,
        metadata: {
          'key.with"punctuation': { nested: [1, true, null] },
          group: "keep",
        },
      },
      {
        id: "nested-miss",
        values: [0, 1, 0],
        model: "model-a",
        generation: 1,
        metadata: {
          'key.with"punctuation': { nested: [1, false, null] },
          group: "keep",
        },
      },
    ]);
    store.close();

    store = new SqliteVecVectorStore({
      root: directory,
      model: "model-a",
      dimensions: 3,
      generation: 1,
    });
    await expect(
      store.query(space, {
        values: [1, 0, 0],
        model: "model-a",
        generation: 1,
        limit: 10,
        metadata: {
          'key.with"punctuation': { nested: [1, true, null] },
        },
      }),
    ).resolves.toMatchObject([{ id: "nested-match" }]);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(join(directory, "vectors.sqlite")).mode & 0o777).toBe(
      0o600,
    );
    store.close();
  });

  it("builds and atomically activates a non-mixing shadow generation", async () => {
    const directory = root();
    const space = syntheticSpace(42);
    let store = new SqliteVecVectorStore({
      root: directory,
      model: "model-a",
      dimensions: 2,
      generation: 1,
    });
    await store.upsert(space, [
      {
        id: "fact-1",
        values: [1, 0],
        model: "model-a",
        generation: 1,
        metadata: { generation: "old" },
      },
    ]);
    await store.prepareGeneration(space, {
      model: "model-b",
      dimensions: 3,
      generation: 2,
    });
    await store.upsert(space, [
      {
        id: "fact-1",
        values: [0, 1, 0],
        model: "model-b",
        generation: 2,
        metadata: { generation: "new" },
      },
    ]);
    await expect(store.describe(space)).resolves.toMatchObject({
      model: "model-a",
      dimensions: 2,
      generation: 1,
    });
    await expect(
      store.activateGeneration(space, 2, { expectedRecords: 2 }),
    ).rejects.toThrow("rebuild is incomplete");
    await expect(store.describe(space)).resolves.toMatchObject({
      model: "model-a",
      generation: 1,
    });

    await store.activateGeneration(space, 2, { expectedRecords: 1 });
    await expect(store.describe(space)).resolves.toMatchObject({
      model: "model-b",
      dimensions: 3,
      generation: 2,
    });
    await expect(store.listGenerations(space)).resolves.toEqual([
      {
        model: "model-a",
        dimensions: 2,
        generation: 1,
        status: "retired",
        records: 1,
      },
      {
        model: "model-b",
        dimensions: 3,
        generation: 2,
        status: "active",
        records: 1,
      },
    ]);
    store.close();

    store = new SqliteVecVectorStore({
      root: directory,
      model: "model-a",
      dimensions: 2,
      generation: 1,
    });
    await expect(store.describe(space)).resolves.toMatchObject({
      model: "model-b",
      generation: 2,
    });
    const old = await store.query(space, {
      values: [1, 0],
      model: "model-a",
      generation: 1,
      limit: 10,
    });
    const current = await store.query(space, {
      values: [0, 1, 0],
      model: "model-b",
      generation: 2,
      limit: 10,
    });
    expect(old[0]?.metadata).toEqual({ generation: "old" });
    expect(current[0]?.metadata).toEqual({ generation: "new" });
    await store.discardGeneration(space, 1);
    await expect(
      store.query(space, {
        values: [1, 0],
        model: "model-a",
        generation: 1,
        limit: 10,
      }),
    ).rejects.toThrow("generation is not prepared");
    store.close();
  });

  it("creates a valid SQLite database with extension loading closed after startup", () => {
    const directory = root();
    const store = new SqliteVecVectorStore({
      root: directory,
      model: "model-a",
      dimensions: 2,
    });
    const bytes = readFileSync(join(directory, "vectors.sqlite"));
    expect(bytes.subarray(0, 15).toString()).toBe("SQLite format 3");
    store.close();
  });

  it("accepts an explicit package-owned extension for durable CLI installs", async () => {
    const directory = root();
    const store = new SqliteVecVectorStore({
      root: directory,
      model: "model-a",
      dimensions: 2,
      extensionPath: getLoadablePath(),
    });
    await expect(store.describe(syntheticSpace(43))).resolves.toMatchObject({
      model: "model-a",
      dimensions: 2,
    });
    store.close();
  });

  it("rejects a symlinked explicit extension path", () => {
    const directory = root();
    const linked = join(directory, "vec0-linked.dylib");
    const target = getLoadablePath();
    symlinkSync(target, linked);
    expect(
      () =>
        new SqliteVecVectorStore({
          root: directory,
          model: "model-a",
          dimensions: 2,
          extensionPath: linked,
        }),
    ).toThrow("unsafe");
  });
});

function vectorRecord(id: string, generation: number) {
  return {
    id,
    values: [1, 0],
    model: "model-a",
    generation,
    metadata: {},
  };
}
