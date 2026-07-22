import { env } from "cloudflare:test";
import {
  createSpaceContext,
  type Clock,
  type Hasher,
  type IdGenerator,
  type IncrementalHasher,
  type JsonValue,
  type LedgerCommandEnvelope,
  type SingleWriter,
} from "@memory-cortex/contracts";
import { ledgerConformance } from "@memory-cortex/conformance";
import { LedgerApplicationService } from "@memory-cortex/core";
import { beforeAll, describe, expect, it } from "vitest";

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
  D1Value,
} from "../../src/cloudflare-types.js";
import { D1LedgerStore } from "../../src/d1.js";
import { D1_LEDGER_GUARD_INSERT_SQL } from "../../src/d1-ledger-schema.js";
import {
  CloudflareD1LedgerTransactionRunner,
  D1LedgerTransactionError,
  initializeD1LedgerCommandSchema,
} from "../../src/d1-ledger-runner.js";
import { createD1DurableWriterRunner } from "../../src/durable-writer.js";

class WebCryptoHasher implements Hasher {
  create(): IncrementalHasher {
    const chunks: Uint8Array[] = [];
    return {
      update(chunk: Uint8Array): void {
        chunks.push(Uint8Array.from(chunk));
      },
      async digest(): Promise<string> {
        const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
        const joined = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          joined.set(chunk, offset);
          offset += chunk.length;
        }
        return digestBytes(joined);
      },
    };
  }

  async digestJson(value: JsonValue): Promise<string> {
    return digestBytes(new TextEncoder().encode(canonicalJson(value)));
  }
}

class FixedClock implements Clock {
  now(): Date {
    return new Date("2031-01-01T00:00:00.000Z");
  }

  async sleep(): Promise<void> {}
}

class SequenceIds implements IdGenerator {
  static #next = 0;

  generate(kind: string): string {
    SequenceIds.#next += 1;
    return `${kind}:workerd:${SequenceIds.#next}`;
  }
}

class TaggedD1Statement implements D1PreparedStatementLike {
  constructor(
    readonly query: string,
    readonly inner: D1PreparedStatementLike,
  ) {}

  bind(...values: readonly D1Value[]): D1PreparedStatementLike {
    return new TaggedD1Statement(this.query, this.inner.bind(...values));
  }

  first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    return this.inner.first<T>(column);
  }

  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    return this.inner.all<T>();
  }

  run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    return this.inner.run<T>();
  }

  raw<T = unknown[]>(options?: {
    readonly columnNames?: boolean;
  }): Promise<T[]> {
    return this.inner.raw<T>(options);
  }
}

/** Injects one late constraint failure into the runner's first write batch. */
class FailOnceCommitDatabase implements D1DatabaseLike {
  #failed = false;

  constructor(private readonly inner: D1DatabaseLike) {}

  prepare(query: string): D1PreparedStatementLike {
    return new TaggedD1Statement(query, this.inner.prepare(query));
  }

  async batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatementLike[],
  ): Promise<readonly D1ResultLike<T>[]> {
    const tagged = statements.map((statement) => {
      if (!(statement instanceof TaggedD1Statement))
        throw new Error("untagged synthetic statement");
      return statement;
    });
    const inner = tagged.map((statement) => statement.inner);
    if (
      !this.#failed &&
      tagged.some((statement) =>
        statement.query.includes("mc_ledger_transaction_guards"),
      )
    ) {
      this.#failed = true;
      const duplicate = this.inner.prepare(
        "INSERT INTO mc_chain_state(space_id, revision, sequence, hash) VALUES ('forced-mid-operation', NULL, -1, NULL)",
      );
      inner.push(duplicate, duplicate);
    }
    return this.inner.batch<T>(inner);
  }

  exec(query: string): Promise<{
    readonly count: number;
    readonly duration: number;
  }> {
    return this.inner.exec(query);
  }
}

/** Simulates a Worker losing the response after D1 durably commits a batch. */
class CommitThenThrowDatabase implements D1DatabaseLike {
  #throwAfterCommit = true;

