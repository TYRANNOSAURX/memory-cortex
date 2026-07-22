import {
  FactRecordSchema,
  HealthReportSchema,
  SanitizedSourceChangeDescriptorSchema,
  SearchDocumentSchema,
  SearchIndexStatusSchema,
  assertSpaceContext,
  type FactQueryStore,
  type FactRecord,
  type HealthProvider,
  type HealthReport,
  type ObjectStore,
  type PendingFactsPage,
  type PendingFactsRequest,
  type SearchDocument,
  type SearchIndexStatus,
  type SearchIndexStatusProvider,
  type SpaceContext,
  type VectorStore,
  type Embedder,
} from "@memory-cortex/contracts";
import type { D1DatabaseLike } from "@memory-cortex/adapters-cloudflare";
import type {
  SearchDocumentRecord,
  SearchDocumentRepository,
} from "@memory-cortex/core";
import type {
  DesiredProjectionWork,
  ProjectionClaim,
  ProjectionRepository,
  SourceProjectionDocument,
} from "@memory-cortex/runtime-common";

export type {
  DesiredProjectionWork,
  ProjectionClaim,
  SourceProjectionDocument,
} from "@memory-cortex/runtime-common";

import type { InternalNoncePersistence } from "./internal-envelope.js";

export const CLOUD_RUNTIME_D1_SCHEMA_STATEMENTS = Object.freeze([
  "CREATE TABLE IF NOT EXISTS mc_internal_nonces (nonce TEXT PRIMARY KEY CHECK (length(nonce) = 73 AND substr(nonce, 1, 9) = 'nonce-v1:'), expires_at INTEGER NOT NULL CHECK (expires_at >= 0))",
  "CREATE INDEX IF NOT EXISTS mc_internal_nonces_expiry_idx ON mc_internal_nonces(expires_at)",
  "CREATE TABLE IF NOT EXISTS mc_search_documents (space_id TEXT NOT NULL, document_id TEXT NOT NULL, logical_key TEXT NOT NULL, source_key TEXT, source_generation INTEGER CHECK (source_generation IS NULL OR source_generation > 0), document_json TEXT NOT NULL, authority TEXT NOT NULL CHECK (authority IN ('interactive','session-miner','connector','admin')), origin TEXT NOT NULL CHECK (origin IN ('admin','connector','interactive','model-derived','session')), generation INTEGER NOT NULL CHECK (generation >= 0), fact_sequence INTEGER NOT NULL CHECK (fact_sequence >= 0), current INTEGER NOT NULL CHECK (current IN (0,1)), PRIMARY KEY (space_id, document_id), CHECK ((source_key IS NULL AND source_generation IS NULL) OR (source_key IS NOT NULL AND source_generation IS NOT NULL)))",
  "CREATE INDEX IF NOT EXISTS mc_search_documents_current_idx ON mc_search_documents(space_id, current, generation, document_id)",
  "CREATE INDEX IF NOT EXISTS mc_search_documents_source_idx ON mc_search_documents(space_id, source_key, current, source_generation, fact_sequence)",
  "CREATE UNIQUE INDEX IF NOT EXISTS mc_search_documents_one_current ON mc_search_documents(space_id, logical_key) WHERE current = 1",
  "CREATE TABLE IF NOT EXISTS mc_projection_state (space_id TEXT NOT NULL, fact_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK (generation >= 0), status TEXT NOT NULL CHECK (status IN ('pending','projecting','ready','failed','dead')), code TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0), next_attempt_at INTEGER NOT NULL CHECK (next_attempt_at >= 0), lease_token TEXT, lease_expires_at INTEGER, updated_at INTEGER NOT NULL CHECK (updated_at >= 0), PRIMARY KEY (space_id, fact_id), CHECK ((status = 'projecting' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL) OR (status <> 'projecting' AND lease_token IS NULL AND lease_expires_at IS NULL)))",
  "CREATE INDEX IF NOT EXISTS mc_projection_state_status_idx ON mc_projection_state(space_id, status, next_attempt_at, generation)",
  "CREATE TABLE IF NOT EXISTS mc_projection_space_locks (space_id TEXT PRIMARY KEY, lease_token TEXT NOT NULL, lease_expires_at INTEGER NOT NULL CHECK (lease_expires_at >= 0))",
]);

