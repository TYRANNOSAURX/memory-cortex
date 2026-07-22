import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

export const LEGACY_V4_EXPORT_FORMAT = "cortex-ledger-export";
export const LEGACY_V4_EXPORT_VERSION = 2;
const EXPORT_FORMAT = LEGACY_V4_EXPORT_FORMAT;
const EXPORT_VERSION = LEGACY_V4_EXPORT_VERSION;
const LEDGER_SCHEMA_VERSION = 2;
const CHAIN_VERSION = 1;
const CHAIN_GENESIS = "genesis";
const MAX_SIDECAR_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_ROW_BYTES = 16 * 1024 * 1024;
const MAX_BODY_BYTES = 64 * 1024 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/u;
const SAFE_REALM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** Frozen durable inventory emitted by Cloudflare Cortex v4 export format v2. */
export const LEGACY_V4_EXPORT_TABLES = [
  "facts",
  "audit_log",
  "fact_tags",
  "entity_tags",
  "slugs",
  "legacy_map",
  "chunks",
  "files",
  "emails",
  "sessions",
  "renders",
  "db_meta",
  "jobs",
  "scan_runs",
  "discovery_runs",
  "graph_cursors",
  "vector_state",
  "fact_fingerprints",
  "import_manifest",
  "session_mining_windows",
] as const;

const LEGACY_V4_REGENERABLE_TABLES = [
  "sqlite_sequence",
  "facts_fts",
  "facts_fts_data",
  "facts_fts_idx",
  "facts_fts_content",
  "facts_fts_docsize",
  "facts_fts_config",
  "chunks_fts",
  "chunks_fts_data",
  "chunks_fts_idx",
  "chunks_fts_content",
  "chunks_fts_docsize",
  "chunks_fts_config",
  "files_fts",
  "files_fts_data",
  "files_fts_idx",
  "files_fts_content",
  "files_fts_docsize",
  "files_fts_config",
  "ws_chunks",
  "ws_chunks_fts",
  "ws_chunks_fts_data",
  "ws_chunks_fts_idx",
  "ws_chunks_fts_config",
  "ws_chunks_fts_docsize",
  "ws_chunks_fts_content",
  "ident_postings",
  "lex_meta",
] as const;

const LEGACY_V4_WATERMARKS = [
  "facts",
  "audit",
  "jobs",
  "scans",
  "discovery",
  "vectors",
  "files",
  "mining",
] as const;

export type LegacyRealm = string;

export function isLegacyV4Realm(value: unknown): value is LegacyRealm {
  return typeof value === "string" && SAFE_REALM.test(value);
}
type LegacyTable = (typeof LEGACY_V4_EXPORT_TABLES)[number];

interface LegacyExportManifest {
  readonly type: "manifest";
  readonly format: typeof EXPORT_FORMAT;
  readonly version: typeof EXPORT_VERSION;
  readonly created_at: string;
  readonly schema_version: typeof LEDGER_SCHEMA_VERSION;
  readonly chain_version: typeof CHAIN_VERSION;
  readonly tables: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
  readonly max_fact_id: number;
  readonly chain_head: string;
  readonly chain_rows: number;
  readonly body_sha256: string;
  readonly body_bytes: number;
  readonly body_rows: number;
  readonly consistency: "rowid-bounded-watermark-fenced";
  readonly rowid_bounds: Readonly<Record<string, number>>;
  readonly generation_watermarks: Readonly<Record<string, string>>;
  readonly regenerable: readonly string[];
}

interface LegacyExportSidecar extends LegacyExportManifest {
  readonly object_key: string;
  readonly object_bytes: number;
  readonly object_sha256: string;
}

export interface ChainableLegacyFact {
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
  readonly is_tombstone: number;
  readonly source_type: string;
  readonly source_ref: string | null;
  readonly asserted_by: string;
  readonly authority_class: string;
  readonly schema_version: number;
  readonly archived: number;
  readonly archived_at: string | null;
}

export type LegacyV4PreflightErrorCode =
  | "archive-format-unsupported"
  | "archive-integrity-failed"
  | "archive-inventory-invalid"
  | "archive-limit-exceeded"
  | "archive-unavailable"
  | "fact-chain-invalid"
  | "migration-command-invalid"
  | "sidecar-invalid";

export class LegacyV4PreflightError extends Error {
  override readonly name = "LegacyV4PreflightError";

  constructor(readonly code: LegacyV4PreflightErrorCode) {
    super(code);
  }
}

