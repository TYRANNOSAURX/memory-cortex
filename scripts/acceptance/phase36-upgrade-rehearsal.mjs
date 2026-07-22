import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LocalConnectorStateStore,
  LocalLedgerStore,
  LocalSingleWriter,
} from "../../packages/adapters-local/dist/index.js";
import { createSpaceContext } from "../../packages/contracts/dist/index.js";
import { LocalSnapshotService } from "../../packages/local-backup/dist/index.js";

const parent = await mkdtemp(join(tmpdir(), "memory-cortex-phase36-upgrade-"));
const sourceRoot = join(parent, "preview-a");
const snapshotRoot = join(parent, "preview-a-backup");
const rollbackRoot = join(parent, "rollback");
const MIGRATION = {
  version: 1,
  id: "phase36-expand-v1",
  checksum: "sha256:phase36-expand-v1",
  sql: `CREATE TABLE phase36_expand_probe(
    id TEXT PRIMARY KEY,
    optional_value TEXT
  ) STRICT;`,
};

try {
  const alpha = space("phase36-space-alpha");
  const beta = space("phase36-space-beta");
  let ledger = new LocalLedgerStore({ root: sourceRoot });
  const writer = new LocalSingleWriter(ledger);
  const alphaApplied = await writer.submit(
    alpha,
    factEnvelope("alpha", "alpha retained"),
  );
  const betaApplied = await writer.submit(
    beta,
    factEnvelope("beta", "beta retained"),
  );
  assert(alphaApplied.status === "applied", "alpha fact was not applied");
  assert(betaApplied.status === "applied", "beta fact was not applied");

  let connectors = new LocalConnectorStateStore({ root: sourceRoot });
  await connectors.commit(alpha, checkpoint("phase36-folder-alpha", 7));
  await connectors.commit(beta, checkpoint("phase36-folder-beta", 11));
  connectors.close();
  const before = await capture(ledger, alpha, beta);
  await ledger.close();

  const snapshots = new LocalSnapshotService({
    now: () => new Date("2032-03-04T05:06:07.000Z"),
    randomId: () => "00000000-0000-4000-8000-000000000036",
  });
  const backup = await snapshots.create({
    sourceRoot,
    snapshotRoot,
    recoveryMetadata: {
      release: "preview-a-format-anchor",
      spaces: [alpha.spaceId, beta.spaceId],
      connectorAuthState: "reauth-required",
    },
  });
  await snapshots.verify({ snapshotRoot });

  ledger = new LocalLedgerStore({
    root: sourceRoot,
    supportedSchemaVersion: 1,
    migrations: [MIGRATION],
  });
  const migration = await ledger.migrate({
    fromVersion: 0,
    toVersion: 1,
    steps: [{ id: MIGRATION.id, checksum: MIGRATION.checksum }],
  });
  await ledger.close();

  ledger = new LocalLedgerStore({
    root: sourceRoot,
    supportedSchemaVersion: 1,
    migrations: [MIGRATION],
  });
  const after = await capture(ledger, alpha, beta);
  assert(
    JSON.stringify(before) === JSON.stringify(after),
    "upgrade changed facts, provenance, space isolation, or chain heads",
  );
  connectors = new LocalConnectorStateStore({ root: sourceRoot });
  assert(
    (await connectors.load(alpha, "phase36-folder-alpha"))?.cursor.sequence ===
      7,
    "alpha connector checkpoint changed",
  );
  assert(
    (await connectors.load(beta, "phase36-folder-beta"))?.cursor.sequence ===
      11,
    "beta connector checkpoint changed",
  );
  connectors.close();
  await ledger.close();

  let incompatible = false;
  try {
    new LocalLedgerStore({ root: sourceRoot });
  } catch (error) {
    incompatible =
      error instanceof Error && error.message.includes("newer than this build");
  }
  assert(incompatible, "older build did not reject the newer schema");

  const restored = await snapshots.restore({
    snapshotRoot,
    targetRoot: rollbackRoot,
    expectedManifest: backup.manifest,
  });
  const rolledBack = new LocalLedgerStore({ root: rollbackRoot });
  const rollbackState = await capture(rolledBack, alpha, beta);
  assert(
    JSON.stringify(before) === JSON.stringify(rollbackState),
    "backup rollback did not restore the preview-A state",
  );
  await rolledBack.close();
  connectors = new LocalConnectorStateStore({ root: rollbackRoot });
  assert(
    (await connectors.load(alpha, "phase36-folder-alpha"))?.cursor.sequence ===
      7,
    "rollback lost the connector checkpoint",
  );
  connectors.close();

  process.stdout.write(
    `${JSON.stringify({
      result: "passed",
      migration,
      spaces: 2,
      facts: before.rows,
      chainHeadsRetained: true,
      provenanceRetained: true,
      connectorCheckpointsRetained: true,
      persistedMigrationCatalogValidated: true,
      incompatibleRollbackRejected: true,
      backup: {
        format: backup.manifest.format,
        version: backup.manifest.version,
        files: backup.files,
        bytes: backup.bytes,
      },
      restore: {
        files: restored.files,
        bytes: restored.bytes,
        requiresProjectionReconcile: restored.requiresProjectionReconcile,
      },
    })}\n`,
  );
} finally {
  await rm(parent, { recursive: true, force: true });
}

function space(spaceId) {
  return createSpaceContext({
    spaceId,
    principalId: `phase36-principal:${spaceId}`,
    authority: "interactive",
    capabilities: ["memory:read", "memory:write", "source:manage"],
  });
}

function factEnvelope(label, value) {
  return {
    protocolVersion: 1,
    commandId: `phase36-command-${label}`,
    idempotencyKey: `phase36-idempotency-${label}`,
    issuedAt: "2032-03-04T05:06:07.000Z",
    command: {
      type: "assert-fact",
      fact: {
        entityId: "phase36-shared-entity",
        path: "/phase36",
        attribute: "value",
        value: { type: "string", value },
      },
      provenance: {
        kind: "interactive",
        sourceId: `phase36-source-${label}`,
        observedAt: "2032-03-04T05:06:07.000Z",
      },
      dedupeFingerprint: `sha256:phase36-${label}`,
    },
  };
}

function checkpoint(connectorId, sequence) {
  return {
    connectorId,
    cursor: { connectorId, position: { sequence }, sequence },
    pageId: `phase36-page-${sequence}`,
    eventCount: 0,
    observedAt: "2032-03-04T05:06:07.000Z",
  };
}

async function capture(ledger, alpha, beta) {
  const states = [];
  let rows = 0;
  for (const context of [alpha, beta]) {
    const fact = await ledger.read(context, {
      type: "get-current-fact",
      entityId: "phase36-shared-entity",
      path: "/phase36",
      attribute: "value",
    });
    const head = await ledger.read(context, { type: "get-chain-head" });
    const sequences = [];
    for await (const row of ledger.scan(context, { limit: 100 })) {
      sequences.push(row.sequence);
    }
    rows += sequences.length;
    states.push({
      spaceId: context.spaceId,
      fact: fact.type === "fact" ? fact.fact : null,
      head,
    });
  }
  return { states, rows };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
