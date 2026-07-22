import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { LocalObjectStore } from "@memory-cortex/adapters-local";
import { syntheticSpace } from "@memory-cortex/conformance";
import { describe, expect, it } from "vitest";

import {
  clearLocalReconciliationMarker,
  LOCAL_RECONCILIATION_REQUIRED_MARKER,
  LocalSnapshotService,
  readLocalReconciliationMarker,
  readLocalRestoreOwnershipMarker,
} from "../src/index.js";

const OBJECT_RELATIVE_PATH = `${"a".repeat(64)}/${"b".repeat(
  64,
)}-11111111-2222-4333-8444-555555555555.object`;
const HOSTED_FILESYSTEM_TEST_TIMEOUT_MS = 30_000;

interface Fixture {
  readonly parent: string;
  readonly sourceRoot: string;
  readonly snapshotRoot: string;
  readonly restoreRoot: string;
  readonly objectPath: string;
  readonly objectBytes: Buffer;
}

describe("LocalSnapshotService", () => {
  it(
    "round-trips canonical, referenced object, and vector state without credentials",
    async () => {
      const fixture = createFixture(3 * 1024 * 1024 + 137);
      const service = new LocalSnapshotService({
        now: () => new Date("2032-03-04T05:06:07.000Z"),
        randomId: () => "11111111-2222-4333-8444-555555555555",
      });

      const created = await service.create({
        sourceRoot: fixture.sourceRoot,
        snapshotRoot: fixture.snapshotRoot,
      });

      expect(created.files).toBe(3);
      expect(created.bytes).toBeGreaterThan(fixture.objectBytes.byteLength);
      expect(created.manifest).toMatchObject({
        format: "memory-cortex/local-snapshot",
        version: 2,
        createdAt: "2032-03-04T05:06:07.000Z",
        requiresProjectionReconcile: true,
        vectorRestorePolicy: "discard-and-rebuild",
      });
      expect(manifestFiles(fixture.snapshotRoot)).toEqual([
        ["cortex.sqlite", "canonical-database"],
        [`objects/${OBJECT_RELATIVE_PATH}`, "object"],
        ["vectors.sqlite", "vector-database"],
      ]);
      expect(existsSync(join(fixture.snapshotRoot, "credentials.json"))).toBe(
        false,
      );
      expect(
        existsSync(
          join(
            fixture.snapshotRoot,
            "objects",
            "orphan",
            "unreferenced.object",
          ),
        ),
      ).toBe(false);

      const restored = await service.restore({
        snapshotRoot: fixture.snapshotRoot,
        targetRoot: fixture.restoreRoot,
      });
      expect(restored.targetRoot).toBe(realPath(fixture.restoreRoot));
      expect(restored.requiresProjectionReconcile).toBe(true);
      expect(restored.reconciliationMarker).toBe(
        LOCAL_RECONCILIATION_REQUIRED_MARKER,
      );
      expect(
        readFileSync(
          join(fixture.restoreRoot, "objects", OBJECT_RELATIVE_PATH),
        ),
      ).toEqual(fixture.objectBytes);
      expect(existsSync(join(fixture.restoreRoot, "credentials.json"))).toBe(
        false,
      );

      const canonical = new DatabaseSync(
        join(fixture.restoreRoot, "cortex.sqlite"),
        { readOnly: true },
      );
      expect(
        canonical
          .prepare(
            "SELECT result_json FROM local_ledger_commands WHERE idempotency_key = ?",
          )
          .get("idempotency-1"),
      ).toEqual({ result_json: '{"revision":"revision-1"}' });
      canonical.close();

      expect(existsSync(join(fixture.restoreRoot, "vectors.sqlite"))).toBe(
        false,
      );
      const marker = JSON.parse(
        readFileSync(
          join(fixture.restoreRoot, LOCAL_RECONCILIATION_REQUIRED_MARKER),
          "utf8",
        ),
      ) as Record<string, unknown>;
      expect(marker).toEqual({
        format: "memory-cortex/projection-reconcile-required",
        version: 1,
        snapshotId: "11111111-2222-4333-8444-555555555555",
        reason: "restored-canonical-state",
        snapshotCreatedAt: "2032-03-04T05:06:07.000Z",
        canonicalSha256: created.manifest.canonicalSha256,
        vectorRestorePolicy: "discard-and-rebuild",
      });

      const vector = new DatabaseSync(
        join(fixture.snapshotRoot, "vectors.sqlite"),
        { readOnly: true },
      );
      expect(
        vector.prepare("SELECT model, dimensions FROM vector_engine").get(),
      ).toEqual({ model: "nomic-embed-text", dimensions: 384 });
      vector.close();
      expectPrivateTree(fixture.snapshotRoot);
      expectPrivateTree(fixture.restoreRoot);
    },
    HOSTED_FILESYSTEM_TEST_TIMEOUT_MS,
  );

  it("supports an exact-only runtime with no vector or object catalog", async () => {
    const parent = mkdtempSync(join(tmpdir(), "memory-cortex-exact-backup-"));
    chmodSync(parent, 0o700);
    const sourceRoot = join(parent, "source");
    const snapshotRoot = join(parent, "snapshot");
    const restoreRoot = join(parent, "restore");
    mkdirSync(sourceRoot, { mode: 0o700 });
    const database = new DatabaseSync(join(sourceRoot, "cortex.sqlite"));
    database.exec("CREATE TABLE exact_state (value TEXT NOT NULL) STRICT");
    database.prepare("INSERT INTO exact_state(value) VALUES (?)").run("ready");
    database.close();
    chmodSync(join(sourceRoot, "cortex.sqlite"), 0o600);
    const service = new LocalSnapshotService();

    await service.create({ sourceRoot, snapshotRoot });
    expect(manifestFiles(snapshotRoot).map(([path]) => path)).toEqual([
      "cortex.sqlite",
    ]);
    await service.restore({ snapshotRoot, targetRoot: restoreRoot });
    expect(
      existsSync(join(restoreRoot, LOCAL_RECONCILIATION_REQUIRED_MARKER)),
    ).toBe(true);
    const restored = new DatabaseSync(join(restoreRoot, "cortex.sqlite"), {
      readOnly: true,
    });
    expect(restored.prepare("SELECT value FROM exact_state").get()).toEqual({
      value: "ready",
    });
    restored.close();
  });

  it("integrity-binds bounded non-secret recovery metadata", async () => {
    const fixture = createFixture(128);
    const service = new LocalSnapshotService({
      randomId: () => "11111111-2222-4333-8444-555555555555",
    });
    const recoveryMetadata = {
      spaces: [{ spaceId: "space-stable", displayName: "Personal" }],
      profile: "exact-only",
      installId: "install-stable",
      clients: ["codex-cli"],
    };
    const created = await service.create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: fixture.snapshotRoot,
      recoveryMetadata,
    });
    expect(created.manifest.recoveryMetadata).toEqual(recoveryMetadata);
    expect(created.manifest.recoverySha256).toMatch(/^[a-f0-9]{64}$/u);

    const manifest = new DatabaseSync(
      join(fixture.snapshotRoot, "manifest.sqlite"),
      { readOnly: true },
    );
    const stored = manifest
      .prepare("SELECT recovery_json FROM snapshot_metadata")
      .get() as Record<string, unknown>;
    manifest.close();
    expect(stored["recovery_json"]).toBe(
      '{"clients":["codex-cli"],"installId":"install-stable","profile":"exact-only","spaces":[{"displayName":"Personal","spaceId":"space-stable"}]}',
    );

    const restored = await service.restore({
      snapshotRoot: fixture.snapshotRoot,
      targetRoot: fixture.restoreRoot,
    });
    expect(restored.manifest.recoveryMetadata).toEqual(recoveryMetadata);

    const tampered = new DatabaseSync(
      join(fixture.snapshotRoot, "manifest.sqlite"),
    );
    tampered
      .prepare("UPDATE snapshot_metadata SET recovery_json = ?")
      .run('{"installId":"tampered"}');
    tampered.close();
    await expect(
      service.verify({ snapshotRoot: fixture.snapshotRoot }),
    ).rejects.toThrow("recovery metadata integrity failed");
  });

  it("binds restore verification to the caller-approved exact manifest", async () => {
    const fixture = createFixture(128);
    const replacement = join(fixture.parent, "replacement-snapshot");
    const service = new LocalSnapshotService({
      randomId: () => "11111111-2222-4333-8444-555555555555",
    });
    await service.create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: fixture.snapshotRoot,
    });
    const approved = await service.verify({
      snapshotRoot: fixture.snapshotRoot,
    });
    await new LocalSnapshotService({
      randomId: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    }).create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: replacement,
    });

    rmSync(fixture.snapshotRoot, { recursive: true });
    renameSync(replacement, fixture.snapshotRoot);

    await expect(
      service.restore({
        snapshotRoot: fixture.snapshotRoot,
        targetRoot: fixture.restoreRoot,
        expectedManifest: approved.manifest,
      }),
    ).rejects.toThrow("replaced");
    expect(existsSync(fixture.restoreRoot)).toBe(false);
  });

  it("atomically publishes a content-bound activation ownership marker", async () => {
    const fixture = createFixture(128);
    const service = new LocalSnapshotService({
      randomId: () => "11111111-2222-4333-8444-555555555555",
    });
    const created = await service.create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: fixture.snapshotRoot,
    });
    const ownership = {
      format: "memory-cortex/local-restore-ownership",
      version: 1,
      activationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      bindingSha256: "f".repeat(64),
    } as const;
    await service.restore({
      snapshotRoot: fixture.snapshotRoot,
      targetRoot: fixture.restoreRoot,
      expectedManifest: created.manifest,
      ownership,
    });

    await expect(
      readLocalRestoreOwnershipMarker(fixture.restoreRoot),
    ).resolves.toEqual({
      ...ownership,
      snapshotId: created.manifest.snapshotId,
      canonicalSha256: created.manifest.canonicalSha256,
    });
  });

  it("rejects non-JSON and oversized recovery metadata before publishing", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const cyclicFixture = createFixture(128);
    await expect(
      new LocalSnapshotService().create({
        sourceRoot: cyclicFixture.sourceRoot,
        snapshotRoot: cyclicFixture.snapshotRoot,
        recoveryMetadata: cyclic,
      }),
    ).rejects.toThrow("must not contain cycles");
    expect(existsSync(cyclicFixture.snapshotRoot)).toBe(false);

    const oversizedFixture = createFixture(128);
    await expect(
      new LocalSnapshotService().create({
        sourceRoot: oversizedFixture.sourceRoot,
        snapshotRoot: oversizedFixture.snapshotRoot,
        recoveryMetadata: { value: "x".repeat(128 * 1024) },
      }),
    ).rejects.toThrow("exceeds 128 KiB");
    expect(existsSync(oversizedFixture.snapshotRoot)).toBe(false);
  });

  it("backs up adapter objects independently of caller-owned logical checksums", async () => {
    const parent = mkdtempSync(join(tmpdir(), "memory-cortex-object-backup-"));
    chmodSync(parent, 0o700);
    const sourceRoot = join(parent, "source");
    const snapshotRoot = join(parent, "snapshot");
    const store = new LocalObjectStore({ root: sourceRoot });
    const writer = await store.createWriter(
      syntheticSpace(201),
      "logical/checksum",
      {
        contentType: "application/octet-stream",
        expectedAbsent: true,
        metadata: {},
      },
    );
    const bytes = Buffer.from("physical bytes are independently hashed");
    await writer.write(bytes);
    const committed = await writer.commit({
      checksum: "sha256:logical-checksum-v1",
      uncompressedBytes: bytes.byteLength,
      recordCount: 1,
    });
    expect(committed.checksum).toBe("sha256:logical-checksum-v1");
    store.close();

    const catalog = new DatabaseSync(join(sourceRoot, "cortex.sqlite"), {
      readOnly: true,
    });
    const row = catalog
      .prepare("SELECT checksum, physical_sha256 FROM local_objects")
      .get() as Record<string, unknown>;
    catalog.close();
    expect(row).toEqual({
      checksum: "sha256:logical-checksum-v1",
      physical_sha256: sha256(bytes),
    });

    const service = new LocalSnapshotService();
    await expect(
      service.create({ sourceRoot, snapshotRoot }),
    ).resolves.toMatchObject({ files: 2 });
  });

  it("streams object catalogs without an arbitrary file-count ceiling", async () => {
    const fixture = createFixture(128);
    const secondRelativePath = `${"c".repeat(64)}/${"d".repeat(
      64,
    )}-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.object`;
    const secondPath = join(fixture.sourceRoot, "objects", secondRelativePath);
    mkdirSync(dirname(secondPath), { recursive: true, mode: 0o700 });
    const bytes = Buffer.from("second object");
    writeFileSync(secondPath, bytes, { mode: 0o600 });
    const canonical = new DatabaseSync(
      join(fixture.sourceRoot, "cortex.sqlite"),
    );
    canonical
      .prepare(
        `INSERT INTO local_objects
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "space-1",
        "backup/object-2",
        secondRelativePath,
        bytes.byteLength,
        `sha256:${sha256(bytes)}`,
        "application/octet-stream",
        null,
        "2030-01-01T00:00:00.000Z",
        "{}",
      );
    canonical.close();

    await expect(
      new LocalSnapshotService().create({
        sourceRoot: fixture.sourceRoot,
        snapshotRoot: fixture.snapshotRoot,
      }),
    ).resolves.toMatchObject({ files: 4 });
    expect(existsSync(fixture.snapshotRoot)).toBe(true);
  });

  it("requires a non-shared destination parent", async () => {
    const fixture = createFixture(128);
    const sharedParent = join(fixture.parent, "shared");
    mkdirSync(sharedParent, { mode: 0o700 });
    chmodSync(sharedParent, 0o777);

    await expect(
      new LocalSnapshotService().create({
        sourceRoot: fixture.sourceRoot,
        snapshotRoot: join(sharedParent, "snapshot"),
      }),
    ).rejects.toThrow("not group/world writable");
  });

  it("never replaces a concurrently published complete snapshot", async () => {
    const fixture = createFixture(512 * 1024 + 17);
    const attempts = await Promise.allSettled([
      new LocalSnapshotService().create({
        sourceRoot: fixture.sourceRoot,
        snapshotRoot: fixture.snapshotRoot,
      }),
      new LocalSnapshotService().create({
        sourceRoot: fixture.sourceRoot,
        snapshotRoot: fixture.snapshotRoot,
      }),
    ]);
    expect(
      attempts.filter((attempt) => attempt.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      attempts.filter((attempt) => attempt.status === "rejected"),
    ).toHaveLength(1);
    await expect(
      new LocalSnapshotService().verify({
        snapshotRoot: fixture.snapshotRoot,
      }),
    ).resolves.toMatchObject({ files: 3 });
  });

  it("gives same-millisecond restores content-bound unique rebuild tokens", async () => {
    const fixture = createFixture(128);
    const snapshotTwo = join(fixture.parent, "snapshot-two");
    const restoreTwo = join(fixture.parent, "restore-two");
    const now = () => new Date("2032-03-04T05:06:07.000Z");
    const first = new LocalSnapshotService({
      now,
      randomId: () => "11111111-2222-4333-8444-555555555555",
    });
    const second = new LocalSnapshotService({
      now,
      randomId: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    });
    await first.create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: fixture.snapshotRoot,
    });
    await second.create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: snapshotTwo,
    });
    await first.restore({
      snapshotRoot: fixture.snapshotRoot,
      targetRoot: fixture.restoreRoot,
    });
    await second.restore({ snapshotRoot: snapshotTwo, targetRoot: restoreTwo });

    const firstMarker = await readLocalReconciliationMarker(
      fixture.restoreRoot,
    );
    const secondMarker = await readLocalReconciliationMarker(restoreTwo);
    expect(firstMarker?.marker.canonicalSha256).toBe(
      secondMarker?.marker.canonicalSha256,
    );
    expect(firstMarker?.marker.snapshotId).not.toBe(
      secondMarker?.marker.snapshotId,
    );
    expect(firstMarker?.token).not.toBe(secondMarker?.token);
  });

  it("clears one reconciliation marker idempotently under concurrent callers", async () => {
    const fixture = createFixture(128);
    const service = new LocalSnapshotService();
    await service.create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: fixture.snapshotRoot,
    });
    await service.restore({
      snapshotRoot: fixture.snapshotRoot,
      targetRoot: fixture.restoreRoot,
    });
    const markerPath = join(
      fixture.restoreRoot,
      LOCAL_RECONCILIATION_REQUIRED_MARKER,
    );
    const markerBytes = readFileSync(markerPath);

    for (let round = 0; round < 20; round += 1) {
      if (round > 0) writeFileSync(markerPath, markerBytes, { mode: 0o600 });
      const marker = await readLocalReconciliationMarker(fixture.restoreRoot);
      expect(marker).not.toBeNull();

      const attempts = await Promise.allSettled(
        Array.from({ length: 32 }, () =>
          clearLocalReconciliationMarker(fixture.restoreRoot, marker!.token),
        ),
      );
      expect(
        attempts.filter(({ status }) => status === "rejected"),
      ).toHaveLength(0);
      expect(
        attempts.filter(
          (attempt) => attempt.status === "fulfilled" && attempt.value === true,
        ),
      ).toHaveLength(1);
      await expect(
        readLocalReconciliationMarker(fixture.restoreRoot),
      ).resolves.toBeNull();
    }
  });

  it("detects file corruption", async () => {
    const fixture = createFixture(128);
    const service = new LocalSnapshotService();
    await service.create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: fixture.snapshotRoot,
    });
    writeFileSync(
      join(fixture.snapshotRoot, "objects", OBJECT_RELATIVE_PATH),
      Buffer.from("corrupted"),
    );
    chmodSync(
      join(fixture.snapshotRoot, "objects", OBJECT_RELATIVE_PATH),
      0o600,
    );

    await expect(
      service.verify({ snapshotRoot: fixture.snapshotRoot }),
    ).rejects.toThrow("Snapshot file integrity failed");
  });

  it("rejects same-size source corruption against the canonical checksum", async () => {
    const fixture = createFixture(4_096);
    const service = new LocalSnapshotService();
    const corrupted = Buffer.from(fixture.objectBytes);
    corrupted.writeUInt8(
      corrupted.readUInt8(corrupted.length - 1) ^ 0xff,
      corrupted.length - 1,
    );
    writeFileSync(fixture.objectPath, corrupted, { mode: 0o600 });

    await expect(
      service.create({
        sourceRoot: fixture.sourceRoot,
        snapshotRoot: fixture.snapshotRoot,
      }),
    ).rejects.toThrow("does not match the expected SHA-256");
    expect(existsSync(fixture.snapshotRoot)).toBe(false);

    const verifiedFixture = createFixture(4_096);
    await service.create({
      sourceRoot: verifiedFixture.sourceRoot,
      snapshotRoot: verifiedFixture.snapshotRoot,
    });
    const snappedObject = join(
      verifiedFixture.snapshotRoot,
      "objects",
      OBJECT_RELATIVE_PATH,
    );
    const tampered = Buffer.from(verifiedFixture.objectBytes);
    tampered.writeUInt8(tampered.readUInt8(0) ^ 0xff, 0);
    writeFileSync(snappedObject, tampered, { mode: 0o600 });
    updateManifestFile(verifiedFixture.snapshotRoot, "object", {
      sha256: sha256(tampered),
    });
    await expect(
      service.verify({ snapshotRoot: verifiedFixture.snapshotRoot }),
    ).rejects.toThrow("canonical catalog checksum");
  });

  it("runs SQLite integrity checks rather than trusting manifest hashes", async () => {
    const fixture = createFixture(128);
    const service = new LocalSnapshotService();
    await service.create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: fixture.snapshotRoot,
    });
    const canonicalPath = join(fixture.snapshotRoot, "cortex.sqlite");
    writeFileSync(canonicalPath, Buffer.from("this is not a sqlite database"));
    chmodSync(canonicalPath, 0o600);
    const corruptCanonicalSha256 = sha256(readFileSync(canonicalPath));
    updateManifestFile(fixture.snapshotRoot, "canonical-database", {
      size: statSync(canonicalPath).size,
      sha256: corruptCanonicalSha256,
      canonicalSha256: corruptCanonicalSha256,
    });

    await expect(
      service.verify({ snapshotRoot: fixture.snapshotRoot }),
    ).rejects.toThrow("SQLite integrity check failed");
  });

  it("rejects traversal in the manifest", async () => {
    const fixture = createFixture(128);
    const service = new LocalSnapshotService();
    await service.create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: fixture.snapshotRoot,
    });
    updateManifestFile(fixture.snapshotRoot, "object", {
      path: "../escaped.object",
    });

    await expect(
      service.verify({ snapshotRoot: fixture.snapshotRoot }),
    ).rejects.toThrow("path is unsafe");

    const catalogFixture = createFixture(128);
    const canonical = new DatabaseSync(
      join(catalogFixture.sourceRoot, "cortex.sqlite"),
    );
    canonical
      .prepare("UPDATE local_objects SET relative_path = ?")
      .run("../credentials.json");
    canonical.close();
    await expect(
      service.create({
        sourceRoot: catalogFixture.sourceRoot,
        snapshotRoot: catalogFixture.snapshotRoot,
      }),
    ).rejects.toThrow("path is unsafe");
    expect(existsSync(catalogFixture.snapshotRoot)).toBe(false);
    expect(
      readdirSync(catalogFixture.parent).some((entry) =>
        entry.startsWith(".snapshot.snapshot-"),
      ),
    ).toBe(false);
  });

  it("rejects symbolic links and unexpected files", async () => {
    const symlinkFixture = createFixture(128);
    const service = new LocalSnapshotService();
    await service.create({
      sourceRoot: symlinkFixture.sourceRoot,
      snapshotRoot: symlinkFixture.snapshotRoot,
    });
    const snappedObject = join(
      symlinkFixture.snapshotRoot,
      "objects",
      OBJECT_RELATIVE_PATH,
    );
    const outside = join(symlinkFixture.parent, "outside.object");
    writeFileSync(outside, symlinkFixture.objectBytes, { mode: 0o600 });
    unlinkSync(snappedObject);
    symlinkSync(outside, snappedObject);
    await expect(
      service.verify({ snapshotRoot: symlinkFixture.snapshotRoot }),
    ).rejects.toThrow("Symbolic links are not allowed");

    const unexpectedFixture = createFixture(128);
    await service.create({
      sourceRoot: unexpectedFixture.sourceRoot,
      snapshotRoot: unexpectedFixture.snapshotRoot,
    });
    writeFileSync(
      join(unexpectedFixture.snapshotRoot, "surprise.txt"),
      "nope",
      {
        mode: 0o600,
      },
    );
    await expect(
      service.verify({ snapshotRoot: unexpectedFixture.snapshotRoot }),
    ).rejects.toThrow("Unexpected snapshot file");
  });

  it("refuses to restore over any existing target without changing it", async () => {
    const fixture = createFixture(128);
    const service = new LocalSnapshotService();
    await service.create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: fixture.snapshotRoot,
    });
    mkdirSync(fixture.restoreRoot, { mode: 0o700 });
    const sentinel = join(fixture.restoreRoot, "keep-me.txt");
    writeFileSync(sentinel, "untouched", { mode: 0o600 });

    await expect(
      service.restore({
        snapshotRoot: fixture.snapshotRoot,
        targetRoot: fixture.restoreRoot,
      }),
    ).rejects.toThrow("already exists");
    expect(readFileSync(sentinel, "utf8")).toBe("untouched");
  });

  it("retries a referenced object that is briefly unavailable", async () => {
    const fixture = createFixture(256 * 1024 + 19);
    const parked = join(fixture.parent, "parked.object");
    renameSync(fixture.objectPath, parked);
    const child = spawn(
      process.execPath,
      [
        "-e",
        "setTimeout(() => require('node:fs').renameSync(process.argv[1], process.argv[2]), 80)",
        parked,
        fixture.objectPath,
      ],
      { stdio: "inherit" },
    );
    const childCompletion = expectChildSuccess(child);
    const service = new LocalSnapshotService({
      objectCopyAttempts: 8,
      retryDelayMs: 25,
    });

    await service.create({
      sourceRoot: fixture.sourceRoot,
      snapshotRoot: fixture.snapshotRoot,
    });
    await childCompletion;
    expect(
      readFileSync(join(fixture.snapshotRoot, "objects", OBJECT_RELATIVE_PATH)),
    ).toEqual(fixture.objectBytes);
  });
});

function createFixture(objectSize: number): Fixture {
  const parent = mkdtempSync(join(tmpdir(), "memory-cortex-local-backup-"));
  chmodSync(parent, 0o700);
  const sourceRoot = join(parent, "source");
  const snapshotRoot = join(parent, "snapshot");
  const restoreRoot = join(parent, "restore");
  mkdirSync(sourceRoot, { mode: 0o700 });
  const objectPath = join(sourceRoot, "objects", OBJECT_RELATIVE_PATH);
  mkdirSync(dirname(objectPath), { recursive: true, mode: 0o700 });
  chmodSync(join(sourceRoot, "objects"), 0o700);
  chmodSync(dirname(objectPath), 0o700);
  const objectBytes = deterministicBytes(objectSize);
  writeFileSync(objectPath, objectBytes, { mode: 0o600 });

  const orphan = join(sourceRoot, "objects", "orphan", "unreferenced.object");
  mkdirSync(dirname(orphan), { recursive: true, mode: 0o700 });
  writeFileSync(orphan, "not referenced", { mode: 0o600 });
  writeFileSync(join(sourceRoot, "credentials.json"), "never back this up", {
    mode: 0o600,
  });

  const canonical = new DatabaseSync(join(sourceRoot, "cortex.sqlite"));
  canonical.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE local_ledger_commands (
      space_key TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL,
      context_json TEXT NOT NULL,
      envelope_json TEXT NOT NULL,
      result_json TEXT NOT NULL,
      PRIMARY KEY (space_key, ordinal),
      UNIQUE (space_key, idempotency_key)
    ) STRICT;
    CREATE TABLE local_objects (
      space_key TEXT NOT NULL,
      object_key TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      size INTEGER NOT NULL,
      checksum TEXT NOT NULL,
      content_type TEXT NOT NULL,
      content_encoding TEXT,
      created_at TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      PRIMARY KEY (space_key, object_key)
    ) STRICT;
  `);
  canonical
    .prepare(
      `INSERT INTO local_ledger_commands
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "space-1",
      1,
      "idempotency-1",
      '{"spaceId":"space-1"}',
      '{"type":"assert-fact"}',
      '{"revision":"revision-1"}',
    );
  canonical
    .prepare(
      `INSERT INTO local_objects
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "space-1",
      "backup/object-1",
      OBJECT_RELATIVE_PATH,
      objectBytes.byteLength,
      `sha256:${sha256(objectBytes)}`,
      "application/octet-stream",
      null,
      "2030-01-01T00:00:00.000Z",
      "{}",
    );
  canonical.close();
  chmodSync(join(sourceRoot, "cortex.sqlite"), 0o600);

  const vector = new DatabaseSync(join(sourceRoot, "vectors.sqlite"));
  vector.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE vector_engine (
      model TEXT NOT NULL,
      dimensions INTEGER NOT NULL
    ) STRICT;
  `);
  vector
    .prepare("INSERT INTO vector_engine(model, dimensions) VALUES (?, ?)")
    .run("nomic-embed-text", 384);
  vector.close();
  chmodSync(join(sourceRoot, "vectors.sqlite"), 0o600);

  return {
    parent,
    sourceRoot,
    snapshotRoot,
    restoreRoot,
    objectPath,
    objectBytes,
  };
}

function deterministicBytes(size: number): Buffer {
  const bytes = Buffer.allocUnsafe(size);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = (index * 31 + 17) & 0xff;
  }
  return bytes;
}

function manifestFiles(snapshotRoot: string): [path: string, kind: string][] {
  const database = new DatabaseSync(join(snapshotRoot, "manifest.sqlite"), {
    readOnly: true,
  });
  try {
    return database
      .prepare("SELECT path, kind FROM snapshot_files ORDER BY path ASC")
      .all()
      .map((raw) => {
        const row = raw as Record<string, unknown>;
        return [String(row["path"]), String(row["kind"])] as [string, string];
      });
  } finally {
    database.close();
  }
}

function updateManifestFile(
  snapshotRoot: string,
  kind: string,
  update: {
    readonly path?: string;
    readonly size?: number;
    readonly sha256?: string;
    readonly canonicalSha256?: string;
  },
): void {
  const path = join(snapshotRoot, "manifest.sqlite");
  chmodSync(path, 0o600);
  const database = new DatabaseSync(path);
  try {
    const current = database
      .prepare("SELECT path, size, sha256 FROM snapshot_files WHERE kind = ?")
      .get(kind) as Record<string, unknown> | undefined;
    if (current === undefined) throw new Error(`missing manifest kind ${kind}`);
    const nextPath = update.path ?? String(current["path"]);
    const nextSize = update.size ?? Number(current["size"]);
    const nextSha256 = update.sha256 ?? String(current["sha256"]);
    const sizeDelta = nextSize - Number(current["size"]);
    database.exec("BEGIN IMMEDIATE");
    database
      .prepare(
        `UPDATE snapshot_files SET path = ?, size = ?, sha256 = ?
         WHERE kind = ?`,
      )
      .run(nextPath, nextSize, nextSha256, kind);
    database
      .prepare(
        `UPDATE snapshot_metadata
         SET byte_count = byte_count + ?,
             canonical_sha256 = COALESCE(?, canonical_sha256)`,
      )
      .run(sizeDelta, update.canonicalSha256 ?? null);
    database.exec("COMMIT");
  } finally {
    database.close();
  }
  chmodSync(path, 0o600);
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function expectPrivateTree(root: string): void {
  const visit = (path: string): void => {
    const stat = lstatSync(path);
    expect(stat.mode & 0o077).toBe(0);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) visit(join(path, entry));
    }
  };
  visit(root);
}

function realPath(path: string): string {
  return realpathSync(path);
}

function expectChildSuccess(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolveChild, rejectChild) => {
    child.once("error", rejectChild);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveChild();
      else
        rejectChild(
          new Error(`Child failed: ${String(code)} ${String(signal)}`),
        );
    });
  });
}