export interface LegacyV4PreflightReport {
  readonly format: "memory-cortex/legacy-v4-preflight";
  readonly version: 1;
  readonly mode: "read-only";
  readonly source: {
    readonly declaredRealm: LegacyRealm;
    readonly realmBinding: "operator-declared-unverified";
    readonly exportFormat: typeof EXPORT_FORMAT;
    readonly exportVersion: typeof EXPORT_VERSION;
    readonly createdAt: string;
    readonly objectKeySha256: string;
  };
  readonly integrity: {
    readonly objectSha256: string;
    readonly bodySha256: string;
    readonly chainHead: string;
    readonly chainRows: number;
    readonly maxFactId: number;
    readonly bodyRows: number;
    readonly bodyBytes: number;
    readonly tables: number;
  };
  readonly counts: Readonly<Record<LegacyTable, number>>;
  readonly verified: readonly [
    "gzip-and-object-digest",
    "embedded-manifest-and-sidecar",
    "durable-table-inventory-and-counts",
    "body-digest-and-framing",
    "fact-value-digests",
    "fact-chain",
  ];
  readonly notVerified: readonly [
    "source-realm-binding",
    "creation-time-export-authenticity",
  ];
  readonly mappingBlockers: readonly [
    "legacy-fact-history-to-ledger-commands",
    "non-fact-durable-record-policy",
    "isolated-rehearsal-and-comparison",
    "digest-approved-cutover-and-rollback",
  ];
  readonly nextGate: "mapping-review-required";
  readonly writesPerformed: false;
  readonly activationPerformed: false;
  readonly preflightDigest: string;
}

export async function preflightLegacyV4Export(options: {
  readonly exportPath: string;
  readonly sidecarPath: string;
  readonly realm: LegacyRealm;
}): Promise<LegacyV4PreflightReport> {
  if (
    !isAbsolute(options.exportPath) ||
    !isAbsolute(options.sidecarPath) ||
    !isLegacyV4Realm(options.realm)
  )
    throw new LegacyV4PreflightError("migration-command-invalid");

  const sidecar = await readSidecar(options.sidecarPath);
  const archive = await openRegularNoFollow(
    options.exportPath,
    "archive-unavailable",
  );
  try {
    const archiveStat = await archive.stat();
    if (archiveStat.size !== sidecar.object_bytes)
      fail("archive-integrity-failed");

    const objectHash = createHash("sha256");
    let objectBytes = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        objectBytes += chunk.byteLength;
        objectHash.update(chunk);
        callback(null, chunk);
      },
    });
    const gunzip = createGunzip();
    const source = archive.createReadStream({ autoClose: false });
    const transfer = pipeline(source, meter, gunzip);
    let scanned: { manifest: LegacyExportManifest };
    try {
      scanned = await scanDecompressed(gunzip, sidecar);
      await transfer;
    } catch (error) {
      source.destroy();
      meter.destroy();
      gunzip.destroy();
      await transfer.catch(() => undefined);
      throw error;
    }
    const objectSha256 = objectHash.digest("hex");
    if (
      objectBytes !== sidecar.object_bytes ||
      objectSha256 !== sidecar.object_sha256
    )
      fail("archive-integrity-failed");

    const preflightDigest = sha256(
      JSON.stringify([
        "memory-cortex:legacy-v4-preflight:v1",
        options.realm,
        objectSha256,
        scanned.manifest.body_sha256,
        scanned.manifest.chain_head,
        scanned.manifest.counts,
        sidecar.object_key,
      ]),
    );
    return {
      format: "memory-cortex/legacy-v4-preflight",
      version: 1,
      mode: "read-only",
      source: {
        declaredRealm: options.realm,
        realmBinding: "operator-declared-unverified",
        exportFormat: EXPORT_FORMAT,
        exportVersion: EXPORT_VERSION,
        createdAt: scanned.manifest.created_at,
        objectKeySha256: sha256(sidecar.object_key),
      },
      integrity: {
        objectSha256,
        bodySha256: scanned.manifest.body_sha256,
        chainHead: scanned.manifest.chain_head,
        chainRows: scanned.manifest.chain_rows,
        maxFactId: scanned.manifest.max_fact_id,
        bodyRows: scanned.manifest.body_rows,
        bodyBytes: scanned.manifest.body_bytes,
        tables: LEGACY_V4_EXPORT_TABLES.length,
      },
      counts: scanned.manifest.counts as Record<LegacyTable, number>,
      verified: [
        "gzip-and-object-digest",
        "embedded-manifest-and-sidecar",
        "durable-table-inventory-and-counts",
        "body-digest-and-framing",
        "fact-value-digests",
        "fact-chain",
      ],
      notVerified: [
        "source-realm-binding",
        "creation-time-export-authenticity",
      ],
      mappingBlockers: [
        "legacy-fact-history-to-ledger-commands",
        "non-fact-durable-record-policy",
        "isolated-rehearsal-and-comparison",
        "digest-approved-cutover-and-rollback",
      ],
      nextGate: "mapping-review-required",
      writesPerformed: false,
      activationPerformed: false,
      preflightDigest,
    };
  } catch (error) {
    if (error instanceof LegacyV4PreflightError) throw error;
    fail("archive-integrity-failed");
  } finally {
    await archive.close();
  }
}

