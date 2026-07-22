import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

import {
  canonicalLegacyV4Fact,
  LEGACY_V4_EXPORT_FORMAT,
  LegacyV4PreflightError,
  isLegacyV4Realm,
  parseLegacyV4Fact,
  preflightLegacyV4Export,
  type ChainableLegacyFact,
  type LegacyRealm,
  type LegacyV4PreflightReport,
} from "./legacy-v4-preflight.js";

export const LEGACY_V4_CANONICAL_FORMAT = "memory-cortex-v4-canonical-snapshot";
export const LEGACY_V4_CANONICAL_VERSION = 1;

const CANONICAL_TABLES = [
  "facts",
  "audit_log",
  "fact_tags",
  "entity_tags",
  "slugs",
  "legacy_map",
] as const;
const CHAIN_GENESIS = "genesis";
const CHAIN_VERSION = 1;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_ROW_BYTES = 16 * 1024 * 1024;
const MAX_BODY_BYTES = 64 * 1024 * 1024 * 1024;
const MAX_COLLECTED_FACT_BYTES = 512 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/u;

type CanonicalTable = (typeof CANONICAL_TABLES)[number];

interface CanonicalManifest {
  readonly type: "manifest";
  readonly format: typeof LEGACY_V4_CANONICAL_FORMAT;
  readonly version: typeof LEGACY_V4_CANONICAL_VERSION;
  readonly realm: LegacyRealm;
  readonly created_at: string;
  readonly source: {
    readonly provider: "cloudflare-d1-read";
    readonly account_id: string;
    readonly database_id: string;
  };
  readonly fence: {
    readonly max_fact_id: number;
    readonly max_audit_id: number;
    readonly chain_version: typeof CHAIN_VERSION;
    readonly chain_head: string;
  };
  readonly counts: Readonly<Record<CanonicalTable, number>>;
  readonly body_rows: number;
  readonly body_bytes: number;
  readonly body_sha256: string;
  readonly checkpoint: {
    readonly path_sha256: string;
    readonly object_sha256: string;
    readonly seq: number;
    readonly max_id: number;
    readonly head: string;
  };
  readonly base_export: {
    readonly max_fact_id: number;
    readonly object_sha256: string;
    readonly delta_fact_count: number;
  };
}

interface CanonicalSidecar extends CanonicalManifest {
  readonly object_bytes: number;
  readonly object_sha256: string;
}

