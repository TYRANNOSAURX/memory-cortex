import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  InMemoryLedgerStore,
  ManualClock,
} from "@memory-cortex/adapters-memory";
import { syntheticSpace } from "@memory-cortex/conformance";
import type { LedgerCommandEnvelope } from "@memory-cortex/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  LocalLedgerStore,
  LocalConnectorStateStore,
  LocalLexicalStore,
  LocalObjectStore,
  LocalScheduler,
  LocalSingleWriter,
  LocalWorkQueue,
} from "../src/index.js";

describe("local persistence restart safety", () => {
  it("replays a committed ledger from WAL while the original connection remains open", async () => {
    const root = temporaryRoot();
    const space = syntheticSpace(101);
    const original = new LocalLedgerStore({ root });
    const writer = new LocalSingleWriter(original);
    const applied = await writer.submit(
      space,
      factEnvelope("restart", "durable"),
    );
    expect(applied.status).toBe("applied");

    const reopened = new LocalLedgerStore({ root });
    const read = await reopened.read(space, {
      type: "get-current-fact",
      entityId: "entity-one",
      path: "/profile",
      attribute: "label",
    });
    expect(read.type === "fact" ? read.fact?.value : null).toEqual({
      type: "string",
      value: "durable",
    });
    const replay = await new LocalSingleWriter(reopened).submit(
      space,
      factEnvelope("restart", "durable"),
    );
    expect(replay.status).toBe("idempotent-replay");
    await reopened.close();
    await original.close();
  });

  it("linearizes two stores sharing one root without an acknowledged fork", async () => {
    const root = temporaryRoot();
    const space = syntheticSpace(111);
    const left = new LocalLedgerStore({ root });
    const right = new LocalLedgerStore({ root });
    const [leftResult, rightResult] = await Promise.all([
      new LocalSingleWriter(left).submit(
        space,
        factEnvelope("linear-left", "left"),
      ),
      new LocalSingleWriter(right).submit(
        space,
        factEnvelope("linear-right", "right"),
      ),
    ]);
    expect(leftResult.status).toBe("applied");
    expect(rightResult.status).toBe("applied");
    expect(
      [leftResult, rightResult]
        .map((result) =>
          result.status === "applied" ? result.chainSequence : -1,
        )
        .sort((a, b) => a - b),
    ).toEqual([1, 2]);

    const rows = [];
    for await (const row of left.scan(space, { limit: 10 })) rows.push(row);
    expect(rows.map(({ sequence }) => sequence)).toEqual([1, 2]);
    const rightHead = await right.read(space, { type: "get-chain-head" });
    expect(rightHead).toMatchObject({
      type: "chain-head",
      sequence: 2,
      hash: rows[1]?.chainHash,
    });
    await left.close();
    await right.close();
  });

  it("applies sequential commands without replaying unchanged journal history", async () => {
    const root = temporaryRoot();
    const space = syntheticSpace(116);
    const replaySpy = vi.spyOn(InMemoryLedgerStore.prototype, "transact");
    const store = new LocalLedgerStore({ root });
    const writer = new LocalSingleWriter(store);
    try {
      for (let index = 0; index < 40; index += 1) {
        await expect(
          writer.submit(
            space,
            factEnvelope(`linear-${index}`, `value-${index}`),
          ),
        ).resolves.toMatchObject({ status: "applied" });
      }
      expect(replaySpy).toHaveBeenCalledTimes(40);
      await expect(
        store.read(space, { type: "get-chain-head" }),
      ).resolves.toMatchObject({ type: "chain-head", sequence: 40 });
    } finally {
      replaySpy.mockRestore();
      await store.close();
    }
  });

  it("fully verifies a non-append journal mutation before the next write", async () => {
    const root = temporaryRoot();
    const space = syntheticSpace(117);
    const store = new LocalLedgerStore({ root });
    const writer = new LocalSingleWriter(store);
    await expect(
      writer.submit(space, factEnvelope("before-tamper", "durable")),
    ).resolves.toMatchObject({ status: "applied" });

    const database = new DatabaseSync(join(root, "cortex.sqlite"));
    database
      .prepare(
        `UPDATE local_ledger_commands SET result_json = ?
         WHERE idempotency_key = ?`,
      )
      .run("{}", "idempotency-before-tamper");
    database.close();

    await expect(
      writer.submit(space, factEnvelope("after-tamper", "blocked")),
    ).rejects.toThrow(/replay integrity failed/);
    const verifier = new DatabaseSync(join(root, "cortex.sqlite"));
    expect(
      verifier
        .prepare("SELECT COUNT(*) AS count FROM local_ledger_commands")
        .get(),
    ).toEqual({ count: 1 });
    verifier.close();
    await store.close();
  });

  it("bootstraps incremental journal metadata for an existing local ledger", async () => {
    const root = temporaryRoot();
    const space = syntheticSpace(118);
    const original = new LocalLedgerStore({ root });
    await expect(
      new LocalSingleWriter(original).submit(
        space,
        factEnvelope("pre-upgrade", "preserved"),
      ),
    ).resolves.toMatchObject({ status: "applied" });
    await original.close();

    const legacy = new DatabaseSync(join(root, "cortex.sqlite"));
    legacy.exec(`
      DROP TRIGGER local_ledger_commands_track_insert;
      DROP TRIGGER local_ledger_commands_track_update;
      DROP TRIGGER local_ledger_commands_track_delete;
      DROP TABLE local_ledger_journal_state;
    `);
    legacy.close();

    const upgraded = new LocalLedgerStore({ root });
    await expect(
      upgraded.read(space, {
        type: "get-current-fact",
        entityId: "entity-one",
        path: "/profile",
        attribute: "label",
      }),
    ).resolves.toMatchObject({
      type: "fact",
      fact: { value: { type: "string", value: "preserved" } },
    });
    await expect(
      new LocalSingleWriter(upgraded).submit(
        space,
        factEnvelope("post-upgrade", "appended"),
      ),
    ).resolves.toMatchObject({ status: "applied", chainSequence: 2 });
    await upgraded.close();
  });

  it("persists the local ledger schema version across reopening", async () => {
    const root = temporaryRoot();
    const original = new LocalLedgerStore({
      root,
      supportedSchemaVersion: 1,
      migrations: [
        {
          version: 1,
          id: "local-v1",
          checksum: "sha256:local-v1",
          sql: "CREATE TABLE local_upgrade_probe_v1(id TEXT PRIMARY KEY) STRICT;",
        },
      ],
    });
    expect(
      await original.migrate({
        fromVersion: 0,
        toVersion: 1,
        steps: [{ id: "local-v1", checksum: "sha256:local-v1" }],
      }),
    ).toEqual({
      fromVersion: 0,
      toVersion: 1,
      appliedStepIds: ["local-v1"],
    });
    await original.close();
    expect(
      () =>
        new LocalLedgerStore({
          root,
          supportedSchemaVersion: 2,
          migrations: [
            {
              version: 2,
              id: "local-v2",
              checksum: "sha256:local-v2",
              sql: "ALTER TABLE local_upgrade_probe_v1 ADD COLUMN expanded TEXT;",
            },
          ],
        }),
    ).toThrow(/every supported schema version/);
    const reopened = new LocalLedgerStore({
      root,
      supportedSchemaVersion: 2,
      migrations: [
        {
          version: 1,
          id: "local-v1",
          checksum: "sha256:local-v1",
          sql: "CREATE TABLE local_upgrade_probe_v1(id TEXT PRIMARY KEY) STRICT;",
        },
        {
          version: 2,
          id: "local-v2",
          checksum: "sha256:local-v2",
          sql: "ALTER TABLE local_upgrade_probe_v1 ADD COLUMN expanded TEXT;",
        },
      ],
    });
    expect(
      await reopened.migrate({
        fromVersion: 1,
        toVersion: 2,
        steps: [{ id: "local-v2", checksum: "sha256:local-v2" }],
      }),
    ).toEqual({
      fromVersion: 1,
      toVersion: 2,
      appliedStepIds: ["local-v2"],
    });
    await reopened.close();

    expect(
      () =>
        new LocalLedgerStore({
          root,
          supportedSchemaVersion: 1,
          migrations: [
            {
              version: 1,
              id: "local-v1",
              checksum: "sha256:local-v1",
              sql: "CREATE TABLE local_upgrade_probe_v1(id TEXT PRIMARY KEY) STRICT;",
            },
          ],
        }),
    ).toThrow(/newer than this build supports/);
  });

  it("rejects unknown or checksum-drifted migrations without advancing", async () => {
    const root = temporaryRoot();
    const store = new LocalLedgerStore({
      root,
      supportedSchemaVersion: 1,
      migrations: [
        {
          version: 1,
          id: "local-v1",
          checksum: "sha256:catalogued",
          sql: "CREATE TABLE local_upgrade_probe(id TEXT PRIMARY KEY) STRICT;",
        },
      ],
    });
    await expect(
      store.migrate({
        fromVersion: 0,
        toVersion: 1,
        steps: [{ id: "local-v1", checksum: "sha256:drifted" }],
      }),
    ).rejects.toThrow(/checksum mismatch/);
    await expect(
      store.migrate({
        fromVersion: 0,
        toVersion: 1,
        steps: [{ id: "unknown", checksum: "sha256:unknown" }],
      }),
    ).rejects.toThrow(/missing/);
    await expect(
      store.migrate({
        fromVersion: 0,
        toVersion: 1,
        steps: [{ id: "local-v1", checksum: "sha256:catalogued" }],
      }),
    ).resolves.toMatchObject({ toVersion: 1 });
    await store.close();
  });

  it("rejects persisted migration marker tamper on reopen", async () => {
    const root = temporaryRoot();
    const migration = {
      version: 1,
      id: "local-v1",
      checksum: "sha256:catalogued",
      sql: "CREATE TABLE local_catalog_probe(id TEXT PRIMARY KEY) STRICT;",
    } as const;
    const store = new LocalLedgerStore({
      root,
      supportedSchemaVersion: 1,
      migrations: [migration],
    });
    await store.migrate({
      fromVersion: 0,
      toVersion: 1,
      steps: [{ id: migration.id, checksum: migration.checksum }],
    });
    await store.close();

    const database = new DatabaseSync(join(root, "cortex.sqlite"));
    database
      .prepare(
        `UPDATE local_schema_migrations SET checksum = ?
         WHERE component = 'ledger' AND version = 1`,
      )
      .run("sha256:tampered");
    database.close();

    expect(
      () =>
        new LocalLedgerStore({
          root,
          supportedSchemaVersion: 1,
          migrations: [migration],
        }),
    ).toThrow(/Persisted local migration catalog/);
  });

  it("reopens FTS5 documents without rebuilding", async () => {
    const root = temporaryRoot();
    const space = syntheticSpace(102);
    const original = new LocalLexicalStore({ root });
    await original.apply(space, {
      type: "upsert",
      documents: [
        {
          id: "durable-document",
          title: "Persistent signal",
          body: "survives process restart",
          metadata: { source: "local" },
          generation: 1,
        },
      ],
    });
    original.close();
    const reopened = new LocalLexicalStore({ root });
    expect(
      (await reopened.search(space, { query: "persistent", limit: 10 }))[0]?.id,
    ).toBe("durable-document");
    reopened.close();
  });

  it("streams filesystem objects after reopening", async () => {
    const root = temporaryRoot();
    const space = syntheticSpace(103);
    const original = new LocalObjectStore({ root });
    const writer = await original.createWriter(space, "backup/restart", {
      contentType: "application/octet-stream",
      expectedAbsent: true,
      metadata: { fixture: "restart" },
    });
    await writer.write(Uint8Array.from([1, 2]));
    await writer.write(Uint8Array.from([3, 4]));
    await writer.commit({
      checksum: "sha256:restart",
      uncompressedBytes: 4,
      recordCount: 1,
    });
    original.close();

    const reopened = new LocalObjectStore({ root });
    const reader = await reopened.openReader(space, "backup/restart");
    const bytes: number[] = [];
    for await (const chunk of reader) bytes.push(...chunk);
    expect(bytes).toEqual([1, 2, 3, 4]);
    reopened.close();
    expectPrivateTree(root);
  });

  it("retains superseded immutable bytes until grace-period GC", async () => {
    const root = temporaryRoot();
    const space = syntheticSpace(114);
    let now = new Date("2030-01-01T00:00:00.000Z");
    const store = new LocalObjectStore({ root, now: () => now });
    await writeVersion(store, space, [1], true);
    now = new Date("2030-01-01T00:01:00.000Z");
    await writeVersion(store, space, [2], false);

    const immutablePaths = objectFiles(join(root, "objects"));
    expect(immutablePaths).toHaveLength(2);
    expect(
      immutablePaths.map((path) => [...readFileSync(path)]).sort(),
    ).toEqual([[1], [2]]);
    await expect(
      store.collectSupersededObjects({
        retiredBefore: new Date("2030-01-01T00:00:59.999Z"),
      }),
    ).resolves.toEqual({ selected: 0, deleted: 0 });
    expect(objectFiles(join(root, "objects"))).toHaveLength(2);
    await expect(
      store.collectSupersededObjects({
        retiredBefore: new Date("2030-01-01T00:01:00.000Z"),
      }),
    ).resolves.toEqual({ selected: 1, deleted: 1 });
    expect(objectFiles(join(root, "objects"))).toHaveLength(1);
    store.close();
  });

  it("tracks every superseded version across concurrent store instances", async () => {
    const root = temporaryRoot();
    const space = syntheticSpace(115);
    const now = new Date("2030-01-01T00:02:00.000Z");
    const left = new LocalObjectStore({ root, now: () => now });
    const right = new LocalObjectStore({ root, now: () => now });
    await writeVersion(left, space, [0], true);
    await Promise.all([
      writeVersion(left, space, [1], false),
      writeVersion(right, space, [2], false),
    ]);

    expect(objectFiles(join(root, "objects"))).toHaveLength(3);
    await expect(
      left.collectSupersededObjects({ retiredBefore: now }),
    ).resolves.toEqual({ selected: 2, deleted: 2 });
    expect(objectFiles(join(root, "objects"))).toHaveLength(1);
    left.close();
    right.close();
  });

  it("recovers an expired leased work item after reopening", async () => {
    const root = temporaryRoot();
    const space = syntheticSpace(104);
    const clock = new ManualClock();
    const original = new LocalWorkQueue({ root }, clock);
    await original.schedule(space, desiredWork());
    const first = (
      await original.claim(space, {
        workerId: "worker-one",
        kinds: ["index"],
        limit: 1,
        leaseDurationMs: 1_000,
      })
    )[0];
    expect(first?.attempt).toBe(1);
    original.close();
    clock.advance(1_001);

    const reopened = new LocalWorkQueue({ root }, clock);
    const second = (
      await reopened.claim(space, {
        workerId: "worker-two",
        kinds: ["index"],
        limit: 1,
        leaseDurationMs: 1_000,
      })
    )[0];
    expect(second?.attempt).toBe(2);
    reopened.close();
  });

  it("persists desired scheduled tasks", async () => {
    const root = temporaryRoot();
    const original = new LocalScheduler({ root });
    await original.register([
      {
        id: "connector-scan",
        schedule: { kind: "interval", intervalMs: 60_000 },
        workKind: "connector",
        enabled: true,
        payload: { connectorId: "folder-one" },
      },
    ]);
    original.close();
    const reopened = new LocalScheduler({ root });
    expect(await reopened.listRegistered()).toEqual([
      {
        id: "connector-scan",
        schedule: { kind: "interval", intervalMs: 60_000 },
        workKind: "connector",
        enabled: true,
        payload: { connectorId: "folder-one" },
      },
    ]);
    reopened.close();
  });

  it("reopens monotonic connector checkpoints without crossing spaces", async () => {
    const root = temporaryRoot();
    const left = syntheticSpace(112);
    const right = syntheticSpace(113);
    const original = new LocalConnectorStateStore({ root });
    await original.commit(left, checkpoint(1));
    await original.commit(right, checkpoint(2));
    original.close();

    const reopened = new LocalConnectorStateStore({ root });
    expect((await reopened.load(left, "folder-one"))?.cursor.sequence).toBe(1);
    expect((await reopened.load(right, "folder-one"))?.cursor.sequence).toBe(2);
    await expect(reopened.commit(left, checkpoint(1))).resolves.toBeUndefined();
    await expect(
      reopened.commit(left, { ...checkpoint(1), pageId: "divergent-page" }),
    ).rejects.toThrow("cannot be rewritten");
    await expect(reopened.commit(left, checkpoint(0))).rejects.toThrow(
      "cannot move backwards",
    );
    reopened.close();
  });

  it("rejects shared roots, root links, and linked SQLite files", () => {
    const parent = temporaryRoot();
    const shared = join(parent, "shared");
    mkdirSync(shared, { mode: 0o700 });
    chmodSync(shared, 0o777);
    expect(() => new LocalLedgerStore({ root: shared })).toThrow(
      "not owned and private",
    );
    expect(statSync(shared).mode & 0o777).toBe(0o777);

    const realRoot = join(parent, "real-root");
    mkdirSync(realRoot, { mode: 0o700 });
    const linkedRoot = join(parent, "linked-root");
    symlinkSync(realRoot, linkedRoot);
    expect(() => new LocalLedgerStore({ root: linkedRoot })).toThrow();

    const databaseRoot = join(parent, "database-root");
    mkdirSync(databaseRoot, { mode: 0o700 });
    const outside = join(parent, "outside.sqlite");
    writeFileSync(outside, "not a database", { mode: 0o600 });
    symlinkSync(outside, join(databaseRoot, "cortex.sqlite"));
    expect(() => new LocalLedgerStore({ root: databaseRoot })).toThrow(
      "not owned and private",
    );
  });
});

