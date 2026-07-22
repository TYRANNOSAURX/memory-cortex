import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { executeLegacyV4MigrationCommand } from "../src/legacy-v4-migration.js";
import {
  canonicalLegacyV4Fact,
  type ChainableLegacyFact,
} from "../src/legacy-v4-preflight.js";
import {
  loadPreflightValidatedLegacyV4Source,
  preflightLegacyV4Source,
} from "../src/legacy-v4-source.js";

const roots: string[] = [];
const CREATED_AT = "2035-06-07T08:09:10.000Z";
const PRIVATE_VALUE = "private-canonical-snapshot-value";

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("legacy v4 canonical snapshot source", () => {
  it("strictly preflights and loads canonical facts without printing values", async () => {
    const fixture = await canonicalFixture();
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
    expect(result.stdout).not.toContain(PRIVATE_VALUE);
    expect(result.stdout).not.toContain(fixture.root);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      report: {
        source: {
          declaredRealm: "source-b",
          realmBinding: "manifest-declared-verified",
          exportFormat: "memory-cortex-v4-canonical-snapshot",
        },
        integrity: { chainRows: 2, maxFactId: 3 },
        notVerified: ["creation-time-export-authenticity"],
      },
    });

    const loaded = await loadPreflightValidatedLegacyV4Source({
      exportPath: fixture.exportPath,
      sidecarPath: fixture.sidecarPath,
      realm: "source-b",
    });
    expect(loaded.facts.map(({ id }) => id)).toEqual([1, 3]);
    expect(loaded.facts[1]?.value).toBe(`${PRIVATE_VALUE}-updated`);
  });

  it("rejects realm substitution and sidecar/object disagreement", async () => {
    const fixture = await canonicalFixture();
    await expect(
      preflightLegacyV4Source({
        exportPath: fixture.exportPath,
        sidecarPath: fixture.sidecarPath,
        realm: "source-a",
      }),
    ).rejects.toMatchObject({ code: "archive-integrity-failed" });

    const sidecar = JSON.parse(
      await readFile(fixture.sidecarPath, "utf8"),
    ) as Record<string, unknown>;
    sidecar["object_sha256"] = "f".repeat(64);
    await writeFile(fixture.sidecarPath, JSON.stringify(sidecar), {
      mode: 0o600,
    });
    await expect(
      preflightLegacyV4Source({
        exportPath: fixture.exportPath,
        sidecarPath: fixture.sidecarPath,
        realm: "source-b",
      }),
    ).rejects.toMatchObject({ code: "archive-integrity-failed" });
  });

  it("requires private, owner-only source artifacts", async () => {
    const fixture = await canonicalFixture();
    await chmod(fixture.sidecarPath, 0o644);
    await expect(
      preflightLegacyV4Source({
        exportPath: fixture.exportPath,
        sidecarPath: fixture.sidecarPath,
        realm: "source-b",
      }),
    ).rejects.toMatchObject({ code: "sidecar-invalid" });
  });
});

async function canonicalFixture(): Promise<{
  root: string;
  exportPath: string;
  sidecarPath: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-canonical-source-"));
  roots.push(root);
  const facts = [
    fixtureFact(1, PRIVATE_VALUE, null),
    fixtureFact(3, `${PRIVATE_VALUE}-updated`, 1),
  ];
  let chainHead = "genesis";
  for (const fact of facts)
    chainHead = sha256(`v1|${chainHead}|${canonicalLegacyV4Fact(fact)}`);
  const rows = facts.map((row) => ({ type: "row", table: "facts", row }));
  const body = Buffer.from(
    rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
    "utf8",
  );
  const manifest = {
    type: "manifest",
    format: "memory-cortex-v4-canonical-snapshot",
    version: 1,
    realm: "source-b",
    created_at: CREATED_AT,
    source: {
      provider: "cloudflare-d1-read",
      account_id: "synthetic-account",
      database_id: "synthetic-database",
    },
    fence: {
      max_fact_id: 3,
      max_audit_id: 0,
      chain_version: 1,
      chain_head: chainHead,
    },
    counts: {
      facts: 2,
      audit_log: 0,
      fact_tags: 0,
      entity_tags: 0,
      slugs: 0,
      legacy_map: 0,
    },
    body_rows: 2,
    body_bytes: body.byteLength,
    body_sha256: sha256Bytes(body),
    checkpoint: {
      path_sha256: "a".repeat(64),
      object_sha256: "b".repeat(64),
      seq: 1,
      max_id: 3,
      head: chainHead,
    },
    base_export: {
      max_fact_id: 1,
      object_sha256: "c".repeat(64),
      delta_fact_count: 1,
    },
  };
  const archive = gzipSync(
    Buffer.concat([Buffer.from(`${JSON.stringify(manifest)}\n`), body]),
  );
  const sidecar = {
    ...manifest,
    object_bytes: archive.byteLength,
    object_sha256: sha256Bytes(archive),
  };
  const exportPath = join(root, "canonical.ndjson.gz");
  const sidecarPath = join(root, "canonical.manifest.json");
  await writeFile(exportPath, archive, { mode: 0o600 });
  await writeFile(sidecarPath, JSON.stringify(sidecar), { mode: 0o600 });
  return { root, exportPath, sidecarPath };
}

function fixtureFact(
  id: number,
  value: string,
  replaces: number | null,
): ChainableLegacyFact {
  return {
    id,
    fact_uuid: `00000000-0000-7000-8000-${String(id).padStart(12, "0")}`,
    entity_id: "synthetic-entity",
    entity_type: "project",
    path: "/synthetic/path",
    attribute: "content",
    value,
    value_type: "text",
    value_hash: sha256(value),
    kind: "semantic",
    confidence: 1,
    valid_from: CREATED_AT,
    valid_until: null,
    asserted_at: CREATED_AT,
    replaces,
    is_tombstone: 0,
    source_type: "interactive",
    source_ref: null,
    asserted_by: "synthetic-principal",
    authority_class: "interactive",
    schema_version: 2,
    archived: 0,
    archived_at: null,
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