  constructor(private readonly inner: D1DatabaseLike) {}

  prepare(query: string): D1PreparedStatementLike {
    return this.inner.prepare(query);
  }

  async batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatementLike[],
  ): Promise<readonly D1ResultLike<T>[]> {
    const result = await this.inner.batch<T>(statements);
    if (this.#throwAfterCommit) {
      this.#throwAfterCommit = false;
      throw new Error("synthetic response loss after commit");
    }
    return result;
  }

  exec(query: string): Promise<{
    readonly count: number;
    readonly duration: number;
  }> {
    return this.inner.exec(query);
  }
}

const hasher = new WebCryptoHasher();
const runner = new CloudflareD1LedgerTransactionRunner(hasher);

function createLedgerPair() {
  const ledger = new D1LedgerStore(env.CONTEXT_ATTESTATIONS, runner, []);
  const writer: SingleWriter = createD1DurableWriterRunner(
    env.CONTEXT_ATTESTATIONS,
    runner,
  );
  return { ledger, writer };
}

function guardStatement(
  spaceId: string,
  guardId: string,
  revision: string | null,
  sequence: number,
  hash: string | null,
): ReturnType<typeof env.CONTEXT_ATTESTATIONS.prepare> {
  return env.CONTEXT_ATTESTATIONS.prepare(D1_LEDGER_GUARD_INSERT_SQL).bind(
    spaceId,
    guardId,
    revision,
    sequence,
    revision,
    hash,
    spaceId,
    spaceId,
    revision,
    sequence,
    hash,
    sequence,
    hash,
  );
}

beforeAll(async () => {
  await initializeD1LedgerCommandSchema(env.CONTEXT_ATTESTATIONS);
  await env.CONTEXT_ATTESTATIONS.batch([
    env.CONTEXT_ATTESTATIONS.prepare(
      "DELETE FROM mc_ledger_transaction_guards",
    ),
    env.CONTEXT_ATTESTATIONS.prepare("DELETE FROM mc_command_results"),
    env.CONTEXT_ATTESTATIONS.prepare("DELETE FROM mc_current_facts"),
    env.CONTEXT_ATTESTATIONS.prepare("DELETE FROM mc_ledger_rows"),
    env.CONTEXT_ATTESTATIONS.prepare("DELETE FROM mc_chain_state"),
    env.CONTEXT_ATTESTATIONS.prepare("DELETE FROM mc_facts"),
  ]);
});

describe("real D1 ledger reference conformance", () => {
  for (const contractCase of ledgerConformance({
    digestJson: (value) => hasher.digestJson(value),
    create: createLedgerPair,
  })) {
    it(contractCase.name, contractCase.run);
  }
});

