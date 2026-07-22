import { InMemoryLedgerStore, hashJson } from "@memory-cortex/adapters-memory";
import {
  LedgerCommandEnvelopeSchema,
  MigrationPlanSchema,
  assertSpaceContext,
  createSpaceContext,
  type JsonValue,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type LedgerRead,
  type LedgerReadResult,
  type LedgerRow,
  type LedgerScan,
  type LedgerStore,
  type LedgerTransaction,
  type MigrationPlan,
  type MigrationResult,
  type SingleWriter,
  type SpaceContext,
} from "@memory-cortex/contracts";

import {
  LocalDatabase,
  asRecord,
  canonicalJson,
  parseJson,
  requiredNumber,
  requiredString,
  type LocalPersistenceOptions,
} from "./database.js";

export interface LocalMigrationDefinition {
  /** Exact schema version produced by this step. */
  readonly version: number;
  /** Stable identifier embedded in the signed build and persisted on apply. */
  readonly id: string;
  /** Content checksum pinned by the release migration catalog. */
  readonly checksum: string;
  /** Expand/migrate SQL. Contract cleanup belongs in a later release. */
  readonly sql: string;
}

export interface LocalLedgerStoreOptions extends LocalPersistenceOptions {
  readonly migrations?: readonly LocalMigrationDefinition[];
  /** Highest ledger schema version understood by this build. Defaults to 0. */
  readonly supportedSchemaVersion?: number;
}

interface StoredContext {
  readonly spaceId: string;
  readonly principalId: string;
  readonly authority: SpaceContext["authority"];
  readonly capabilities: readonly string[];
}

interface JournalState {
  readonly mutationSequence: number;
  readonly commandCount: number;
  readonly maxRowId: number;
}

interface StoredJournalRow {
  readonly rowId: number;
  readonly spaceKey: string;
  readonly ordinal: number;
  readonly contextJson: string;
  readonly envelopeJson: string;
  readonly resultJson: string;
}

const databaseTails = new Map<string, Promise<void>>();

/**
 * Durable SQLite command journal with a deterministic in-memory materialized
 * view. A returned command result is durable before control returns to the
 * caller; reopening reconstructs and verifies the complete ledger hash chain.
 */