export const CLOUD_RUNTIME_D1_SCHEMA_SQL =
  CLOUD_RUNTIME_D1_SCHEMA_STATEMENTS.join(";\n");

export class D1InternalNoncePersistence implements InternalNoncePersistence {
  constructor(private readonly database: D1DatabaseLike) {}

  async consume(
    nonce: string,
    expiresAtMs: number,
    nowMs: number,
  ): Promise<boolean> {
    try {
      const inserted = await this.database
        .prepare(
          "INSERT INTO mc_internal_nonces(nonce, expires_at) VALUES (?, ?) ON CONFLICT(nonce) DO NOTHING RETURNING nonce",
        )
        .bind(nonce, expiresAtMs)
        .first<{ readonly nonce: string }>();
      if (inserted?.nonce !== nonce) return false;
      await this.database
        .prepare(
          "DELETE FROM mc_internal_nonces WHERE nonce IN (SELECT nonce FROM mc_internal_nonces WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT 100)",
        )
        .bind(nowMs)
        .run();
      return true;
    } catch {
      return false;
    }
  }
}

interface SearchDocumentRow {
  readonly document_json: string;
  readonly authority: FactRecord["authority"];
  readonly origin: SearchDocumentRecord["origin"];
  readonly generation: number;
  readonly current: number;
}

interface ProjectionClaimRow {
  readonly space_id: string;
  readonly fact_id: string;
  readonly generation: number;
  readonly attempt_count: number;
  readonly lease_token: string;
}

interface FactJsonRow {
  readonly fact_json: string;
}

interface DesiredWorkRow {
  readonly sequence: number;
  readonly payload_json: string;
}

