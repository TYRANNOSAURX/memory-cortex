import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { SqliteVecVectorStore } from "../../packages/adapters-local-vector/dist/index.js";
import { createSpaceContext } from "../../packages/contracts/dist/index.js";

const RECORDS = boundedInteger(
  "PHASE36_CAPACITY_RECORDS",
  25_000,
  100,
  250_000,
);
const DIMENSIONS = boundedInteger("PHASE36_CAPACITY_DIMENSIONS", 64, 2, 2_048);
const QUERIES = boundedInteger("PHASE36_CAPACITY_QUERIES", 100, 5, 10_000);
const BATCH = boundedInteger("PHASE36_CAPACITY_BATCH", 500, 1, 5_000);
const root = await mkdtemp(join(tmpdir(), "memory-cortex-phase36-capacity-"));
const space = createSpaceContext({
  spaceId: "phase36-capacity-space",
  principalId: "phase36-capacity-principal",
  authority: "interactive",
  capabilities: ["memory:read", "memory:write"],
});
const baselineRss = process.memoryUsage().rss;
let peakRss = baselineRss;
let store;

try {
  store = new SqliteVecVectorStore({
    root,
    model: "phase36-deterministic-model",
    dimensions: DIMENSIONS,
    generation: 1,
  });
  const ingestStarted = performance.now();
  for (let offset = 0; offset < RECORDS; offset += BATCH) {
    const records = [];
    for (
      let index = offset;
      index < Math.min(RECORDS, offset + BATCH);
      index += 1
    ) {
      records.push({
        id: `phase36-document-${String(index).padStart(8, "0")}`,
        values: vector(index, DIMENSIONS),
        model: "phase36-deterministic-model",
        generation: 1,
        metadata: {
          cohort: `cohort-${index % 20}`,
          retained: index % 2 === 0,
        },
      });
    }
    await store.upsert(space, records);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }
  const ingestMs = performance.now() - ingestStarted;

  const latencies = [];
  let filteredHits = 0;
  for (let index = 0; index < QUERIES; index += 1) {
    const started = performance.now();
    const hits = await store.query(space, {
      values: vector(index * 97, DIMENSIONS),
      model: "phase36-deterministic-model",
      generation: 1,
      limit: 10,
      metadata: { cohort: `cohort-${index % 20}` },
    });
    latencies.push(performance.now() - started);
    filteredHits += hits.length;
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }
  store.close();
  store = undefined;

  const diskBytes = await directoryBytes(root);
  const capacity = {
    kind: "measured-local-calibration",
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    records: RECORDS,
    dimensions: DIMENSIONS,
    batch: BATCH,
    queries: QUERIES,
    filteredHits,
    ingest: {
      milliseconds: round(ingestMs),
      recordsPerSecond: round((RECORDS * 1_000) / ingestMs),
    },
    queryMilliseconds: {
      p50: round(percentile(latencies, 0.5)),
      p95: round(percentile(latencies, 0.95)),
      p99: round(percentile(latencies, 0.99)),
      maximum: round(Math.max(...latencies)),
    },
    disk: {
      bytes: diskBytes,
      bytesPerRecord: round(diskBytes / RECORDS),
    },
    rss: {
      baselineBytes: baselineRss,
      peakBytes: peakRss,
      growthBytes: peakRss - baselineRss,
    },
    scope:
      "Single-process exact sqlite-vec calibration with synthetic vectors; not a hard maximum or multi-user SLA.",
  };
  process.stdout.write(
    `${JSON.stringify({ capacity, cost: costModel() }, null, 2)}\n`,
  );
} finally {
  store?.close();
  await rm(root, { recursive: true, force: true });
}

function costModel() {
  const documents = boundedInteger(
    "PHASE36_MONTHLY_DOCUMENTS",
    100_000,
    0,
    1_000_000_000,
  );
  const averageCharacters = boundedInteger(
    "PHASE36_AVERAGE_CHARACTERS",
    1_200,
    1,
    10_000_000,
  );
  const dimensions = boundedInteger("PHASE36_COST_DIMENSIONS", 768, 1, 65_536);
  const queries = boundedInteger(
    "PHASE36_MONTHLY_QUERIES",
    50_000,
    0,
    1_000_000_000,
  );
  const estimatedTokens = (documents * averageCharacters) / 4;
  const vectorGb = (documents * dimensions * 4 * 1.15) / 1_000_000_000;
  const embeddingRate = optionalRate("PHASE36_EMBED_USD_PER_MILLION_TOKENS");
  const vectorRate = optionalRate("PHASE36_VECTOR_GB_MONTH_USD");
  const queryRate = optionalRate("PHASE36_QUERY_USD_PER_MILLION");
  const priced =
    embeddingRate !== null && vectorRate !== null && queryRate !== null;
  return {
    kind: "parameterized-estimate",
    monthly: {
      documents,
      estimatedEmbeddingTokens: Math.ceil(estimatedTokens),
      vectorGigabytes: round(vectorGb),
      queries,
    },
    rates: {
      embeddingUsdPerMillionTokens: embeddingRate,
      vectorGbMonthUsd: vectorRate,
      queryUsdPerMillion: queryRate,
    },
    estimatedUsd: priced
      ? round(
          (estimatedTokens / 1_000_000) * embeddingRate +
            vectorGb * vectorRate +
            (queries / 1_000_000) * queryRate,
        )
      : null,
    assumptions: [
      "Four characters per embedding token is a planning estimate, not metering evidence.",
      "Vector storage assumes float32 plus 15 percent index/metadata overhead.",
      "Provider rates have no defaults; supply all three rate variables for currency output.",
      "Local software cost is zero, but hardware, power, backups, and operator time are not.",
    ],
  };
}

function vector(seed, dimensions) {
  const values = new Array(dimensions);
  let norm = 0;
  for (let index = 0; index < dimensions; index += 1) {
    const value =
      Math.sin((seed + 1) * (index + 3)) + Math.cos(seed - index * 0.5);
    values[index] = value;
    norm += value * value;
  }
  const divisor = Math.sqrt(norm) || 1;
  return values.map((value) => value / divisor);
}

function boundedInteger(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(
      `${name} must be an integer from ${minimum} to ${maximum}`,
    );
  }
  return value;
}

function optionalRate(name) {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number`);
  }
  return value;
}

function percentile(values, fraction) {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[
    Math.min(ordered.length - 1, Math.ceil(ordered.length * fraction) - 1)
  ];
}

async function directoryBytes(directory) {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    bytes += entry.isDirectory()
      ? await directoryBytes(path)
      : (await stat(path)).size;
  }
  return bytes;
}

function round(value) {
  return Math.round(value * 100) / 100;
}