async function readSidecar(path: string): Promise<LegacyExportSidecar> {
  const handle = await openRegularNoFollow(path, "sidecar-invalid");
  try {
    const metadata = await handle.stat();
    if (metadata.size < 2 || metadata.size > MAX_SIDECAR_BYTES)
      fail("sidecar-invalid");
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(handle, "utf8"));
    } catch {
      fail("sidecar-invalid");
    }
    assertSidecar(parsed);
    return parsed;
  } finally {
    await handle.close();
  }
}

async function openRegularNoFollow(
  path: string,
  code: LegacyV4PreflightErrorCode,
) {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    const currentUid = process.getuid?.();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      (currentUid !== undefined && metadata.uid !== currentUid) ||
      (metadata.mode & 0o777) !== 0o600
    ) {
      await handle.close();
      fail(code);
    }
    return handle;
  } catch (error) {
    if (error instanceof LegacyV4PreflightError) throw error;
    fail(code);
  }
}

async function scanDecompressed(
  stream: NodeJS.ReadableStream & AsyncIterable<Buffer | string>,
  sidecar: LegacyExportSidecar,
): Promise<{ manifest: LegacyExportManifest }> {
  let manifest: LegacyExportManifest | null = null;
  let manifestBytes = Buffer.alloc(0);
  let pendingSegments: Buffer[] = [];
  let pendingLineBytes = 0;
  const bodyHash = createHash("sha256");
  let bodyBytes = 0;
  let bodyRows = 0;
  const actualCounts = Object.fromEntries(
    LEGACY_V4_EXPORT_TABLES.map((table) => [table, 0]),
  ) as Record<LegacyTable, number>;
  const columnInventories = new Map<LegacyTable, readonly string[]>();
  let chainHead = CHAIN_GENESIS;
  let chainRows = 0;
  let maxFactId = 0;
  let lastFactId = 0;
  let metaHead: string | null = null;
  let metaHeadRows = 0;

  const consumeLine = (bytes: Buffer): void => {
    if (bytes.byteLength === 0) return;
    bodyRows += 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(decodeUtf8(bytes));
    } catch {
      fail("archive-integrity-failed");
    }
    if (!record(parsed)) fail("archive-inventory-invalid");
    if (
      parsed["type"] !== "row" ||
      typeof parsed["table"] !== "string" ||
      !LEGACY_V4_EXPORT_TABLES.includes(parsed["table"] as LegacyTable) ||
      !record(parsed["row"])
    )
      fail("archive-inventory-invalid");
    const table = parsed["table"] as LegacyTable;
    const row = parsed["row"];
    const columns = Object.keys(row);
    const priorColumns = columnInventories.get(table);
    if (priorColumns === undefined) columnInventories.set(table, columns);
    else if (!sameStrings(columns, priorColumns))
      fail("archive-inventory-invalid");
    actualCounts[table] += 1;

    if (table === "facts") {
      const fact = parseLegacyV4Fact(row);
      if (fact.id <= lastFactId) fail("fact-chain-invalid");
      if (sha256(fact.value) !== fact.value_hash) fail("fact-chain-invalid");
      chainHead = sha256(
        `v${CHAIN_VERSION}|${chainHead}|${canonicalLegacyV4Fact(fact)}`,
      );
      lastFactId = fact.id;
      maxFactId = fact.id;
      chainRows += 1;
    } else if (table === "db_meta" && row["key"] === "ledger_chain_head") {
      if (typeof row["value"] !== "string") fail("fact-chain-invalid");
      metaHead = row["value"];
      metaHeadRows += 1;
    }
  };

  const consumeBody = (chunk: Buffer): void => {
    bodyBytes += chunk.byteLength;
    if (bodyBytes > sidecar.body_bytes || bodyBytes > MAX_BODY_BYTES)
      fail("archive-limit-exceeded");
    bodyHash.update(chunk);
    let start = 0;
    for (let index = 0; index < chunk.byteLength; index += 1) {
      if (chunk[index] !== 0x0a) continue;
      const segment = chunk.subarray(start, index);
      const line =
        pendingLineBytes === 0
          ? segment
          : Buffer.concat(
              [...pendingSegments, segment],
              pendingLineBytes + segment.byteLength,
            );
      pendingSegments = [];
      pendingLineBytes = 0;
      if (line.byteLength > MAX_ROW_BYTES) fail("archive-limit-exceeded");
      consumeLine(line);
      start = index + 1;
    }
    if (start < chunk.byteLength) {
      const tail = chunk.subarray(start);
      if (pendingLineBytes + tail.byteLength > MAX_ROW_BYTES)
        fail("archive-limit-exceeded");
      pendingSegments.push(Buffer.from(tail));
      pendingLineBytes += tail.byteLength;
    }
  };

  try {
    for await (const input of stream) {
      const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input);
      if (manifest !== null) {
        consumeBody(chunk);
        continue;
      }
      const newline = chunk.indexOf(0x0a);
      if (newline < 0) {
        if (manifestBytes.byteLength + chunk.byteLength > MAX_MANIFEST_BYTES)
          fail("archive-limit-exceeded");
        manifestBytes = Buffer.concat([manifestBytes, chunk]);
        continue;
      }
      if (manifestBytes.byteLength + newline > MAX_MANIFEST_BYTES)
        fail("archive-limit-exceeded");
      const embedded = Buffer.concat([
        manifestBytes,
        chunk.subarray(0, newline),
      ]);
      let parsed: unknown;
      try {
        parsed = JSON.parse(decodeUtf8(embedded));
      } catch {
        fail("archive-integrity-failed");
      }
      assertManifest(parsed);
      assertManifestMatchesSidecar(parsed, sidecar);
      manifest = parsed;
      const body = chunk.subarray(newline + 1);
      if (body.byteLength > 0) consumeBody(body);
    }
  } catch (error) {
    if (error instanceof LegacyV4PreflightError) throw error;
    fail("archive-integrity-failed");
  }

  if (manifest === null) fail("archive-integrity-failed");
  if (pendingLineBytes > 0)
    consumeLine(Buffer.concat(pendingSegments, pendingLineBytes));
  if (
    bodyBytes !== manifest.body_bytes ||
    bodyRows !== manifest.body_rows ||
    bodyHash.digest("hex") !== manifest.body_sha256
  )
    fail("archive-integrity-failed");
  for (const table of LEGACY_V4_EXPORT_TABLES) {
    if (actualCounts[table] !== manifest.counts[table])
      fail("archive-inventory-invalid");
  }
  if (
    maxFactId !== manifest.max_fact_id ||
    chainRows !== manifest.chain_rows ||
    chainHead !== manifest.chain_head ||
    metaHeadRows !== 1 ||
    metaHead !== chainHead
  )
    fail("fact-chain-invalid");
  return { manifest };
}

