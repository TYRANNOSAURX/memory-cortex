import {
  FactRecordSchema,
  SanitizedSourceChangeDescriptorSchema,
  SearchDocumentSchema,
  assertSpaceContext,
  createSpaceContext,
  type FactQueryStore,
  type FactRecord,
  type LedgerRow,
  type LedgerRowKind,
  type LedgerStore,
  type PendingFactsPage,
  type PendingFactsRequest,
  type SearchDocument,
  type SpaceContext,
} from "@memory-cortex/contracts";
import type {
  SearchDocumentRecord,
  SearchDocumentRepository,
} from "@memory-cortex/core";
import type {
  DesiredProjectionWork,
  ProjectionClaim,
  ProjectionRebuildRepository,
  ProjectionRebuildSeedResult,
  ProjectionRebuildSpaceStatus,
  ProjectionRebuildTarget,
  ProjectionRepository,
  SourceProjectionDocument,
} from "@memory-cortex/runtime-common";
import { projectionRebuildSpaceComplete } from "@memory-cortex/runtime-common";

import {
  LocalDatabase,
  asRecord,
  parseJson,
  requiredNumber,
  requiredString,
  type LocalPersistenceOptions,
} from "./database.js";

export interface LocalRuntimeQueryProviderOptions extends LocalPersistenceOptions {
  readonly ledger: LedgerStore;
}

export interface LocalConnectorSourceHead {
  readonly connectorInstanceId: string;
  readonly externalId: string;
  readonly disposition: "present" | "deleted";
  readonly generation: number;
  readonly revision: string;
  readonly observedAt: string;
  readonly workId: string;
  readonly sequence: number;
}

export interface LocalConnectorSourceHeadPage {
  readonly sources: readonly LocalConnectorSourceHead[];
  readonly nextAfterExternalId?: string;
}

export interface LocalConnectorProjectionWorkStatus {
  readonly total: number;
  readonly missing: number;
  readonly pending: number;
  readonly projecting: number;
  readonly ready: number;
  readonly failed: number;
  readonly dead: number;
}

export interface ListLocalConnectorSourceHeadsOptions {
  readonly limit: number;
  readonly afterExternalId?: string;
  /** Exclude canonical delete heads and return only currently present sources. */
  readonly presentOnly?: boolean;
}

export interface ReviveDeadProjectionsOptions {
  /** Stable product repair identifier; each resource is revived once per ID. */
  readonly repairId: string;
  readonly generation: number;
  readonly limit: number;
  readonly now?: number;
}

type StoredContext = Readonly<{
  spaceId: string;
  principalId: string;
  authority: SpaceContext["authority"];
  capabilities: readonly string[];
}>;

