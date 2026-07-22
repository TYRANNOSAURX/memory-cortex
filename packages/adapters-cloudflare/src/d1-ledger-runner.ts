import {
  FactRecordSchema,
  LedgerCommandEnvelopeSchema,
  LedgerCommandResultSchema,
  assertSpaceContext,
  type FactRecord,
  type Hasher,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type LedgerTransaction,
  type SpaceContext,
} from "@memory-cortex/contracts";
import {
  PortableLedgerCommandExecutor,
  type PortableLedgerChainHead,
  type PortableLedgerCommandSnapshot,
  type PortableLedgerMutationPlan,
} from "@memory-cortex/core";

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "./cloudflare-types.js";
import type { D1LedgerTransactionRunner } from "./d1.js";
import {
  D1_LEDGER_COMMAND_SCHEMA_SQL,
  D1_LEDGER_GUARD_INSERT_SQL,
} from "./d1-ledger-schema.js";

const MAX_TRANSACTION_ATTEMPTS = 64;
const MAX_BATCH_STATEMENTS = 900;

/**
 * D1 documents a 2,000,000-byte maximum SQLite string/BLOB value. Source
 * manifests and desired-work rows duplicate sanitized connector content, so
 * keep a conservative 500,000-byte safety margin for encoding and platform
 * behavior. The check runs before persistence and outside the CAS retry loop.
 */
export const MAX_D1_SERIALIZED_SOURCE_ROW_BYTES = 1_500_000;

export async function initializeD1LedgerCommandSchema(
  database: D1DatabaseLike,
): Promise<void> {
  try {
    await database.exec(D1_LEDGER_COMMAND_SCHEMA_SQL);
  } catch {
    throw new D1LedgerTransactionError();
  }
}

/** Fixed public failure; provider error text never crosses the adapter. */
export class D1LedgerTransactionError extends Error {
  constructor() {
    super("D1 ledger transaction failed");
    this.name = "D1LedgerTransactionError";
  }
}

interface ChainDbRow {
  readonly revision: unknown;
  readonly sequence: unknown;
  readonly hash: unknown;
}

interface CommandDbRow {
  readonly envelope_hash: unknown;
  readonly result_json: unknown;
}

interface FactDbRow {
  readonly fact_id?: unknown;
  readonly fact_json?: unknown;
  readonly is_current?: unknown;
}

/**
 * Production D1 transaction runner. Core owns the transition semantics; this
 * class owns only consistent reads, composite-key persistence, and atomic CAS.
 */
export class CloudflareD1LedgerTransactionRunner implements D1LedgerTransactionRunner {
  readonly #executor: PortableLedgerCommandExecutor;

  constructor(hasher: Pick<Hasher, "digestJson">) {
    this.#executor = new PortableLedgerCommandExecutor(hasher);
  }

  async transact(
    database: D1DatabaseLike,
    space: SpaceContext,
    rawOperation: LedgerTransaction,
  ): Promise<LedgerCommandResult> {
    try {
      assertSpaceContext(space);
      const operation = safeOperation(rawOperation);
      if (operation === null) return invalidTransactionResult();
      const parsedEnvelope = LedgerCommandEnvelopeSchema.safeParse(
        operation.envelope,
      );
      if (!parsedEnvelope.success) {
        return LedgerCommandResultSchema.parse(
          (
            await this.#executor.execute(
              space,
              operation.envelope,
              emptySnapshot(),
            )
          ).result,
        );
      }
      const envelope = parsedEnvelope.data;
      for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
        const snapshot = await loadSnapshot(database, space, envelope);
        const execution = await this.#executor.execute(
          space,
          envelope,
          snapshot,
        );
        if (execution.mutation === null)
          return LedgerCommandResultSchema.parse(execution.result);
        assertSerializedSourceRowBounds(execution.mutation);
        try {
          await persistPlan(database, space, execution.mutation);
          return LedgerCommandResultSchema.parse(execution.result);
        } catch {
          // A failed D1 batch is fully rolled back. Reloading resolves both a
          // chain-head race and a concurrent idempotency-key winner.
        }
      }
      throw new D1LedgerTransactionError();
    } catch (error) {
      if (error instanceof D1LedgerTransactionError) throw error;
      throw new D1LedgerTransactionError();
    }
  }
}

function assertSerializedSourceRowBounds(
  plan: PortableLedgerMutationPlan,
): void {
  for (const row of plan.rows) {
    if (row.kind !== "source-manifest" && row.kind !== "desired-work") continue;
    const bytes = new TextEncoder().encode(
      JSON.stringify(row.payload),
    ).byteLength;
    if (bytes > MAX_D1_SERIALIZED_SOURCE_ROW_BYTES)
      throw new D1LedgerTransactionError();
  }
}

export function createCloudflareD1LedgerTransactionRunner(
  hasher: Pick<Hasher, "digestJson">,
): D1LedgerTransactionRunner {
  return new CloudflareD1LedgerTransactionRunner(hasher);
}