export class LocalLedgerStore implements LedgerStore {
  readonly #local: LocalDatabase;
  readonly #tails = new Map<string, Promise<void>>();
  #memory = new InMemoryLedgerStore();
  #ready: Promise<void>;
  #knownJournalState: JournalState = {
    mutationSequence: 0,
    commandCount: 0,
    maxRowId: 0,
  };
  #knownSpaceOrdinals = new Map<string, number>();
  readonly #migrations: ReadonlyMap<number, LocalMigrationDefinition>;
  readonly #supportedSchemaVersion: number;

  constructor(options: LocalLedgerStoreOptions) {
    this.#supportedSchemaVersion = parseSchemaVersion(
      options.supportedSchemaVersion ?? 0,
    );
    this.#migrations = buildMigrationCatalog(
      options.migrations ?? [],
      this.#supportedSchemaVersion,
    );
    this.#local = new LocalDatabase(options);
    this.#local.transaction(() => {
      this.#local.database.exec(`
        CREATE TABLE IF NOT EXISTS local_ledger_commands (
        space_key TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        idempotency_key TEXT NOT NULL,
        context_json TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        PRIMARY KEY (space_key, ordinal),
        UNIQUE (space_key, idempotency_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS local_schema_versions (
        component TEXT PRIMARY KEY,
        version INTEGER NOT NULL CHECK (version >= 0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS local_schema_migrations (
        component TEXT NOT NULL,
        version INTEGER NOT NULL CHECK (version > 0),
        step_id TEXT NOT NULL,
        checksum TEXT NOT NULL,
        PRIMARY KEY (component, version),
        UNIQUE (component, step_id)
      ) STRICT;
      INSERT OR IGNORE INTO local_schema_versions(component, version)
      VALUES ('ledger', 0);
      CREATE TABLE IF NOT EXISTS local_ledger_journal_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        mutation_sequence INTEGER NOT NULL CHECK (mutation_sequence >= 0),
        command_count INTEGER NOT NULL CHECK (command_count >= 0),
        max_rowid INTEGER NOT NULL CHECK (max_rowid >= 0)
      ) STRICT;
      INSERT OR IGNORE INTO local_ledger_journal_state(
        singleton, mutation_sequence, command_count, max_rowid
      )
      SELECT 1, 0, COUNT(*), COALESCE(MAX(rowid), 0)
      FROM local_ledger_commands;
      CREATE TRIGGER IF NOT EXISTS local_ledger_commands_track_insert
      AFTER INSERT ON local_ledger_commands
      BEGIN
        UPDATE local_ledger_journal_state
        SET mutation_sequence = mutation_sequence + 1,
            command_count = command_count + 1,
            max_rowid = MAX(max_rowid, NEW.rowid)
        WHERE singleton = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS local_ledger_commands_track_update
      AFTER UPDATE ON local_ledger_commands
      BEGIN
        UPDATE local_ledger_journal_state
        SET mutation_sequence = mutation_sequence + 1,
            max_rowid = COALESCE(
              (SELECT MAX(rowid) FROM local_ledger_commands),
              0
            )
        WHERE singleton = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS local_ledger_commands_track_delete
      AFTER DELETE ON local_ledger_commands
      BEGIN
        UPDATE local_ledger_journal_state
        SET mutation_sequence = mutation_sequence + 1,
            command_count = command_count - 1,
            max_rowid = COALESCE(
              (SELECT MAX(rowid) FROM local_ledger_commands),
              0
            )
        WHERE singleton = 1;
        END;
      `);
    });
    const persistedVersion = this.#currentSchemaVersion();
    if (persistedVersion > this.#supportedSchemaVersion) {
      this.#local.close();
      throw new Error(
        `Local ledger schema version ${persistedVersion} is newer than this build supports (${this.#supportedSchemaVersion})`,
      );
    }
    try {
      this.#assertPersistedMigrationCatalog(persistedVersion);
    } catch (error) {
      this.#local.close();
      throw error;
    }
    this.#ready = this.#replayIntoFreshMemory();
  }

  async read(
    space: SpaceContext,
    operation: LedgerRead,
  ): Promise<LedgerReadResult> {
    assertSpaceContext(space);
    await this.#ready;
    await this.#refreshIfChanged();
    return this.#memory.read(space, operation);
  }

  async transact(
    space: SpaceContext,
    operation: LedgerTransaction,
  ): Promise<LedgerCommandResult> {
    assertSpaceContext(space);
    return this.#enqueue(space.spaceId, async () => {
      await this.#ready;
      return this.#applyDurably(space, operation.envelope);
    });
  }

  async *scan(
    space: SpaceContext,
    request: LedgerScan,
  ): AsyncIterable<LedgerRow> {
    assertSpaceContext(space);
    await this.#ready;
    await this.#refreshIfChanged();
    for await (const row of this.#memory.scan(space, request)) yield row;
  }

  async migrate(rawPlan: MigrationPlan): Promise<MigrationResult> {
    const plan = MigrationPlanSchema.parse(rawPlan);
    await this.#ready;
    return this.#enqueue("$schema", async () => {
      return enqueueDatabase(this.#local.path, async () => {
        const current = this.#currentSchemaVersion();
        this.#assertPersistedMigrationCatalog(current);
        if (plan.fromVersion !== current) {
          throw new Error(
            `Migration starts at ${plan.fromVersion}, current version is ${current}`,
          );
        }
        if (plan.toVersion > this.#supportedSchemaVersion) {
          throw new Error(
            `Migration target ${plan.toVersion} exceeds this build's supported local ledger schema ${this.#supportedSchemaVersion}`,
          );
        }
        const definitions = plan.steps.map((step, index) => {
          const version = plan.fromVersion + index + 1;
          const definition = this.#migrations.get(version);
          if (
            definition === undefined ||
            definition.version !== version ||
            definition.id !== step.id ||
            definition.checksum !== step.checksum ||
            definition.sql.trim().length === 0
          ) {
            throw new TypeError(
              `Local migration '${step.id}' is missing or has a checksum mismatch`,
            );
          }
          return definition;
        });
        this.#local.transaction(() => {
          for (const [index, definition] of definitions.entries()) {
            this.#local.database.exec(definition.sql);
            const version = plan.fromVersion + index + 1;
            this.#local.database
              .prepare(
                `INSERT INTO local_schema_migrations(
                   component, version, step_id, checksum
                 ) VALUES ('ledger', ?, ?, ?)`,
              )
              .run(version, definition.id, definition.checksum);
            this.#local.database
              .prepare(
                "UPDATE local_schema_versions SET version = ? WHERE component = 'ledger'",
              )
              .run(version);
          }
        });
        return {
          fromVersion: plan.fromVersion,
          toVersion: plan.toVersion,
          appliedStepIds: plan.steps.map((step) => step.id),
        };
      });
    });
  }

  async close(): Promise<void> {
    await this.#ready;
    await Promise.all(this.#tails.values());
    this.#local.close();
  }

  #currentSchemaVersion(): number {
    const row = asRecord(
      this.#local.database
        .prepare(
          "SELECT version FROM local_schema_versions WHERE component = 'ledger'",
        )
        .get(),
    );
    return parseSchemaVersion(row["version"]);
  }

  #assertPersistedMigrationCatalog(persistedVersion: number): void {
    const rows = this.#local.database
      .prepare(
        `SELECT version, step_id, checksum
         FROM local_schema_migrations
         WHERE component = 'ledger'
         ORDER BY version ASC`,
      )
      .all();
    if (rows.length !== persistedVersion) throwMigrationCatalogDrift();
    for (let index = 0; index < rows.length; index += 1) {
      const row = asRecord(rows[index]);
      const version = requiredNumber(row, "version");
      const definition = this.#migrations.get(version);
      if (
        version !== index + 1 ||
        definition === undefined ||
        requiredString(row, "step_id") !== definition.id ||
        requiredString(row, "checksum") !== definition.checksum
      ) {
        throwMigrationCatalogDrift();
      }
    }
  }

  async #applyDurably(
    space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult> {
    return enqueueDatabase(this.#local.path, async () => {
      this.#local.database.exec("BEGIN IMMEDIATE");
      try {
        // Another process may have committed since this instance last read.
        // Synchronize while holding SQLite's write reservation before
        // evaluating idempotency or expectedRevision. Append-only changes are
        // replayed incrementally; mutations fall back to a full verified
        // rebuild.
        await this.#synchronizeJournal();
        const parsed = LedgerCommandEnvelopeSchema.safeParse(envelope);
        const result = await this.#memory.transact(space, {
          type: "apply-command",
          envelope,
        });
        if (parsed.success) {
          const exists = this.#local.database
            .prepare(
              `SELECT 1 AS present FROM local_ledger_commands
               WHERE space_key = ? AND idempotency_key = ?`,
            )
            .get(space.spaceId, parsed.data.idempotencyKey);
          if (exists === undefined) {
            const ordinalRow = asRecord(
              this.#local.database
                .prepare(
                  `SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal
                   FROM local_ledger_commands WHERE space_key = ?`,
                )
                .get(space.spaceId),
            );
            const ordinal = requiredPositiveInteger(ordinalRow, "ordinal");
            this.#local.database
              .prepare(
                `INSERT INTO local_ledger_commands(
                   space_key, ordinal, idempotency_key, context_json,
                   envelope_json, result_json
                 ) VALUES (?, ?, ?, ?, ?, ?)`,
              )
              .run(
                space.spaceId,
                ordinal,
                parsed.data.idempotencyKey,
                JSON.stringify(serializeContext(space)),
                JSON.stringify(parsed.data),
                JSON.stringify(result),
              );
            const nextJournalState = this.#journalState();
            if (
              nextJournalState.mutationSequence !==
                this.#knownJournalState.mutationSequence + 1 ||
              nextJournalState.commandCount !==
                this.#knownJournalState.commandCount + 1 ||
              nextJournalState.maxRowId <= this.#knownJournalState.maxRowId
            ) {
              throw new Error("Local ledger journal state is inconsistent");
            }
            this.#knownJournalState = nextJournalState;
            this.#knownSpaceOrdinals.set(space.spaceId, ordinal);
          }
        }
        this.#local.database.exec("COMMIT");
        this.#local.secureFiles();
        return result;
      } catch (error) {
        try {
          this.#local.database.exec("ROLLBACK");
        } catch {
          // Preserve the originating ledger failure.
        }
        await this.#replayIntoFreshMemory();
        throw error;
      }
    });
  }

  async #replayIntoFreshMemory(): Promise<void> {
    this.#local.database.exec("BEGIN");
    try {
      await this.#replayCurrentSnapshot();
      this.#local.database.exec("COMMIT");
    } catch (error) {
      try {
        this.#local.database.exec("ROLLBACK");
      } catch {
        // Preserve the originating replay failure.
      }
      throw error;
    }
  }

  async #replayCurrentSnapshot(): Promise<void> {
    const replacement = new InMemoryLedgerStore();
    const state = this.#journalState();
    const rows = this.#journalRows();
    this.#assertJournalSnapshot(state, rows);
    await this.#replayRows(replacement, rows);
    this.#memory = replacement;
    this.#knownJournalState = state;
    this.#knownSpaceOrdinals = this.#spaceOrdinals(rows);
  }

  async #synchronizeJournal(): Promise<void> {
    const state = this.#journalState();
    if (state.mutationSequence === this.#knownJournalState.mutationSequence) {
      return;
    }
    const mutationDelta =
      state.mutationSequence - this.#knownJournalState.mutationSequence;
    const countDelta =
      state.commandCount - this.#knownJournalState.commandCount;
    if (
      countDelta > 0 &&
      mutationDelta === countDelta &&
      state.maxRowId > this.#knownJournalState.maxRowId
    ) {
      const rows = this.#journalRows(this.#knownJournalState.maxRowId);
      if (
        rows.length === countDelta &&
        rows.reduce((maximum, row) => Math.max(maximum, row.rowId), 0) ===
          state.maxRowId &&
        this.#isAppendOnly(rows)
      ) {
        await this.#replayRows(this.#memory, rows);
        for (const row of rows) {
          this.#knownSpaceOrdinals.set(row.spaceKey, row.ordinal);
        }
        this.#knownJournalState = state;
        return;
      }
    }
    await this.#replayCurrentSnapshot();
  }

  async #replayRows(
    target: InMemoryLedgerStore,
    rows: readonly StoredJournalRow[],
  ): Promise<void> {
    for (const row of rows) {
      const context = parseJson<StoredContext>(row.contextJson);
      if (context.spaceId !== row.spaceKey) {
        throw new Error("Local ledger journal space is inconsistent");
      }
      const space = createSpaceContext(context);
      const envelope = LedgerCommandEnvelopeSchema.parse(
        parseJson<unknown>(row.envelopeJson),
      );
      const expected = parseJson<LedgerCommandResult>(row.resultJson);
      const actual = await target.transact(space, {
        type: "apply-command",
        envelope,
      });
      if (canonicalJson(actual) !== canonicalJson(expected)) {
        throw new Error(
          `Local ledger replay integrity failed for ${envelope.commandId}`,
        );
      }
    }
  }

  async #refreshIfChanged(): Promise<void> {
    if (
      this.#journalState().mutationSequence ===
      this.#knownJournalState.mutationSequence
    ) {
      return;
    }
    await enqueueDatabase(this.#local.path, async () => {
      this.#local.database.exec("BEGIN");
      try {
        await this.#synchronizeJournal();
        this.#local.database.exec("COMMIT");
      } catch (error) {
        try {
          this.#local.database.exec("ROLLBACK");
        } catch {
          // Preserve the originating synchronization failure.
        }
        throw error;
      }
    });
  }

  #journalState(): JournalState {
    const row = asRecord(
      this.#local.database
        .prepare(
          `SELECT mutation_sequence, command_count, max_rowid
           FROM local_ledger_journal_state WHERE singleton = 1`,
        )
        .get(),
    );
    const mutationSequence = requiredNonNegativeInteger(
      row,
      "mutation_sequence",
    );
    const commandCount = requiredNonNegativeInteger(row, "command_count");
    const maxRowId = requiredNonNegativeInteger(row, "max_rowid");
    if (commandCount === 0 && maxRowId !== 0) {
      throw new Error("Local ledger journal state is inconsistent");
    }
    return { mutationSequence, commandCount, maxRowId };
  }

  #journalRows(afterRowId?: number): StoredJournalRow[] {
    const rows =
      afterRowId === undefined
        ? this.#local.database
            .prepare(
              `SELECT rowid AS journal_rowid, context_json, envelope_json,
                      result_json, space_key, ordinal
               FROM local_ledger_commands ORDER BY space_key, ordinal`,
            )
            .all()
        : this.#local.database
            .prepare(
              `SELECT rowid AS journal_rowid, context_json, envelope_json,
                      result_json, space_key, ordinal
               FROM local_ledger_commands
               WHERE rowid > ? ORDER BY space_key, ordinal`,
            )
            .all(afterRowId);
    return rows.map((raw) => {
      const row = asRecord(raw);
      return {
        rowId: requiredPositiveInteger(row, "journal_rowid"),
        spaceKey: requiredString(row, "space_key"),
        ordinal: requiredPositiveInteger(row, "ordinal"),
        contextJson: requiredString(row, "context_json"),
        envelopeJson: requiredString(row, "envelope_json"),
        resultJson: requiredString(row, "result_json"),
      };
    });
  }

  #assertJournalSnapshot(
    state: JournalState,
    rows: readonly StoredJournalRow[],
  ): void {
    const maxRowId = rows.reduce(
      (maximum, row) => Math.max(maximum, row.rowId),
      0,
    );
    if (
      rows.length !== state.commandCount ||
      maxRowId !== state.maxRowId ||
      !this.#hasContiguousOrdinals(rows)
    ) {
      throw new Error("Local ledger journal state is inconsistent");
    }
  }

  #spaceOrdinals(rows: readonly StoredJournalRow[]): Map<string, number> {
    const ordinals = new Map<string, number>();
    for (const row of rows) ordinals.set(row.spaceKey, row.ordinal);
    return ordinals;
  }

  #hasContiguousOrdinals(rows: readonly StoredJournalRow[]): boolean {
    const ordinals = new Map<string, number>();
    for (const row of rows) {
      const expected = (ordinals.get(row.spaceKey) ?? 0) + 1;
      if (row.ordinal !== expected) return false;
      ordinals.set(row.spaceKey, row.ordinal);
    }
    return true;
  }

  #isAppendOnly(rows: readonly StoredJournalRow[]): boolean {
    const ordinals = new Map(this.#knownSpaceOrdinals);
    for (const row of rows) {
      const expected = (ordinals.get(row.spaceKey) ?? 0) + 1;
      if (row.ordinal !== expected) return false;
      ordinals.set(row.spaceKey, row.ordinal);
    }
    return true;
  }

  async #enqueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const prior = this.#tails.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => current);
    this.#tails.set(key, tail);
    await prior;
    try {
      return await operation();
    } finally {
      release?.();
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }
}

