import { chmodSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
} from "node:sqlite";

import {
  assertPrivateFilePath,
  asRecord,
  canonicalJson,
  preparePrivateDirectory,
  requiredNumber,
  requiredString,
} from "@memory-cortex/adapters-local";
import {
  VectorQuerySchema,
  VectorRecordSchema,
  assertSpaceContext,
  type JsonValue,
  type MutationReceipt,
  type SpaceContext,
  type VectorHit,
  type VectorIndexState,
  type VectorQuery,
  type VectorRecord,
  type VectorStore,
} from "@memory-cortex/contracts";
import type {
  ProjectionVectorCoverage,
  ProjectionVectorRecovery,
} from "@memory-cortex/runtime-common";
import * as sqliteVec from "sqlite-vec";

const PRIVATE_FILE_MODE = 0o600;
const SCHEMA_VERSION = 2;

export interface SqliteVecVectorStoreOptions {
  readonly root: string;
  readonly model: string;
  readonly dimensions: number;
  readonly generation?: number;
  /** Bundled runtime extension path; omitted during normal package development. */
  readonly extensionPath?: string;
}

export interface LocalVectorGeneration {
  readonly model: string;
  readonly dimensions: number;
  readonly generation: number;
}

export interface ActivateGenerationOptions {
  /** Exact expected physical record count; activation fails on a partial rebuild. */
  readonly expectedRecords?: number;
}

export interface LocalVectorGenerationState extends LocalVectorGeneration {
  readonly status: "active" | "building" | "retired";
  readonly records: number;
}

/**
 * Exact local vector store. sqlite-vec supplies cosine math while ordinary
 * SQLite tables preserve arbitrary metadata filters and shadow generations.
 */
