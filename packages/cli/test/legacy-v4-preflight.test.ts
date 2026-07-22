import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import {
  LEGACY_V4_EXPORT_TABLES,
  preflightLegacyV4Export,
} from "../src/legacy-v4-preflight.js";
import { executeLegacyV4MigrationCommand } from "../src/legacy-v4-migration.js";

const roots: string[] = [];
const CREATED_AT = "2035-06-07T08:09:10.000Z";
const REGENERABLE = [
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

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("legacy Cloudflare Cortex v4 export preflight", () => {
  it("streams and validates the exact export without modifying source or target state", async () => {
    const fixture = await writeFixture();
    const sentinel = join(fixture.root, "target-must-not-change");
    await writeFile(sentinel, "untouched", { mode: 0o600 });
    const archiveBefore = await readFile(fixture.exportPath);
    const metadataBefore = await stat(fixture.exportPath);

    const report = await preflightLegacyV4Export({
      exportPath: fixture.exportPath,
      sidecarPath: fixture.sidecarPath,
      realm: "source-a",
    });

    expect(report).toMatchObject({
      format: "memory-cortex/legacy-v4-preflight",
      mode: "read-only",
      source: {
        declaredRealm: "source-a",
        realmBinding: "operator-declared-unverified",
      },
      integrity: { chainRows: 1, maxFactId: 1, bodyRows: 2, tables: 20 },
      nextGate: "mapping-review-required",
      writesPerformed: false,
      activationPerformed: false,
    });
    expect(report.counts.facts).toBe(1);
    expect(report.counts.db_meta).toBe(1);
    expect(report.notVerified).toEqual([
      "source-realm-binding",
      "creation-time-export-authenticity",
    ]);
    expect(report.preflightDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(await readFile(fixture.exportPath)).toEqual(archiveBefore);
    expect((await stat(fixture.exportPath)).mtimeMs).toBe(
      metadataBefore.mtimeMs,
    );
    expect(await readFile(sentinel, "utf8")).toBe("untouched");
  });

  it("exposes a stable dry-run CLI response without echoing memory content or paths", async () => {
    const fixture = await writeFixture({ value: "private-fixture-canary" });
    const result = await executeLegacyV4MigrationCommand([
      "migrate",
      "preflight",
      "--export",
      fixture.exportPath,
      "--sidecar",
      fixture.sidecarPath,
      "--realm",
      "source-b",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain("private-fixture-canary");
    expect(result.stdout).not.toContain(fixture.root);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      command: "migrate-preflight",
      report: {
        source: { declaredRealm: "source-b" },
        writesPerformed: false,
        activationPerformed: false,
      },
    });
  });

  it("rejects a corrupt gzip/object with a fixed, content-free error", async () => {
    const fixture = await writeFixture();
    const archive = await readFile(fixture.exportPath);
    const offset = Math.floor(archive.byteLength / 2);
    archive[offset] = (archive[offset] ?? 0) ^ 0xff;
    await writeFile(fixture.exportPath, archive);

    const result = await executeLegacyV4MigrationCommand([
      "migrate",
      "preflight",
      "--export",
      fixture.exportPath,
      "--sidecar",
      fixture.sidecarPath,
      "--realm",
      "source-a",
    ]);

    expect(result).toEqual({
      exitCode: 1,
      stdout:
        '{"ok":false,"command":"migrate-preflight","code":"archive-integrity-failed"}\n',
      stderr: "",
    });
  });

  it("rejects sidecar/embedded-manifest disagreement", async () => {
    const fixture = await writeFixture();
    const sidecar = JSON.parse(await readFile(fixture.sidecarPath, "utf8")) as {
      counts: Record<string, number>;
    };
    sidecar.counts["jobs"] = 1;
    await writeFile(fixture.sidecarPath, JSON.stringify(sidecar));

    await expect(
      preflightLegacyV4Export({
        exportPath: fixture.exportPath,
        sidecarPath: fixture.sidecarPath,
        realm: "source-a",
      }),
    ).rejects.toMatchObject({
      code: "archive-integrity-failed",
    });
  });

  it("rejects a fact whose value digest is wrong even when envelope and chain agree", async () => {
    const fixture = await writeFixture({ mismatchedValueHash: true });

    await expect(
      preflightLegacyV4Export({
        exportPath: fixture.exportPath,
        sidecarPath: fixture.sidecarPath,
        realm: "source-a",
      }),
    ).rejects.toMatchObject({
      code: "fact-chain-invalid",
    });
  });

  it("refuses symbolic-link inputs", async () => {
    const fixture = await writeFixture();
    const linkedArchive = join(fixture.root, "linked-export.ndjson.gz");
    await symlink(fixture.exportPath, linkedArchive);

    const result = await executeLegacyV4MigrationCommand([
      "migrate",
      "preflight",
      "--export",
      linkedArchive,
      "--sidecar",
      fixture.sidecarPath,
      "--realm",
      "source-a",
    ]);

    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      command: "migrate-preflight",
      code: "archive-unavailable",
    });
  });

  it("rejects ambiguous realms, relative paths, and non-preflight migration commands", async () => {
    for (const argv of [
      ["migrate", "apply"],
      [
        "migrate",
        "preflight",
        "--export",
        "relative.ndjson.gz",
        "--sidecar",
        "/tmp/export.manifest.json",
        "--realm",
        "source-a",
      ],
      [
        "migrate",
        "preflight",
        "--export",
        "/tmp/export.ndjson.gz",
        "--sidecar",
        "/tmp/export.manifest.json",
        "--realm",
        "source/a",
      ],
    ]) {
      await expect(executeLegacyV4MigrationCommand(argv)).resolves.toEqual({
        exitCode: 1,
        stdout: `${JSON.stringify({
          ok: false,
          command: argv[1] === "apply" ? "migrate-apply" : "migrate-preflight",
          code: "migration-command-invalid",
        })}\n`,
        stderr: "",
      });
    }
  });
});