function parseSchemaVersion(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error("Local ledger schema version is invalid");
  }
  return value as number;
}

function requiredNonNegativeInteger(
  row: Record<string, unknown>,
  key: string,
): number {
  const value = requiredNumber(row, key);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`SQLite ${key} is invalid`);
  }
  return value;
}

function requiredPositiveInteger(
  row: Record<string, unknown>,
  key: string,
): number {
  const value = requiredNonNegativeInteger(row, key);
  if (value === 0) throw new Error(`SQLite ${key} is invalid`);
  return value;
}

function buildMigrationCatalog(
  migrations: readonly LocalMigrationDefinition[],
  supportedSchemaVersion: number,
): ReadonlyMap<number, LocalMigrationDefinition> {
  const byVersion = new Map<number, LocalMigrationDefinition>();
  const ids = new Set<string>();
  for (const migration of migrations) {
    if (
      !Number.isSafeInteger(migration.version) ||
      migration.version < 1 ||
      !MigrationPlanSchema.safeParse({
        fromVersion: migration.version - 1,
        toVersion: migration.version,
        steps: [{ id: migration.id, checksum: migration.checksum }],
      }).success ||
      migration.sql.trim().length === 0 ||
      byVersion.has(migration.version) ||
      ids.has(migration.id)
    ) {
      throw new TypeError("Local migration catalog is invalid");
    }
    byVersion.set(migration.version, Object.freeze({ ...migration }));
    ids.add(migration.id);
  }
  if (byVersion.size !== supportedSchemaVersion) {
    throw new TypeError(
      "Local migration catalog must contain every supported schema version",
    );
  }
  for (let version = 1; version <= supportedSchemaVersion; version += 1) {
    if (!byVersion.has(version)) {
      throw new TypeError(
        "Local migration catalog must contain every supported schema version",
      );
    }
  }
  return byVersion;
}