export interface LegacyV4CanonicalPreflightReport {
  readonly format: "memory-cortex/legacy-v4-preflight";
  readonly version: 1;
  readonly mode: "read-only";
  readonly source: {
    readonly declaredRealm: LegacyRealm;
    readonly realmBinding: "manifest-declared-verified";
    readonly exportFormat: typeof LEGACY_V4_CANONICAL_FORMAT;
    readonly exportVersion: typeof LEGACY_V4_CANONICAL_VERSION;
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
  readonly counts: Readonly<Record<CanonicalTable, number>>;
  readonly verified: readonly [
    "gzip-and-object-digest",
    "embedded-manifest-and-sidecar",
    "canonical-table-inventory-and-counts",
    "body-digest-and-framing",
    "fact-value-digests",
    "fact-chain",
    "embedded-checkpoint-chain-binding",
  ];
  readonly notVerified: readonly ["creation-time-export-authenticity"];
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

export type LegacyV4SourcePreflightReport =
  LegacyV4PreflightReport | LegacyV4CanonicalPreflightReport;

export interface PreflightValidatedLegacyV4Source {
  readonly report: LegacyV4SourcePreflightReport;
  readonly facts: readonly ChainableLegacyFact[];
}

export async function preflightLegacyV4Source(options: {
  readonly exportPath: string;
  readonly sidecarPath: string;
  readonly realm: LegacyRealm;
}): Promise<LegacyV4SourcePreflightReport> {
  validateSourceOptions(options);
  const metadata = await readUnknownSidecar(options.sidecarPath);
  if (metadata["format"] === LEGACY_V4_EXPORT_FORMAT) {
    return preflightLegacyV4Export(options);
  }
  if (metadata["format"] === LEGACY_V4_CANONICAL_FORMAT) {
    return preflightLegacyV4CanonicalSnapshot(options);
  }
  throw new LegacyV4PreflightError("archive-format-unsupported");
}

/**
 * Fully validates the source before returning any values to the migration
 * writer. Values stay in process memory and are never included in reports.
 */
export async function loadPreflightValidatedLegacyV4Source(options: {
  readonly exportPath: string;
  readonly sidecarPath: string;
  readonly realm: LegacyRealm;
}): Promise<PreflightValidatedLegacyV4Source> {
  const report = await preflightLegacyV4Source(options);
  const facts = await collectFactsFromVerifiedObject(options, report);
  return Object.freeze({ report, facts: Object.freeze(facts) });
}

export async function preflightLegacyV4CanonicalSnapshot(options: {
  readonly exportPath: string;
  readonly sidecarPath: string;
  readonly realm: LegacyRealm;
}): Promise<LegacyV4CanonicalPreflightReport> {
  validateSourceOptions(options);
  const rawSidecar = await readUnknownSidecar(options.sidecarPath);
  assertCanonicalSidecar(rawSidecar);
  const sidecar = rawSidecar;
  if (sidecar.realm !== options.realm)
    throw new LegacyV4PreflightError("archive-integrity-failed");

  const archive = await openRegularNoFollow(
    options.exportPath,
    "archive-unavailable",
  );
  try {
    const archiveStat = await archive.stat();
    if (archiveStat.size !== sidecar.object_bytes) integrityFailure();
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
    let scanned: CanonicalScan;
    try {
      scanned = await scanCanonicalBody(gunzip, sidecar);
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
      integrityFailure();

    const preflightDigest = sha256Text(
      JSON.stringify([
        "memory-cortex:legacy-v4-preflight:v1",
        options.realm,
        sidecar.format,
        objectSha256,
        sidecar.body_sha256,
        sidecar.fence.chain_head,
        sidecar.counts,
        sidecar.checkpoint.object_sha256,
      ]),
    );
    const report: LegacyV4CanonicalPreflightReport = {
      format: "memory-cortex/legacy-v4-preflight",
      version: 1,
      mode: "read-only",
      source: {
        declaredRealm: options.realm,
        realmBinding: "manifest-declared-verified",
        exportFormat: LEGACY_V4_CANONICAL_FORMAT,
        exportVersion: LEGACY_V4_CANONICAL_VERSION,
        createdAt: sidecar.created_at,
        objectKeySha256: sha256Text(
          JSON.stringify([
            sidecar.source.provider,
            sidecar.source.account_id,
            sidecar.source.database_id,
            sidecar.checkpoint.path_sha256,
          ]),
        ),
      },
      integrity: {
        objectSha256,
        bodySha256: sidecar.body_sha256,
        chainHead: sidecar.fence.chain_head,
        chainRows: scanned.chainRows,
        maxFactId: scanned.maxFactId,
        bodyRows: sidecar.body_rows,
        bodyBytes: sidecar.body_bytes,
        tables: CANONICAL_TABLES.length,
      },
      counts: sidecar.counts,
      verified: [
        "gzip-and-object-digest",
        "embedded-manifest-and-sidecar",
        "canonical-table-inventory-and-counts",
        "body-digest-and-framing",
        "fact-value-digests",
        "fact-chain",
        "embedded-checkpoint-chain-binding",
      ],
      notVerified: ["creation-time-export-authenticity"],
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
    return Object.freeze(report);
  } catch (error) {
    if (error instanceof LegacyV4PreflightError) throw error;
    integrityFailure();
  } finally {
    await archive.close();
  }
}

interface CanonicalScan {
  readonly chainRows: number;
  readonly maxFactId: number;
}

async function scanCanonicalBody(
  stream: NodeJS.ReadableStream & AsyncIterable<Buffer | string>,
  sidecar: CanonicalSidecar,
): Promise<CanonicalScan> {
  let manifest: CanonicalManifest | null = null;
  let manifestBytes = Buffer.alloc(0);
  let pendingSegments: Buffer[] = [];
  let pendingLineBytes = 0;
  const bodyHash = createHash("sha256");
  let bodyBytes = 0;
  let bodyRows = 0;
  const counts = Object.fromEntries(
    CANONICAL_TABLES.map((table) => [table, 0]),
  ) as Record<CanonicalTable, number>;
  let chainHead = CHAIN_GENESIS;
  let chainRows = 0;
  let lastFactId = 0;
  let deltaFactRows = 0;

  const consumeLine = (bytes: Buffer): void => {
    if (bytes.byteLength === 0) return;
    bodyRows += 1;
    const parsed = parseJsonRecord(bytes, "archive-integrity-failed");
    if (
      parsed["type"] !== "row" ||
      typeof parsed["table"] !== "string" ||
      !CANONICAL_TABLES.includes(parsed["table"] as CanonicalTable) ||
      !record(parsed["row"])
    )
      inventoryFailure();
    const table = parsed["table"] as CanonicalTable;
    counts[table] += 1;
    if (table !== "facts") return;
    const fact = parseLegacyV4Fact(parsed["row"]);
    if (fact.id <= lastFactId) chainFailure();
    if (sha256Text(fact.value) !== fact.value_hash) chainFailure();
    chainHead = sha256Text(
      `v${CHAIN_VERSION}|${chainHead}|${canonicalLegacyV4Fact(fact)}`,
    );
    lastFactId = fact.id;
    chainRows += 1;
    if (fact.id > sidecar.base_export.max_fact_id) deltaFactRows += 1;
  };

  const consumeBody = (chunk: Buffer): void => {
    bodyBytes += chunk.byteLength;
    if (bodyBytes > sidecar.body_bytes || bodyBytes > MAX_BODY_BYTES)
      limitFailure();
    bodyHash.update(chunk);
    const lines = splitLines(chunk, pendingSegments, pendingLineBytes);
    pendingSegments = lines.pendingSegments;
    pendingLineBytes = lines.pendingLineBytes;
    for (const line of lines.lines) consumeLine(line);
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
          limitFailure();
        manifestBytes = Buffer.concat([manifestBytes, chunk]);
        continue;
      }
      if (manifestBytes.byteLength + newline > MAX_MANIFEST_BYTES)
        limitFailure();
      const embedded = parseJsonRecord(
        Buffer.concat([manifestBytes, chunk.subarray(0, newline)]),
        "archive-integrity-failed",
      );
      assertCanonicalManifest(embedded);
      assertCanonicalManifestMatchesSidecar(embedded, sidecar);
      manifest = embedded;
      const body = chunk.subarray(newline + 1);
      if (body.byteLength > 0) consumeBody(body);
    }
  } catch (error) {
    if (error instanceof LegacyV4PreflightError) throw error;
    integrityFailure();
  }

  if (manifest === null) integrityFailure();
  if (pendingLineBytes > 0)
    consumeLine(Buffer.concat(pendingSegments, pendingLineBytes));
  if (
    bodyBytes !== sidecar.body_bytes ||
    bodyRows !== sidecar.body_rows ||
    bodyHash.digest("hex") !== sidecar.body_sha256
  )
    integrityFailure();
  for (const table of CANONICAL_TABLES) {
    if (counts[table] !== sidecar.counts[table]) inventoryFailure();
  }
  if (
    chainRows !== sidecar.counts.facts ||
    lastFactId !== sidecar.fence.max_fact_id ||
    chainHead !== sidecar.fence.chain_head ||
    sidecar.checkpoint.max_id !== lastFactId ||
    sidecar.checkpoint.head !== chainHead ||
    deltaFactRows !== sidecar.base_export.delta_fact_count
  )
    chainFailure();
  return { chainRows, maxFactId: lastFactId };
}

async function collectFactsFromVerifiedObject(
  options: {
    readonly exportPath: string;
    readonly sidecarPath: string;
    readonly realm: LegacyRealm;
  },
  report: LegacyV4SourcePreflightReport,
): Promise<ChainableLegacyFact[]> {
  const sidecar = await readUnknownSidecar(options.sidecarPath);
  const expectedObjectBytes = sidecar["object_bytes"];
  const expectedObjectHash = sidecar["object_sha256"];
  if (
    !nonnegativeInteger(expectedObjectBytes) ||
    typeof expectedObjectHash !== "string" ||
    expectedObjectHash !== report.integrity.objectSha256
  )
    integrityFailure();
  const archive = await openRegularNoFollow(
    options.exportPath,
    "archive-unavailable",
  );
  try {
    const metadata = await archive.stat();
    if (metadata.size !== expectedObjectBytes) integrityFailure();
    const source = archive.createReadStream({ autoClose: false });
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
    const transfer = pipeline(source, meter, gunzip);
    const facts: ChainableLegacyFact[] = [];
    let collectedBytes = 0;
    let firstLine = true;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const consume = (line: Buffer): void => {
      if (line.byteLength === 0) return;
      if (firstLine) {
        firstLine = false;
        return;
      }
      const parsed = parseJsonRecord(line, "archive-integrity-failed");
      if (parsed["type"] !== "row" || !record(parsed["row"]))
        inventoryFailure();
      if (parsed["table"] !== "facts") return;
      collectedBytes += line.byteLength;
      if (collectedBytes > MAX_COLLECTED_FACT_BYTES) limitFailure();
      facts.push(parseLegacyV4Fact(parsed["row"]));
    };
    try {
      for await (const input of gunzip) {
        const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input);
        const lines = splitLines(chunk, pending, pendingBytes);
        pending = lines.pendingSegments;
        pendingBytes = lines.pendingLineBytes;
        for (const line of lines.lines) consume(line);
      }
      if (pendingBytes > 0) consume(Buffer.concat(pending, pendingBytes));
      await transfer;
    } catch (error) {
      source.destroy();
      meter.destroy();
      gunzip.destroy();
      await transfer.catch(() => undefined);
      if (error instanceof LegacyV4PreflightError) throw error;
      integrityFailure();
    }
    if (
      firstLine ||
      objectBytes !== expectedObjectBytes ||
      objectHash.digest("hex") !== expectedObjectHash ||
      facts.length !== report.integrity.chainRows
    )
      integrityFailure();
    return facts;
  } finally {
    await archive.close();
  }
}

function assertCanonicalSidecar(
  value: unknown,
): asserts value is CanonicalSidecar {
  if (!record(value)) sidecarFailure();
  if (
    !exactKeys(value, [
      ...canonicalManifestKeys(),
      "object_bytes",
      "object_sha256",
    ]) ||
    !positiveInteger(value["object_bytes"]) ||
    !sha256(value["object_sha256"])
  )
    sidecarFailure();
  const manifest = Object.fromEntries(
    canonicalManifestKeys().map((key) => [key, value[key]]),
  );
  assertCanonicalManifest(manifest);
}

function assertCanonicalManifest(
  value: unknown,
): asserts value is CanonicalManifest {
  if (!record(value)) sidecarFailure();
  if (
    !exactKeys(value, canonicalManifestKeys()) ||
    value["type"] !== "manifest" ||
    value["format"] !== LEGACY_V4_CANONICAL_FORMAT ||
    value["version"] !== LEGACY_V4_CANONICAL_VERSION ||
    !isLegacyV4Realm(value["realm"]) ||
    !timestamp(value["created_at"])
  )
    sidecarFailure();
  const source = value["source"];
  const fence = value["fence"];
  const counts = value["counts"];
  const checkpoint = value["checkpoint"];
  const base = value["base_export"];
  if (
    !record(source) ||
    !exactKeys(source, ["provider", "account_id", "database_id"]) ||
    source["provider"] !== "cloudflare-d1-read" ||
    !boundedString(source["account_id"], 1, 256) ||
    !boundedString(source["database_id"], 1, 256) ||
    !record(fence) ||
    !exactKeys(fence, [
      "max_fact_id",
      "max_audit_id",
      "chain_version",
      "chain_head",
    ]) ||
    !nonnegativeInteger(fence["max_fact_id"]) ||
    !nonnegativeInteger(fence["max_audit_id"]) ||
    fence["chain_version"] !== CHAIN_VERSION ||
    !chainHash(fence["chain_head"]) ||
    !record(counts) ||
    !exactKeys(counts, [...CANONICAL_TABLES]) ||
    Object.values(counts).some((count) => !nonnegativeInteger(count)) ||
    !nonnegativeInteger(value["body_rows"]) ||
    !nonnegativeInteger(value["body_bytes"]) ||
    Number(value["body_bytes"]) > MAX_BODY_BYTES ||
    !sha256(value["body_sha256"]) ||
    !record(checkpoint) ||
    !exactKeys(checkpoint, [
      "path_sha256",
      "object_sha256",
      "seq",
      "max_id",
      "head",
    ]) ||
    !sha256(checkpoint["path_sha256"]) ||
    !sha256(checkpoint["object_sha256"]) ||
    !positiveInteger(checkpoint["seq"]) ||
    !nonnegativeInteger(checkpoint["max_id"]) ||
    !chainHash(checkpoint["head"]) ||
    !record(base) ||
    !exactKeys(base, ["max_fact_id", "object_sha256", "delta_fact_count"]) ||
    !nonnegativeInteger(base["max_fact_id"]) ||
    !sha256(base["object_sha256"]) ||
    !nonnegativeInteger(base["delta_fact_count"])
  )
    sidecarFailure();
  const typedCounts = counts as Record<CanonicalTable, number>;
  const maxFactId = Number(fence["max_fact_id"]);
  if (
    Number(value["body_rows"]) !==
      Object.values(typedCounts).reduce((total, count) => total + count, 0) ||
    (typedCounts.facts === 0 ? maxFactId !== 0 : maxFactId < 1) ||
    Number(checkpoint["max_id"]) !== maxFactId ||
    checkpoint["head"] !== fence["chain_head"] ||
    Number(base["max_fact_id"]) > maxFactId ||
    Number(base["delta_fact_count"]) > typedCounts.facts
  )
    inventoryFailure();
}

function assertCanonicalManifestMatchesSidecar(
  manifest: CanonicalManifest,
  sidecar: CanonicalSidecar,
): void {
  for (const key of canonicalManifestKeys()) {
    if (
      JSON.stringify((manifest as unknown as Record<string, unknown>)[key]) !==
      JSON.stringify((sidecar as unknown as Record<string, unknown>)[key])
    )
      integrityFailure();
  }
}

function canonicalManifestKeys(): string[] {
  return [
    "type",
    "format",
    "version",
    "realm",
    "created_at",
    "source",
    "fence",
    "counts",
    "body_rows",
    "body_bytes",
    "body_sha256",
    "checkpoint",
    "base_export",
  ];
}

async function readUnknownSidecar(
  path: string,
): Promise<Record<string, unknown>> {
  const handle = await openRegularNoFollow(path, "sidecar-invalid");
  try {
    const metadata = await handle.stat();
    if (metadata.size < 2 || metadata.size > MAX_METADATA_BYTES)
      sidecarFailure();
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(handle, "utf8"));
    } catch {
      sidecarFailure();
    }
    if (!record(parsed)) sidecarFailure();
    return parsed;
  } finally {
    await handle.close();
  }
}