function safeOperation(operation: LedgerTransaction): LedgerTransaction | null {
  if (typeof operation !== "object" || operation === null) return null;
  const record = operation as Readonly<Record<string, unknown>>;
  if (record["type"] !== "apply-command" || !("envelope" in record))
    return null;
  return {
    type: "apply-command",
    envelope: record["envelope"] as LedgerCommandEnvelope,
  };
}

async function loadSnapshot(
  database: D1DatabaseLike,
  space: SpaceContext,
  envelope: LedgerCommandEnvelope,
): Promise<PortableLedgerCommandSnapshot> {
  const command = envelope.command;
  const isFactCommand =
    command.type === "assert-fact" || command.type === "supersede-fact";
  const isRetraction = command.type === "retract-fact";
  const statements = [
    database
      .prepare(
        "SELECT revision, sequence, hash FROM mc_chain_state WHERE space_id = ? LIMIT 1",
      )
      .bind(space.spaceId),
    database
      .prepare(
        "SELECT envelope_hash, result_json FROM mc_command_results WHERE space_id = ? AND idempotency_key = ? LIMIT 1",
      )
      .bind(space.spaceId, envelope.idempotencyKey),
    database
      .prepare(
        "SELECT fact_id FROM mc_facts WHERE ? = 1 AND space_id = ? AND dedupe_fingerprint = ? LIMIT 1",
      )
      .bind(
        isFactCommand ? 1 : 0,
        space.spaceId,
        isFactCommand ? command.dedupeFingerprint : "unused",
      ),
    database
      .prepare(
        "SELECT f.fact_json FROM mc_current_facts c JOIN mc_facts f ON f.space_id = c.space_id AND f.fact_id = c.fact_id WHERE ? = 1 AND c.space_id = ? AND c.entity_id = ? AND c.path = ? AND c.attribute = ? LIMIT 1",
      )
      .bind(
        isFactCommand ? 1 : 0,
        space.spaceId,
        isFactCommand ? command.fact.entityId : "unused",
        isFactCommand ? command.fact.path : "unused",
        isFactCommand ? command.fact.attribute : "unused",
      ),
    database
      .prepare(
        "SELECT f.fact_json, CASE WHEN c.fact_id IS NULL THEN 0 ELSE 1 END AS is_current FROM mc_facts f LEFT JOIN mc_current_facts c ON c.space_id = f.space_id AND c.fact_id = f.fact_id WHERE ? = 1 AND f.space_id = ? AND f.fact_id = ? LIMIT 1",
      )
      .bind(
        isRetraction ? 1 : 0,
        space.spaceId,
        isRetraction ? command.currentFactId : "unused",
      ),
  ];
  const results = await database.batch(statements);
  validateBatch(results, statements.length);

  const chainRow = firstResult<ChainDbRow>(results[0]);
  const commandRow = firstResult<CommandDbRow>(results[1]);
  const duplicateRow = firstResult<FactDbRow>(results[2]);
  const currentRow = firstResult<FactDbRow>(results[3]);
  const selectedRow = firstResult<FactDbRow>(results[4]);
  return {
    head: parseHead(chainRow),
    previousCommand:
      commandRow === null
        ? null
        : {
            envelopeHash: requiredString(commandRow.envelope_hash),
            result: LedgerCommandResultSchema.parse(
              parseStoredJson(commandRow.result_json),
            ),
          },
    duplicateResourceId:
      duplicateRow === null ? null : requiredString(duplicateRow.fact_id),
    logicalCurrentFact: parseFact(currentRow),
    selectedFact: parseFact(selectedRow),
    selectedFactIsCurrent: selectedRow !== null && selectedRow.is_current === 1,
  };
}

