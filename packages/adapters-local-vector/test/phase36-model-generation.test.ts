import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { syntheticSpace } from "@memory-cortex/conformance";
import { afterEach, describe, expect, it } from "vitest";

import { SqliteVecVectorStore } from "../src/index.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("Phase 3.6 embedding generation rehearsal", () => {
  it("keeps the active model live until complete and rolls back by reindexing forward", async () => {
    const root = mkdtempSync(join(tmpdir(), "memory-cortex-phase36-model-"));
    roots.push(root);
    const space = syntheticSpace(360);
    const store = new SqliteVecVectorStore({
      root,
      model: "embedding-a",
      dimensions: 2,
      generation: 1,
    });
    await store.upsert(space, [
      record("fact-1", "embedding-a", 1, [1, 0]),
      record("fact-2", "embedding-a", 1, [0, 1]),
    ]);

    await store.prepareGeneration(space, {
      model: "embedding-b",
      dimensions: 3,
      generation: 2,
    });
    await store.upsert(space, [record("fact-1", "embedding-b", 2, [1, 0, 0])]);
    await expect(
      store.activateGeneration(space, 2, { expectedRecords: 2 }),
    ).rejects.toThrow("rebuild is incomplete");
    await expect(store.describe(space)).resolves.toMatchObject({
      model: "embedding-a",
      generation: 1,
    });

    await store.upsert(space, [record("fact-2", "embedding-b", 2, [0, 1, 0])]);
    await store.activateGeneration(space, 2, { expectedRecords: 2 });
    await expect(store.describe(space)).resolves.toMatchObject({
      model: "embedding-b",
      generation: 2,
    });

    await store.prepareGeneration(space, {
      model: "embedding-a",
      dimensions: 2,
      generation: 3,
    });
    await store.upsert(space, [
      record("fact-1", "embedding-a", 3, [1, 0]),
      record("fact-2", "embedding-a", 3, [0, 1]),
    ]);
    await store.activateGeneration(space, 3, { expectedRecords: 2 });
    await expect(store.describe(space)).resolves.toMatchObject({
      model: "embedding-a",
      generation: 3,
    });
    await expect(store.listGenerations(space)).resolves.toMatchObject([
      { generation: 1, status: "retired", records: 2 },
      { generation: 2, status: "retired", records: 2 },
      { generation: 3, status: "active", records: 2 },
    ]);
    store.close();
  });
});

function record(
  id: string,
  model: string,
  generation: number,
  values: readonly number[],
) {
  return {
    id,
    model,
    generation,
    values: [...values],
    metadata: { source: "phase36-synthetic" },
  };
}