function assertSidecar(value: unknown): asserts value is LegacyExportSidecar {
  assertManifest(value);
  if (
    !record(value) ||
    typeof value["object_key"] !== "string" ||
    value["object_key"].length < 1 ||
    value["object_key"].length > 1024 ||
    controlCharacter(value["object_key"]) ||
    !nonnegativeInteger(value["object_bytes"]) ||
    !SHA256.test(String(value["object_sha256"]))
  )
    fail("sidecar-invalid");
}

function assertManifest(value: unknown): asserts value is LegacyExportManifest {
  if (!record(value)) fail("sidecar-invalid");
  if (
    value["type"] !== "manifest" ||
    value["format"] !== EXPORT_FORMAT ||
    value["version"] !== EXPORT_VERSION
  )
    fail("archive-format-unsupported");
  if (
    value["schema_version"] !== LEDGER_SCHEMA_VERSION ||
    value["chain_version"] !== CHAIN_VERSION
  )
    fail("archive-format-unsupported");
  if (
    !Array.isArray(value["tables"]) ||
    !sameStrings(value["tables"], LEGACY_V4_EXPORT_TABLES) ||
    !record(value["counts"]) ||
    !sameStrings(Object.keys(value["counts"]), LEGACY_V4_EXPORT_TABLES) ||
    !record(value["rowid_bounds"]) ||
    !sameStrings(Object.keys(value["rowid_bounds"]), LEGACY_V4_EXPORT_TABLES) ||
    !Array.isArray(value["regenerable"]) ||
    !sameStrings(value["regenerable"], LEGACY_V4_REGENERABLE_TABLES)
  )
    fail("archive-inventory-invalid");
  if (
    Object.values(value["counts"]).some(
      (count) => !nonnegativeInteger(count),
    ) ||
    Object.values(value["rowid_bounds"]).some(
      (bound) => !nonnegativeInteger(bound),
    )
  )
    fail("archive-inventory-invalid");
  if (
    value["consistency"] !== "rowid-bounded-watermark-fenced" ||
    !record(value["generation_watermarks"]) ||
    !sameStrings(
      Object.keys(value["generation_watermarks"]),
      LEGACY_V4_WATERMARKS,
    ) ||
    Object.values(value["generation_watermarks"]).some(
      (watermark) => typeof watermark !== "string",
    )
  )
    fail("archive-inventory-invalid");
  if (
    typeof value["created_at"] !== "string" ||
    !Number.isFinite(Date.parse(value["created_at"])) ||
    !nonnegativeInteger(value["max_fact_id"]) ||
    !nonnegativeInteger(value["chain_rows"]) ||
    !nonnegativeInteger(value["body_bytes"]) ||
    value["body_bytes"] > MAX_BODY_BYTES ||
    !nonnegativeInteger(value["body_rows"]) ||
    !SHA256.test(String(value["body_sha256"])) ||
    !(
      value["chain_head"] === CHAIN_GENESIS ||
      SHA256.test(String(value["chain_head"]))
    )
  )
    fail("sidecar-invalid");
}