export class SqliteVecVectorStore
  implements VectorStore, ProjectionVectorRecovery
{
  readonly #database: DatabaseSync;
  readonly #path: string;
  readonly #canonicalPath: string;
  readonly #initial: LocalVectorGeneration;
  #closed = false;

  constructor(options: SqliteVecVectorStoreOptions) {
    this.#initial = parseGeneration({
      model: options.model,
      dimensions: options.dimensions,
      generation: options.generation ?? 0,
    });
    const root = preparePrivateDirectory(options.root);
    this.#path = join(root, "vectors.sqlite");
    this.#canonicalPath = join(root, "cortex.sqlite");
    assertPrivateFilePath(this.#path, true);
    this.#database = new DatabaseSync(this.#path, {
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: true,
    });
    chmodSync(this.#path, PRIVATE_FILE_MODE);
    assertPrivateFilePath(this.#path, false);
    try {
      try {
        if (options.extensionPath === undefined) {
          sqliteVec.load(this.#database);
        } else {
          this.#database.loadExtension(
            validateExtensionPath(options.extensionPath),
          );
        }
      } finally {
        this.#database.enableLoadExtension(false);
      }
      this.#database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA busy_timeout = 5000;
        PRAGMA trusted_schema = OFF;
      `);
      this.#migrate();
      this.#secureFiles();
    } catch (error) {
      this.#database.close();
      throw error;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#secureFiles();
    this.#database.close();
    this.#closed = true;
  }

  async upsert(
    rawSpace: SpaceContext,
    rawRecords: readonly VectorRecord[],
  ): Promise<MutationReceipt> {
    const space = spaceKey(rawSpace);
    const records = rawRecords.map((record) => parseRecord(record));
    this.#ensureSpace(space);
    if (records.length === 0) {
      const active = this.#activeGeneration(space);
      return {
        accepted: 0,
        generation: active.generation,
        visibility: "immediate",
      };
    }
    this.#transaction(() => {
      const upsertVector = this.#database.prepare(`
        INSERT INTO vectors (
          space_key, id, model, dimensions, generation, metadata_json, embedding
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(space_key, id, generation) DO UPDATE SET
          model = excluded.model,
          dimensions = excluded.dimensions,
          metadata_json = excluded.metadata_json,
          embedding = excluded.embedding
      `);
      const deleteMetadata = this.#database.prepare(`
        DELETE FROM vector_metadata
        WHERE space_key = ? AND id = ? AND generation = ?
      `);
      const insertMetadata = this.#database.prepare(`
        INSERT INTO vector_metadata (
          space_key, id, generation, metadata_key, value_json
        ) VALUES (?, ?, ?, ?, ?)
      `);
      for (const record of records) {
        const generation = this.#generation(space, record.generation);
        if (
          generation.model !== record.model ||
          generation.dimensions !== record.values.length
        ) {
          throw new Error("Local vector generation configuration mismatch");
        }
        upsertVector.run(
          space,
          record.id,
          record.model,
          record.values.length,
          record.generation,
          canonicalJson(record.metadata),
          vectorBlob(record.values),
        );
        deleteMetadata.run(space, record.id, record.generation);
        for (const [key, value] of Object.entries(record.metadata)) {
          insertMetadata.run(
            space,
            record.id,
            record.generation,
            key,
            canonicalJson(value),
          );
        }
      }
    });
    return {
      accepted: records.length,
      generation: Math.max(...records.map((record) => record.generation)),
      visibility: "immediate",
    };
  }

  async deleteExact(
    rawSpace: SpaceContext,
    ids: readonly string[],
  ): Promise<MutationReceipt> {
    const space = spaceKey(rawSpace);
    this.#ensureSpace(space);
    const unique = [...new Set(ids.map((id) => parseId(id)))];
    let accepted = 0;
    this.#transaction(() => {
      const exists = this.#database.prepare(
        "SELECT 1 FROM vectors WHERE space_key = ? AND id = ? LIMIT 1",
      );
      const remove = this.#database.prepare(
        "DELETE FROM vectors WHERE space_key = ? AND id = ?",
      );
      for (const id of unique) {
        if (exists.get(space, id) !== undefined) accepted += 1;
        remove.run(space, id);
      }
    });
    return {
      accepted,
      generation: this.#activeGeneration(space).generation,
      visibility: "immediate",
    };
  }

  async query(
    rawSpace: SpaceContext,
    rawQuery: VectorQuery,
  ): Promise<readonly VectorHit[]> {
    const space = spaceKey(rawSpace);
    const parsed = VectorQuerySchema.safeParse(rawQuery);
    if (!parsed.success) throw new TypeError("Local vector query is invalid");
    const query = parsed.data;
    this.#ensureSpace(space);
    const generation = this.#generation(space, query.generation);
    if (
      generation.model !== query.model ||
      generation.dimensions !== query.values.length
    ) {
      throw new Error("Local vector query generation mismatch");
    }
    const predicates: string[] = [];
    const metadataParameters: SQLInputValue[] = [];
    for (const [index, [key, value]] of Object.entries(
      query.metadata ?? {},
    ).entries()) {
      const alias = `metadata_${index}`;
      predicates.push(`EXISTS (
        SELECT 1 FROM vector_metadata AS ${alias}
        WHERE ${alias}.space_key = vectors.space_key
          AND ${alias}.id = vectors.id
          AND ${alias}.generation = vectors.generation
          AND ${alias}.metadata_key = ?
          AND ${alias}.value_json = ?
      )`);
      metadataParameters.push(key, canonicalJson(value));
    }
    const rows = this.#database
      .prepare(
        `
        SELECT
          id,
          model,
          generation,
          metadata_json,
          vec_distance_cosine(embedding, ?) AS distance
        FROM vectors
        WHERE space_key = ?
          AND model = ?
          AND generation = ?
          ${predicates.length === 0 ? "" : `AND ${predicates.join(" AND ")}`}
        ORDER BY distance ASC, id ASC
        LIMIT ?
      `,
      )
      .all(
        vectorBlob(query.values),
        space,
        query.model,
        query.generation,
        ...metadataParameters,
        query.limit,
      );
    return rows.map((rawRow) => {
      const row = asRecord(rawRow);
      const rawDistance = requiredNumber(row, "distance");
      const distance = Math.max(0, Math.min(2, rawDistance));
      return Object.freeze({
        id: requiredString(row, "id"),
        metric: "cosine" as const,
        distance,
        similarity: Math.max(-1, Math.min(1, 1 - distance)),
        model: requiredString(row, "model"),
        generation: requiredNumber(row, "generation"),
        metadata: parseMetadata(requiredString(row, "metadata_json")),
      });
    });
  }

  async describe(rawSpace: SpaceContext): Promise<VectorIndexState> {
    const space = spaceKey(rawSpace);
    this.#ensureSpace(space);
    const active = this.#activeGeneration(space);
    return {
      model: active.model,
      dimensions: active.dimensions,
      metric: "cosine",
      generation: active.generation,
      visibility: "immediate",
    };
  }

  async resetProjectionSpace(
    rawSpace: SpaceContext,
    generationNumber: number,
    rebuildId: string,
  ): Promise<void> {
    const space = spaceKey(rawSpace);
    const generation = parseNonnegativeInteger(generationNumber, "generation");
    if (generation !== this.#initial.generation) {
      throw new Error("Local vector rebuild generation is not configured");
    }
    const parsedRebuildId = parseRebuildId(rebuildId);
    this.#transaction(() => {
      const existing = this.#database
        .prepare(
          `SELECT rebuild_id, generation FROM vector_projection_resets
           WHERE space_key = ? LIMIT 1`,
        )
        .get(space);
      if (existing !== undefined) {
        const row = asRecord(existing);
        if (
          requiredString(row, "rebuild_id") === parsedRebuildId &&
          requiredNumber(row, "generation") === generation
        ) {
          return;
        }
      }
      this.#database
        .prepare("DELETE FROM vector_generations WHERE space_key = ?")
        .run(space);
      this.#database
        .prepare(
          `INSERT INTO vector_generations(
             space_key, generation, model, dimensions, status
           ) VALUES (?, ?, ?, ?, 'active')`,
        )
        .run(
          space,
          this.#initial.generation,
          this.#initial.model,
          this.#initial.dimensions,
        );
      this.#database
        .prepare(
          `INSERT INTO vector_projection_resets(
             space_key, rebuild_id, generation
           ) VALUES (?, ?, ?)
           ON CONFLICT(space_key) DO UPDATE SET
             rebuild_id = excluded.rebuild_id,
             generation = excluded.generation`,
        )
        .run(space, parsedRebuildId, generation);
    });
  }

  async projectionCoverage(
    rawSpace: SpaceContext,
    generationNumber: number,
  ): Promise<ProjectionVectorCoverage> {
    const space = spaceKey(rawSpace);
    const generation = parseNonnegativeInteger(generationNumber, "generation");
    this.#generation(space, generation);
    const canonical = new DatabaseSync(this.#canonicalPath, {
      readOnly: true,
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
    });
    try {
      canonical.exec(
        "PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 5000;",
      );
      const expectedRows = canonical
        .prepare(
          `SELECT document_id AS id FROM local_search_documents
           WHERE space_key = ? AND current = 1 AND generation = ?
           ORDER BY document_id ASC`,
        )
        .iterate(space, generation);
      const actualRows = this.#database
        .prepare(
          `SELECT id FROM vectors
           WHERE space_key = ? AND generation = ? ORDER BY id ASC`,
        )
        .iterate(space, generation);
      const expected = expectedRows[Symbol.iterator]();
      const actual = actualRows[Symbol.iterator]();
      const coverage = compareOrderedIds(expected, actual);
      const staleGenerationRecords = requiredNumber(
        asRecord(
          this.#database
            .prepare(
              `SELECT COUNT(*) AS count FROM vectors
               WHERE space_key = ? AND generation <> ?`,
            )
            .get(space, generation),
        ),
        "count",
      );
      return {
        generation,
        expectedDocuments: coverage.expected,
        records: coverage.actual,
        missingDocuments: coverage.missing,
        extraneousRecords: coverage.extraneous,
        staleGenerationRecords,
      };
    } finally {
      canonical.close();
    }
  }

  async prepareGeneration(
    rawSpace: SpaceContext,
    rawGeneration: LocalVectorGeneration,
  ): Promise<void> {
    const space = spaceKey(rawSpace);
    const generation = parseGeneration(rawGeneration);
    this.#ensureSpace(space);
    this.#transaction(() => {
      const active = this.#activeGeneration(space);
      const existing = this.#optionalGeneration(space, generation.generation);
      if (existing !== undefined) {
        if (
          existing.model !== generation.model ||
          existing.dimensions !== generation.dimensions ||
          existing.status === "retired"
        ) {
          throw new Error("Local vector generation already exists differently");
        }
        return;
      }
      if (generation.generation <= active.generation) {
        throw new Error("Local vector generation must advance monotonically");
      }
      this.#database
        .prepare(
          `
          INSERT INTO vector_generations (
            space_key, generation, model, dimensions, status
          ) VALUES (?, ?, ?, ?, 'building')
        `,
        )
        .run(
          space,
          generation.generation,
          generation.model,
          generation.dimensions,
        );
    });
  }

  async activateGeneration(
    rawSpace: SpaceContext,
    generationNumber: number,
    options: ActivateGenerationOptions = {},
  ): Promise<void> {
    const space = spaceKey(rawSpace);
    const generation = parseNonnegativeInteger(generationNumber, "generation");
    const expectedRecords =
      options.expectedRecords === undefined
        ? undefined
        : parseNonnegativeInteger(options.expectedRecords, "expectedRecords");
    this.#ensureSpace(space);
    this.#transaction(() => {
      const target = this.#generation(space, generation);
      if (target.status === "retired") {
        throw new Error("Retired local vector generation cannot be activated");
      }
      const row = asRecord(
        this.#database
          .prepare(
            `
            SELECT count(*) AS count
            FROM vectors
            WHERE space_key = ? AND generation = ?
          `,
          )
          .get(space, generation),
      );
      const records = requiredNumber(row, "count");
      if (expectedRecords !== undefined && records !== expectedRecords) {
        throw new Error("Local vector generation rebuild is incomplete");
      }
      this.#database
        .prepare(
          `
          UPDATE vector_generations
          SET status = 'retired'
          WHERE space_key = ? AND status = 'active' AND generation <> ?
        `,
        )
        .run(space, generation);
      this.#database
        .prepare(
          `
          UPDATE vector_generations
          SET status = 'active'
          WHERE space_key = ? AND generation = ?
        `,
        )
        .run(space, generation);
    });
  }

  async discardGeneration(
    rawSpace: SpaceContext,
    generationNumber: number,
  ): Promise<void> {
    const space = spaceKey(rawSpace);
    const generation = parseNonnegativeInteger(generationNumber, "generation");
    this.#ensureSpace(space);
    this.#transaction(() => {
      const target = this.#generation(space, generation);
      if (target.status === "active") {
        throw new Error("Active local vector generation cannot be discarded");
      }
      this.#database
        .prepare(
          "DELETE FROM vector_generations WHERE space_key = ? AND generation = ?",
        )
        .run(space, generation);
    });
  }

  async listGenerations(
    rawSpace: SpaceContext,
  ): Promise<readonly LocalVectorGenerationState[]> {
    const space = spaceKey(rawSpace);
    this.#ensureSpace(space);
    return this.#database
      .prepare(
        `
        SELECT
          generations.model,
          generations.dimensions,
          generations.generation,
          generations.status,
          count(vectors.id) AS records
        FROM vector_generations AS generations
        LEFT JOIN vectors
          ON vectors.space_key = generations.space_key
         AND vectors.generation = generations.generation
        WHERE generations.space_key = ?
        GROUP BY
          generations.model,
          generations.dimensions,
          generations.generation,
          generations.status
        ORDER BY generations.generation ASC
      `,
      )
      .all(space)
      .map((rawRow) => {
        const row = asRecord(rawRow);
        const status = requiredString(row, "status");
        if (!isGenerationStatus(status)) {
          throw new Error("Local vector generation status is invalid");
        }
        return Object.freeze({
          model: requiredString(row, "model"),
          dimensions: requiredNumber(row, "dimensions"),
          generation: requiredNumber(row, "generation"),
          status,
          records: requiredNumber(row, "records"),
        });
      });
  }

  #migrate(): void {
    const current = Number(
      asRecord(this.#database.prepare("PRAGMA user_version").get())[
        "user_version"
      ],
    );
    if (current > SCHEMA_VERSION) {
      throw new Error("Local vector database schema is newer than this build");
    }
    if (current < 1) {
      this.#database.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE vector_engine (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          extension_version TEXT NOT NULL
        ) STRICT;
        INSERT INTO vector_engine(singleton, extension_version)
        VALUES (1, vec_version());

        CREATE TABLE vector_generations (
          space_key TEXT NOT NULL,
          generation INTEGER NOT NULL CHECK(generation >= 0),
          model TEXT NOT NULL,
          dimensions INTEGER NOT NULL CHECK(dimensions > 0),
          status TEXT NOT NULL CHECK(status IN ('active', 'building', 'retired')),
          PRIMARY KEY(space_key, generation)
        ) STRICT;
        CREATE UNIQUE INDEX one_active_vector_generation
          ON vector_generations(space_key)
          WHERE status = 'active';

        CREATE TABLE vectors (
          space_key TEXT NOT NULL,
          id TEXT NOT NULL,
          model TEXT NOT NULL,
          dimensions INTEGER NOT NULL CHECK(dimensions > 0),
          generation INTEGER NOT NULL CHECK(generation >= 0),
          metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
          embedding BLOB NOT NULL,
          PRIMARY KEY(space_key, id, generation),
          FOREIGN KEY(space_key, generation)
            REFERENCES vector_generations(space_key, generation)
            ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX vectors_query
          ON vectors(space_key, model, generation);

        CREATE TABLE vector_metadata (
          space_key TEXT NOT NULL,
          id TEXT NOT NULL,
          generation INTEGER NOT NULL CHECK(generation >= 0),
          metadata_key TEXT NOT NULL,
          value_json TEXT NOT NULL CHECK(json_valid(value_json)),
          PRIMARY KEY(space_key, id, generation, metadata_key),
          FOREIGN KEY(space_key, id, generation)
            REFERENCES vectors(space_key, id, generation)
            ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX vector_metadata_filter
          ON vector_metadata(
            space_key, generation, metadata_key, value_json, id
          );
        PRAGMA user_version = 1;
        COMMIT;
      `);
    }
    if (current < 2) {
      this.#database.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE vector_projection_resets (
          space_key TEXT PRIMARY KEY,
          rebuild_id TEXT NOT NULL,
          generation INTEGER NOT NULL CHECK(generation >= 0)
        ) STRICT;
        PRAGMA user_version = 2;
        COMMIT;
      `);
    }
  }

  #ensureSpace(space: string): void {
    this.#database
      .prepare(
        `
        INSERT OR IGNORE INTO vector_generations (
          space_key, generation, model, dimensions, status
        ) VALUES (?, ?, ?, ?, 'active')
      `,
      )
      .run(
        space,
        this.#initial.generation,
        this.#initial.model,
        this.#initial.dimensions,
      );
  }

  #activeGeneration(space: string): LocalVectorGenerationState {
    const row = this.#database
      .prepare(
        `
        SELECT
          generations.model,
          generations.dimensions,
          generations.generation,
          generations.status,
          count(vectors.id) AS records
        FROM vector_generations AS generations
        LEFT JOIN vectors
          ON vectors.space_key = generations.space_key
         AND vectors.generation = generations.generation
        WHERE generations.space_key = ? AND generations.status = 'active'
        GROUP BY
          generations.model,
          generations.dimensions,
          generations.generation,
          generations.status
      `,
      )
      .get(space);
    if (row === undefined)
      throw new Error("Local vector space has no active generation");
    return parseGenerationRow(row);
  }

  #generation(space: string, generation: number): LocalVectorGenerationState {
    const state = this.#optionalGeneration(space, generation);
    if (state === undefined)
      throw new Error("Local vector generation is not prepared");
    return state;
  }

  #optionalGeneration(
    space: string,
    generation: number,
  ): LocalVectorGenerationState | undefined {
    const row = this.#database
      .prepare(
        `
        SELECT
          generations.model,
          generations.dimensions,
          generations.generation,
          generations.status,
          count(vectors.id) AS records
        FROM vector_generations AS generations
        LEFT JOIN vectors
          ON vectors.space_key = generations.space_key
         AND vectors.generation = generations.generation
        WHERE generations.space_key = ? AND generations.generation = ?
        GROUP BY
          generations.model,
          generations.dimensions,
          generations.generation,
          generations.status
      `,
      )
      .get(space, generation);
    return row === undefined ? undefined : parseGenerationRow(row);
  }

  #transaction<T>(operation: () => T): T {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#database.exec("COMMIT");
      this.#secureFiles();
      return result;
    } catch (error) {
      try {
        this.#database.exec("ROLLBACK");
      } catch {
        // Keep the originating error.
      }
      throw error;
    }
  }

  #secureFiles(): void {
    chmodIfPresent(this.#path);
    chmodIfPresent(`${this.#path}-wal`);
    chmodIfPresent(`${this.#path}-shm`);
  }
}

function compareOrderedIds(
  expected: Iterator<unknown>,
  actual: Iterator<unknown>,
): {
  readonly expected: number;
  readonly actual: number;
  readonly missing: number;
  readonly extraneous: number;
} {
  let expectedId = nextOrderedId(expected);
  let actualId = nextOrderedId(actual);
  let expectedCount = 0;
  let actualCount = 0;
  let missing = 0;
  let extraneous = 0;
  while (expectedId !== null || actualId !== null) {
    if (actualId === null || (expectedId !== null && expectedId < actualId)) {
      expectedCount += 1;
      missing += 1;
      expectedId = nextOrderedId(expected);
      continue;
    }
    if (expectedId === null || actualId < expectedId) {
      actualCount += 1;
      extraneous += 1;
      actualId = nextOrderedId(actual);
      continue;
    }
    expectedCount += 1;
    actualCount += 1;
    expectedId = nextOrderedId(expected);
    actualId = nextOrderedId(actual);
  }
  return {
    expected: expectedCount,
    actual: actualCount,
    missing,
    extraneous,
  };
}

function nextOrderedId(iterator: Iterator<unknown>): string | null {
  const next = iterator.next();
  if (next.done === true) return null;
  return requiredString(asRecord(next.value), "id");
}

function validateExtensionPath(path: string): string {
  if (!isAbsolute(path) || path.includes("\0")) {
    throw new TypeError("Local vector extension path is invalid");
  }
  const metadata = lstatSync(path);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink < 1 ||
    (metadata.mode & 0o022) !== 0
  ) {
    throw new TypeError("Local vector extension path is unsafe");
  }
  return path;
}