export class D1RuntimeQueryProvider
  implements SearchDocumentRepository, FactQueryStore, ProjectionRepository
{
  constructor(private readonly database: D1DatabaseLike) {}

  async getMany(
    space: SpaceContext,
    documentIds: readonly string[],
  ): Promise<readonly SearchDocumentRecord[]> {
    assertSpaceContext(space);
    if (documentIds.length === 0) return [];
    if (documentIds.length > 100) throw new RangeError("Too many document IDs");
    const result = await this.database
      .prepare(
        `SELECT document_json, authority, origin, generation, current
           FROM mc_search_documents
          WHERE space_id = ? AND document_id IN (${documentIds.map(() => "?").join(",")})`,
      )
      .bind(space.spaceId, ...documentIds)
      .all<SearchDocumentRow>();
    if (!result.success) throw new Error("Search document lookup failed");
    return (result.results ?? []).map(parseSearchDocumentRow);
  }

  async open(
    space: SpaceContext,
    documentId: string,
  ): Promise<SearchDocumentRecord | null> {
    assertSpaceContext(space);
    const row = await this.database
      .prepare(
        "SELECT document_json, authority, origin, generation, current FROM mc_search_documents WHERE space_id = ? AND document_id = ? LIMIT 1",
      )
      .bind(space.spaceId, documentId)
      .first<SearchDocumentRow>();
    return row === null ? null : parseSearchDocumentRow(row);
  }

  async listCurrent(
    space: SpaceContext,
    limit: number,
  ): Promise<readonly SearchDocumentRecord[]> {
    assertSpaceContext(space);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new RangeError("Current document limit is invalid");
    const result = await this.database
      .prepare(
        `SELECT document_json, authority, origin, generation, current
           FROM mc_search_documents
          WHERE space_id = ? AND current = 1
          ORDER BY generation DESC, document_id ASC
          LIMIT ?`,
      )
      .bind(space.spaceId, limit)
      .all<SearchDocumentRow>();
    if (!result.success) throw new Error("Search document lookup failed");
    return (result.results ?? []).map(parseSearchDocumentRow);
  }

  async listPending(
    space: SpaceContext,
    request: PendingFactsRequest,
  ): Promise<PendingFactsPage> {
    assertSpaceContext(space);
    const after = parsePendingCursor(request.cursor);
    const result = await this.database
      .prepare(
        `SELECT f.fact_json
           FROM mc_current_facts AS c
           JOIN mc_facts AS f ON f.space_id = c.space_id AND f.fact_id = c.fact_id
          WHERE f.space_id = ?
            AND CAST(json_extract(f.fact_json, '$.chainSequence') AS INTEGER) > ?
            AND json_extract(f.fact_json, '$.authority') IN ('session-miner','connector')
            AND json_extract(f.fact_json, '$.tombstone') = 0
          ORDER BY CAST(json_extract(f.fact_json, '$.chainSequence') AS INTEGER) ASC
          LIMIT ?`,
      )
      .bind(space.spaceId, after, request.limit + 1)
      .all<FactJsonRow>();
    if (!result.success) throw new Error("Pending fact lookup failed");
    const parsed = (result.results ?? []).map((row) =>
      FactRecordSchema.parse(parseJson(row.fact_json)),
    );
    const facts = parsed.slice(0, request.limit);
    const last = facts.at(-1);
    return {
      protocolVersion: 1,
      facts,
      ...(parsed.length > request.limit && last !== undefined
        ? { nextCursor: `pending-v1:${last.chainSequence}` }
        : {}),
    };
  }

  async markPending(
    space: SpaceContext,
    factId: string,
    generation: number,
    now = Date.now(),
  ): Promise<void> {
    assertSpaceContext(space);
    if (
      !Number.isSafeInteger(generation) ||
      generation < 0 ||
      !Number.isSafeInteger(now) ||
      now < 0
    )
      throw new TypeError("Projection generation is invalid");
    const result = await this.database
      .prepare(
        "INSERT INTO mc_projection_state(space_id, fact_id, generation, status, code, attempt_count, next_attempt_at, lease_token, lease_expires_at, updated_at) VALUES (?, ?, ?, 'pending', 'projection-pending', 0, ?, NULL, NULL, ?) ON CONFLICT(space_id, fact_id) DO UPDATE SET generation = MAX(generation, excluded.generation), status = CASE WHEN status IN ('ready','dead') THEN status ELSE 'pending' END, code = CASE WHEN status IN ('ready','dead') THEN code ELSE 'projection-pending' END, next_attempt_at = CASE WHEN status IN ('ready','dead') THEN next_attempt_at ELSE excluded.next_attempt_at END, lease_token = NULL, lease_expires_at = NULL, updated_at = excluded.updated_at",
      )
      .bind(space.spaceId, factId, generation, now, now)
      .run();
    if (!result.success) throw new Error("Projection state update failed");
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
    )
      throw new TypeError("Projection sweep bounds are invalid");
    const result = await this.database
      .prepare(
        "SELECT space_id FROM mc_projection_state WHERE (status IN ('pending','failed') AND next_attempt_at <= ?) OR (status = 'projecting' AND lease_expires_at <= ?) GROUP BY space_id ORDER BY MIN(generation) ASC, space_id ASC LIMIT ?",
      )
      .bind(now, now, limit)
      .all<{ readonly space_id: string }>();
    if (!result.success) throw new Error("Projection sweep lookup failed");
    return (result.results ?? []).map((row) => row.space_id);
  }

  /**
   * Repairs the ledger-commit/projection-enqueue crash window. Ledger truth is
   * authoritative, so a scheduled sweep may recreate only missing projection
   * rows; existing ready/failed/dead state is never reset here.
   */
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
    const result = await this.database
      .prepare(
        "INSERT INTO mc_projection_state(space_id, fact_id, generation, status, code, attempt_count, next_attempt_at, lease_token, lease_expires_at, updated_at) SELECT candidates.space_id, candidates.resource_id, ?, 'pending', 'projection-recovered', 0, ?, NULL, NULL, ? FROM (SELECT f.space_id, f.fact_id AS resource_id, CAST(json_extract(f.fact_json, '$.chainSequence') AS INTEGER) AS sequence FROM mc_facts AS f WHERE ((substr(f.fact_id, 1, 5) = 'fact:' AND substr(f.fact_id, 6, 1) BETWEEN '1' AND '9' AND substr(f.fact_id, 6) NOT GLOB '*[^0-9]*') OR (substr(f.fact_id, 1, 5) = 'fact:' AND length(substr(f.fact_id, 6, 64)) = 64 AND substr(f.fact_id, 6, 64) NOT GLOB '*[^0-9a-f]*' AND substr(f.fact_id, 70, 1) = ':' AND substr(f.fact_id, 71, 1) BETWEEN '1' AND '9' AND substr(f.fact_id, 71) NOT GLOB '*[^0-9]*')) UNION ALL SELECT l.space_id, json_extract(l.payload_json, '$.workId') AS resource_id, l.sequence FROM mc_ledger_rows AS l WHERE l.kind = 'desired-work' AND ((substr(json_extract(l.payload_json, '$.workId'), 1, 13) = 'desired-work:' AND substr(json_extract(l.payload_json, '$.workId'), 14, 1) BETWEEN '1' AND '9' AND substr(json_extract(l.payload_json, '$.workId'), 14) NOT GLOB '*[^0-9]*') OR (substr(json_extract(l.payload_json, '$.workId'), 1, 13) = 'desired-work:' AND length(substr(json_extract(l.payload_json, '$.workId'), 14, 64)) = 64 AND substr(json_extract(l.payload_json, '$.workId'), 14, 64) NOT GLOB '*[^0-9a-f]*' AND substr(json_extract(l.payload_json, '$.workId'), 78, 1) = ':' AND substr(json_extract(l.payload_json, '$.workId'), 79, 1) BETWEEN '1' AND '9' AND substr(json_extract(l.payload_json, '$.workId'), 79) NOT GLOB '*[^0-9]*'))) AS candidates LEFT JOIN mc_projection_state AS p ON p.space_id = candidates.space_id AND p.fact_id = candidates.resource_id WHERE p.fact_id IS NULL ORDER BY candidates.space_id ASC, candidates.sequence ASC LIMIT ? ON CONFLICT(space_id, fact_id) DO NOTHING",
      )
      .bind(generation, now, now, limit)
      .run();
    if (!result.success) throw new Error("Projection seed failed");
    const changes = result.meta?.["changes"];
    return typeof changes === "number" && Number.isSafeInteger(changes)
      ? changes
      : 0;
  }

  async acquireProjectionSpace(
    space: SpaceContext,
    leaseToken: string,
    now: number,
    leaseExpiresAt: number,
  ): Promise<boolean> {
    assertSpaceContext(space);
    const row = await this.database
      .prepare(
        "INSERT INTO mc_projection_space_locks(space_id, lease_token, lease_expires_at) VALUES (?, ?, ?) ON CONFLICT(space_id) DO UPDATE SET lease_token = excluded.lease_token, lease_expires_at = excluded.lease_expires_at WHERE mc_projection_space_locks.lease_expires_at <= ? RETURNING lease_token",
      )
      .bind(space.spaceId, leaseToken, leaseExpiresAt, now)
      .first<{ readonly lease_token: string }>();
    return row?.lease_token === leaseToken;
  }

  async releaseProjectionSpace(
    space: SpaceContext,
    leaseToken: string,
  ): Promise<void> {
    assertSpaceContext(space);
    await this.database
      .prepare(
        "DELETE FROM mc_projection_space_locks WHERE space_id = ? AND lease_token = ?",
      )
      .bind(space.spaceId, leaseToken)
      .run();
  }

  async claimProjection(
    space: SpaceContext,
    leaseToken: string,
    now: number,
    leaseExpiresAt: number,
  ): Promise<ProjectionClaim | null> {
    assertSpaceContext(space);
    const row = await this.database
      .prepare(
        "UPDATE mc_projection_state SET status = 'projecting', code = 'projection-running', attempt_count = attempt_count + 1, lease_token = ?, lease_expires_at = ?, updated_at = ? WHERE (space_id, fact_id) = (SELECT space_id, fact_id FROM mc_projection_state WHERE space_id = ? AND (((status IN ('pending','failed')) AND next_attempt_at <= ?) OR (status = 'projecting' AND lease_expires_at <= ?)) ORDER BY generation ASC, fact_id ASC LIMIT 1) RETURNING space_id, fact_id, generation, attempt_count, lease_token",
      )
      .bind(leaseToken, leaseExpiresAt, now, space.spaceId, now, now)
      .first<ProjectionClaimRow>();
    if (row === null) return null;
    return {
      spaceId: row.space_id,
      factId: row.fact_id,
      generation: row.generation,
      attemptCount: row.attempt_count,
      leaseToken: row.lease_token,
    };
  }

  async completeProjection(
    claim: ProjectionClaim,
    now: number,
  ): Promise<boolean> {
    const row = await this.database
      .prepare(
        "UPDATE mc_projection_state SET status = 'ready', code = 'projection-ready', next_attempt_at = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE space_id = ? AND fact_id = ? AND status = 'projecting' AND lease_token = ? RETURNING fact_id",
      )
      .bind(now, now, claim.spaceId, claim.factId, claim.leaseToken)
      .first<{ readonly fact_id: string }>();
    return row?.fact_id === claim.factId;
  }

  async failProjection(
    claim: ProjectionClaim,
    now: number,
    nextAttemptAt: number,
    dead: boolean,
  ): Promise<boolean> {
    const row = await this.database
      .prepare(
        "UPDATE mc_projection_state SET status = ?, code = ?, next_attempt_at = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE space_id = ? AND fact_id = ? AND status = 'projecting' AND lease_token = ? RETURNING fact_id",
      )
      .bind(
        dead ? "dead" : "failed",
        dead ? "projection-dead" : "projection-retry-scheduled",
        nextAttemptAt,
        now,
        claim.spaceId,
        claim.factId,
        claim.leaseToken,
      )
      .first<{ readonly fact_id: string }>();
    return row?.fact_id === claim.factId;
  }

  async upsertFact(
    space: SpaceContext,
    fact: FactRecord,
    indexGeneration: number,
  ): Promise<SearchDocument> {
    assertSpaceContext(space);
    const document = factToSearchDocument(fact);
    const logicalKey = JSON.stringify([
      fact.entityId,
      fact.path,
      fact.attribute,
    ]);
    const origin = factOrigin(fact);
    const results = await this.database.batch([
      this.database
        .prepare(
          "UPDATE mc_search_documents SET current = 0 WHERE space_id = ? AND logical_key = ? AND fact_sequence <= ?",
        )
        .bind(space.spaceId, logicalKey, fact.chainSequence),
      this.database
        .prepare(
          "INSERT INTO mc_search_documents(space_id, document_id, logical_key, source_key, source_generation, document_json, authority, origin, generation, fact_sequence, current) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM mc_search_documents WHERE space_id = ? AND logical_key = ? AND current = 1 AND fact_sequence > ?) THEN 0 ELSE 1 END) ON CONFLICT(space_id, document_id) DO UPDATE SET logical_key = excluded.logical_key, source_key = NULL, source_generation = NULL, document_json = excluded.document_json, authority = excluded.authority, origin = excluded.origin, generation = excluded.generation, fact_sequence = excluded.fact_sequence, current = excluded.current",
        )
        .bind(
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
        ),
    ]);
    if (results.some((result) => !result.success))
      throw new Error("Search projection update failed");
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
    const result = await this.database
      .prepare(
        "UPDATE mc_search_documents SET current = 0 WHERE space_id = ? AND logical_key = ?",
      )
      .bind(space.spaceId, logicalKey)
      .run();
    if (!result.success) throw new Error("Search projection update failed");
  }

  async retireDocument(space: SpaceContext, factId: string): Promise<void> {
    assertSpaceContext(space);
    const result = await this.database
      .prepare(
        "UPDATE mc_search_documents SET current = 0 WHERE space_id = ? AND document_id = ?",
      )
      .bind(space.spaceId, factId)
      .run();
    if (!result.success) throw new Error("Search projection update failed");
  }

  async loadDesiredWork(
    space: SpaceContext,
    workId: string,
  ): Promise<DesiredProjectionWork | null> {
    assertSpaceContext(space);
    const sequence = desiredWorkSequence(workId);
    if (sequence === null) return null;
    const row = await this.database
      .prepare(
        "SELECT sequence, payload_json FROM mc_ledger_rows WHERE space_id = ? AND sequence = ? AND kind = 'desired-work' LIMIT 1",
      )
      .bind(space.spaceId, sequence)
      .first<DesiredWorkRow>();
    if (row === null) return null;
    return parseDesiredWork(row, workId);
  }

  async isCurrentDesiredWork(
    space: SpaceContext,
    work: DesiredProjectionWork,
  ): Promise<boolean> {
    assertSpaceContext(space);
    const row = await this.database
      .prepare(
        "SELECT sequence, json_extract(payload_json, '$.workId') AS work_id FROM mc_ledger_rows WHERE space_id = ? AND kind = 'desired-work' AND json_extract(payload_json, '$.connectorInstanceId') = ? AND COALESCE(json_extract(payload_json, '$.change.externalId'), json_extract(payload_json, '$.change.manifest.externalId')) = ? ORDER BY CAST(COALESCE(json_extract(payload_json, '$.change.generation'), json_extract(payload_json, '$.change.manifest.generation')) AS INTEGER) DESC, sequence DESC LIMIT 1",
      )
      .bind(
        space.spaceId,
        work.connectorInstanceId,
        sourceChangeExternalId(work.change),
      )
      .first<{ readonly sequence: number; readonly work_id: string }>();
    return (
      row !== null &&
      row.sequence === work.sequence &&
      row.work_id === work.workId
    );
  }

  async listCurrentSourceDocumentIds(
    space: SpaceContext,
    connectorInstanceId: string,
    externalId: string,
  ): Promise<readonly string[]> {
    assertSpaceContext(space);
    const sourceKey = sourceProjectionKey(connectorInstanceId, externalId);
    const result = await this.database
      .prepare(
        "SELECT document_id FROM mc_search_documents WHERE space_id = ? AND source_key = ? AND current = 1 ORDER BY document_id ASC",
      )
      .bind(space.spaceId, sourceKey)
      .all<{ readonly document_id: string }>();
    if (!result.success) throw new Error("Source projection lookup failed");
    return (result.results ?? []).map((row) => row.document_id);
  }

  async upsertSourceDocuments(
    space: SpaceContext,
    work: DesiredProjectionWork,
    documents: readonly SourceProjectionDocument[],
    indexGeneration: number,
  ): Promise<void> {
    assertSpaceContext(space);
    if (work.change.type !== "upsert")
      throw new TypeError("Source upsert work is invalid");
    const sourceKey = sourceProjectionKey(
      work.connectorInstanceId,
      work.change.manifest.externalId,
    );
    const statements = [
      this.database
        .prepare(
          "UPDATE mc_search_documents SET current = 0 WHERE space_id = ? AND source_key = ? AND (source_generation < ? OR (source_generation = ? AND fact_sequence <= ?))",
        )
        .bind(
          space.spaceId,
          sourceKey,
          work.change.manifest.generation,
          work.change.manifest.generation,
          work.sequence,
        ),
    ];
    for (const { document } of documents) {
      const logicalKey = JSON.stringify([
        "source",
        work.connectorInstanceId,
        work.change.manifest.externalId,
        document.documentId,
      ]);
      statements.push(
        this.database
          .prepare(
            "INSERT INTO mc_search_documents(space_id, document_id, logical_key, source_key, source_generation, document_json, authority, origin, generation, fact_sequence, current) VALUES (?, ?, ?, ?, ?, ?, 'connector', 'connector', ?, ?, CASE WHEN EXISTS (SELECT 1 FROM mc_search_documents WHERE space_id = ? AND source_key = ? AND current = 1 AND (source_generation > ? OR (source_generation = ? AND fact_sequence > ?))) THEN 0 ELSE 1 END) ON CONFLICT(space_id, document_id) DO UPDATE SET logical_key = excluded.logical_key, source_key = excluded.source_key, source_generation = excluded.source_generation, document_json = excluded.document_json, authority = excluded.authority, origin = excluded.origin, generation = excluded.generation, fact_sequence = excluded.fact_sequence, current = excluded.current",
          )
          .bind(
            space.spaceId,
            document.documentId,
            logicalKey,
            sourceKey,
            work.change.manifest.generation,
            JSON.stringify(document),
            indexGeneration,
            work.sequence,
            space.spaceId,
            sourceKey,
            work.change.manifest.generation,
            work.change.manifest.generation,
            work.sequence,
          ),
      );
    }
    const results = await this.database.batch(statements);
    if (results.some((result) => !result.success))
      throw new Error("Source projection update failed");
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
    const result = await this.database
      .prepare(
        "UPDATE mc_search_documents SET current = 0 WHERE space_id = ? AND source_key = ? AND (source_generation < ? OR (source_generation = ? AND fact_sequence <= ?))",
      )
      .bind(
        space.spaceId,
        sourceKey,
        sourceChangeGeneration(work.change),
        sourceChangeGeneration(work.change),
        work.sequence,
      )
      .run();
    if (!result.success) throw new Error("Source projection update failed");
  }
}