function assertManifestMatchesSidecar(
  manifest: LegacyExportManifest,
  sidecar: LegacyExportSidecar,
): void {
  for (const key of Object.keys(manifest)) {
    if (
      JSON.stringify((manifest as unknown as Record<string, unknown>)[key]) !==
      JSON.stringify((sidecar as unknown as Record<string, unknown>)[key])
    )
      fail("archive-integrity-failed");
  }
}

export function parseLegacyV4Fact(
  row: Record<string, unknown>,
): ChainableLegacyFact {
  const requiredStrings = [
    "fact_uuid",
    "entity_id",
    "entity_type",
    "path",
    "attribute",
    "value",
    "value_type",
    "value_hash",
    "kind",
    "valid_from",
    "asserted_at",
    "source_type",
    "asserted_by",
    "authority_class",
  ] as const;
  if (
    !positiveInteger(row["id"]) ||
    requiredStrings.some((key) => typeof row[key] !== "string") ||
    !SHA256.test(String(row["value_hash"])) ||
    typeof row["confidence"] !== "number" ||
    !Number.isFinite(row["confidence"]) ||
    !nullableString(row["valid_until"]) ||
    !nullableString(row["source_ref"]) ||
    !nullableString(row["archived_at"]) ||
    !nullablePositiveInteger(row["replaces"]) ||
    !binaryInteger(row["is_tombstone"]) ||
    !positiveInteger(row["schema_version"]) ||
    !binaryInteger(row["archived"])
  )
    fail("fact-chain-invalid");
  return row as unknown as ChainableLegacyFact;
}

export function canonicalLegacyV4Fact(row: ChainableLegacyFact): string {
  return JSON.stringify([
    row.id,
    row.fact_uuid,
    row.entity_id,
    row.entity_type,
    row.path,
    row.attribute,
    row.value,
    row.value_type,
    row.value_hash,
    row.kind,
    row.confidence,
    row.valid_from,
    row.valid_until,
    row.asserted_at,
    row.replaces,
    row.is_tombstone,
    row.source_type,
    row.source_ref,
    row.asserted_by,
    row.authority_class,
    row.schema_version,
    row.archived,
    row.archived_at,
  ]);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function decodeUtf8(value: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    fail("archive-integrity-failed");
  }
}

function sameStrings(
  actual: readonly unknown[],
  expected: readonly string[],
): boolean {
  return (
    actual.length === expected.length &&
    actual.every((item, index) => item === expected[index])
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function nullablePositiveInteger(value: unknown): value is number | null {
  return value === null || positiveInteger(value);
}

function binaryInteger(value: unknown): value is 0 | 1 {
  return value === 0 || value === 1;
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function controlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? -1;
    return code <= 31 || code === 127;
  });
}

function fail(code: LegacyV4PreflightErrorCode): never {
  throw new LegacyV4PreflightError(code);
}
