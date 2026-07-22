#!/usr/bin/env node

import { DatabaseSync } from "node:sqlite";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";

const options = parseArgs(process.argv.slice(2));
const requireFromBench = createRequire(join(options.modules, "package.json"));
const sqliteVec = requireFromBench("sqlite-vec");
const lancedb = requireFromBench("@lancedb/lancedb");
const scratch = mkdtempSync(join(tmpdir(), "memory-cortex-vector-bakeoff-"));

try {
  const records = makeRecords(options.rows, options.dimensions);
  const queryVectors = records
    .slice(0, options.queries)
    .map((record) => record.vector);
  const sqlite = await benchmarkSqliteVec(
    join(scratch, "sqlite-vectors.db"),
    records,
    queryVectors,
    options,
    sqliteVec,
  );
  const lance = await benchmarkLanceDb(
    join(scratch, "lancedb"),
    records,
    queryVectors,
    options,
    lancedb,
  );
  const result = {
    environment: {
      node: process.version,
      platform: process.platform,
      architecture: process.arch,
      rows: options.rows,
      dimensions: options.dimensions,
      queries: options.queries,
      filteredCandidateFraction: 0.1,
    },
    sqliteVec: sqlite,
    lanceDb: lance,
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally {
  if (!options.keep) rmSync(scratch, { recursive: true, force: true });
}

async function benchmarkSqliteVec(
  file,
  records,
  queryVectors,
  options,
  sqliteVec,
) {
  let db = openSqlite(file, sqliteVec);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE vectors (
      space_key TEXT NOT NULL,
      id TEXT NOT NULL,
      model TEXT NOT NULL,
      generation INTEGER NOT NULL,
      category TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      embedding BLOB NOT NULL,
      PRIMARY KEY (space_key, id)
    ) STRICT;
    CREATE INDEX vectors_filter
      ON vectors(space_key, model, generation, category);
  `);
  const insert = db.prepare(`
    INSERT INTO vectors (
      space_key, id, model, generation, category, metadata_json, embedding
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(space_key, id) DO UPDATE SET
      model = excluded.model,
      generation = excluded.generation,
      category = excluded.category,
      metadata_json = excluded.metadata_json,
      embedding = excluded.embedding
  `);
  const ingestMs = measureSync(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const record of records) {
        insert.run(
          "space-a",
          record.id,
          "embedding-model-a",
          1,
          record.category,
          JSON.stringify({ category: record.category }),
          vectorBlob(record.vector),
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  const updateRows = records.slice(0, Math.min(100, records.length));
  const upsertMs = measureSync(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const record of updateRows) {
        insert.run(
          "space-a",
          record.id,
          "embedding-model-a",
          1,
          record.category,
          JSON.stringify({ category: record.category, updated: true }),
          vectorBlob(record.vector),
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  const search = db.prepare(`
    SELECT id, vec_distance_cosine(embedding, ?) AS distance
    FROM vectors
    WHERE space_key = ?
      AND model = ?
      AND generation = ?
      AND category = ?
    ORDER BY distance
    LIMIT ?
  `);
  const latencies = [];
  for (const [index, vector] of queryVectors.entries()) {
    const started = performance.now();
    const rows = search.all(
      vectorBlob(vector),
      "space-a",
      "embedding-model-a",
      1,
      `category-${index % 10}`,
      options.limit,
    );
    latencies.push(performance.now() - started);
    if (rows.length !== options.limit) {
      throw new Error("sqlite-vec filtered query returned too few rows");
    }
  }
  const deletedId = records[0].id;
  const deleteMs = measureSync(() => {
    db.prepare("DELETE FROM vectors WHERE space_key = ? AND id = ?").run(
      "space-a",
      deletedId,
    );
  });
  if (
    db
      .prepare("SELECT 1 FROM vectors WHERE space_key = ? AND id = ?")
      .get("space-a", deletedId) !== undefined
  ) {
    throw new Error("sqlite-vec deletion was not immediately visible");
  }
  db.close();
  db = openSqlite(file, sqliteVec);
  const reopenCount = Number(
    db.prepare("SELECT count(*) AS count FROM vectors").get().count,
  );
  db.close();
  if (reopenCount !== records.length - 1) {
    throw new Error("sqlite-vec reopen count mismatch");
  }
  return {
    version: sqliteVecVersion(file, sqliteVec),
    ingestMs: round(ingestMs),
    upsert100Ms: round(upsertMs),
    filteredQueryMs: summarize(latencies),
    deleteOneMs: round(deleteMs),
    immediateDeleteVisibility: true,
    reopenPersistence: true,
    dataBytes: directoryBytes(file),
  };
}

async function benchmarkLanceDb(
  directory,
  records,
  queryVectors,
  options,
  lancedb,
) {
  let db = await lancedb.connect(directory);
  const lanceRows = records.map((record) => ({
    id: record.id,
    vector: Array.from(record.vector),
    space_key: "space-a",
    model: "embedding-model-a",
    generation: 1,
    category: record.category,
    metadata_json: JSON.stringify({ category: record.category }),
  }));
  const ingestStarted = performance.now();
  let table = await db.createTable("vectors", lanceRows);
  const ingestMs = performance.now() - ingestStarted;
  const updateRows = lanceRows
    .slice(0, Math.min(100, lanceRows.length))
    .map((record) => ({
      ...record,
      metadata_json: JSON.stringify({
        category: record.category,
        updated: true,
      }),
    }));
  const upsertStarted = performance.now();
  await table
    .mergeInsert("id")
    .whenMatchedUpdateAll()
    .whenNotMatchedInsertAll()
    .execute(updateRows);
  const upsertMs = performance.now() - upsertStarted;
  const latencies = [];
  for (const [index, vector] of queryVectors.entries()) {
    const started = performance.now();
    const rows = await table
      .vectorSearch(vector)
      .distanceType("cosine")
      .where(
        `space_key = 'space-a' AND model = 'embedding-model-a' ` +
          `AND generation = 1 AND category = 'category-${index % 10}'`,
      )
      .limit(options.limit)
      .toArray();
    latencies.push(performance.now() - started);
    if (rows.length !== options.limit) {
      throw new Error("LanceDB filtered query returned too few rows");
    }
  }
  const deletedId = records[0].id;
  const deleteStarted = performance.now();
  await table.delete(`id = '${deletedId}'`);
  const deleteMs = performance.now() - deleteStarted;
  if ((await table.countRows(`id = '${deletedId}'`)) !== 0) {
    throw new Error("LanceDB deletion was not immediately visible");
  }
  table.close();
  db.close();
  db = await lancedb.connect(directory);
  table = await db.openTable("vectors");
  const reopenCount = await table.countRows();
  table.close();
  db.close();
  if (reopenCount !== records.length - 1) {
    throw new Error("LanceDB reopen count mismatch");
  }
  return {
    version: lancedbVersion(),
    ingestMs: round(ingestMs),
    upsert100Ms: round(upsertMs),
    filteredQueryMs: summarize(latencies),
    deleteOneMs: round(deleteMs),
    immediateDeleteVisibility: true,
    reopenPersistence: true,
    dataBytes: directoryBytes(directory),
  };
}

function lancedbVersion() {
  const entry = requireFromBench.resolve("@lancedb/lancedb");
  const manifest = JSON.parse(
    readFileSync(join(dirname(entry), "..", "package.json"), "utf8"),
  );
  return String(manifest.version);
}

function openSqlite(file, sqliteVec) {
  const db = new DatabaseSync(file, { allowExtension: true });
  sqliteVec.load(db);
  db.enableLoadExtension(false);
  return db;
}

function sqliteVecVersion(file, sqliteVec) {
  const db = openSqlite(file, sqliteVec);
  const version = String(
    db.prepare("SELECT vec_version() AS version").get().version,
  );
  db.close();
  return version;
}

function vectorBlob(vector) {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

function makeRecords(count, dimensions) {
  const random = xorshift32(0x5ec0_7a18);
  return Array.from({ length: count }, (_unused, index) => {
    const vector = new Float32Array(dimensions);
    let squaredLength = 0;
    for (let dimension = 0; dimension < dimensions; dimension += 1) {
      const value = random() * 2 - 1;
      vector[dimension] = value;
      squaredLength += value * value;
    }
    const length = Math.sqrt(squaredLength);
    for (let dimension = 0; dimension < dimensions; dimension += 1) {
      vector[dimension] /= length;
    }
    return {
      id: `record-${String(index).padStart(8, "0")}`,
      vector,
      category: `category-${index % 10}`,
    };
  });
}

function xorshift32(seed) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function measureSync(callback) {
  const started = performance.now();
  callback();
  return performance.now() - started;
}

function summarize(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  return {
    mean: round(mean),
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    max: round(sorted.at(-1) ?? 0),
  };
}

function percentile(sorted, fraction) {
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ??
    0
  );
}

function directoryBytes(path) {
  const stat = statSync(path);
  if (stat.isFile()) return stat.size;
  return readdirSync(path).reduce(
    (total, child) => total + directoryBytes(join(path, child)),
    0,
  );
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function parseArgs(args) {
  const values = new Map();
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!key?.startsWith("--")) throw new Error(`Invalid argument: ${key}`);
    if (key === "--keep") {
      values.set(key, "true");
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for ${key}`);
    }
    values.set(key, value);
    index += 1;
  }
  return {
    modules: values.get("--modules") ?? "/tmp/memory-cortex-vector-bench",
    rows: positiveInteger(values.get("--rows") ?? "20000", "rows"),
    dimensions: positiveInteger(
      values.get("--dimensions") ?? "384",
      "dimensions",
    ),
    queries: positiveInteger(values.get("--queries") ?? "20", "queries"),
    limit: positiveInteger(values.get("--limit") ?? "10", "limit"),
    keep: values.get("--keep") === "true",
  };
}

function positiveInteger(raw, name) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}