export class CloudRuntimeHealthProvider
  implements HealthProvider, SearchIndexStatusProvider
{
  constructor(
    private readonly database: D1DatabaseLike,
    private readonly objects: ObjectStore,
    private readonly semantic: {
      readonly vector?: VectorStore;
      readonly embedder?: Embedder;
    },
  ) {}

  async health(space: SpaceContext): Promise<HealthReport> {
    assertSpaceContext(space);
    const [d1, r2] = await Promise.allSettled([
      this.database.prepare("SELECT 1 AS ok").first<{ readonly ok: number }>(),
      this.objects.head(space, "health/sentinel"),
    ]);
    const [vector, ai] = await Promise.allSettled([
      this.semantic.vector?.describe(space) ?? Promise.reject(new Error()),
      this.semantic.embedder?.identity() ?? Promise.reject(new Error()),
    ]);
    const components = [
      component("d1", d1.status === "fulfilled", "d1"),
      component("vector", vector.status === "fulfilled", "vector"),
      component("workers-ai", ai.status === "fulfilled", "workers-ai"),
      component("r2", r2.status === "fulfilled", "r2"),
    ];
    return HealthReportSchema.parse({
      protocolVersion: 1,
      status: components.every(({ status }) => status === "healthy")
        ? "healthy"
        : components.some(({ status }) => status === "healthy")
          ? "degraded"
          : "unavailable",
      components,
    });
  }

  async indexStatus(space: SpaceContext): Promise<SearchIndexStatus> {
    assertSpaceContext(space);
    const [projection, vector] = await Promise.allSettled([
      this.database
        .prepare(
          "SELECT SUM(CASE WHEN status IN ('pending','projecting') THEN 1 ELSE 0 END) AS pending, SUM(CASE WHEN status IN ('failed','dead') THEN 1 ELSE 0 END) AS failed FROM mc_projection_state WHERE space_id = ?",
        )
        .bind(space.spaceId)
        .first<{
          readonly pending: number | null;
          readonly failed: number | null;
        }>(),
      this.semantic.vector?.describe(space) ?? Promise.reject(new Error()),
    ]);
    const projectionReady =
      projection.status === "fulfilled" &&
      (projection.value?.pending ?? 0) === 0 &&
      (projection.value?.failed ?? 0) === 0;
    const vectorState = vector.status === "fulfilled" ? vector.value : null;
    const ready = projectionReady && vectorState !== null;
    return SearchIndexStatusSchema.parse({
      protocolVersion: 1,
      status: ready
        ? "ready"
        : projectionReady
          ? "degraded"
          : vectorState === null
            ? "unavailable"
            : "degraded",
      lexical: {
        status: projectionReady ? "ready" : "degraded",
        code: projectionReady ? "lexical-ready" : "lexical-projection-behind",
      },
      vector: vectorState,
      code: ready
        ? "indexes-ready"
        : projectionReady && vectorState === null
          ? "semantic-unavailable"
          : "indexes-not-fully-ready",
    });
  }
}