async function openRegularNoFollow(
  path: string,
  code: "archive-unavailable" | "sidecar-invalid",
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
      throw new LegacyV4PreflightError(code);
    }
    return handle;
  } catch (error) {
    if (error instanceof LegacyV4PreflightError) throw error;
    throw new LegacyV4PreflightError(code);
  }
}

function splitLines(
  chunk: Buffer,
  priorSegments: readonly Buffer[],
  priorBytes: number,
): {
  lines: Buffer[];
  pendingSegments: Buffer[];
  pendingLineBytes: number;
} {
  const lines: Buffer[] = [];
  let pendingSegments = [...priorSegments];
  let pendingLineBytes = priorBytes;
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
    if (line.byteLength > MAX_ROW_BYTES) limitFailure();
    lines.push(line);
    start = index + 1;
  }
  if (start < chunk.byteLength) {
    const tail = chunk.subarray(start);
    if (pendingLineBytes + tail.byteLength > MAX_ROW_BYTES) limitFailure();
    pendingSegments.push(Buffer.from(tail));
    pendingLineBytes += tail.byteLength;
  }
  return { lines, pendingSegments, pendingLineBytes };
}

function parseJsonRecord(
  bytes: Uint8Array,
  code: "archive-integrity-failed" | "sidecar-invalid",
): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (!record(parsed)) throw new TypeError();
    return parsed;
  } catch {
    throw new LegacyV4PreflightError(code);
  }
}