async function writeFixture(
  options: {
    value?: string;
    mismatchedValueHash?: boolean;
  } = {},
): Promise<{
  root: string;
  exportPath: string;
  sidecarPath: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-v4-preflight-"));
  roots.push(root);
  const exportPath = join(root, "cortex-ledger-export.ndjson.gz");
  const sidecarPath = join(root, "cortex-ledger-export.manifest.json");
  const value = options.value ?? "fixture-memory";
  const fact = {
    id: 1,
    fact_uuid: "fact-fixture-1",
    entity_id: "entity-fixture-1",
    entity_type: "fixture",
    path: "/fixture/path",
    attribute: "value",
    value,
    value_type: "string",
    value_hash: options.mismatchedValueHash
      ? sha256("different-value")
      : sha256(value),
    kind: "assertion",
    confidence: 1,
    valid_from: CREATED_AT,
    valid_until: null,
    asserted_at: CREATED_AT,
    replaces: null,
    is_tombstone: 0,
    source_type: "interactive",
    source_ref: null,
    asserted_by: "fixture",
    authority_class: "interactive",
    schema_version: 1,
    archived: 0,
    archived_at: null,
  };
  const chainHead = sha256(`v1|genesis|${canonicalFact(fact)}`);
  const rows = [
    { type: "row", table: "facts", row: fact },
    {
      type: "row",
      table: "db_meta",
      row: {
        key: "ledger_chain_head",
        value: chainHead,
        updated_at: CREATED_AT,
      },
    },
  ];
  const body = Buffer.from(
    rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
    "utf8",
  );
  const counts = Object.fromEntries(
    LEGACY_V4_EXPORT_TABLES.map((table) => [
      table,
      table === "facts" || table === "db_meta" ? 1 : 0,
    ]),
  );
  const rowidBounds = { ...counts };
  const manifest = {
    type: "manifest",
    format: "cortex-ledger-export",
    version: 2,
    created_at: CREATED_AT,
    schema_version: 2,
    chain_version: 1,
    tables: [...LEGACY_V4_EXPORT_TABLES],
    counts,
    max_fact_id: 1,
    chain_head: chainHead,
    chain_rows: 1,
    body_sha256: sha256Bytes(body),
    body_bytes: body.byteLength,
    body_rows: rows.length,
    consistency: "rowid-bounded-watermark-fenced",
    rowid_bounds: rowidBounds,
    generation_watermarks: {
      facts: "1:1",
      audit: "0:0",
      jobs: "0:0",
      scans: "0:0",
      discovery: "0:0",
      vectors: "0:0",
      files: ":0",
      mining: ":0",
    },
    regenerable: [...REGENERABLE],
  };
  const archive = gzipSync(
    Buffer.concat([Buffer.from(`${JSON.stringify(manifest)}\n`, "utf8"), body]),
  );
  const sidecar = {
    ...manifest,
    object_key: "backups/daily/cortex-ledger-export-20350607.ndjson.gz",
    object_bytes: archive.byteLength,
    object_sha256: sha256Bytes(archive),
  };
  await writeFile(exportPath, archive, { mode: 0o600 });
  await writeFile(sidecarPath, JSON.stringify(sidecar), { mode: 0o600 });
  return { root, exportPath, sidecarPath };
}

function canonicalFact(row: Record<string, unknown>): string {
  return JSON.stringify([
    row["id"],
    row["fact_uuid"],
    row["entity_id"],
    row["entity_type"],
    row["path"],
    row["attribute"],
    row["value"],
    row["value_type"],
    row["value_hash"],
    row["kind"],
    row["confidence"],
    row["valid_from"],
    row["valid_until"],
    row["asserted_at"],
    row["replaces"],
    row["is_tombstone"],
    row["source_type"],
    row["source_ref"],
    row["asserted_by"],
    row["authority_class"],
    row["schema_version"],
    row["archived"],
    row["archived_at"],
  ]);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
