import {
  FactRecordSchema,
  LedgerCommandResultSchema,
  LedgerReadResultSchema,
  LedgerRowSchema,
  LedgerScanSchema,
  LexicalMutationSchema,
  LexicalDocumentSchema,
  LexicalQuerySchema,
  MigrationPlanSchema,
  assertSpaceContext,
  type LedgerCommandResult,
  type LedgerRead,
  type LedgerReadResult,
  type LedgerRow,
  type LedgerScan,
  type LedgerStore,
  type LedgerTransaction,
  type JsonValue,
  type LexicalDocument,
  type LexicalHit,
  type LexicalMutation,
  type LexicalQuery,
  type LexicalStore,
  type MigrationPlan,
  type MigrationResult,
  type SpaceContext,
} from "@memory-cortex/contracts";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
} from "./cloudflare-types.js";
import { D1_LEDGER_COMMAND_SCHEMA_SQL } from "./d1-ledger-schema.js";
import { parseJson } from "./util.js";
import { CLOUDFLARE_SECRET_SCHEMA_SQL } from "./secrets.js";

export const CLOUDFLARE_BASE_SCHEMA_SQL = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS mc_schema_migrations (
  version INTEGER PRIMARY KEY,
  step_id TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL
);
${D1_LEDGER_COMMAND_SCHEMA_SQL}
CREATE TABLE IF NOT EXISTS mc_lexical_documents (
  space_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT,
  body TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  generation INTEGER NOT NULL,
  PRIMARY KEY (space_id, document_id)
);
CREATE VIRTUAL TABLE IF NOT EXISTS mc_lexical_fts USING fts5(
  space_id UNINDEXED,
  document_id UNINDEXED,
  title,
  body,
  tokenize = 'unicode61'
);
CREATE TABLE IF NOT EXISTS mc_lexical_rebuild_documents (
  rebuild_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT,
  body TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  generation INTEGER NOT NULL,
  PRIMARY KEY (rebuild_id, space_id, document_id)
);
${CLOUDFLARE_SECRET_SCHEMA_SQL}
`;

export interface D1MigrationDefinition {
  readonly id: string;
  readonly checksum: string;
  /** One D1 prepared statement per entry; applied with its marker in batch(). */
  readonly statements: readonly string[];
}

interface D1MigrationRow {
  readonly version: number;
  readonly step_id: string;
  readonly checksum: string;
}

const MAX_D1_MIGRATION_BATCH_STATEMENTS = 40;
const MAX_D1_MIGRATION_STATEMENT_BYTES = 100_000;

export class D1MigrationError extends Error {
  constructor() {
    super("D1 migration failed");
    this.name = "D1MigrationError";
  }
}

export interface D1LedgerTransactionRunner {
  transact(
    database: D1DatabaseLike,
    space: SpaceContext,
    operation: LedgerTransaction,
  ): Promise<LedgerCommandResult>;
}

interface JsonRow {
  readonly fact_json?: string;
  readonly result_json?: string;
}

interface ChainRow {
  readonly revision: string | null;
  readonly sequence: number;
  readonly hash: string | null;
}

interface LedgerDbRow {
  readonly sequence: number;
  readonly kind: LedgerRow["kind"];
  readonly payload_json: string;
  readonly previous_chain_hash: string | null;
  readonly payload_hash: string;
  readonly chain_hash: string;
}

export class D1LedgerStore implements LedgerStore {
  readonly #database: D1DatabaseLike;
  readonly #transactionRunner: D1LedgerTransactionRunner;
  readonly #migrations: ReadonlyMap<string, D1MigrationDefinition>;

  constructor(
    database: D1DatabaseLike,
    transactionRunner: D1LedgerTransactionRunner,
    migrations: readonly D1MigrationDefinition[],
  ) {
    this.#database = database;
    this.#transactionRunner = transactionRunner;
    this.#migrations = new Map(
      migrations.map((migration) => [
        migration.id,
        Object.freeze({
          ...migration,
          statements: Object.freeze([...migration.statements]),
        }),
      ]),
    );
    if (this.#migrations.size !== migrations.length)
      throw new TypeError("D1 migration IDs must be unique");
  }

  async read(
    space: SpaceContext,
    operation: LedgerRead,
  ): Promise<LedgerReadResult> {
    assertSpaceContext(space);
    switch (operation.type) {
      case "get-fact": {
        const row = await this.#database
          .prepare(
            "SELECT fact_json FROM mc_facts WHERE space_id = ? AND fact_id = ? LIMIT 1",
          )
          .bind(space.spaceId, operation.factId)
          .first<JsonRow>();
        return LedgerReadResultSchema.parse({
          type: "fact",
          fact: row?.fact_json
            ? FactRecordSchema.parse(parseJson(row.fact_json, "fact_json"))
            : null,
        });
      }
      case "get-current-fact": {
        const row = await this.#database
          .prepare(
            `
          SELECT f.fact_json
          FROM mc_current_facts c
          JOIN mc_facts f ON f.space_id = c.space_id AND f.fact_id = c.fact_id
          WHERE c.space_id = ? AND c.entity_id = ? AND c.path = ? AND c.attribute = ?
          LIMIT 1
        `,
          )
          .bind(
            space.spaceId,
            operation.entityId,
            operation.path,
            operation.attribute,
          )
          .first<JsonRow>();
        return LedgerReadResultSchema.parse({
          type: "fact",
          fact: row?.fact_json
            ? FactRecordSchema.parse(parseJson(row.fact_json, "fact_json"))
            : null,
        });
      }
      case "get-chain-head": {
        const row = await this.#database
          .prepare(
            "SELECT revision, sequence, hash FROM mc_chain_state WHERE space_id = ? LIMIT 1",
          )
          .bind(space.spaceId)
          .first<ChainRow>();
        return LedgerReadResultSchema.parse({
          type: "chain-head",
          revision: row?.revision ?? null,
          sequence: row?.sequence ?? 0,
          hash: row?.hash ?? null,
        });
      }
      case "get-command-result": {
        const row = await this.#database
          .prepare(
            "SELECT result_json FROM mc_command_results WHERE space_id = ? AND idempotency_key = ? LIMIT 1",
          )
          .bind(space.spaceId, operation.idempotencyKey)
          .first<JsonRow>();
        return LedgerReadResultSchema.parse({
          type: "command-result",
          result: row?.result_json
            ? LedgerCommandResultSchema.parse(
                parseJson(row.result_json, "result_json"),
              )
            : null,
        });
      }
    }
  }

  async transact(
    space: SpaceContext,
    operation: LedgerTransaction,
  ): Promise<LedgerCommandResult> {
    assertSpaceContext(space);
    return LedgerCommandResultSchema.parse(
      await this.#transactionRunner.transact(this.#database, space, operation),
    );
  }

  async *scan(
    space: SpaceContext,
    rawRequest: LedgerScan,
  ): AsyncIterable<LedgerRow> {
    assertSpaceContext(space);
    const request = LedgerScanSchema.parse(rawRequest);
    const kinds = request.kinds ?? [];
    const predicates = ["space_id = ?", "sequence > ?"];
    const values: (number | string)[] = [
      space.spaceId,
      request.afterSequence ?? 0,
    ];
    if (kinds.length > 0) {
      predicates.push(`kind IN (${kinds.map(() => "?").join(",")})`);
      values.push(...kinds);
    }
    values.push(request.limit);
    const result = await this.#database
      .prepare(
        `
      SELECT sequence, kind, payload_json, previous_chain_hash, payload_hash, chain_hash
      FROM mc_ledger_rows
      WHERE ${predicates.join(" AND ")}
      ORDER BY sequence ASC
      LIMIT ?
    `,
      )
      .bind(...values)
      .all<LedgerDbRow>();
    if (!result.success) throw new Error("D1 ledger scan failed");
    for (const row of result.results ?? []) {
      yield LedgerRowSchema.parse({
        sequence: row.sequence,
        kind: row.kind,
        payload: parseJson(row.payload_json, "payload_json"),
        previousChainHash: row.previous_chain_hash,
        payloadHash: row.payload_hash,
        chainHash: row.chain_hash,
      });
    }
  }

  async migrate(rawPlan: MigrationPlan): Promise<MigrationResult> {
    const plan = MigrationPlanSchema.parse(rawPlan);
    try {
      const initialized = await this.#database
        .prepare(
          "CREATE TABLE IF NOT EXISTS mc_schema_migrations (version INTEGER PRIMARY KEY, step_id TEXT NOT NULL UNIQUE, checksum TEXT NOT NULL)",
        )
        .run();
      if (!initialized.success) throw new D1MigrationError();
    } catch {
      throw new D1MigrationError();
    }
    const before = await this.#migrationRows();
    const currentVersion = before.length;
    if (currentVersion === plan.toVersion) {
      assertMigrationPlanMarkers(plan, before);
      return migrationResult(plan);
    }
    if (currentVersion !== plan.fromVersion) {
      throw new Error(
        `D1 schema version mismatch: expected ${plan.fromVersion}, found ${currentVersion}`,
      );
    }
    const statements: D1PreparedStatementLike[] = [];
    for (const [index, step] of plan.steps.entries()) {
      const migration = this.#migrations.get(step.id);
      if (
        migration === undefined ||
        migration.checksum !== step.checksum ||
        migration.statements.length === 0
      ) {
        throw new TypeError(
          `D1 migration '${step.id}' is missing or has a checksum mismatch`,
        );
      }
      for (const sql of migration.statements) {
        assertD1MigrationStatement(sql);
        statements.push(this.#database.prepare(sql));
      }
      const version = plan.fromVersion + index + 1;
      statements.push(
        this.#database
          .prepare(
            "INSERT INTO mc_schema_migrations(version, step_id, checksum) VALUES (?, ?, ?)",
          )
          .bind(version, step.id, step.checksum),
      );
    }
    if (statements.length > MAX_D1_MIGRATION_BATCH_STATEMENTS) {
      throw new TypeError("D1 migration plan exceeds the atomic batch budget");
    }
    try {
      // Cloudflare documents D1 batch() as a transaction: any statement
      // failure rolls back every schema statement and marker in this plan.
      const results = await this.#database.batch(statements);
      if (
        results.length !== statements.length ||
        results.some(({ success }) => !success)
      ) {
        throw new D1MigrationError();
      }
    } catch {
      throw new D1MigrationError();
    }
    const after = await this.#migrationRows();
    assertMigrationPlanMarkers(plan, after);
    return migrationResult(plan);
  }

  async #migrationRows(): Promise<readonly D1MigrationRow[]> {
    const result = await this.#database
      .prepare(
        "SELECT version, step_id, checksum FROM mc_schema_migrations ORDER BY version ASC",
      )
      .all<D1MigrationRow>();
    if (!result.success || !Array.isArray(result.results)) {
      throw new D1MigrationError();
    }
    const rows = [...result.results];
    const stepIds = new Set<string>();
    for (const [index, row] of rows.entries()) {
      if (
        row.version !== index + 1 ||
        typeof row.step_id !== "string" ||
        row.step_id.length === 0 ||
        row.step_id.length > 512 ||
        stepIds.has(row.step_id) ||
        typeof row.checksum !== "string" ||
        row.checksum.length < 3 ||
        row.checksum.length > 256
      ) {
        throw new D1MigrationError();
      }
      stepIds.add(row.step_id);
    }
    return Object.freeze(rows);
  }
}

function assertD1MigrationStatement(sql: string): void {
  if (
    typeof sql !== "string" ||
    sql.trim().length === 0 ||
    sql.includes("\0") ||
    new TextEncoder().encode(sql).byteLength > MAX_D1_MIGRATION_STATEMENT_BYTES
  ) {
    throw new TypeError("D1 migration statement is invalid");
  }
}

function assertMigrationPlanMarkers(
  plan: MigrationPlan,
  rows: readonly D1MigrationRow[],
): void {
  if (rows.length !== plan.toVersion) {
    throw new D1MigrationError();
  }
  for (const [index, step] of plan.steps.entries()) {
    const marker = rows[plan.fromVersion + index];
    if (
      marker?.version !== plan.fromVersion + index + 1 ||
      marker.step_id !== step.id ||
      marker.checksum !== step.checksum
    ) {
      throw new D1MigrationError();
    }
  }
}

function migrationResult(plan: MigrationPlan): MigrationResult {
  return Object.freeze({
    fromVersion: plan.fromVersion,
    toVersion: plan.toVersion,
    appliedStepIds: plan.steps.map(({ id }) => id),
  });
}

interface LexicalDbRow {
  readonly document_id: string;
  readonly metadata_json: string;
  readonly score: number;
}

function tokenizeQuery(query: string): string[] {
  return [
    ...new Set(
      query
        .normalize("NFKC")
        .toLocaleLowerCase("en-US")
        .match(/[\p{L}\p{N}_-]+/gu) ?? [],
    ),
  ];
}

function ftsExpression(tokens: readonly string[]): string {
  return tokens
    .map((token) => `"${token.replaceAll('"', '""')}"`)
    .join(" AND ");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function metadataMatches(
  metadata: Readonly<Record<string, unknown>>,
  filter: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return Object.entries(filter ?? {}).every(
    ([key, value]) =>
      Object.hasOwn(metadata, key) &&
      stableJson(metadata[key]) === stableJson(value),
  );
}