/** SQLite projection/query state layered over the authoritative local ledger. */
export class LocalRuntimeQueryProvider
  implements
    SearchDocumentRepository,
    FactQueryStore,
    ProjectionRepository,
    ProjectionRebuildRepository
{
  readonly #local: LocalDatabase;
  readonly #ledger: LedgerStore;

  constructor(options: LocalRuntimeQueryProviderOptions) {
    this.#local = new LocalDatabase(options);
    this.#ledger = options.ledger;
    this.#local.database.exec(`
      CREATE TABLE IF NOT EXISTS local_search_documents (
        space_key TEXT NOT NULL,
        document_id TEXT NOT NULL,
        logical_key TEXT NOT NULL,
        source_key TEXT,
        source_generation INTEGER CHECK (
          source_generation IS NULL OR source_generation > 0
        ),
        document_json TEXT NOT NULL,
        authority TEXT NOT NULL CHECK (
          authority IN ('interactive','session-miner','connector','admin')
        ),
        origin TEXT NOT NULL CHECK (
          origin IN ('admin','connector','interactive','model-derived','session')
        ),
        generation INTEGER NOT NULL CHECK (generation >= 0),
        fact_sequence INTEGER NOT NULL CHECK (fact_sequence >= 0),
        current INTEGER NOT NULL CHECK (current IN (0,1)),
        PRIMARY KEY (space_key, document_id),
        CHECK (
          (source_key IS NULL AND source_generation IS NULL) OR
          (source_key IS NOT NULL AND source_generation IS NOT NULL)
        )
      ) STRICT;
      CREATE INDEX IF NOT EXISTS local_search_documents_current_idx
        ON local_search_documents(space_key, current, generation, document_id);
      CREATE INDEX IF NOT EXISTS local_search_documents_source_idx
        ON local_search_documents(
          space_key, source_key, current, source_generation, fact_sequence
        );
      CREATE UNIQUE INDEX IF NOT EXISTS local_search_documents_one_current
        ON local_search_documents(space_key, logical_key) WHERE current = 1;

      CREATE TABLE IF NOT EXISTS local_projection_state (
        space_key TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        status TEXT NOT NULL CHECK (
          status IN ('pending','projecting','ready','failed','dead')
        ),
        code TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        next_attempt_at INTEGER NOT NULL CHECK (next_attempt_at >= 0),
        lease_token TEXT,
        lease_expires_at INTEGER,
        rebuild_id TEXT,
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        PRIMARY KEY (space_key, resource_id),
        CHECK (
          (status = 'projecting' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL) OR
          (status <> 'projecting' AND lease_token IS NULL AND lease_expires_at IS NULL)
        )
      ) STRICT;
      CREATE INDEX IF NOT EXISTS local_projection_state_status_idx
        ON local_projection_state(
          space_key, status, next_attempt_at, generation
        );
      CREATE TABLE IF NOT EXISTS local_projection_space_locks (
        space_key TEXT PRIMARY KEY,
        lease_token TEXT NOT NULL,
        lease_expires_at INTEGER NOT NULL CHECK (lease_expires_at >= 0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS local_projection_revival_audit (
        space_key TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        repair_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        previous_attempt_count INTEGER NOT NULL CHECK (
          previous_attempt_count >= 0
        ),
        revived_at INTEGER NOT NULL CHECK (revived_at >= 0),
        PRIMARY KEY (space_key, resource_id, repair_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS local_projection_revival_audit_repair_idx
        ON local_projection_revival_audit(
          repair_id, space_key, revived_at, resource_id
        );
      CREATE TABLE IF NOT EXISTS local_projection_repairs (
        repair_id TEXT PRIMARY KEY,
        initialized_at INTEGER NOT NULL CHECK (initialized_at >= 0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS local_projection_rebuild_spaces (
        rebuild_id TEXT NOT NULL,
        space_key TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        semantic INTEGER NOT NULL CHECK (semantic IN (0,1)),
        derived_state_purged INTEGER NOT NULL DEFAULT 0 CHECK (
          derived_state_purged IN (0,1)
        ),
        vector_state_reset INTEGER NOT NULL DEFAULT 0 CHECK (
          vector_state_reset IN (0,1)
        ),
        seed_cursor INTEGER NOT NULL DEFAULT 0 CHECK (seed_cursor >= 0),
        seeded_count INTEGER NOT NULL DEFAULT 0 CHECK (seeded_count >= 0),
        seed_complete INTEGER NOT NULL DEFAULT 0 CHECK (seed_complete IN (0,1)),
        seed_head_sequence INTEGER CHECK (
          seed_head_sequence IS NULL OR seed_head_sequence >= 0
        ),
        seed_head_hash TEXT,
        validated INTEGER NOT NULL DEFAULT 0 CHECK (validated IN (0,1)),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        PRIMARY KEY (rebuild_id, space_key),
        CHECK (
          (seed_complete = 0 AND seed_head_sequence IS NULL AND seed_head_hash IS NULL) OR
          (seed_complete = 1 AND seed_head_sequence IS NOT NULL)
        )
      ) STRICT;
    `);
    this.#ensureProjectionRebuildSchema();
  }

  async getMany(
    space: SpaceContext,
    documentIds: readonly string[],
  ): Promise<readonly SearchDocumentRecord[]> {
    assertSpaceContext(space);
    if (documentIds.length === 0) return [];
    if (documentIds.length > 100) throw new RangeError("Too many document IDs");
    const placeholders = documentIds.map(() => "?").join(",");
    return this.#local.database
      .prepare(
        `SELECT document_json, authority, origin, generation, current
         FROM local_search_documents
         WHERE space_key = ? AND document_id IN (${placeholders})`,
      )
      .all(space.spaceId, ...documentIds)
      .map(parseSearchDocumentRow);
  }

  async open(
    space: SpaceContext,
    documentId: string,
  ): Promise<SearchDocumentRecord | null> {
    assertSpaceContext(space);
    const raw = this.#local.database
      .prepare(
        `SELECT document_json, authority, origin, generation, current
         FROM local_search_documents
         WHERE space_key = ? AND document_id = ? LIMIT 1`,
      )
      .get(space.spaceId, documentId);
    return raw === undefined ? null : parseSearchDocumentRow(raw);
  }

  async listCurrent(
    space: SpaceContext,
    limit: number,
  ): Promise<readonly SearchDocumentRecord[]> {
    assertSpaceContext(space);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError("Current document limit is invalid");
    }
    return this.#local.database
      .prepare(
        `SELECT document_json, authority, origin, generation, current
         FROM local_search_documents
         WHERE space_key = ? AND current = 1
         ORDER BY generation DESC, document_id ASC LIMIT ?`,
      )
      .all(space.spaceId, limit)
      .map(parseSearchDocumentRow);
  }

  async listPending(
    space: SpaceContext,
    request: PendingFactsRequest,
  ): Promise<PendingFactsPage> {
    assertSpaceContext(space);
    if (
      !Number.isSafeInteger(request.limit) ||
      request.limit < 1 ||
      request.limit > 100
    ) {
      throw new TypeError("Pending fact limit is invalid");
    }
    const after = parsePendingCursor(request.cursor);
    const facts: FactRecord[] = [];
    for await (const row of scanLedger(this.#ledger, space, ["fact"], after)) {
      const fact = FactRecordSchema.parse(row.payload);
      if (
        fact.chainSequence <= after ||
        !["session-miner", "connector"].includes(fact.authority) ||
        fact.tombstone
      ) {
        continue;
      }
      const current = await this.#ledger.read(space, {
        type: "get-current-fact",
        entityId: fact.entityId,
        path: fact.path,
        attribute: fact.attribute,
      });
      if (
        current.type !== "fact" ||
        current.fact === null ||
        current.fact.factId !== fact.factId
      ) {
        continue;
      }
      facts.push(fact);
      if (facts.length > request.limit) break;
    }
    const page = facts.slice(0, request.limit);
    const last = page.at(-1);
    return {
      protocolVersion: 1,
      facts: page,
      ...(facts.length > request.limit && last !== undefined
        ? { nextCursor: `pending-v1:${last.chainSequence}` }
        : {}),
    };
  }

  async markPending(
    space: SpaceContext,
    resourceId: string,
    generation: number,
    now = Date.now(),
  ): Promise<void> {
    assertSpaceContext(space);
    assertProjectionBounds(generation, now);
    this.#local.database
      .prepare(
        `INSERT INTO local_projection_state(
           space_key, resource_id, generation, status, code, attempt_count,
           next_attempt_at, lease_token, lease_expires_at, updated_at
         ) VALUES (?, ?, ?, 'pending', 'projection-pending', 0, ?, NULL, NULL, ?)
         ON CONFLICT(space_key, resource_id) DO UPDATE SET
           generation = MAX(generation, excluded.generation),
           status = CASE WHEN status IN ('ready','dead') THEN status ELSE 'pending' END,
           code = CASE WHEN status IN ('ready','dead') THEN code ELSE 'projection-pending' END,
           next_attempt_at = CASE
             WHEN status IN ('ready','dead') THEN next_attempt_at
             ELSE excluded.next_attempt_at END,
           lease_token = NULL,
           lease_expires_at = NULL,
           updated_at = excluded.updated_at`,
      )
      .run(space.spaceId, resourceId, generation, now, now);
    this.#local.secureFiles();
  }

  async listDueProjectionSpaces(
    now: number,
    limit: number,
  ): Promise<readonly string[]> {
    if (
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      throw new TypeError("Projection sweep bounds are invalid");
    }
    return this.#local.database
      .prepare(
        `SELECT space_key FROM local_projection_state
         WHERE (status IN ('pending','failed') AND next_attempt_at <= ?)
            OR (status = 'projecting' AND lease_expires_at <= ?)
         GROUP BY space_key
         ORDER BY MIN(generation) ASC, space_key ASC LIMIT ?`,
      )
      .all(now, now, limit)
      .map((raw) => requiredString(asRecord(raw), "space_key"));
  }

  /**
   * Revives a bounded dead cohort for an identified product repair.
   *
   * The first invocation fixes a time cutoff for the pre-repair dead cohort.
   * Durable audit keys make revival one-shot per resource, while the cutoff
   * prevents future unrelated failures from entering this product repair.
   */
  async reviveDeadProjections(
    space: SpaceContext,
    options: ReviveDeadProjectionsOptions,
  ): Promise<number> {
    assertSpaceContext(space);
    const now = options.now ?? Date.now();
    assertProjectionBounds(options.generation, now);
    if (
      !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(options.repairId) ||
      !Number.isSafeInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > 100
    ) {
      throw new TypeError("Projection revival bounds are invalid");
    }

    return this.#local.transaction(() => {
      this.#local.database
        .prepare(
          `INSERT OR IGNORE INTO local_projection_repairs(
             repair_id, initialized_at
           ) VALUES (?, ?)`,
        )
        .run(options.repairId, now);
      const initializedAt = requiredNumber(
        asRecord(
          this.#local.database
            .prepare(
              `SELECT initialized_at FROM local_projection_repairs
               WHERE repair_id = ?`,
            )
            .get(options.repairId),
        ),
        "initialized_at",
      );
      const candidates = this.#local.database
        .prepare(
          `SELECT state.resource_id, state.attempt_count
           FROM local_projection_state AS state
           LEFT JOIN local_projection_revival_audit AS audit
             ON audit.space_key = state.space_key
            AND audit.resource_id = state.resource_id
            AND audit.repair_id = ?
           WHERE state.space_key = ? AND state.generation = ?
             AND state.status = 'dead' AND audit.resource_id IS NULL
             AND state.updated_at < ?
           ORDER BY state.resource_id ASC LIMIT ?`,
        )
        .all(
          options.repairId,
          space.spaceId,
          options.generation,
          initializedAt,
          options.limit,
        )
        .map((raw) => {
          const row = asRecord(raw);
          return {
            resourceId: requiredString(row, "resource_id"),
            attemptCount: requiredNumber(row, "attempt_count"),
          };
        });

      let revived = 0;
      for (const candidate of candidates) {
        this.#local.database
          .prepare(
            `INSERT INTO local_projection_revival_audit(
               space_key, resource_id, repair_id, generation,
               previous_attempt_count, revived_at
             ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            space.spaceId,
            candidate.resourceId,
            options.repairId,
            options.generation,
            candidate.attemptCount,
            now,
          );
        const result = this.#local.database
          .prepare(
            `UPDATE local_projection_state
             SET status = 'pending', code = ?, attempt_count = 0,
                 next_attempt_at = ?, lease_token = NULL,
                 lease_expires_at = NULL, updated_at = ?
             WHERE space_key = ? AND resource_id = ? AND generation = ?
               AND status = 'dead'`,
          )
          .run(
            `projection-revived:${options.repairId}`,
            now,
            now,
            space.spaceId,
            candidate.resourceId,
            options.generation,
          );
        revived += Number(result.changes);
      }
      this.#local.secureFiles();
      return revived;
    });
  }

  async seedMissingProjections(
    generation: number,
    now: number,
    limit: number,
  ): Promise<number> {
    if (
      !Number.isSafeInteger(generation) ||
      generation < 0 ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1_000
    ) {
      throw new TypeError("Projection seed bounds are invalid");
    }
    const candidates: {
      readonly spaceId: string;
      readonly resourceId: string;
    }[] = [];
    for (const space of this.#knownSpaces()) {
      for await (const row of scanLedger(this.#ledger, space, [
        "fact",
        "desired-work",
      ])) {
        const resourceId = projectableRowId(row);
        if (
          resourceId === null ||
          this.#projectionExists(space.spaceId, resourceId)
        )
          continue;
        candidates.push({ spaceId: space.spaceId, resourceId });
        if (candidates.length >= limit) break;
      }
      if (candidates.length >= limit) break;
    }
    return this.#local.transaction(() => {
      const insert = this.#local.database.prepare(
        `INSERT OR IGNORE INTO local_projection_state(
           space_key, resource_id, generation, status, code, attempt_count,
           next_attempt_at, lease_token, lease_expires_at, updated_at
         ) VALUES (?, ?, ?, 'pending', 'projection-recovered', 0, ?, NULL, NULL, ?)`,
      );
      let inserted = 0;
      for (const candidate of candidates) {
        const changes = insert.run(
          candidate.spaceId,
          candidate.resourceId,
          generation,
          now,
          now,
        ).changes;
        inserted += Number(changes);
      }
      return inserted;
    });
  }

  async listKnownProjectionSpaceIds(): Promise<readonly string[]> {
    return this.#knownSpaces().map(({ spaceId }) => spaceId);
  }

  async beginProjectionRebuild(
    rebuildId: string,
    targets: readonly ProjectionRebuildTarget[],
    now: number,
  ): Promise<void> {
    assertRebuildId(rebuildId);
    assertNonnegativeInteger(now, "Projection rebuild clock is invalid");
    const ordered = validateRebuildTargets(targets);
    this.#local.transaction(() => {
      const existing = this.#local.database
        .prepare(
          `SELECT space_key, generation, semantic
           FROM local_projection_rebuild_spaces
           WHERE rebuild_id = ? ORDER BY space_key ASC`,
        )
        .all(rebuildId)
        .map((raw) => {
          const row = asRecord(raw);
          return {
            spaceId: requiredString(row, "space_key"),
            generation: requiredNumber(row, "generation"),
            semantic: requiredNumber(row, "semantic") === 1,
          };
        });
      if (existing.length > 0) {
        if (JSON.stringify(existing) !== JSON.stringify(ordered)) {
          throw new Error("Projection rebuild configuration changed");
        }
        this.#local.database
          .prepare(
            `UPDATE local_projection_state SET rebuild_id = NULL
             WHERE rebuild_id IS NOT NULL AND rebuild_id <> ?`,
          )
          .run(rebuildId);
        this.#local.database
          .prepare(
            `DELETE FROM local_projection_rebuild_spaces
             WHERE rebuild_id <> ?`,
          )
          .run(rebuildId);
        this.#purgeRebuildDerivedState(rebuildId, ordered, now);
        return;
      }

      this.#local.database
        .prepare("UPDATE local_projection_state SET rebuild_id = NULL")
        .run();
      this.#local.database
        .prepare("DELETE FROM local_projection_rebuild_spaces")
        .run();
      const insert = this.#local.database.prepare(
        `INSERT INTO local_projection_rebuild_spaces(
           rebuild_id, space_key, generation, semantic,
           derived_state_purged, vector_state_reset, seed_cursor,
           seeded_count, seed_complete, seed_head_sequence, seed_head_hash,
           validated, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, NULL, NULL, 0, ?, ?)`,
      );
      for (const target of ordered) {
        insert.run(
          rebuildId,
          target.spaceId,
          target.generation,
          target.semantic ? 1 : 0,
          now,
          now,
        );
      }
      this.#purgeRebuildDerivedState(rebuildId, ordered, now);
    });
  }

  async seedProjectionRebuild(
    space: SpaceContext,
    rebuildId: string,
    generation: number,
    now: number,
    limit: number,
  ): Promise<ProjectionRebuildSeedResult> {
    assertSpaceContext(space);
    assertRebuildId(rebuildId);
    assertProjectionBounds(generation, now);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
      throw new TypeError("Projection rebuild seed limit is invalid");
    }
    const state = this.#readRebuildSpace(rebuildId, space.spaceId);
    if (state.generation !== generation) {
      throw new Error("Projection rebuild generation changed");
    }
    if (!state.derivedStatePurged || !state.vectorStateReset) {
      throw new Error("Projection rebuild reset is incomplete");
    }
    const currentHead = await readChainHead(this.#ledger, space);
    if (
      state.seedComplete &&
      state.seedHeadSequence === currentHead.sequence &&
      state.seedHeadHash === currentHead.hash
    ) {
      return {
        spaceId: space.spaceId,
        seeded: 0,
        totalSeeded: state.seededCount,
        complete: true,
      };
    }

    const headBefore = currentHead;
    const candidates: Array<{
      readonly resourceId: string;
      readonly sequence: number;
    }> = [];
    let scanned = 0;
    let nextCursor = state.seedCursor;
    for await (const row of scanLedger(
      this.#ledger,
      space,
      ["fact", "desired-work"],
      state.seedCursor,
      limit,
    )) {
      scanned += 1;
      nextCursor = row.sequence;
      const resourceId = projectableRowId(row);
      if (resourceId !== null) {
        candidates.push({ resourceId, sequence: row.sequence });
      }
    }
    const headAfter = await readChainHead(this.#ledger, space);
    const stable = sameChainHead(headBefore, headAfter);
    const complete = stable && scanned < limit;
    const totalSeeded = this.#local.transaction(() => {
      const fresh = this.#readRebuildSpace(rebuildId, space.spaceId);
      if (
        fresh.seedCursor !== state.seedCursor ||
        fresh.seededCount !== state.seededCount
      ) {
        throw new Error("Projection rebuild seed advanced concurrently");
      }
      const forcePending = this.#local.database.prepare(
        `INSERT INTO local_projection_state(
           space_key, resource_id, generation, status, code, attempt_count,
           next_attempt_at, lease_token, lease_expires_at, rebuild_id,
           updated_at
         ) VALUES (?, ?, ?, 'pending', 'projection-restore-rebuild', 0, ?,
                   NULL, NULL, ?, ?)
         ON CONFLICT(space_key, resource_id) DO UPDATE SET
           generation = excluded.generation,
           status = 'pending',
           code = 'projection-restore-rebuild',
           attempt_count = 0,
           next_attempt_at = excluded.next_attempt_at,
           lease_token = NULL,
           lease_expires_at = NULL,
           rebuild_id = excluded.rebuild_id,
           updated_at = excluded.updated_at`,
      );
      for (const candidate of candidates) {
        forcePending.run(
          space.spaceId,
          candidate.resourceId,
          generation,
          now,
          rebuildId,
          now,
        );
      }
      this.#local.database
        .prepare(`DELETE FROM local_projection_space_locks WHERE space_key = ?`)
        .run(space.spaceId);
      const nextTotal = state.seededCount + candidates.length;
      this.#local.database
        .prepare(
          `UPDATE local_projection_rebuild_spaces SET
             seed_cursor = ?, seeded_count = ?, seed_complete = ?,
             seed_head_sequence = ?, seed_head_hash = ?, validated = 0,
             updated_at = ?
           WHERE rebuild_id = ? AND space_key = ?`,
        )
        .run(
          nextCursor,
          nextTotal,
          complete ? 1 : 0,
          complete ? headAfter.sequence : null,
          complete ? headAfter.hash : null,
          now,
          rebuildId,
          space.spaceId,
        );
      return nextTotal;
    });
    return {
      spaceId: space.spaceId,
      seeded: candidates.length,
      totalSeeded,
      complete,
    };
  }

  async markProjectionVectorReset(
    space: SpaceContext,
    rebuildId: string,
    generation: number,
    now: number,
  ): Promise<boolean> {
    assertSpaceContext(space);
    assertRebuildId(rebuildId);
    assertProjectionBounds(generation, now);
    const state = this.#readRebuildSpace(rebuildId, space.spaceId);
    if (state.generation !== generation || !state.derivedStatePurged) {
      return false;
    }
    if (state.vectorStateReset) return true;
    return (
      this.#local.database
        .prepare(
          `UPDATE local_projection_rebuild_spaces
           SET vector_state_reset = 1, validated = 0, updated_at = ?
           WHERE rebuild_id = ? AND space_key = ? AND generation = ?
             AND derived_state_purged = 1 AND vector_state_reset = 0`,
        )
        .run(now, rebuildId, space.spaceId, generation).changes === 1
    );
  }

  async projectionRebuildStatus(
    space: SpaceContext,
    rebuildId: string,
  ): Promise<ProjectionRebuildSpaceStatus> {
    assertSpaceContext(space);
    assertRebuildId(rebuildId);
    const state = this.#readRebuildSpace(rebuildId, space.spaceId);
    const currentHead = await readChainHead(this.#ledger, space);
    const seedComplete =
      state.seedComplete &&
      state.seedHeadSequence === currentHead.sequence &&
      state.seedHeadHash === currentHead.hash;
    const rawProjection = asRecord(
      this.#local.database
        .prepare(
          `SELECT COUNT(*) AS cohort,
             COALESCE(SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END), 0)
               AS ready,
             COALESCE(SUM(CASE
               WHEN status IN ('pending','projecting') THEN 1 ELSE 0 END), 0)
               AS pending,
             COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0)
               AS failed,
             COALESCE(SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END), 0)
               AS dead,
             COALESCE(SUM(CASE WHEN generation <> ? THEN 1 ELSE 0 END), 0)
               AS generation_mismatch
           FROM local_projection_state
           WHERE space_key = ? AND rebuild_id = ?`,
        )
        .get(state.generation, space.spaceId, rebuildId),
    );
    const rawDocuments = asRecord(
      this.#local.database
        .prepare(
          `SELECT COUNT(*) AS current_documents,
             COALESCE(SUM(CASE WHEN generation <> ? THEN 1 ELSE 0 END), 0)
               AS stale_documents
           FROM local_search_documents
           WHERE space_key = ? AND current = 1`,
        )
        .get(state.generation, space.spaceId),
    );
    const rawLexical = asRecord(
      this.#local.database
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM local_lexical_fts
              WHERE space_key = ? AND CAST(generation AS INTEGER) = ?)
               AS lexical_documents,
             (SELECT COUNT(*) FROM local_search_documents AS documents
              WHERE documents.space_key = ? AND documents.current = 1
                AND documents.generation = ? AND NOT EXISTS (
                  SELECT 1 FROM local_lexical_fts AS lexical
                  WHERE lexical.space_key = documents.space_key
                    AND lexical.document_id = documents.document_id
                    AND CAST(lexical.generation AS INTEGER) = documents.generation
                )) AS missing_lexical,
             (SELECT COUNT(*) FROM local_lexical_fts AS lexical
              WHERE lexical.space_key = ?
                AND CAST(lexical.generation AS INTEGER) = ? AND NOT EXISTS (
                  SELECT 1 FROM local_search_documents AS documents
                  WHERE documents.space_key = lexical.space_key
                    AND documents.document_id = lexical.document_id
                    AND documents.current = 1
                    AND documents.generation = CAST(lexical.generation AS INTEGER)
                )) AS extraneous_lexical,
             (SELECT COUNT(*) FROM local_lexical_fts
              WHERE space_key = ? AND CAST(generation AS INTEGER) <> ?)
               AS stale_lexical`,
        )
        .get(
          space.spaceId,
          state.generation,
          space.spaceId,
          state.generation,
          space.spaceId,
          state.generation,
          space.spaceId,
          state.generation,
        ),
    );
    return {
      spaceId: space.spaceId,
      generation: state.generation,
      semantic: state.semantic,
      derivedStatePurged: state.derivedStatePurged,
      vectorStateReset: state.vectorStateReset,
      seedComplete,
      expectedResources: state.seededCount,
      cohortResources: requiredNumber(rawProjection, "cohort"),
      readyResources: requiredNumber(rawProjection, "ready"),
      pendingResources: requiredNumber(rawProjection, "pending"),
      failedResources: requiredNumber(rawProjection, "failed"),
      deadResources: requiredNumber(rawProjection, "dead"),
      generationMismatchResources: requiredNumber(
        rawProjection,
        "generation_mismatch",
      ),
      currentDocuments: requiredNumber(rawDocuments, "current_documents"),
      staleGenerationDocuments: requiredNumber(rawDocuments, "stale_documents"),
      lexicalDocuments: requiredNumber(rawLexical, "lexical_documents"),
      missingLexicalDocuments: requiredNumber(rawLexical, "missing_lexical"),
      extraneousLexicalDocuments: requiredNumber(
        rawLexical,
        "extraneous_lexical",
      ),
      staleLexicalDocuments: requiredNumber(rawLexical, "stale_lexical"),
      validated: state.validated,
    };
  }

  async markProjectionRebuildValidated(
    rebuildId: string,
    spaceIds: readonly string[],
    now: number,
  ): Promise<boolean> {
    assertRebuildId(rebuildId);
    assertNonnegativeInteger(now, "Projection rebuild clock is invalid");
    const requested = validateSpaceIds(spaceIds);
    const known = this.#local.database
      .prepare(
        `SELECT space_key FROM local_projection_rebuild_spaces
         WHERE rebuild_id = ? ORDER BY space_key ASC`,
      )
      .all(rebuildId)
      .map((raw) => requiredString(asRecord(raw), "space_key"));
    if (JSON.stringify(known) !== JSON.stringify(requested)) return false;

    const contexts = new Map(
      this.#knownSpaces().map((context) => [context.spaceId, context] as const),
    );
    const statuses: ProjectionRebuildSpaceStatus[] = [];
    for (const spaceId of requested) {
      const context = contexts.get(spaceId);
      if (context === undefined) {
        const state = this.#readRebuildSpace(rebuildId, spaceId);
        if (state.seededCount !== 0 || !state.seedComplete) return false;
        continue;
      }
      statuses.push(await this.projectionRebuildStatus(context, rebuildId));
    }
    if (statuses.some((status) => !projectionRebuildSpaceComplete(status))) {
      return false;
    }

    return this.#local.transaction(() => {
      for (const spaceId of requested) {
        const state = this.#readRebuildSpace(rebuildId, spaceId);
        const counts = asRecord(
          this.#local.database
            .prepare(
              `SELECT COUNT(*) AS cohort,
                 COALESCE(SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END), 0)
                   AS ready,
                 COALESCE(SUM(CASE
                   WHEN status IN ('pending','projecting','failed','dead')
                   THEN 1 ELSE 0 END), 0) AS not_ready,
                 COALESCE(SUM(CASE WHEN generation <> ? THEN 1 ELSE 0 END), 0)
                   AS generation_mismatch
               FROM local_projection_state
               WHERE space_key = ? AND rebuild_id = ?`,
            )
            .get(state.generation, spaceId, rebuildId),
        );
        const stale = requiredNumber(
          asRecord(
            this.#local.database
              .prepare(
                `SELECT COALESCE(SUM(CASE
                   WHEN generation <> ? THEN 1 ELSE 0 END), 0) AS stale
                 FROM local_search_documents
                 WHERE space_key = ? AND current = 1`,
              )
              .get(state.generation, spaceId),
          ),
          "stale",
        );
        const lexical = asRecord(
          this.#local.database
            .prepare(
              `SELECT
                 (SELECT COUNT(*) FROM local_lexical_fts
                  WHERE space_key = ? AND CAST(generation AS INTEGER) = ?)
                   AS lexical_count,
                 (SELECT COUNT(*) FROM local_search_documents AS documents
                  WHERE documents.space_key = ? AND documents.current = 1
                    AND documents.generation = ? AND NOT EXISTS (
                      SELECT 1 FROM local_lexical_fts AS lexical
                      WHERE lexical.space_key = documents.space_key
                        AND lexical.document_id = documents.document_id
                        AND CAST(lexical.generation AS INTEGER) = documents.generation
                    )) AS missing,
                 (SELECT COUNT(*) FROM local_lexical_fts AS lexical
                  WHERE lexical.space_key = ? AND NOT EXISTS (
                    SELECT 1 FROM local_search_documents AS documents
                    WHERE documents.space_key = lexical.space_key
                      AND documents.document_id = lexical.document_id
                      AND documents.current = 1
                      AND documents.generation = CAST(lexical.generation AS INTEGER)
                  )) AS extraneous`,
            )
            .get(spaceId, state.generation, spaceId, state.generation, spaceId),
        );
        if (
          !state.derivedStatePurged ||
          !state.vectorStateReset ||
          !state.seedComplete ||
          requiredNumber(counts, "cohort") !== state.seededCount ||
          requiredNumber(counts, "ready") !== state.seededCount ||
          requiredNumber(counts, "not_ready") !== 0 ||
          requiredNumber(counts, "generation_mismatch") !== 0 ||
          stale !== 0 ||
          requiredNumber(lexical, "lexical_count") !==
            requiredNumber(
              asRecord(
                this.#local.database
                  .prepare(
                    `SELECT COUNT(*) AS count
                     FROM local_search_documents
                     WHERE space_key = ? AND current = 1`,
                  )
                  .get(spaceId),
              ),
              "count",
            ) ||
          requiredNumber(lexical, "missing") !== 0 ||
          requiredNumber(lexical, "extraneous") !== 0
        ) {
          return false;
        }
      }
      const result = this.#local.database
        .prepare(
          `UPDATE local_projection_rebuild_spaces
           SET validated = 1, updated_at = ? WHERE rebuild_id = ?`,
        )
        .run(now, rebuildId);
      return Number(result.changes) === requested.length;
    });
  }

  async acquireProjectionSpace(
    space: SpaceContext,
    leaseToken: string,
    now: number,
    leaseExpiresAt: number,
  ): Promise<boolean> {
    assertSpaceContext(space);
    assertLeaseBounds(now, leaseExpiresAt);
    const raw = this.#local.database
      .prepare(
        `INSERT INTO local_projection_space_locks(
           space_key, lease_token, lease_expires_at
         ) VALUES (?, ?, ?)
         ON CONFLICT(space_key) DO UPDATE SET
           lease_token = excluded.lease_token,
           lease_expires_at = excluded.lease_expires_at
         WHERE local_projection_space_locks.lease_expires_at <= ?
         RETURNING lease_token`,
      )
      .get(space.spaceId, leaseToken, leaseExpiresAt, now);
    return (
      raw !== undefined &&
      requiredString(asRecord(raw), "lease_token") === leaseToken
    );
  }

  async releaseProjectionSpace(
    space: SpaceContext,
    leaseToken: string,
  ): Promise<void> {
    assertSpaceContext(space);
    this.#local.database
      .prepare(
        `DELETE FROM local_projection_space_locks
         WHERE space_key = ? AND lease_token = ?`,
      )
      .run(space.spaceId, leaseToken);
  }

  async claimProjection(
    space: SpaceContext,
    leaseToken: string,
    now: number,
    leaseExpiresAt: number,
  ): Promise<ProjectionClaim | null> {
    assertSpaceContext(space);
    assertLeaseBounds(now, leaseExpiresAt);
    return this.#local.transaction(() => {
      const raw = this.#local.database
        .prepare(
          `SELECT resource_id, generation, attempt_count
           FROM local_projection_state
           WHERE space_key = ? AND (
             (status IN ('pending','failed') AND next_attempt_at <= ?) OR
             (status = 'projecting' AND lease_expires_at <= ?)
           )
           ORDER BY
             CASE WHEN code LIKE 'projection-revived:%' THEN 0 ELSE 1 END ASC,
             generation ASC, resource_id ASC LIMIT 1`,
        )
        .get(space.spaceId, now, now);
      if (raw === undefined) return null;
      const row = asRecord(raw);
      const resourceId = requiredString(row, "resource_id");
      const attemptCount = requiredNumber(row, "attempt_count") + 1;
      const result = this.#local.database
        .prepare(
          `UPDATE local_projection_state
           SET status = 'projecting', code = 'projection-running',
               attempt_count = ?, lease_token = ?, lease_expires_at = ?,
               updated_at = ?
           WHERE space_key = ? AND resource_id = ?`,
        )
        .run(
          attemptCount,
          leaseToken,
          leaseExpiresAt,
          now,
          space.spaceId,
          resourceId,
        );
      if (result.changes !== 1) return null;
      return {
        spaceId: space.spaceId,
        factId: resourceId,
        generation: requiredNumber(row, "generation"),
        attemptCount,
        leaseToken,
      };
    });
  }

  async completeProjection(
    claim: ProjectionClaim,
    now: number,
  ): Promise<boolean> {
    assertNonnegativeInteger(now, "Projection clock is invalid");
    return (
      this.#local.database
        .prepare(
          `UPDATE local_projection_state
         SET status = 'ready', code = 'projection-ready', next_attempt_at = ?,
             lease_token = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE space_key = ? AND resource_id = ? AND status = 'projecting'
           AND lease_token = ?`,
        )
        .run(now, now, claim.spaceId, claim.factId, claim.leaseToken)
        .changes === 1
    );
  }

  async failProjection(
    claim: ProjectionClaim,
    now: number,
    nextAttemptAt: number,
    dead: boolean,
  ): Promise<boolean> {
    assertNonnegativeInteger(now, "Projection clock is invalid");
    assertNonnegativeInteger(
      nextAttemptAt,
      "Projection retry clock is invalid",
    );
    return (
      this.#local.database
        .prepare(
          `UPDATE local_projection_state
         SET status = ?, code = ?, next_attempt_at = ?, lease_token = NULL,
             lease_expires_at = NULL, updated_at = ?
         WHERE space_key = ? AND resource_id = ? AND status = 'projecting'
           AND lease_token = ?`,
        )
        .run(
          dead ? "dead" : "failed",
          dead ? "projection-dead" : "projection-retry-scheduled",
          nextAttemptAt,
          now,
          claim.spaceId,
          claim.factId,
          claim.leaseToken,
        ).changes === 1
    );
  }

  async upsertFact(
    space: SpaceContext,
    fact: FactRecord,
    indexGeneration: number,
  ): Promise<SearchDocument> {
    assertSpaceContext(space);
    assertNonnegativeInteger(indexGeneration, "Search generation is invalid");
    const document = factToSearchDocument(fact);
    const logicalKey = JSON.stringify([
      fact.entityId,
      fact.path,
      fact.attribute,
    ]);
    const origin = factOrigin(fact);
    this.#local.transaction(() => {
      this.#local.database
        .prepare(
          `UPDATE local_search_documents SET current = 0
           WHERE space_key = ? AND logical_key = ? AND fact_sequence <= ?`,
        )
        .run(space.spaceId, logicalKey, fact.chainSequence);
      this.#local.database
        .prepare(
          `INSERT INTO local_search_documents(
             space_key, document_id, logical_key, source_key,
             source_generation, document_json, authority, origin, generation,
             fact_sequence, current
           ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?,
             CASE WHEN EXISTS (
               SELECT 1 FROM local_search_documents
               WHERE space_key = ? AND logical_key = ? AND current = 1
                 AND fact_sequence > ?
             ) THEN 0 ELSE 1 END
           ) ON CONFLICT(space_key, document_id) DO UPDATE SET
             logical_key = excluded.logical_key,
             source_key = NULL,
             source_generation = NULL,
             document_json = excluded.document_json,
             authority = excluded.authority,
             origin = excluded.origin,
             generation = excluded.generation,
             fact_sequence = excluded.fact_sequence,
             current = excluded.current`,
        )
        .run(
          space.spaceId,
          document.documentId,
          logicalKey,
          JSON.stringify(document),
          fact.authority,
          origin,
          indexGeneration,
          fact.chainSequence,
          space.spaceId,
          logicalKey,
          fact.chainSequence,
        );
    });
    return document;
  }

  async retireLogicalFact(
    space: SpaceContext,
    fact: FactRecord,
  ): Promise<void> {
    assertSpaceContext(space);
    const logicalKey = JSON.stringify([
      fact.entityId,
      fact.path,
      fact.attribute,
    ]);
    this.#local.database
      .prepare(
        `UPDATE local_search_documents SET current = 0
         WHERE space_key = ? AND logical_key = ?`,
      )
      .run(space.spaceId, logicalKey);
  }

  async retireDocument(space: SpaceContext, documentId: string): Promise<void> {
    assertSpaceContext(space);
    this.#local.database
      .prepare(
        `UPDATE local_search_documents SET current = 0
         WHERE space_key = ? AND document_id = ?`,
      )
      .run(space.spaceId, documentId);
  }

  async loadDesiredWork(
    space: SpaceContext,
    workId: string,
  ): Promise<DesiredProjectionWork | null> {
    assertSpaceContext(space);
    const sequence = desiredWorkSequence(workId);
    if (sequence === null) return null;
    for await (const row of scanLedger(
      this.#ledger,
      space,
      ["desired-work"],
      sequence - 1,
      1,
    )) {
      if (row.sequence !== sequence) return null;
      return parseDesiredWork(row, workId);
    }
    return null;
  }

  async isCurrentDesiredWork(
    space: SpaceContext,
    work: DesiredProjectionWork,
  ): Promise<boolean> {
    assertSpaceContext(space);
    const externalId = sourceChangeExternalId(work.change);
    let newest: DesiredProjectionWork | null = null;
    for await (const row of scanLedger(this.#ledger, space, ["desired-work"])) {
      const payload = asDesiredWorkRecord(row.payload);
      const candidate = parseDesiredWork(
        row,
        requiredString(payload, "workId"),
      );
      if (
        candidate.connectorInstanceId !== work.connectorInstanceId ||
        sourceChangeExternalId(candidate.change) !== externalId
      ) {
        continue;
      }
      if (
        newest === null ||
        sourceChangeGeneration(candidate.change) >
          sourceChangeGeneration(newest.change) ||
        (sourceChangeGeneration(candidate.change) ===
          sourceChangeGeneration(newest.change) &&
          candidate.sequence > newest.sequence)
      ) {
        newest = candidate;
      }
    }
    return newest?.sequence === work.sequence && newest.workId === work.workId;
  }

  /**
   * Enumerate the authoritative head for each connector/external-id pair.
   * The ledger desired-work stream, rather than the derived search tables, is
   * the source of truth. Delete heads remain visible unless `presentOnly` is
   * requested so restore/rebuild and retirement cannot resurrect old content.
   */
  async listConnectorSourceHeads(
    space: SpaceContext,
    connectorInstanceId: string,
    options: ListLocalConnectorSourceHeadsOptions,
  ): Promise<LocalConnectorSourceHeadPage> {
    assertSpaceContext(space);
    assertConnectorInstanceId(connectorInstanceId);
    if (
      !Number.isSafeInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > 1_000 ||
      (options.afterExternalId !== undefined &&
        options.afterExternalId.length === 0)
    ) {
      throw new TypeError("Connector source page bounds are invalid");
    }
    const heads = await this.#connectorSourceHeads(space, connectorInstanceId);
    const ordered = [...heads.entries()]
      .filter(
        ([externalId, work]) =>
          (options.afterExternalId === undefined ||
            externalId > options.afterExternalId) &&
          (!options.presentOnly || work.change.type === "upsert"),
      )
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const selected = ordered.slice(0, options.limit);
    const hasMore = ordered.length > selected.length;
    return Object.freeze({
      sources: Object.freeze(
        selected.map(([, work]) => connectorSourceHead(work)),
      ),
      ...(hasMore
        ? { nextAfterExternalId: selected.at(-1)?.[0] as string }
        : {}),
    });
  }

  /** Count only currently searchable derived documents for this connector. */
  async countCurrentConnectorDocuments(
    space: SpaceContext,
    connectorInstanceId: string,
  ): Promise<number> {
    assertSpaceContext(space);
    assertConnectorInstanceId(connectorInstanceId);
    const row = asRecord(
      this.#local.database
        .prepare(
          `SELECT COUNT(*) AS count FROM local_search_documents
           WHERE space_key = ? AND current = 1 AND source_key IS NOT NULL
             AND json_extract(source_key, '$[0]') = ?`,
        )
        .get(space.spaceId, connectorInstanceId),
    );
    return requiredNonnegativeCount(row, "count");
  }

  /**
   * Report projection convergence for every immutable desired-work row owned
   * by a connector. Missing rows expose the ledger-commit/enqueue crash seam.
   */
  async connectorProjectionWorkStatus(
    space: SpaceContext,
    connectorInstanceId: string,
  ): Promise<LocalConnectorProjectionWorkStatus> {
    assertSpaceContext(space);
    assertConnectorInstanceId(connectorInstanceId);
    const counts = {
      total: 0,
      missing: 0,
      pending: 0,
      projecting: 0,
      ready: 0,
      failed: 0,
      dead: 0,
    };
    const statement = this.#local.database.prepare(
      `SELECT status FROM local_projection_state
       WHERE space_key = ? AND resource_id = ?`,
    );
    for await (const row of scanLedger(this.#ledger, space, ["desired-work"])) {
      const payload = asDesiredWorkRecord(row.payload);
      const work = parseDesiredWork(row, requiredString(payload, "workId"));
      if (work.connectorInstanceId !== connectorInstanceId) continue;
      counts.total += 1;
      const raw = statement.get(space.spaceId, work.workId);
      if (raw === undefined) {
        counts.missing += 1;
        continue;
      }
      const status = requiredString(asRecord(raw), "status");
      if (!isProjectionStatus(status)) {
        throw new Error("Connector projection status is invalid");
      }
      counts[status] += 1;
    }
    return Object.freeze(counts);
  }

  /**
   * Report projection convergence only for each connector source's canonical
   * head. Superseded historical work is intentionally excluded: a later
   * upsert/delete makes that work irrelevant, while a failed or dead current
   * head must still block retirement from claiming convergence.
   */
  async connectorCurrentProjectionWorkStatus(
    space: SpaceContext,
    connectorInstanceId: string,
  ): Promise<LocalConnectorProjectionWorkStatus> {
    assertSpaceContext(space);
    assertConnectorInstanceId(connectorInstanceId);
    const heads = await this.#connectorSourceHeads(space, connectorInstanceId);
    const counts = {
      total: 0,
      missing: 0,
      pending: 0,
      projecting: 0,
      ready: 0,
      failed: 0,
      dead: 0,
    };
    const statement = this.#local.database.prepare(
      `SELECT status FROM local_projection_state
       WHERE space_key = ? AND resource_id = ?`,
    );
    for (const work of heads.values()) {
      counts.total += 1;
      const raw = statement.get(space.spaceId, work.workId);
      if (raw === undefined) {
        counts.missing += 1;
        continue;
      }
      const status = requiredString(asRecord(raw), "status");
      if (!isProjectionStatus(status)) {
        throw new Error("Connector projection status is invalid");
      }
      counts[status] += 1;
    }
    return Object.freeze(counts);
  }

  async listCurrentSourceDocumentIds(
    space: SpaceContext,
    connectorInstanceId: string,
    externalId: string,
  ): Promise<readonly string[]> {
    assertSpaceContext(space);
    const sourceKey = sourceProjectionKey(connectorInstanceId, externalId);
    return this.#local.database
      .prepare(
        `SELECT document_id FROM local_search_documents
         WHERE space_key = ? AND source_key = ? AND current = 1
         ORDER BY document_id ASC`,
      )
      .all(space.spaceId, sourceKey)
      .map((raw) => requiredString(asRecord(raw), "document_id"));
  }

  async upsertSourceDocuments(
    space: SpaceContext,
    work: DesiredProjectionWork,
    documents: readonly SourceProjectionDocument[],
    indexGeneration: number,
  ): Promise<void> {
    assertSpaceContext(space);
    assertNonnegativeInteger(indexGeneration, "Search generation is invalid");
    const change = work.change;
    if (change.type !== "upsert") {
      throw new TypeError("Source upsert work is invalid");
    }
    const sourceKey = sourceProjectionKey(
      work.connectorInstanceId,
      change.manifest.externalId,
    );
    const parsedDocuments = documents.map(({ document }) =>
      SearchDocumentSchema.parse(document),
    );
    this.#local.transaction(() => {
      this.#local.database
        .prepare(
          `UPDATE local_search_documents SET current = 0
           WHERE space_key = ? AND source_key = ? AND (
             source_generation < ? OR
             (source_generation = ? AND fact_sequence <= ?)
           )`,
        )
        .run(
          space.spaceId,
          sourceKey,
          change.manifest.generation,
          change.manifest.generation,
          work.sequence,
        );
      const insert = this.#local.database.prepare(
        `INSERT INTO local_search_documents(
           space_key, document_id, logical_key, source_key, source_generation,
           document_json, authority, origin, generation, fact_sequence, current
         ) VALUES (?, ?, ?, ?, ?, ?, 'connector', 'connector', ?, ?,
           CASE WHEN EXISTS (
             SELECT 1 FROM local_search_documents
             WHERE space_key = ? AND source_key = ? AND current = 1 AND (
               source_generation > ? OR
               (source_generation = ? AND fact_sequence > ?)
             )
           ) THEN 0 ELSE 1 END
         ) ON CONFLICT(space_key, document_id) DO UPDATE SET
           logical_key = excluded.logical_key,
           source_key = excluded.source_key,
           source_generation = excluded.source_generation,
           document_json = excluded.document_json,
           authority = excluded.authority,
           origin = excluded.origin,
           generation = excluded.generation,
           fact_sequence = excluded.fact_sequence,
           current = excluded.current`,
      );
      for (const document of parsedDocuments) {
        const logicalKey = JSON.stringify([
          "source",
          work.connectorInstanceId,
          change.manifest.externalId,
          document.documentId,
        ]);
        insert.run(
          space.spaceId,
          document.documentId,
          logicalKey,
          sourceKey,
          change.manifest.generation,
          JSON.stringify(document),
          indexGeneration,
          work.sequence,
          space.spaceId,
          sourceKey,
          change.manifest.generation,
          change.manifest.generation,
          work.sequence,
        );
      }
    });
  }

  async retireSourceDocuments(
    space: SpaceContext,
    work: DesiredProjectionWork,
  ): Promise<void> {
    assertSpaceContext(space);
    const sourceKey = sourceProjectionKey(
      work.connectorInstanceId,
      sourceChangeExternalId(work.change),
    );
    const sourceGeneration = sourceChangeGeneration(work.change);
    this.#local.database
      .prepare(
        `UPDATE local_search_documents SET current = 0
         WHERE space_key = ? AND source_key = ? AND (
           source_generation < ? OR
           (source_generation = ? AND fact_sequence <= ?)
         )`,
      )
      .run(
        space.spaceId,
        sourceKey,
        sourceGeneration,
        sourceGeneration,
        work.sequence,
      );
  }

  close(): void {
    this.#local.close();
  }

  #knownSpaces(): readonly SpaceContext[] {
    return this.#local.database
      .prepare(
        `SELECT context_json FROM local_ledger_commands AS command
         WHERE ordinal = (
           SELECT MIN(first.ordinal) FROM local_ledger_commands AS first
           WHERE first.space_key = command.space_key
         )
         ORDER BY space_key ASC`,
      )
      .all()
      .map((raw) => {
        const stored = parseJson<StoredContext>(
          requiredString(asRecord(raw), "context_json"),
        );
        return createSpaceContext(stored);
      });
  }

  #projectionExists(spaceId: string, resourceId: string): boolean {
    return (
      this.#local.database
        .prepare(
          `SELECT 1 AS present FROM local_projection_state
           WHERE space_key = ? AND resource_id = ? LIMIT 1`,
        )
        .get(spaceId, resourceId) !== undefined
    );
  }

  async #connectorSourceHeads(
    space: SpaceContext,
    connectorInstanceId: string,
  ): Promise<Map<string, DesiredProjectionWork>> {
    const heads = new Map<string, DesiredProjectionWork>();
    for await (const row of scanLedger(this.#ledger, space, ["desired-work"])) {
      const payload = asDesiredWorkRecord(row.payload);
      const candidate = parseDesiredWork(
        row,
        requiredString(payload, "workId"),
      );
      if (candidate.connectorInstanceId !== connectorInstanceId) continue;
      const externalId = sourceChangeExternalId(candidate.change);
      const current = heads.get(externalId);
      if (
        current === undefined ||
        sourceChangeGeneration(candidate.change) >
          sourceChangeGeneration(current.change) ||
        (sourceChangeGeneration(candidate.change) ===
          sourceChangeGeneration(current.change) &&
          candidate.sequence > current.sequence)
      ) {
        heads.set(externalId, candidate);
      }
    }
    return heads;
  }

  #readRebuildSpace(
    rebuildId: string,
    spaceId: string,
  ): StoredProjectionRebuildSpace {
    const raw = this.#local.database
      .prepare(
        `SELECT generation, semantic, derived_state_purged,
                vector_state_reset, seed_cursor, seeded_count,
                seed_complete, seed_head_sequence, seed_head_hash, validated
         FROM local_projection_rebuild_spaces
         WHERE rebuild_id = ? AND space_key = ? LIMIT 1`,
      )
      .get(rebuildId, spaceId);
    if (raw === undefined) {
      throw new Error("Projection rebuild space is not configured");
    }
    const row = asRecord(raw);
    const seedComplete = requiredNumber(row, "seed_complete") === 1;
    const seedHeadSequence = nullableNumber(row, "seed_head_sequence");
    const seedHeadHash = nullableString(row, "seed_head_hash");
    if (
      seedComplete !== (seedHeadSequence !== null) ||
      (!seedComplete && seedHeadHash !== null)
    ) {
      throw new Error("Projection rebuild checkpoint is invalid");
    }
    return {
      generation: requiredNumber(row, "generation"),
      semantic: requiredNumber(row, "semantic") === 1,
      derivedStatePurged: requiredNumber(row, "derived_state_purged") === 1,
      vectorStateReset: requiredNumber(row, "vector_state_reset") === 1,
      seedCursor: requiredNumber(row, "seed_cursor"),
      seededCount: requiredNumber(row, "seeded_count"),
      seedComplete,
      seedHeadSequence,
      seedHeadHash,
      validated: requiredNumber(row, "validated") === 1,
    };
  }

  #purgeRebuildDerivedState(
    rebuildId: string,
    targets: readonly ProjectionRebuildTarget[],
    now: number,
  ): void {
    const lexicalExists =
      this.#local.database
        .prepare(
          `SELECT 1 AS present FROM sqlite_master
           WHERE name = 'local_lexical_fts' AND type = 'table' LIMIT 1`,
        )
        .get() !== undefined;
    const purgeProjection = this.#local.database.prepare(
      "DELETE FROM local_projection_state WHERE space_key = ?",
    );
    const purgeDocuments = this.#local.database.prepare(
      "DELETE FROM local_search_documents WHERE space_key = ?",
    );
    const purgeLexical = lexicalExists
      ? this.#local.database.prepare(
          "DELETE FROM local_lexical_fts WHERE space_key = ?",
        )
      : null;
    const purgeLock = this.#local.database.prepare(
      "DELETE FROM local_projection_space_locks WHERE space_key = ?",
    );
    const markPurged = this.#local.database.prepare(
      `UPDATE local_projection_rebuild_spaces SET
         derived_state_purged = 1, vector_state_reset = 0,
         seed_cursor = 0, seeded_count = 0, seed_complete = 0,
         seed_head_sequence = NULL, seed_head_hash = NULL, validated = 0,
         updated_at = ?
       WHERE rebuild_id = ? AND space_key = ? AND derived_state_purged = 0`,
    );
    for (const target of targets) {
      const state = this.#readRebuildSpace(rebuildId, target.spaceId);
      if (state.derivedStatePurged) continue;
      purgeProjection.run(target.spaceId);
      purgeDocuments.run(target.spaceId);
      purgeLexical?.run(target.spaceId);
      purgeLock.run(target.spaceId);
      if (markPurged.run(now, rebuildId, target.spaceId).changes !== 1) {
        throw new Error("Projection rebuild purge checkpoint failed");
      }
    }
  }

  #ensureProjectionRebuildSchema(): void {
    const columns = new Set(
      this.#local.database
        .prepare("PRAGMA table_info(local_projection_state)")
        .all()
        .map((raw) => requiredString(asRecord(raw), "name")),
    );
    if (!columns.has("rebuild_id")) {
      this.#local.database.exec(
        "ALTER TABLE local_projection_state ADD COLUMN rebuild_id TEXT",
      );
    }
    const rebuildColumns = new Set(
      this.#local.database
        .prepare("PRAGMA table_info(local_projection_rebuild_spaces)")
        .all()
        .map((raw) => requiredString(asRecord(raw), "name")),
    );
    if (!rebuildColumns.has("derived_state_purged")) {
      this.#local.database.exec(
        `ALTER TABLE local_projection_rebuild_spaces
         ADD COLUMN derived_state_purged INTEGER NOT NULL DEFAULT 0
         CHECK (derived_state_purged IN (0,1))`,
      );
    }
    if (!rebuildColumns.has("vector_state_reset")) {
      this.#local.database.exec(
        `ALTER TABLE local_projection_rebuild_spaces
         ADD COLUMN vector_state_reset INTEGER NOT NULL DEFAULT 0
         CHECK (vector_state_reset IN (0,1))`,
      );
    }
    this.#local.database.exec(`
      CREATE INDEX IF NOT EXISTS local_projection_state_rebuild_idx
        ON local_projection_state(space_key, rebuild_id, status, generation);
    `);
  }
}

interface StoredProjectionRebuildSpace {
  readonly generation: number;
  readonly semantic: boolean;
  readonly derivedStatePurged: boolean;
  readonly vectorStateReset: boolean;
  readonly seedCursor: number;
  readonly seededCount: number;
  readonly seedComplete: boolean;
  readonly seedHeadSequence: number | null;
  readonly seedHeadHash: string | null;
  readonly validated: boolean;
}

interface ChainHead {
  readonly sequence: number;
  readonly hash: string | null;
}

function parseSearchDocumentRow(raw: unknown): SearchDocumentRecord {
  const row = asRecord(raw);
  const generation = requiredNumber(row, "generation");
  const current = requiredNumber(row, "current");
  if (
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    ![0, 1].includes(current)
  ) {
    throw new TypeError("Search document row is invalid");
  }
  const authority = requiredString(row, "authority");
  const origin = requiredString(row, "origin");
  if (!isAuthority(authority) || !isDocumentOrigin(origin)) {
    throw new TypeError("Search document row is invalid");
  }
  return {
    document: SearchDocumentSchema.parse(
      parseJson<unknown>(requiredString(row, "document_json")),
    ),
    authority,
    origin,
    generation,
    current: current === 1,
  };
}

function factToSearchDocument(fact: FactRecord): SearchDocument {
  if (fact.tombstone || fact.value === null) {
    throw new TypeError("Tombstones are not searchable documents");
  }
  const value = fact.value.value;
  const excerpt = typeof value === "string" ? value : JSON.stringify(value);
  return SearchDocumentSchema.parse({
    documentId: fact.factId,
    entityId: fact.entityId,
    title: `${fact.entityId} ${fact.attribute}`,
    excerpt,
    sourceKind: fact.provenance.kind,
    metadata: {
      entityId: fact.entityId,
      path: fact.path,
      attribute: fact.attribute,
      authority: fact.authority,
    },
    provenance: [fact.provenance],
  });
}

function factOrigin(fact: FactRecord): SearchDocumentRecord["origin"] {
  if (fact.provenance.kind === "promotion") return "interactive";
  if (fact.authority === "session-miner") return "session";
  if (fact.authority === "connector") return "connector";
  if (fact.authority === "admin") return "admin";
  return "interactive";
}

function parsePendingCursor(value: string | undefined): number {
  if (value === undefined) return 0;
  const match = /^pending-v1:(\d+)$/u.exec(value);
  const sequence = match === null ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new TypeError("Pending cursor is invalid");
  }
  return sequence;
}

function desiredWorkSequence(workId: string): number | null {
  const encodedSequence =
    /^desired-work:([1-9][0-9]*)$/u.exec(workId)?.[1] ??
    /^desired-work:[a-f0-9]{64}:([1-9][0-9]*)$/u.exec(workId)?.[1] ??
    null;
  const sequence =
    encodedSequence === null ? Number.NaN : Number(encodedSequence);
  return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : null;
}

function parseDesiredWork(
  row: Pick<LedgerRow, "sequence" | "payload">,
  expectedWorkId: string,
): DesiredProjectionWork {
  const raw = asDesiredWorkRecord(row.payload);
  const keys = Object.keys(raw).sort();
  if (
    keys.length !== 6 ||
    ![
      "change",
      "changeIndex",
      "connectorInstanceId",
      "formatVersion",
      "sourceManifestId",
      "workId",
    ].every((key, index) => keys[index] === key) ||
    raw["workId"] !== expectedWorkId ||
    raw["formatVersion"] !== 1 ||
    typeof raw["connectorInstanceId"] !== "string" ||
    raw["connectorInstanceId"].length === 0 ||
    typeof raw["sourceManifestId"] !== "string" ||
    raw["sourceManifestId"].length === 0 ||
    !Number.isSafeInteger(raw["changeIndex"]) ||
    (raw["changeIndex"] as number) < 0
  ) {
    throw new TypeError("Desired work row is invalid");
  }
  const change = SanitizedSourceChangeDescriptorSchema.parse(raw["change"]);
  if (change.type === "quarantined") {
    throw new TypeError("Desired work row is invalid");
  }
  return Object.freeze({
    workId: expectedWorkId,
    sequence: row.sequence,
    connectorInstanceId: raw["connectorInstanceId"],
    sourceManifestId: raw["sourceManifestId"],
    changeIndex: raw["changeIndex"] as number,
    change,
  });
}

function sourceProjectionKey(
  connectorInstanceId: string,
  externalId: string,
): string {
  if (!connectorInstanceId || !externalId) {
    throw new TypeError("Source projection identity is invalid");
  }
  return JSON.stringify([connectorInstanceId, externalId]);
}

function sourceChangeExternalId(
  change: DesiredProjectionWork["change"],
): string {
  return change.type === "upsert"
    ? change.manifest.externalId
    : change.externalId;
}

function sourceChangeGeneration(
  change: DesiredProjectionWork["change"],
): number {
  return change.type === "upsert"
    ? change.manifest.generation
    : change.generation;
}

function connectorSourceHead(
  work: DesiredProjectionWork,
): LocalConnectorSourceHead {
  const change = work.change;
  return Object.freeze({
    connectorInstanceId: work.connectorInstanceId,
    externalId: sourceChangeExternalId(change),
    disposition: change.type === "upsert" ? "present" : "deleted",
    generation: sourceChangeGeneration(change),
    revision:
      change.type === "upsert" ? change.manifest.revision : change.revision,
    observedAt:
      change.type === "upsert" ? change.manifest.observedAt : change.observedAt,
    workId: work.workId,
    sequence: work.sequence,
  });
}

function assertConnectorInstanceId(connectorInstanceId: string): void {
  if (
    typeof connectorInstanceId !== "string" ||
    connectorInstanceId.length < 1 ||
    connectorInstanceId.length > 512 ||
    connectorInstanceId !== connectorInstanceId.trim()
  ) {
    throw new TypeError("Connector instance identity is invalid");
  }
}

function requiredNonnegativeCount(
  row: Record<string, unknown>,
  key: string,
): number {
  const value = requiredNumber(row, key);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("SQLite count is invalid");
  }
  return value;
}

function isProjectionStatus(
  value: string,
): value is "pending" | "projecting" | "ready" | "failed" | "dead" {
  return ["pending", "projecting", "ready", "failed", "dead"].includes(value);
}

async function* scanLedger(
  ledger: LedgerStore,
  space: SpaceContext,
  kinds: readonly LedgerRowKind[],
  afterSequence = 0,
  maximum = Number.POSITIVE_INFINITY,
): AsyncIterable<LedgerRow> {
  let after = afterSequence;
  let yielded = 0;
  while (yielded < maximum) {
    const limit = Math.min(10_000, maximum - yielded);
    let count = 0;
    let last = after;
    for await (const row of ledger.scan(space, {
      afterSequence: after,
      limit,
      kinds: [...kinds],
    })) {
      count += 1;
      yielded += 1;
      last = row.sequence;
      yield row;
    }
    if (count < limit || last <= after) return;
    after = last;
  }
}

function projectableRowId(row: LedgerRow): string | null {
  const candidate =
    row.kind === "fact"
      ? FactRecordSchema.parse(row.payload).factId
      : row.kind === "desired-work"
        ? typeof asDesiredWorkRecord(row.payload)["workId"] === "string"
          ? (asDesiredWorkRecord(row.payload)["workId"] as string)
          : null
        : null;
  return candidate !== null &&
    /^(fact|desired-work):(?:[a-f0-9]{64}:)?[1-9][0-9]*$/u.test(candidate)
    ? candidate
    : null;
}

function asDesiredWorkRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Desired work row is invalid");
  }
  return value as Record<string, unknown>;
}

function assertProjectionBounds(generation: number, now: number): void {
  assertNonnegativeInteger(generation, "Projection generation is invalid");
  assertNonnegativeInteger(now, "Projection clock is invalid");
}

function assertLeaseBounds(now: number, leaseExpiresAt: number): void {
  assertNonnegativeInteger(now, "Projection clock is invalid");
  assertNonnegativeInteger(leaseExpiresAt, "Projection lease is invalid");
  if (leaseExpiresAt <= now) {
    throw new TypeError("Projection lease must expire in the future");
  }
}

function assertNonnegativeInteger(value: number, message: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(message);
}

function isAuthority(value: string): value is FactRecord["authority"] {
  return ["interactive", "session-miner", "connector", "admin"].includes(value);
}

function isDocumentOrigin(
  value: string,
): value is SearchDocumentRecord["origin"] {
  return [
    "admin",
    "connector",
    "interactive",
    "model-derived",
    "session",
  ].includes(value);
}

async function readChainHead(
  ledger: LedgerStore,
  space: SpaceContext,
): Promise<ChainHead> {
  const result = await ledger.read(space, { type: "get-chain-head" });
  if (result.type !== "chain-head") {
    throw new Error("Projection rebuild chain head is unavailable");
  }
  return { sequence: result.sequence, hash: result.hash };
}

function sameChainHead(left: ChainHead, right: ChainHead): boolean {
  return left.sequence === right.sequence && left.hash === right.hash;
}

function validateRebuildTargets(
  targets: readonly ProjectionRebuildTarget[],
): readonly ProjectionRebuildTarget[] {
  if (targets.length < 1 || targets.length > 100) {
    throw new TypeError("Projection rebuild target count is invalid");
  }
  const spaceIds = validateSpaceIds(targets.map(({ spaceId }) => spaceId));
  const bySpace = new Map(targets.map((target) => [target.spaceId, target]));
  return spaceIds.map((spaceId) => {
    const target = bySpace.get(spaceId);
    if (
      target === undefined ||
      !Number.isSafeInteger(target.generation) ||
      target.generation < 0 ||
      typeof target.semantic !== "boolean"
    ) {
      throw new TypeError("Projection rebuild target is invalid");
    }
    return {
      spaceId,
      generation: target.generation,
      semantic: target.semantic,
    };
  });
}

function validateSpaceIds(spaceIds: readonly string[]): readonly string[] {
  if (spaceIds.length < 1 || spaceIds.length > 100) {
    throw new TypeError("Projection rebuild space count is invalid");
  }
  const ordered = [...spaceIds].sort();
  for (let index = 0; index < ordered.length; index += 1) {
    const spaceId = ordered[index];
    if (
      typeof spaceId !== "string" ||
      !/^spc-v1:[a-f0-9]{64}$/u.test(spaceId) ||
      spaceId === ordered[index - 1]
    ) {
      throw new TypeError("Projection rebuild space ID is invalid");
    }
  }
  return ordered;
}

function assertRebuildId(rebuildId: string): void {
  if (
    typeof rebuildId !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(rebuildId)
  ) {
    throw new TypeError("Projection rebuild ID is invalid");
  }
}

function nullableNumber(
  row: Record<string, unknown>,
  key: string,
): number | null {
  const value = row[key];
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`SQLite ${key} is invalid`);
  }
  return value as number;
}

function nullableString(
  row: Record<string, unknown>,
  key: string,
): string | null {
  const value = row[key];
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`SQLite ${key} is invalid`);
  }
  return value;
}
