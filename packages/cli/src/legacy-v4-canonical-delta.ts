import { createHash } from "node:crypto";

const SHA256 = /^[a-f0-9]{64}$/u;
const LEGACY_CHAIN_VERSION = 1;

/**
 * One read-only D1 statement captures both the bounded canonical rows and the
 * database metadata from the same SQLite snapshot. The caller sends this through
 * Cloudflare's D1 `/query` endpoint with a D1 Read-only token.
 *
 * Values are returned because every immutable legacy fact column is required to
 * recompute the v1 chain. This module never logs or formats those rows for stdout.
 */
export function buildLegacyV4CanonicalDeltaQuery(options: {
  readonly baselineMaxFactId: number;
  readonly checkpointMaxFactId: number;
  readonly maxDeltaFacts: number;
}): { readonly sql: string; readonly params: readonly string[] } {
  const baseline = positiveSafeInteger(
    options.baselineMaxFactId,
    "capture-bounds-invalid",
  );
  const checkpoint = positiveSafeInteger(
    options.checkpointMaxFactId,
    "capture-bounds-invalid",
  );
  const maximum = positiveSafeInteger(
    options.maxDeltaFacts,
    "capture-bounds-invalid",
  );
  if (checkpoint < baseline) fail("capture-bounds-invalid");

  return {
    sql: `WITH
snapshot AS (
  SELECT COUNT(*) AS database_rows,
         COALESCE(MAX(id), 0) AS database_max_fact_id
  FROM facts
),
bounded AS (
  SELECT COUNT(*) AS bounded_rows
  FROM facts
  WHERE id <= CAST(? AS INTEGER)
),
delta_count AS (
  SELECT COUNT(*) AS delta_rows
  FROM facts
  WHERE id > CAST(? AS INTEGER) AND id <= CAST(? AS INTEGER)
),
metadata AS (
  SELECT MAX(CASE WHEN key = 'ledger_chain_head' THEN value END) AS database_chain_head,
         MAX(CASE WHEN key = 'chain_version' THEN value END) AS database_chain_version
  FROM db_meta
  WHERE key IN ('ledger_chain_head', 'chain_version')
),
delta AS (
  SELECT id, fact_uuid, entity_id, entity_type, path, attribute, value,
         value_type, value_hash, kind, confidence, valid_from, valid_until,
         asserted_at, replaces, is_tombstone, source_type, source_ref,
         asserted_by, authority_class, schema_version, archived, archived_at
  FROM facts
  WHERE id > CAST(? AS INTEGER) AND id <= CAST(? AS INTEGER)
  ORDER BY id ASC
  LIMIT CAST(? AS INTEGER)
)
SELECT snapshot.database_rows AS __mc_database_rows,
       snapshot.database_max_fact_id AS __mc_database_max_fact_id,
       bounded.bounded_rows AS __mc_bounded_rows,
       delta_count.delta_rows AS __mc_delta_rows,
       metadata.database_chain_head AS __mc_database_chain_head,
       metadata.database_chain_version AS __mc_database_chain_version,
       delta.id, delta.fact_uuid, delta.entity_id, delta.entity_type,
       delta.path, delta.attribute, delta.value, delta.value_type,
       delta.value_hash, delta.kind, delta.confidence, delta.valid_from,
       delta.valid_until, delta.asserted_at, delta.replaces,
       delta.is_tombstone, delta.source_type, delta.source_ref,
       delta.asserted_by, delta.authority_class, delta.schema_version,
       delta.archived, delta.archived_at
FROM snapshot
CROSS JOIN bounded
CROSS JOIN delta_count
CROSS JOIN metadata
LEFT JOIN delta ON 1 = 1
ORDER BY delta.id ASC`,
    // `maximum + 1` is intentional: it proves overflow without returning an
    // unbounded result. The verifier refuses before exposing any captured values.
    params: Object.freeze([
      String(checkpoint),
      String(baseline),
      String(checkpoint),
      String(baseline),
      String(checkpoint),
      String(maximum + 1),
    ]),
  };
}