async function persistPlan(
  database: D1DatabaseLike,
  space: SpaceContext,
  plan: PortableLedgerMutationPlan,
): Promise<void> {
  const guardId = `${plan.commandResult.commandId}:${plan.commandResult.idempotencyKey}`;
  const statements: D1PreparedStatementLike[] = [
    database
      .prepare(D1_LEDGER_GUARD_INSERT_SQL)
      .bind(
        space.spaceId,
        guardId,
        plan.expectedHead.revision,
        plan.expectedHead.sequence,
        plan.expectedHead.revision,
        plan.expectedHead.hash,
        space.spaceId,
        space.spaceId,
        plan.expectedHead.revision,
        plan.expectedHead.sequence,
        plan.expectedHead.hash,
        plan.expectedHead.sequence,
        plan.expectedHead.hash,
      ),
  ];
  for (const fact of plan.facts) {
    statements.push(
      database
        .prepare(
          "INSERT INTO mc_facts(space_id, fact_id, fact_json, dedupe_fingerprint) VALUES (?, ?, ?, ?)",
        )
        .bind(
          space.spaceId,
          fact.factId,
          JSON.stringify(fact),
          fact.dedupeFingerprint ?? null,
        ),
    );
  }
  for (const row of plan.rows) {
    statements.push(
      database
        .prepare(
          "INSERT INTO mc_ledger_rows(space_id, sequence, kind, payload_json, previous_chain_hash, payload_hash, chain_hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          space.spaceId,
          row.sequence,
          row.kind,
          JSON.stringify(row.payload),
          row.previousChainHash,
          row.payloadHash,
          row.chainHash,
        ),
    );
  }
  for (const current of plan.currentFacts) {
    statements.push(
      database
        .prepare(
          "INSERT INTO mc_current_facts(space_id, entity_id, path, attribute, fact_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(space_id, entity_id, path, attribute) DO UPDATE SET fact_id = excluded.fact_id",
        )
        .bind(
          space.spaceId,
          current.entityId,
          current.path,
          current.attribute,
          current.factId,
        ),
    );
  }
  if (!sameHead(plan.expectedHead, plan.nextHead)) {
    statements.push(chainMutation(database, space.spaceId, plan));
  }
  statements.push(
    database
      .prepare(
        "INSERT INTO mc_command_results(space_id, idempotency_key, command_id, envelope_hash, result_json) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(
        space.spaceId,
        plan.commandResult.idempotencyKey,
        plan.commandResult.commandId,
        plan.commandResult.envelopeHash,
        JSON.stringify(plan.commandResult.result),
      ),
    database
      .prepare(
        "DELETE FROM mc_ledger_transaction_guards WHERE space_id = ? AND guard_id = ?",
      )
      .bind(space.spaceId, guardId),
  );
  if (statements.length > MAX_BATCH_STATEMENTS)
    throw new D1LedgerTransactionError();
  const results = await database.batch(statements);
  validateBatch(results, statements.length);
}

function chainMutation(
  database: D1DatabaseLike,
  spaceId: string,
  plan: PortableLedgerMutationPlan,
): D1PreparedStatementLike {
  if (plan.expectedHead.sequence === 0) {
    return database
      .prepare(
        "INSERT INTO mc_chain_state(space_id, revision, sequence, hash) VALUES (?, ?, ?, ?)",
      )
      .bind(
        spaceId,
        plan.nextHead.revision,
        plan.nextHead.sequence,
        plan.nextHead.hash,
      );
  }
  return database
    .prepare(
      "UPDATE mc_chain_state SET revision = ?, sequence = ?, hash = ? WHERE space_id = ? AND revision IS ? AND sequence = ? AND hash IS ?",
    )
    .bind(
      plan.nextHead.revision,
      plan.nextHead.sequence,
      plan.nextHead.hash,
      spaceId,
      plan.expectedHead.revision,
      plan.expectedHead.sequence,
      plan.expectedHead.hash,
    );
}

function validateBatch(
  results: readonly D1ResultLike[] | undefined,
  expectedLength: number,
): void {
  if (
    results === undefined ||
    results.length !== expectedLength ||
    results.some((result) => result.success !== true)
  ) {
    throw new D1LedgerTransactionError();
  }
}

function firstResult<T>(result: D1ResultLike | undefined): T | null {
  if (result?.success !== true) throw new D1LedgerTransactionError();
  const row = result.results?.[0];
  return row === undefined ? null : (row as T);
}

function parseHead(row: ChainDbRow | null): PortableLedgerChainHead {
  if (row === null)
    return Object.freeze({ revision: null, sequence: 0, hash: null });
  if (
    (typeof row.revision !== "string" && row.revision !== null) ||
    typeof row.sequence !== "number" ||
    !Number.isSafeInteger(row.sequence) ||
    (typeof row.hash !== "string" && row.hash !== null)
  ) {
    throw new D1LedgerTransactionError();
  }
  return Object.freeze({
    revision: row.revision,
    sequence: row.sequence,
    hash: row.hash,
  });
}

function parseFact(row: FactDbRow | null): FactRecord | null {
  if (row === null) return null;
  return FactRecordSchema.parse(parseStoredJson(row.fact_json));
}

function parseStoredJson(value: unknown): unknown {
  if (typeof value !== "string") throw new D1LedgerTransactionError();
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new D1LedgerTransactionError();
  }
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0)
    throw new D1LedgerTransactionError();
  return value;
}

function sameHead(
  left: PortableLedgerChainHead,
  right: PortableLedgerChainHead,
): boolean {
  return (
    left.revision === right.revision &&
    left.sequence === right.sequence &&
    left.hash === right.hash
  );
}

function emptySnapshot(): PortableLedgerCommandSnapshot {
  return Object.freeze({
    head: Object.freeze({ revision: null, sequence: 0, hash: null }),
    previousCommand: null,
    duplicateResourceId: null,
    logicalCurrentFact: null,
    selectedFact: null,
    selectedFactIsCurrent: false,
  });
}

function invalidTransactionResult(): LedgerCommandResult {
  return LedgerCommandResultSchema.parse({
    protocolVersion: 1,
    status: "rejected",
    commandId: "invalid-command",
    error: {
      protocolVersion: 1,
      code: "invalid_request",
      message: "Ledger transaction is invalid",
      retryable: false,
    },
  });
}