function temporaryRoot(): string {
  return mkdtempSync(join(tmpdir(), "memory-cortex-local-reopen-"));
}

function factEnvelope(suffix: string, value: string): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: `command-${suffix}`,
    idempotencyKey: `idempotency-${suffix}`,
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "assert-fact",
      fact: {
        entityId: "entity-one",
        path: "/profile",
        attribute: "label",
        value: { type: "string", value },
      },
      provenance: {
        kind: "interactive",
        sourceId: `source-${suffix}`,
        observedAt: "2030-01-01T00:00:00.000Z",
      },
      dedupeFingerprint: `sha256:observation-${suffix}`,
    },
  };
}

function desiredWork() {
  return {
    workId: "restart-work-generation-one",
    operation: "index",
    collection: "facts",
    resourceKey: "fact-one",
    generation: 1,
    payload: { fixture: "restart" },
    maxAttempts: 3,
  } as const;
}

function checkpoint(sequence: number) {
  return {
    connectorId: "folder-one",
    cursor: {
      connectorId: "folder-one",
      position: { sequence },
      sequence,
    },
    pageId: `page-${sequence}`,
    eventCount: 0,
    observedAt: "2030-01-01T00:00:00.000Z",
  } as const;
}

async function writeVersion(
  store: LocalObjectStore,
  space: ReturnType<typeof syntheticSpace>,
  bytes: readonly number[],
  expectedAbsent: boolean,
): Promise<void> {
  const writer = await store.createWriter(space, "online/backup", {
    contentType: "application/octet-stream",
    expectedAbsent,
    metadata: {},
  });
  await writer.write(Uint8Array.from(bytes));
  await writer.commit({
    checksum: `sha256:version-${bytes.join("-")}`,
    uncompressedBytes: bytes.length,
    recordCount: 1,
  });
}

function objectFiles(root: string): string[] {
  const paths: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else paths.push(path);
    }
  };
  visit(root);
  return paths.sort();
}

function expectPrivateTree(root: string): void {
  const visit = (path: string, entries: Dirent[]): void => {
    const mode = statSync(path).mode & 0o777;
    expect(mode & 0o077).toBe(0);
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory())
        visit(child, readdirSync(child, { withFileTypes: true }));
      else expect(statSync(child).mode & 0o077).toBe(0);
    }
  };
  visit(root, readdirSync(root, { withFileTypes: true }));
}