export interface LegacyV4ChainAnchor {
  readonly chainVersion: 1;
  readonly rows: number;
  readonly maxFactId: number;
  readonly chainHead: string;
  /** SHA-256 of the stable source namespace/database binding. */
  readonly sourceBindingSha256: string;
  /** SHA-256 of the exact already-verified sidecar/checkpoint evidence file. */
  readonly evidenceSha256: string;
  /** Authentication is performed outside this value-only verifier. */
  readonly authentication: "hmac-verified" | "off-account-continuity-only";
}

export interface LegacyV4CanonicalFact {
  readonly id: number;
  readonly fact_uuid: string;
  readonly entity_id: string;
  readonly entity_type: string;
  readonly path: string;
  readonly attribute: string;
  readonly value: string;
  readonly value_type: string;
  readonly value_hash: string;
  readonly kind: string;
  readonly confidence: number;
  readonly valid_from: string;
  readonly valid_until: string | null;
  readonly asserted_at: string;
  readonly replaces: number | null;
  readonly is_tombstone: 0 | 1;
  readonly source_type: string;
  readonly source_ref: string | null;
  readonly asserted_by: string;
  readonly authority_class: string;
  readonly schema_version: number;
  readonly archived: 0 | 1;
  readonly archived_at: string | null;
}

/** Safe to print: contains counts and digests, never memory values or identifiers. */
export interface LegacyV4CanonicalDeltaReceipt {
  readonly format: "memory-cortex/legacy-v4-canonical-delta-receipt";
  readonly version: 1;
  readonly mode: "read-only";
  readonly baseline: {
    readonly rows: number;
    readonly maxFactId: number;
    readonly chainHead: string;
    readonly sourceBindingSha256: string;
    readonly evidenceSha256: string;
  };
  readonly checkpoint: {
    readonly rows: number;
    readonly maxFactId: number;
    readonly chainHead: string;
    readonly sourceBindingSha256: string;
    readonly evidenceSha256: string;
    readonly authentication: LegacyV4ChainAnchor["authentication"];
  };
  readonly sourceSnapshot: {
    readonly databaseRows: number;
    readonly databaseMaxFactId: number;
    readonly boundedRows: number;
    readonly databaseChainVersion: number;
    /** Included only when the database snapshot exactly ends at the checkpoint. */
    readonly databaseHeadMatchedCheckpoint: boolean;
  };
  readonly delta: {
    readonly facts: number;
    readonly firstFactId: number | null;
    readonly lastFactId: number | null;
    readonly canonicalRowsSha256: string;
    readonly chainExtensionVerified: true;
  };
  readonly captureSha256: string;
  readonly writesPerformed: false;
}

export interface LegacyV4CanonicalDeltaCapture {
  /** Private migration material. Do not serialize this member to logs/stdout. */
  readonly facts: readonly LegacyV4CanonicalFact[];
  /** Content-free verification receipt; safe to serialize. */
  readonly receipt: LegacyV4CanonicalDeltaReceipt;
}

export type LegacyV4CanonicalDeltaErrorCode =
  | "anchor-invalid"
  | "capture-bounds-invalid"
  | "capture-response-invalid"
  | "checkpoint-not-present"
  | "delta-limit-exceeded"
  | "fact-chain-invalid";

export class LegacyV4CanonicalDeltaError extends Error {
  override readonly name = "LegacyV4CanonicalDeltaError";

  constructor(readonly code: LegacyV4CanonicalDeltaErrorCode) {
    // Fixed, content-free messages make it safe for a CLI to report failures.
    super(code);
  }
}

/**
 * Validates canonical D1 rows against a previously verified export anchor and an
 * external checkpoint. Authentication of the evidence files is deliberately a
 * separate gate; this function proves the captured rows extend one chain head to
 * the other without mutation.
 */