describe("real D1 ledger atomicity and adversarial concurrency", () => {
  it("atomically couples migration statements and markers and recovers a lost response", async () => {
    await env.CONTEXT_ATTESTATIONS.exec(
      "DROP TABLE IF EXISTS phase41_atomic_migration",
    );
    await env.CONTEXT_ATTESTATIONS.exec(
      "DROP TABLE IF EXISTS mc_schema_migrations",
    );

    const failing = new D1LedgerStore(env.CONTEXT_ATTESTATIONS, runner, [
      {
        id: "phase41-failing-v1",
        checksum: "sha256:phase41-failing-v1",
        statements: [
          "CREATE TABLE phase41_atomic_migration(id TEXT PRIMARY KEY) STRICT",
          "INSERT INTO phase41_missing_table(id) VALUES ('must-rollback')",
        ],
      },
    ]);
    await expect(
      failing.migrate({
        fromVersion: 0,
        toVersion: 1,
        steps: [
          {
            id: "phase41-failing-v1",
            checksum: "sha256:phase41-failing-v1",
          },
        ],
      }),
    ).rejects.toThrow("D1 migration failed");
    const rolledBackTable = await env.CONTEXT_ATTESTATIONS.prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'phase41_atomic_migration'",
    ).first<{ readonly count: number }>();
    const rolledBackMarker = await env.CONTEXT_ATTESTATIONS.prepare(
      "SELECT COUNT(*) AS count FROM mc_schema_migrations",
    ).first<{ readonly count: number }>();
    expect(rolledBackTable?.count).toBe(0);
    expect(rolledBackMarker?.count).toBe(0);

    const definition = {
      id: "phase41-valid-v1",
      checksum: "sha256:phase41-valid-v1",
      statements: [
        "CREATE TABLE phase41_atomic_migration(id TEXT PRIMARY KEY) STRICT",
      ],
    } as const;
    const plan = {
      fromVersion: 0,
      toVersion: 1,
      steps: [{ id: definition.id, checksum: definition.checksum }],
    };
    const responseLoss = new D1LedgerStore(
      new CommitThenThrowDatabase(env.CONTEXT_ATTESTATIONS),
      runner,
      [definition],
    );
    await expect(responseLoss.migrate(plan)).rejects.toThrow(
      "D1 migration failed",
    );

    const recovered = new D1LedgerStore(env.CONTEXT_ATTESTATIONS, runner, [
      definition,
    ]);
    await expect(recovered.migrate(plan)).resolves.toEqual({
      fromVersion: 0,
      toVersion: 1,
      appliedStepIds: [definition.id],
    });
    const committed = await env.CONTEXT_ATTESTATIONS.prepare(
      "SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'phase41_atomic_migration') AS table_count, (SELECT COUNT(*) FROM mc_schema_migrations WHERE version = 1 AND step_id = ? AND checksum = ?) AS marker_count",
    )
      .bind(definition.id, definition.checksum)
      .first<{
        readonly table_count: number;
        readonly marker_count: number;
      }>();
    expect(committed).toEqual({ table_count: 1, marker_count: 1 });
    await expect(
      recovered.migrate({
        ...plan,
        steps: [{ id: definition.id, checksum: "sha256:tampered" }],
      }),
    ).rejects.toThrow("D1 migration failed");
  });

  it("rolls back earlier writes when a later batch statement fails", async () => {
    const spaceId = `spc-v1:${"a".repeat(64)}`;
    await expect(
      env.CONTEXT_ATTESTATIONS.batch([
        guardStatement(spaceId, "forced-failure", null, 0, null),
        env.CONTEXT_ATTESTATIONS.prepare(
          "INSERT INTO mc_command_results(space_id, idempotency_key, command_id, envelope_hash, result_json) VALUES (?, ?, ?, ?, ?)",
        ).bind(
          spaceId,
          "rolled-back",
          "rolled-back",
          "sha256:rolled-back",
          "{}",
        ),
        env.CONTEXT_ATTESTATIONS.prepare(
          "INSERT INTO mc_chain_state(space_id, revision, sequence, hash) VALUES (?, NULL, -1, NULL)",
        ).bind(spaceId),
        env.CONTEXT_ATTESTATIONS.prepare(
          "INSERT INTO mc_chain_state(space_id, revision, sequence, hash) VALUES (?, NULL, -1, NULL)",
        ).bind(spaceId),
      ]),
    ).rejects.toThrow();
    const result = await env.CONTEXT_ATTESTATIONS.prepare(
      "SELECT COUNT(*) AS count FROM mc_command_results WHERE space_id = ?",
    )
      .bind(spaceId)
      .first<{ readonly count: number }>();
    expect(result?.count).toBe(0);
  });

  it("rejects a stale guard and leaves no guard residue", async () => {
    const spaceId = `spc-v1:${"b".repeat(64)}`;
    await env.CONTEXT_ATTESTATIONS.prepare(
      "INSERT INTO mc_chain_state(space_id, revision, sequence, hash) VALUES (?, ?, ?, ?)",
    )
      .bind(spaceId, "revision:1", 1, "sha256:head-one")
      .run();
    await expect(
      env.CONTEXT_ATTESTATIONS.batch([
        guardStatement(spaceId, "stale", "revision:0", 0, "sha256:stale"),
        env.CONTEXT_ATTESTATIONS.prepare(
          "INSERT INTO mc_command_results(space_id, idempotency_key, command_id, envelope_hash, result_json) VALUES (?, ?, ?, ?, ?)",
        ).bind(spaceId, "must-not-land", "must-not-land", "sha256:none", "{}"),
      ]),
    ).rejects.toThrow();
    const count = await env.CONTEXT_ATTESTATIONS.prepare(
      "SELECT COUNT(*) AS count FROM mc_ledger_transaction_guards WHERE space_id = ?",
    )
      .bind(spaceId)
      .first<{ readonly count: number }>();
    expect(count?.count).toBe(0);
  });

  it("commits twenty parallel writes as one un-forked chain", async () => {
    const space = createSpaceContext({
      spaceId: `spc-v1:${"c".repeat(64)}`,
      principalId: "parallel-writer",
      authority: "interactive",
      capabilities: ["memory:read", "memory:write"],
    });
    const { ledger, writer } = createLedgerPair();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        writer.submit(space, factEnvelope(`parallel-${index}`, index)),
      ),
    );
    expect(results.every((result) => result.status === "applied")).toBe(true);
    const rows = [];
    for await (const row of ledger.scan(space, { limit: 100 })) rows.push(row);
    expect(rows).toHaveLength(20);
    expect(rows.map((row) => row.sequence)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
    for (let index = 1; index < rows.length; index += 1) {
      expect(rows[index]?.previousChainHash).toBe(rows[index - 1]?.chainHash);
    }
    const head = await ledger.read(space, { type: "get-chain-head" });
    expect(head).toMatchObject({
      type: "chain-head",
      sequence: 20,
      revision: expect.stringMatching(/^revision:[a-f0-9]{64}:20$/u),
      hash: rows.at(-1)?.chainHash,
    });
  });

  it("persists session-miner promotion, supersession, and retraction lineage", async () => {
    const spaceId = `spc-v1:${"e".repeat(64)}`;
    const { ledger, writer } = createLedgerPair();
    const sessionMiner = new LedgerApplicationService({
      space: createSpaceContext({
        spaceId,
        principalId: "session-miner",
        authority: "session-miner",
        capabilities: ["memory:write"],
      }),
      ledger,
      writer,
      hasher,
      clock: new FixedClock(),
      ids: new SequenceIds(),
    });
    const source = await sessionMiner.assertFact(
      {
        entityId: "entity-promotion",
        path: "/profile",
        attribute: "label",
        value: { type: "string", value: "mined" },
      },
      {
        kind: "session",
        sourceId: "session-source",
        observedAt: "2031-01-01T00:00:00.000Z",
      },
    );
    expect(source.status).toBe("applied");
    if (source.status !== "applied") return;

    const interactive = new LedgerApplicationService({
      space: createSpaceContext({
        spaceId,
        principalId: "interactive-promoter",
        authority: "interactive",
        capabilities: ["memory:read", "memory:write", "memory:promote"],
      }),
      ledger,
      writer,
      hasher,
      clock: new FixedClock(),
      ids: new SequenceIds(),
    });
    const promoted = await interactive.promoteFact(
      source.generatedResourceIds[0] ?? "missing",
    );
    expect(promoted.status).toBe("applied");
    if (promoted.status !== "applied") return;
    const promotedId = promoted.generatedResourceIds[0] ?? "missing";
    const promotedFact = await interactive.getFact(promotedId);
    expect(promotedFact).toMatchObject({
      authority: "interactive",
      replacesFactId: source.generatedResourceIds[0],
      provenance: {
        kind: "promotion",
        parentFactId: source.generatedResourceIds[0],
      },
    });

    const superseded = await interactive.supersedeFact(
      promotedId,
      {
        entityId: "entity-promotion",
        path: "/profile",
        attribute: "label",
        value: { type: "string", value: "edited" },
      },
      {
        kind: "interactive",
        sourceId: "interactive-edit",
        observedAt: "2031-01-01T00:00:00.000Z",
      },
    );
    expect(superseded.status).toBe("applied");
    if (superseded.status !== "applied") return;
    const supersededId = superseded.generatedResourceIds[0] ?? "missing";
    const retracted = await interactive.retractFact(
      supersededId,
      "synthetic-retirement",
      {
        kind: "interactive",
        sourceId: "interactive-retract",
        observedAt: "2031-01-01T00:00:00.000Z",
      },
    );
    expect(retracted.status).toBe("applied");
    const current = await interactive.getCurrentFact(
      "entity-promotion",
      "/profile",
      "label",
    );
    expect(current).toMatchObject({
      tombstone: true,
      value: null,
      replacesFactId: supersededId,
      authority: "interactive",
    });
    expect((await interactive.getChainHead()).sequence).toBe(4);
  });

  it("returns only the fixed adapter error after a missing-schema failure", async () => {
    const missingDatabase = {
      prepare: env.CONTEXT_ATTESTATIONS.prepare.bind(env.CONTEXT_ATTESTATIONS),
      batch: async () => {
        throw new Error("provider-secret-canary");
      },
      exec: env.CONTEXT_ATTESTATIONS.exec.bind(env.CONTEXT_ATTESTATIONS),
    };
    const space = createSpaceContext({
      spaceId: `spc-v1:${"d".repeat(64)}`,
      principalId: "fixed-error",
      authority: "interactive",
      capabilities: ["memory:write"],
    });
    await expect(
      runner.transact(missingDatabase, space, {
        type: "apply-command",
        envelope: factEnvelope("fixed-error", 1),
      }),
    ).rejects.toEqual(new D1LedgerTransactionError());
  });

  it("retries a rolled-back mid-operation failure and commits exactly once", async () => {
    const database = new FailOnceCommitDatabase(env.CONTEXT_ATTESTATIONS);
    const ledger = new D1LedgerStore(database, runner, []);
    const writer = createD1DurableWriterRunner(database, runner);
    const space = createSpaceContext({
      spaceId: `spc-v1:${"f".repeat(64)}`,
      principalId: "failure-retry",
      authority: "interactive",
      capabilities: ["memory:read", "memory:write"],
    });
    await expect(
      writer.submit(space, factEnvelope("failure-retry", 99)),
    ).resolves.toMatchObject({ status: "applied", chainSequence: 1 });
    const rows = [];
    for await (const row of ledger.scan(space, { limit: 10 })) rows.push(row);
    expect(rows).toHaveLength(1);
    const persisted = await ledger.read(space, {
      type: "get-command-result",
      idempotencyKey: "idempotency-failure-retry",
    });
    expect(persisted).toMatchObject({
      type: "command-result",
      result: { status: "applied", chainSequence: 1 },
    });
    const residue = await env.CONTEXT_ATTESTATIONS.prepare(
      "SELECT (SELECT COUNT(*) FROM mc_chain_state WHERE space_id = 'forced-mid-operation') AS forced_count, (SELECT COUNT(*) FROM mc_ledger_transaction_guards WHERE space_id = ?) AS guard_count",
    )
      .bind(space.spaceId)
      .first<{
        readonly forced_count: number;
        readonly guard_count: number;
      }>();
    expect(residue).toEqual({ forced_count: 0, guard_count: 0 });
  });
});

function factEnvelope(suffix: string, index: number): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: `command-${suffix}`,
    idempotencyKey: `idempotency-${suffix}`,
    issuedAt: "2031-01-01T00:00:00.000Z",
    command: {
      type: "assert-fact",
      fact: {
        entityId: `entity-${index}`,
        path: "/parallel",
        attribute: "value",
        value: { type: "number", value: index },
      },
      provenance: {
        kind: "interactive",
        sourceId: `source-${suffix}`,
        observedAt: "2031-01-01T00:00:00.000Z",
      },
      dedupeFingerprint: `sha256:parallel-${index}`,
    },
  };
}

async function digestBytes(value: Uint8Array): Promise<string> {
  const copied = new Uint8Array(value.byteLength);
  copied.set(value);
  const bytes = await crypto.subtle.digest("SHA-256", copied.buffer);
  return `sha256:${Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}