function parseGenerationRow(
  rawRow: Readonly<Record<string, SQLOutputValue>>,
): LocalVectorGenerationState {
  const row = asRecord(rawRow);
  const status = requiredString(row, "status");
  if (!isGenerationStatus(status)) {
    throw new Error("Local vector generation status is invalid");
  }
  return Object.freeze({
    model: requiredString(row, "model"),
    dimensions: requiredNumber(row, "dimensions"),
    generation: requiredNumber(row, "generation"),
    status,
    records: requiredNumber(row, "records"),
  });
}

function parseGeneration(raw: LocalVectorGeneration): LocalVectorGeneration {
  if (
    typeof raw.model !== "string" ||
    raw.model.trim().length === 0 ||
    raw.model.length > 200
  ) {
    throw new TypeError("Local vector model is invalid");
  }
  return Object.freeze({
    model: raw.model,
    dimensions: parsePositiveInteger(raw.dimensions, "dimensions"),
    generation: parseNonnegativeInteger(raw.generation, "generation"),
  });
}

function parseRecord(raw: VectorRecord): VectorRecord {
  const parsed = VectorRecordSchema.safeParse(raw);
  if (!parsed.success || parsed.data.values.length === 0) {
    throw new TypeError("Local vector record is invalid");
  }
  return parsed.data;
}