export function verifyLegacyV4CanonicalDelta(options: {
  readonly baseline: LegacyV4ChainAnchor;
  readonly checkpoint: LegacyV4ChainAnchor;
  readonly maxDeltaFacts: number;
  readonly rows: readonly unknown[];
}): LegacyV4CanonicalDeltaCapture {
  const baseline = parseAnchor(options.baseline);
  const checkpoint = parseAnchor(options.checkpoint);
  const maximum = positiveSafeInteger(
    options.maxDeltaFacts,
    "capture-bounds-invalid",
  );
  if (
    checkpoint.chainVersion !== baseline.chainVersion ||
    checkpoint.sourceBindingSha256 !== baseline.sourceBindingSha256 ||
    checkpoint.rows < baseline.rows ||
    checkpoint.maxFactId < baseline.maxFactId
  ) {
    fail("anchor-invalid");
  }
  if (!Array.isArray(options.rows) || options.rows.length < 1)
    fail("capture-response-invalid");

  const header = parseHeader(options.rows[0]);
  for (const raw of options.rows.slice(1)) {
    if (!sameHeader(header, parseHeader(raw))) fail("capture-response-invalid");
  }
  if (
    header.databaseMaxFactId < checkpoint.maxFactId ||
    header.databaseRows < checkpoint.rows ||
    header.boundedRows !== checkpoint.rows
  ) {
    fail("checkpoint-not-present");
  }
  const expectedDeltaRows = checkpoint.rows - baseline.rows;
  if (header.deltaRows !== expectedDeltaRows) fail("capture-response-invalid");
  if (header.deltaRows > maximum) fail("delta-limit-exceeded");

  const facts = options.rows
    .filter((row) => readRecord(row)["id"] !== null)
    .map(parseFact);
  if (facts.length !== header.deltaRows) fail("capture-response-invalid");

  let priorId = baseline.maxFactId;
  let head = baseline.chainHead;
  for (const fact of facts) {
    if (
      fact.id <= priorId ||
      fact.id > checkpoint.maxFactId ||
      (fact.replaces !== null && fact.replaces >= fact.id) ||
      sha256(fact.value) !== fact.value_hash
    ) {
      fail("fact-chain-invalid");
    }
    priorId = fact.id;
    head = chainStep(head, fact);
  }
  const lastFactId = facts.at(-1)?.id ?? baseline.maxFactId;
  if (lastFactId !== checkpoint.maxFactId || head !== checkpoint.chainHead) {
    fail("fact-chain-invalid");
  }

  const canonicalRowsSha256 = sha256(
    JSON.stringify(facts.map(canonicalFactArray)),
  );
  const captureSha256 = sha256(
    JSON.stringify([
      "memory-cortex:legacy-v4-canonical-delta:v1",
      baseline.sourceBindingSha256,
      checkpoint.sourceBindingSha256,
      baseline.evidenceSha256,
      checkpoint.evidenceSha256,
      baseline.chainHead,
      checkpoint.chainHead,
      canonicalRowsSha256,
    ]),
  );
  const databaseHeadMatchedCheckpoint =
    header.databaseMaxFactId === checkpoint.maxFactId &&
    header.databaseRows === checkpoint.rows &&
    header.databaseChainHead === checkpoint.chainHead;

  return Object.freeze({
    facts: Object.freeze(facts),
    receipt: Object.freeze({
      format: "memory-cortex/legacy-v4-canonical-delta-receipt",
      version: 1,
      mode: "read-only",
      baseline: Object.freeze({
        rows: baseline.rows,
        maxFactId: baseline.maxFactId,
        chainHead: baseline.chainHead,
        sourceBindingSha256: baseline.sourceBindingSha256,
        evidenceSha256: baseline.evidenceSha256,
      }),
      checkpoint: Object.freeze({
        rows: checkpoint.rows,
        maxFactId: checkpoint.maxFactId,
        chainHead: checkpoint.chainHead,
        sourceBindingSha256: checkpoint.sourceBindingSha256,
        evidenceSha256: checkpoint.evidenceSha256,
        authentication: checkpoint.authentication,
      }),
      sourceSnapshot: Object.freeze({
        databaseRows: header.databaseRows,
        databaseMaxFactId: header.databaseMaxFactId,
        boundedRows: header.boundedRows,
        databaseChainVersion: header.databaseChainVersion,
        databaseHeadMatchedCheckpoint,
      }),
      delta: Object.freeze({
        facts: facts.length,
        firstFactId: facts[0]?.id ?? null,
        lastFactId: facts.at(-1)?.id ?? null,
        canonicalRowsSha256,
        chainExtensionVerified: true,
      }),
      captureSha256,
      writesPerformed: false,
    }),
  });
}