function parseSearchDocumentRow(row: SearchDocumentRow): SearchDocumentRecord {
  if (!Number.isSafeInteger(row.generation) || ![0, 1].includes(row.current))
    throw new TypeError("Search document row is invalid");
  return {
    document: SearchDocumentSchema.parse(parseJson(row.document_json)),
    authority: row.authority,
    origin: row.origin,
    generation: row.generation,
    current: row.current === 1,
  };
}

function factToSearchDocument(fact: FactRecord): SearchDocument {
  if (fact.tombstone || fact.value === null)
    throw new TypeError("Tombstones are not searchable documents");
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

function component(name: string, healthy: boolean, prefix: string) {
  return {
    name,
    status: healthy ? ("healthy" as const) : ("unavailable" as const),
    code: healthy ? `${prefix}-available` : `${prefix}-unavailable`,
  };
}

function parsePendingCursor(value: string | undefined): number {
  if (value === undefined) return 0;
  const match = /^pending-v1:(\d+)$/.exec(value);
  const sequence = match === null ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(sequence) || sequence < 0)
    throw new TypeError("Pending cursor is invalid");
  return sequence;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new TypeError("Stored JSON is invalid");
  }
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
  row: DesiredWorkRow,
  expectedWorkId: string,
): DesiredProjectionWork {
  const raw = parseJson(row.payload_json);
  if (!isRecord(raw)) throw new TypeError("Desired work row is invalid");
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
  if (change.type === "quarantined")
    throw new TypeError("Desired work row is invalid");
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
  if (!connectorInstanceId || !externalId)
    throw new TypeError("Source projection identity is invalid");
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