function validateSourceOptions(options: {
  readonly exportPath: string;
  readonly sidecarPath: string;
  readonly realm: LegacyRealm;
}): void {
  if (
    !isAbsolute(options.exportPath) ||
    !isAbsolute(options.sidecarPath) ||
    !isLegacyV4Realm(options.realm)
  )
    throw new LegacyV4PreflightError("migration-command-invalid");
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return (
    actual.length === wanted.length &&
    actual.every((key, index) => key === wanted[index])
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(
  value: unknown,
  minimum: number,
  maximum: number,
): value is string {
  return (
    typeof value === "string" &&
    value.length >= minimum &&
    value.length <= maximum
  );
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function nonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function sha256(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value);
}

function chainHash(value: unknown): value is string {
  return value === CHAIN_GENESIS || sha256(value);
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sidecarFailure(): never {
  throw new LegacyV4PreflightError("sidecar-invalid");
}

function integrityFailure(): never {
  throw new LegacyV4PreflightError("archive-integrity-failed");
}

function inventoryFailure(): never {
  throw new LegacyV4PreflightError("archive-inventory-invalid");
}

function chainFailure(): never {
  throw new LegacyV4PreflightError("fact-chain-invalid");
}

function limitFailure(): never {
  throw new LegacyV4PreflightError("archive-limit-exceeded");
}