interface SnapshotHeader {
  readonly databaseRows: number;
  readonly databaseMaxFactId: number;
  readonly boundedRows: number;
  readonly deltaRows: number;
  readonly databaseChainHead: string;
  readonly databaseChainVersion: number;
}

function parseHeader(value: unknown): SnapshotHeader {
  const row = readRecord(value);
  const chainHead = requiredString(
    row["__mc_database_chain_head"],
    "capture-response-invalid",
  );
  if (!SHA256.test(chainHead)) fail("capture-response-invalid");
  const chainVersion = nonnegativeSafeInteger(
    numberFromSql(row["__mc_database_chain_version"]),
    "capture-response-invalid",
  );
  if (chainVersion !== LEGACY_CHAIN_VERSION) fail("capture-response-invalid");
  return {
    databaseRows: nonnegativeSafeInteger(
      row["__mc_database_rows"],
      "capture-response-invalid",
    ),
    databaseMaxFactId: nonnegativeSafeInteger(
      row["__mc_database_max_fact_id"],
      "capture-response-invalid",
    ),
    boundedRows: nonnegativeSafeInteger(
      row["__mc_bounded_rows"],
      "capture-response-invalid",
    ),
    deltaRows: nonnegativeSafeInteger(
      row["__mc_delta_rows"],
      "capture-response-invalid",
    ),
    databaseChainHead: chainHead,
    databaseChainVersion: chainVersion,
  };
}

function parseFact(value: unknown): LegacyV4CanonicalFact {
  const row = readRecord(value);
  const fact: LegacyV4CanonicalFact = {
    id: positiveSafeInteger(row["id"], "capture-response-invalid"),
    fact_uuid: requiredString(row["fact_uuid"], "capture-response-invalid"),
    entity_id: requiredString(row["entity_id"], "capture-response-invalid"),
    entity_type: requiredString(row["entity_type"], "capture-response-invalid"),
    path: requiredString(row["path"], "capture-response-invalid"),
    attribute: requiredString(row["attribute"], "capture-response-invalid"),
    value: stringValue(row["value"], "capture-response-invalid"),
    value_type: requiredString(row["value_type"], "capture-response-invalid"),
    value_hash: requiredString(row["value_hash"], "capture-response-invalid"),
    kind: requiredString(row["kind"], "capture-response-invalid"),
    confidence: finiteNumber(row["confidence"], "capture-response-invalid"),
    valid_from: requiredString(row["valid_from"], "capture-response-invalid"),
    valid_until: nullableString(row["valid_until"], "capture-response-invalid"),
    asserted_at: requiredString(row["asserted_at"], "capture-response-invalid"),
    replaces: nullablePositiveInteger(
      row["replaces"],
      "capture-response-invalid",
    ),
    is_tombstone: bit(row["is_tombstone"], "capture-response-invalid"),
    source_type: requiredString(row["source_type"], "capture-response-invalid"),
    source_ref: nullableString(row["source_ref"], "capture-response-invalid"),
    asserted_by: requiredString(row["asserted_by"], "capture-response-invalid"),
    authority_class: requiredString(
      row["authority_class"],
      "capture-response-invalid",
    ),
    schema_version: nonnegativeSafeInteger(
      row["schema_version"],
      "capture-response-invalid",
    ),
    archived: bit(row["archived"], "capture-response-invalid"),
    archived_at: nullableString(row["archived_at"], "capture-response-invalid"),
  };
  if (
    !SHA256.test(fact.value_hash) ||
    fact.confidence < 0 ||
    fact.confidence > 1
  ) {
    fail("capture-response-invalid");
  }
  for (const timestamp of [
    fact.valid_from,
    fact.valid_until,
    fact.asserted_at,
    fact.archived_at,
  ]) {
    if (timestamp !== null && !Number.isFinite(Date.parse(timestamp)))
      fail("capture-response-invalid");
  }
  return Object.freeze(fact);
}

