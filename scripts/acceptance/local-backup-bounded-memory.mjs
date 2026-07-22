#!/usr/bin/env node

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { clearInterval, setImmediate, setInterval } from "node:timers";

import { LocalSnapshotService } from "../../packages/local-backup/dist/index.js";

const MIB = 1_024 * 1_024;
const LOGICAL_CORPUS_BYTES = 512 * MIB;
const SMALL_OBJECTS = 4_096;
const MAX_RSS_GROWTH_BYTES = 64 * MIB;
const SMALL_OBJECT = Buffer.from([0x5a]);
const SMALL_OBJECT_SHA256 = createHash("sha256")
  .update(SMALL_OBJECT)
  .digest("hex");

if (typeof globalThis.gc !== "function") {
  throw new Error("Run with node --expose-gc so the RSS baseline is stable");
}

const parent = mkdtempSync(join(tmpdir(), "memory-cortex-local-backup-rss-"));
chmodSync(parent, 0o700);
const sourceRoot = join(parent, "source");
const snapshotRoot = join(parent, "snapshot");
const restoreRoot = join(parent, "restore");

let sampler;
try {
  createCorpus(sourceRoot);
  globalThis.gc();
  await new Promise((resolve) => setImmediate(resolve));

  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  let phase = "create";
  let phaseBaseline = baseline;
  let phasePeak = baseline;
  const phaseMeasurements = {};
  const sample = () => {
    const rss = process.memoryUsage().rss;
    peak = Math.max(peak, rss);
    phasePeak = Math.max(phasePeak, rss);
  };
  sampler = setInterval(sample, 2);
  sample();

  const snapshots = new LocalSnapshotService();
  const created = await snapshots.create({
    sourceRoot,
    snapshotRoot,
    recoveryMetadata: {
      installId: "bounded-memory-acceptance",
      profile: "exact-only",
      spaces: [{ displayName: "Acceptance", spaceId: "space-acceptance" }],
    },
  });
  sample();
  phaseMeasurements[phase] = {
    baseline: phaseBaseline,
    peak: phasePeak,
    growth: phasePeak - phaseBaseline,
  };
  globalThis.gc();
  await new Promise((resolve) => setImmediate(resolve));
  phase = "restore";
  phaseBaseline = process.memoryUsage().rss;
  phasePeak = phaseBaseline;
  const restored = await snapshots.restore({
    snapshotRoot,
    targetRoot: restoreRoot,
  });
  sample();
  phaseMeasurements[phase] = {
    baseline: phaseBaseline,
    peak: phasePeak,
    growth: phasePeak - phaseBaseline,
  };
  clearInterval(sampler);
  sampler = undefined;

  const rssGrowth = peak - baseline;
  const expectedFiles = SMALL_OBJECTS + 1;
  if (created.files !== expectedFiles || restored.files !== expectedFiles) {
    throw new Error(
      `catalog conservation failed: expected ${expectedFiles}, got ${created.files}/${restored.files}`,
    );
  }
  if (created.manifest.fileCount !== expectedFiles) {
    throw new Error("streamed manifest file count is inconsistent");
  }
  if (statSync(join(snapshotRoot, "manifest.sqlite")).size <= 0) {
    throw new Error("streamed SQLite manifest was not published");
  }
  if (rssGrowth >= MAX_RSS_GROWTH_BYTES) {
    throw new Error(
      `local backup RSS grew ${mib(rssGrowth)} MiB; budget is <${mib(MAX_RSS_GROWTH_BYTES)} MiB; phases=${JSON.stringify(phaseMeasurements)}`,
    );
  }

  process.stdout.write(
    `${JSON.stringify({
      status: "ok",
      logicalCorpusMiB: mib(LOGICAL_CORPUS_BYTES),
      smallObjects: SMALL_OBJECTS,
      snapshotFiles: created.files,
      snapshotBytes: created.bytes,
      baselineRssMiB: mib(baseline),
      peakRssMiB: mib(peak),
      rssGrowthMiB: mib(rssGrowth),
      rssBudgetMiB: mib(MAX_RSS_GROWTH_BYTES),
      phaseGrowthMiB: Object.fromEntries(
        Object.entries(phaseMeasurements).map(([name, measurement]) => [
          name,
          mib(measurement.growth),
        ]),
      ),
      manifest: "sqlite-streamed",
      wholeCorpusBuffered: false,
    })}\n`,
  );
} finally {
  if (sampler !== undefined) clearInterval(sampler);
  await rm(parent, { recursive: true, force: true });
}

function createCorpus(root) {
  mkdirSync(root, { mode: 0o700 });
  const objectsRoot = join(root, "objects");
  mkdirSync(objectsRoot, { mode: 0o700 });
  const databasePath = join(root, "cortex.sqlite");
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      PRAGMA temp_store = FILE;
      PRAGMA mmap_size = 0;
      PRAGMA cache_size = -2048;
      CREATE TABLE logical_corpus(payload BLOB NOT NULL) STRICT;
      CREATE TABLE local_objects(
        relative_path TEXT NOT NULL,
        size INTEGER NOT NULL,
        physical_sha256 TEXT NOT NULL
      ) STRICT;
    `);
    database
      .prepare("INSERT INTO logical_corpus(payload) VALUES (zeroblob(?))")
      .run(LOGICAL_CORPUS_BYTES);
    const insert = database.prepare(
      `INSERT INTO local_objects(relative_path, size, physical_sha256)
       VALUES (?, 1, ?)`,
    );
    database.exec("BEGIN IMMEDIATE");
    for (let index = 0; index < SMALL_OBJECTS; index += 1) {
      const bucket = sha256(`bucket:${String(index % 256)}`);
      const objectId = sha256(`object:${String(index)}`);
      const uuidTail = index.toString(16).padStart(12, "0");
      const relativePath = `${bucket}/${objectId}-00000000-0000-4000-8000-${uuidTail}.object`;
      const path = join(objectsRoot, relativePath);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, SMALL_OBJECT, { mode: 0o600 });
      insert.run(relativePath, SMALL_OBJECT_SHA256);
    }
    database.exec("COMMIT");
  } finally {
    database.close();
  }
  chmodSync(databasePath, 0o600);

  const check = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = check
      .prepare("SELECT length(payload) AS bytes FROM logical_corpus")
      .get();
    if (row?.bytes !== LOGICAL_CORPUS_BYTES) {
      throw new Error("acceptance corpus is smaller than 512 MiB");
    }
  } finally {
    check.close();
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function mib(bytes) {
  return Math.round((bytes / MIB) * 100) / 100;
}