function parseMetadata(raw: string): Readonly<Record<string, JsonValue>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Local vector metadata is corrupt");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Local vector metadata is corrupt");
  }
  return Object.freeze(parsed as Record<string, JsonValue>);
}

function parseId(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new TypeError("Local vector id is invalid");
  }
  return raw;
}

function parseRebuildId(raw: string): string {
  if (!/^sha256:[a-f0-9]{64}$/u.test(raw)) {
    throw new TypeError("Local vector rebuild ID is invalid");
  }
  return raw;
}

function parsePositiveInteger(raw: number, name: string): number {
  if (!Number.isSafeInteger(raw) || raw < 1) {
    throw new TypeError(`Local vector ${name} is invalid`);
  }
  return raw;
}

function parseNonnegativeInteger(raw: number, name: string): number {
  if (!Number.isSafeInteger(raw) || raw < 0) {
    throw new TypeError(`Local vector ${name} is invalid`);
  }
  return raw;
}

function vectorBlob(values: readonly number[]): Uint8Array {
  return new Uint8Array(Float32Array.from(values).buffer);
}

function spaceKey(space: SpaceContext): string {
  assertSpaceContext(space);
  return space.spaceId;
}

function isGenerationStatus(
  value: string,
): value is LocalVectorGenerationState["status"] {
  return value === "active" || value === "building" || value === "retired";
}

function chmodIfPresent(path: string): void {
  try {
    chmodSync(path, PRIVATE_FILE_MODE);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw error;
    }
  }
}