export class D1LexicalStore implements LexicalStore {
  readonly #database: D1DatabaseLike;
  readonly #maxDocumentsPerMutation: number;

  constructor(
    database: D1DatabaseLike,
    options?: { readonly maxDocumentsPerMutation?: number },
  ) {
    this.#database = database;
    this.#maxDocumentsPerMutation = options?.maxDocumentsPerMutation ?? 25;
    if (
      !Number.isInteger(this.#maxDocumentsPerMutation) ||
      this.#maxDocumentsPerMutation < 1
    ) {
      throw new RangeError(
        "maxDocumentsPerMutation must be a positive integer",
      );
    }
  }

  async apply(
    space: SpaceContext,
    rawMutation: LexicalMutation,
  ): Promise<void> {
    assertSpaceContext(space);
    const mutation = LexicalMutationSchema.parse(rawMutation);
    const count =
      mutation.type === "upsert"
        ? mutation.documents.length
        : mutation.ids.length;
    if (count > this.#maxDocumentsPerMutation) {
      throw new RangeError(
        `D1 lexical mutations are limited to ${this.#maxDocumentsPerMutation} documents`,
      );
    }
    const statements: D1PreparedStatementLike[] = [];
    if (mutation.type === "delete") {
      for (const id of mutation.ids) {
        statements.push(
          this.#database
            .prepare(
              "DELETE FROM mc_lexical_fts WHERE space_id = ? AND document_id = ?",
            )
            .bind(space.spaceId, id),
          this.#database
            .prepare(
              "DELETE FROM mc_lexical_documents WHERE space_id = ? AND document_id = ?",
            )
            .bind(space.spaceId, id),
        );
      }
    } else {
      for (const document of mutation.documents)
        statements.push(...this.#upsertStatements(space.spaceId, document));
    }
    if (statements.length === 0) return;
    const results = await this.#database.batch(statements);
    if (results.some((result) => !result.success))
      throw new Error("D1 lexical mutation failed");
  }

  async search(
    space: SpaceContext,
    rawQuery: LexicalQuery,
  ): Promise<readonly LexicalHit[]> {
    assertSpaceContext(space);
    const query = LexicalQuerySchema.parse(rawQuery);
    const tokens = tokenizeQuery(query.query);
    const overfetch = Math.min(query.limit * 4, 400);
    const [exact, fullText] = await Promise.all([
      this.#database
        .prepare(
          `
        SELECT document_id, metadata_json, -1000000.0 AS score
        FROM mc_lexical_documents
        WHERE space_id = ? AND document_id = ?
        LIMIT 1
      `,
        )
        .bind(space.spaceId, query.query)
        .all<LexicalDbRow>(),
      tokens.length === 0
        ? Promise.resolve({ success: true, results: [] } as const)
        : this.#database
            .prepare(
              `
            SELECT f.document_id, d.metadata_json, bm25(mc_lexical_fts) AS score
            FROM mc_lexical_fts f
            JOIN mc_lexical_documents d
              ON d.space_id = f.space_id AND d.document_id = f.document_id
            WHERE f.space_id = ? AND mc_lexical_fts MATCH ?
            ORDER BY score ASC, f.document_id ASC
            LIMIT ?
          `,
            )
            .bind(space.spaceId, ftsExpression(tokens), overfetch)
            .all<LexicalDbRow>(),
    ]);
    if (!exact.success || !fullText.success)
      throw new Error("D1 lexical search failed");
    const seen = new Set<string>();
    const hits: LexicalHit[] = [];
    for (const row of [...(exact.results ?? []), ...(fullText.results ?? [])]) {
      if (seen.has(row.document_id)) continue;
      const metadata = parseJson<Readonly<Record<string, JsonValue>>>(
        row.metadata_json,
        "metadata_json",
      );
      if (!metadataMatches(metadata, query.metadata)) continue;
      seen.add(row.document_id);
      hits.push({
        id: row.document_id,
        rank: hits.length + 1,
        score: -row.score,
        matchedTerms: tokens,
        metadata,
      });
      if (hits.length === query.limit) break;
    }
    return hits;
  }

  async rebuild(
    space: SpaceContext,
    rows: AsyncIterable<LexicalDocument>,
  ): Promise<void> {
    assertSpaceContext(space);
    const rebuildId = crypto.randomUUID();
    try {
      let statements: D1PreparedStatementLike[] = [];
      for await (const rawDocument of rows) {
        const document = LexicalDocumentSchema.parse(rawDocument);
        statements.push(
          this.#database
            .prepare(
              `
          INSERT INTO mc_lexical_rebuild_documents
            (rebuild_id, space_id, document_id, title, body, metadata_json, generation)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
            )
            .bind(
              rebuildId,
              space.spaceId,
              document.id,
              document.title ?? null,
              document.body,
              JSON.stringify(document.metadata),
              document.generation,
            ),
        );
        if (statements.length >= this.#maxDocumentsPerMutation) {
          await this.#runBatch(statements, "D1 lexical rebuild staging failed");
          statements = [];
        }
      }
      if (statements.length > 0)
        await this.#runBatch(statements, "D1 lexical rebuild staging failed");
      await this.#runBatch(
        [
          this.#database
            .prepare("DELETE FROM mc_lexical_fts WHERE space_id = ?")
            .bind(space.spaceId),
          this.#database
            .prepare("DELETE FROM mc_lexical_documents WHERE space_id = ?")
            .bind(space.spaceId),
          this.#database
            .prepare(
              `
          INSERT INTO mc_lexical_documents(space_id, document_id, title, body, metadata_json, generation)
          SELECT space_id, document_id, title, body, metadata_json, generation
          FROM mc_lexical_rebuild_documents WHERE rebuild_id = ? AND space_id = ?
        `,
            )
            .bind(rebuildId, space.spaceId),
          this.#database
            .prepare(
              `
          INSERT INTO mc_lexical_fts(space_id, document_id, title, body)
          SELECT space_id, document_id, title, body
          FROM mc_lexical_rebuild_documents WHERE rebuild_id = ? AND space_id = ?
        `,
            )
            .bind(rebuildId, space.spaceId),
          this.#database
            .prepare(
              "DELETE FROM mc_lexical_rebuild_documents WHERE rebuild_id = ? AND space_id = ?",
            )
            .bind(rebuildId, space.spaceId),
        ],
        "D1 lexical rebuild swap failed",
      );
    } catch (error) {
      await this.#database
        .prepare(
          "DELETE FROM mc_lexical_rebuild_documents WHERE rebuild_id = ? AND space_id = ?",
        )
        .bind(rebuildId, space.spaceId)
        .run()
        .catch(() => undefined);
      throw error;
    }
  }

  #upsertStatements(
    spaceId: string,
    document: LexicalDocument,
  ): D1PreparedStatementLike[] {
    return [
      this.#database
        .prepare(
          "DELETE FROM mc_lexical_fts WHERE space_id = ? AND document_id = ?",
        )
        .bind(spaceId, document.id),
      this.#database
        .prepare(
          `
        INSERT INTO mc_lexical_documents(space_id, document_id, title, body, metadata_json, generation)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(space_id, document_id) DO UPDATE SET
          title = excluded.title,
          body = excluded.body,
          metadata_json = excluded.metadata_json,
          generation = excluded.generation
      `,
        )
        .bind(
          spaceId,
          document.id,
          document.title ?? null,
          document.body,
          JSON.stringify(document.metadata),
          document.generation,
        ),
      this.#database
        .prepare(
          "INSERT INTO mc_lexical_fts(space_id, document_id, title, body) VALUES (?, ?, ?, ?)",
        )
        .bind(spaceId, document.id, document.title ?? null, document.body),
    ];
  }

  async #runBatch(
    statements: readonly D1PreparedStatementLike[],
    message: string,
  ): Promise<void> {
    const results = await this.#database.batch(statements);
    if (results.some((result) => !result.success)) throw new Error(message);
  }
}