function parseAnchor(value: LegacyV4ChainAnchor): LegacyV4ChainAnchor {
  if (
    value.chainVersion !== LEGACY_CHAIN_VERSION ||
    !SHA256.test(value.chainHead) ||
    !SHA256.test(value.sourceBindingSha256) ||
    !SHA256.test(value.evidenceSha256) ||
    !["hmac-verified", "off-account-continuity-only"].includes(
      value.authentication,
    )
  ) {
    fail("anchor-invalid");
  }
  const rows = nonnegativeSafeInteger(value.rows, "anchor-invalid");
  const maxFactId = nonnegativeSafeInteger(value.maxFactId, "anchor-invalid");
  if ((rows === 0) !== (maxFactId === 0)) fail("anchor-invalid");
  return Object.freeze({ ...value, rows, maxFactId });
}

function canonicalFactArray(fact: LegacyV4CanonicalFact): readonly unknown[] {
  return [
    fact.id,
    fact.fact_uuid,
    fact.entity_id,
    fact.entity_type,
    fact.path,
    fact.attribute,
    fact.value,
    fact.value_type,
    fact.value_hash,
    fact.kind,
    fact.confidence,
    fact.valid_from,
    fact.valid_until,
    fact.asserted_at,
    fact.replaces,
    fact.is_tombstone,
    fact.source_type,
    fact.source_ref,
    fact.asserted_by,
    fact.authority_class,
    fact.schema_version,
    fact.archived,
    fact.archived_at,
  ];
}

function chainStep(head: string, fact: LegacyV4CanonicalFact): string {
  return sha256(
    `v${LEGACY_CHAIN_VERSION}|${head}|${JSON.stringify(canonicalFactArray(fact))}`,
  );
}

function sameHeader(left: SnapshotHeader, right: SnapshotHeader): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    fail("capture-response-invalid");
  return value as Record<string, unknown>;
}

function numberFromSql(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^(?:0|[1-9][0-9]*)$/u.test(value))
    return Number(value);
  fail("capture-response-invalid");
}

function finiteNumber(
  value: unknown,
  code: LegacyV4CanonicalDeltaErrorCode,
): number {
  const number = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(number)) fail(code);
  return number;
}

function positiveSafeInteger(
  value: unknown,
  code: LegacyV4CanonicalDeltaErrorCode,
): number {
  const number = finiteNumber(value, code);
  if (!Number.isSafeInteger(number) || number < 1) fail(code);
  return number;
}

function nonnegativeSafeInteger(
  value: unknown,
  code: LegacyV4CanonicalDeltaErrorCode,
): number {
  const number = finiteNumber(value, code);
  if (!Number.isSafeInteger(number) || number < 0) fail(code);
  return number;
}

function nullablePositiveInteger(
  value: unknown,
  code: LegacyV4CanonicalDeltaErrorCode,
): number | null {
  return value === null ? null : positiveSafeInteger(value, code);
}

function bit(value: unknown, code: LegacyV4CanonicalDeltaErrorCode): 0 | 1 {
  if (value !== 0 && value !== 1) fail(code);
  return value;
}

function requiredString(
  value: unknown,
  code: LegacyV4CanonicalDeltaErrorCode,
): string {
  if (typeof value !== "string" || value.length === 0) fail(code);
  return value;
}

function stringValue(
  value: unknown,
  code: LegacyV4CanonicalDeltaErrorCode,
): string {
  if (typeof value !== "string") fail(code);
  return value;
}

function nullableString(
  value: unknown,
  code: LegacyV4CanonicalDeltaErrorCode,
): string | null {
  if (value === null) return null;
  return stringValue(value, code);
}

function fail(code: LegacyV4CanonicalDeltaErrorCode): never {
  throw new LegacyV4CanonicalDeltaError(code);
}