function throwMigrationCatalogDrift(): never {
  throw new Error(
    "Persisted local migration catalog does not match this build",
  );
}

/** Explicit in-process per-space serialization for composition roots. */
export class LocalSingleWriter implements SingleWriter {
  readonly #tails = new Map<string, Promise<void>>();

  constructor(private readonly ledger: LedgerStore) {}

  async submit(
    space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult> {
    assertSpaceContext(space);
    const prior = this.#tails.get(space.spaceId) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => current);
    this.#tails.set(space.spaceId, tail);
    await prior;
    try {
      return await this.ledger.transact(space, {
        type: "apply-command",
        envelope,
      });
    } finally {
      release?.();
      if (this.#tails.get(space.spaceId) === tail) {
        this.#tails.delete(space.spaceId);
      }
    }
  }
}

export { hashJson };

function serializeContext(space: SpaceContext): StoredContext {
  return {
    spaceId: space.spaceId,
    principalId: space.principalId,
    authority: space.authority,
    capabilities: [...space.capabilities],
  };
}

export function hashLocalJson(value: JsonValue): string {
  return hashJson(value);
}

async function enqueueDatabase<T>(
  path: string,
  operation: () => Promise<T>,
): Promise<T> {
  const prior = databaseTails.get(path) ?? Promise.resolve();
  let release: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prior.then(() => current);
  databaseTails.set(path, tail);
  await prior;
  try {
    return await operation();
  } finally {
    release?.();
    if (databaseTails.get(path) === tail) databaseTails.delete(path);
  }
}
