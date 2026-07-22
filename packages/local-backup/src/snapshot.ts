import { createHash, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { constants, type BigIntStats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  resolve,
  sep,
} from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MANIFEST_NAME = "manifest.sqlite";
const MANIFEST_FORMAT = "memory-cortex/local-snapshot";
const MANIFEST_VERSION = 2;
const MANIFEST_APPLICATION_ID = 0x4d43534e;
const DEFAULT_OBJECT_COPY_ATTEMPTS = 5;
const DEFAULT_RETRY_DELAY_MS = 25;
const COPY_CHUNK_BYTES = 64 * 1024;
const MAX_RECONCILIATION_MARKER_BYTES = 8 * 1024;
const MAX_RESTORE_OWNERSHIP_MARKER_BYTES = 8 * 1024;
const MAX_RECOVERY_METADATA_BYTES = 128 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const MARKER_TOKEN_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const CATALOG_SHA256_PATTERN = /^sha256:([a-f0-9]{64})$/u;
const UUID_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const OBJECT_RELATIVE_PATH_PATTERN =
  /^[a-f0-9]{64}\/[a-f0-9]{64}-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.object$/u;

export type LocalSnapshotFileKind =
  "canonical-database" | "vector-database" | "object";

export interface LocalSnapshotFile {
  readonly path: string;
  readonly kind: LocalSnapshotFileKind;
  readonly size: number;
  /** Lower-case hexadecimal SHA-256 of the physical snapshot file. */
  readonly sha256: string;
}

export interface LocalSnapshotManifest {
  readonly format: typeof MANIFEST_FORMAT;
  readonly version: typeof MANIFEST_VERSION;
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly canonicalSha256: string;
  /** Vector state is deliberately captured before canonical state. */
  readonly requiresProjectionReconcile: true;
  /** Captured vectors are verified backup evidence, never restored state. */
  readonly vectorRestorePolicy: "discard-and-rebuild";
  /** Number of data files, excluding the on-disk SQLite manifest itself. */
  readonly fileCount: number;
  /** Total physical bytes across data files, excluding the manifest. */
  readonly byteCount: number;
  /** Optional, bounded, non-secret install recovery descriptor. */
  readonly recoveryMetadata?: LocalSnapshotRecoveryMetadata;
  /** SHA-256 of the canonical JSON recovery descriptor. */
  readonly recoverySha256?: string;
}

export type LocalSnapshotRecoveryMetadata =
  | null
  | boolean
  | number
  | string
  | readonly LocalSnapshotRecoveryMetadata[]
  | { readonly [key: string]: LocalSnapshotRecoveryMetadata };

export const LOCAL_RECONCILIATION_REQUIRED_MARKER =
  ".projection-reconcile-required.json";
export const LOCAL_RESTORE_OWNERSHIP_MARKER = ".restore-activation-owner.json";

export interface LocalRestoreOwnership {
  readonly format: "memory-cortex/local-restore-ownership";
  readonly version: 1;
  readonly activationId: string;
  readonly bindingSha256: string;
}

export interface LocalRestoreOwnershipMarker extends LocalRestoreOwnership {
  readonly snapshotId: string;
  readonly canonicalSha256: string;
}

export interface LocalReconciliationRequiredMarker {
  readonly format: "memory-cortex/projection-reconcile-required";
  readonly version: 1;
  readonly snapshotId: string;
  readonly reason: "restored-canonical-state";
  readonly snapshotCreatedAt: string;
  readonly canonicalSha256: string;
  readonly vectorRestorePolicy: "discard-and-rebuild";
}

export interface LocalReconciliationMarkerState {
  readonly marker: LocalReconciliationRequiredMarker;
  /** Stable content identity used by crash-resumable rebuild checkpoints. */
  readonly token: `sha256:${string}`;
}

export interface CreateLocalSnapshotOptions {
  /** Existing local runtime data directory. */
  readonly sourceRoot: string;
  /** New directory to create. It must not already exist. */
  readonly snapshotRoot: string;
  /** Bounded JSON metadata only. Credential values must never be supplied. */
  readonly recoveryMetadata?: unknown;
}

export interface VerifyLocalSnapshotOptions {
  readonly snapshotRoot: string;
}

export interface RestoreLocalSnapshotOptions {
  readonly snapshotRoot: string;
  /** New local runtime data directory. It must not already exist. */
  readonly targetRoot: string;
  /**
   * When supplied, the restore's own full verification must match this exact
   * previously-approved manifest. This closes the verify-to-restore swap
   * window without weakening the inner integrity pass.
   */
  readonly expectedManifest?: LocalSnapshotManifest | undefined;
  /** Optional non-secret claim written into staging before atomic publish. */
  readonly ownership?: LocalRestoreOwnership | undefined;
}

export interface LocalSnapshotServiceOptions {
  readonly now?: () => Date;
  readonly objectCopyAttempts?: number;
  readonly retryDelayMs?: number;
  readonly randomId?: (() => string) | undefined;
}

export interface LocalSnapshotVerification {
  readonly manifest: LocalSnapshotManifest;
  readonly files: number;
  readonly bytes: number;
}

export interface LocalSnapshotRestoreResult extends LocalSnapshotVerification {
  readonly targetRoot: string;
  readonly requiresProjectionReconcile: true;
  readonly reconciliationMarker: typeof LOCAL_RECONCILIATION_REQUIRED_MARKER;
}

interface ObjectReference {
  readonly relativePath: string;
  readonly size: number;
  readonly sha256: string;
}

interface CopiedFile {
  readonly size: number;
  readonly sha256: string;
}

/**
 * Portable physical snapshots for the local runtime. SQLite's online
 * `VACUUM INTO` creates stable single-file database images while objects are
 * copied by immutable catalog path without following symbolic links.
 */
export class LocalSnapshotService {
  readonly #now: () => Date;
  readonly #objectCopyAttempts: number;
  readonly #retryDelayMs: number;
  readonly #randomId: () => string;

  constructor(options: LocalSnapshotServiceOptions = {}) {
    this.#now = options.now ?? (() => new Date());
    this.#objectCopyAttempts = boundedInteger(
      options.objectCopyAttempts ?? DEFAULT_OBJECT_COPY_ATTEMPTS,
      "objectCopyAttempts",
      1,
      20,
    );
    this.#retryDelayMs = boundedInteger(
      options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
      "retryDelayMs",
      0,
      5_000,
    );
    this.#randomId = options.randomId ?? randomUUID;
  }

  async create(
    options: CreateLocalSnapshotOptions,
  ): Promise<LocalSnapshotVerification> {
    const sourceRoot = await existingRealDirectory(options.sourceRoot);
    const snapshotRoot = await newRootPath(options.snapshotRoot);
    assertDisjointRoots(sourceRoot, snapshotRoot);
    const recovery = encodeRecoveryMetadata(options.recoveryMetadata);
    const staging = await createSiblingStaging(snapshotRoot, "snapshot");

    let manifestDatabase: DatabaseSync | undefined;
    try {
      const manifestPath = join(staging, MANIFEST_NAME);
      manifestDatabase = createManifestDatabase(manifestPath);
      manifestDatabase.exec("BEGIN IMMEDIATE");
      const insertFile = manifestDatabase.prepare(
        `INSERT INTO snapshot_files(path, kind, size, sha256)
         VALUES (?, ?, ?, ?)`,
      );
      let fileCount = 0;
      let byteCount = 0;
      const recordFile = (file: LocalSnapshotFile): void => {
        const parsed = parseManifestFile(file);
        insertFile.run(parsed.path, parsed.kind, parsed.size, parsed.sha256);
        fileCount = addSafeInteger(fileCount, 1, "Snapshot file count");
        byteCount = addSafeInteger(
          byteCount,
          parsed.size,
          "Snapshot byte count",
        );
      };
      const sourceVector = join(sourceRoot, "vectors.sqlite");
      if (await pathExists(sourceVector)) {
        await assertRegularNoFollow(sourceVector, "Vector database");
        const targetVector = join(staging, "vectors.sqlite");
        await vacuumInto(sourceVector, targetVector);
        await chmod(targetVector, PRIVATE_FILE_MODE);
        const copied = await hashStableFile(targetVector);
        recordFile({
          path: "vectors.sqlite",
          kind: "vector-database",
          ...copied,
        });
      }

      const sourceCanonical = join(sourceRoot, "cortex.sqlite");
      await assertRegularNoFollow(sourceCanonical, "Canonical database");
      const targetCanonical = join(staging, "cortex.sqlite");
      await vacuumInto(sourceCanonical, targetCanonical);
      await chmod(targetCanonical, PRIVATE_FILE_MODE);
      const canonical = await hashStableFile(targetCanonical);
      recordFile({
        path: "cortex.sqlite",
        kind: "canonical-database",
        ...canonical,
      });

      for (const reference of objectReferences(targetCanonical)) {
        const objectPath = `objects/${reference.relativePath}`;
        const source = join(sourceRoot, objectPath);
        const target = join(staging, objectPath);
        await assertRealParentPath(sourceRoot, posix.dirname(objectPath));
        await ensurePrivateParents(staging, posix.dirname(objectPath));
        const copied = await copyStableFile(source, target, {
          attempts: this.#objectCopyAttempts,
          retryDelayMs: this.#retryDelayMs,
          expectedSize: reference.size,
          expectedSha256: reference.sha256,
        });
        recordFile({ path: objectPath, kind: "object", ...copied });
      }

      const manifest: LocalSnapshotManifest = {
        format: MANIFEST_FORMAT,
        version: MANIFEST_VERSION,
        snapshotId: validSnapshotId(this.#randomId()),
        createdAt: validTimestamp(this.#now()),
        canonicalSha256: canonical.sha256,
        requiresProjectionReconcile: true,
        vectorRestorePolicy: "discard-and-rebuild",
        fileCount,
        byteCount,
        ...(recovery === null
          ? {}
          : {
              recoveryMetadata: recovery.value,
              recoverySha256: recovery.sha256,
            }),
      };
      manifestDatabase
        .prepare(
          `INSERT INTO snapshot_metadata(
             singleton, format, version, snapshot_id, created_at,
             canonical_sha256, requires_projection_reconcile,
             vector_restore_policy, file_count, byte_count,
             recovery_json, recovery_sha256
           ) VALUES (1, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          manifest.format,
          manifest.version,
          manifest.snapshotId,
          manifest.createdAt,
          manifest.canonicalSha256,
          manifest.vectorRestorePolicy,
          manifest.fileCount,
          manifest.byteCount,
          recovery?.json ?? null,
          recovery?.sha256 ?? null,
        );
      manifestDatabase.exec("COMMIT");
      manifestDatabase.close();
      manifestDatabase = undefined;
      await chmod(manifestPath, PRIVATE_FILE_MODE);
      await assertNoSqliteSidecars(staging, MANIFEST_NAME, "Snapshot manifest");
      await syncTreeDirectories(staging);
      const verification = await this.verify({ snapshotRoot: staging });
      await publishNewRoot(staging, snapshotRoot);
      return verification;
    } catch (error) {
      manifestDatabase?.close();
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  async verify(
    options: VerifyLocalSnapshotOptions,
  ): Promise<LocalSnapshotVerification> {
    const snapshotRoot = await existingRealDirectory(options.snapshotRoot);
    const catalog = await openManifestCatalog(snapshotRoot);
    try {
      await verifyDirectoryShape(snapshotRoot, catalog);

      let files = 0;
      let bytes = 0;
      let vectorPath: string | undefined;
      for (const file of catalog.files()) {
        let actual: CopiedFile;
        try {
          actual = await hashStableFile(join(snapshotRoot, file.path));
        } catch (error) {
          if (isFilesystemCode(error, "ENOENT")) {
            throw new Error(`Snapshot file is missing: ${file.path}`, {
              cause: error,
            });
          }
          throw error;
        }
        if (actual.size !== file.size || actual.sha256 !== file.sha256) {
          throw new Error(`Snapshot file integrity failed: ${file.path}`);
        }
        files = addSafeInteger(files, 1, "Snapshot file count");
        bytes = addSafeInteger(bytes, actual.size, "Snapshot byte count");
        if (file.kind === "vector-database") vectorPath = file.path;
      }
      if (
        files !== catalog.manifest.fileCount ||
        bytes !== catalog.manifest.byteCount
      ) {
        throw new Error("Snapshot manifest aggregate counts are inconsistent");
      }

      const canonicalPath = join(snapshotRoot, "cortex.sqlite");
      assertSqliteIntegrity(canonicalPath, "canonical");
      if (vectorPath !== undefined) {
        assertSqliteIntegrity(join(snapshotRoot, vectorPath), "vector");
      }
      assertObjectCatalogMatches(canonicalPath, catalog);
      return { manifest: catalog.manifest, files, bytes };
    } finally {
      catalog.close();
    }
  }

  async restore(
    options: RestoreLocalSnapshotOptions,
  ): Promise<LocalSnapshotRestoreResult> {
    const snapshotRoot = await existingRealDirectory(options.snapshotRoot);
    const targetRoot = await newRootPath(options.targetRoot);
    assertDisjointRoots(snapshotRoot, targetRoot);
    const verification = await this.verify({ snapshotRoot });
    if (options.expectedManifest !== undefined) {
      assertSameManifest(options.expectedManifest, verification.manifest);
    }
    const ownership =
      options.ownership === undefined
        ? undefined
        : parseRestoreOwnership(options.ownership);
    // Re-check after verification so an existing target is never treated as a
    // disposable staging directory.
    await assertAbsent(targetRoot, "Restore target");
    const staging = await createSiblingStaging(targetRoot, "restore");

    let catalog: ManifestCatalog | undefined;
    try {
      catalog = await openManifestCatalog(snapshotRoot);
      assertSameManifest(verification.manifest, catalog.manifest);
      for (const file of catalog.files()) {
        if (file.kind === "vector-database") continue;
        await assertRealParentPath(snapshotRoot, posix.dirname(file.path));
        await ensurePrivateParents(staging, posix.dirname(file.path));
        await copyStableFile(
          join(snapshotRoot, file.path),
          join(staging, file.path),
          {
            attempts: 1,
            retryDelayMs: 0,
            expectedSize: file.size,
            expectedSha256: file.sha256,
          },
        );
      }
      const canonicalPath = join(staging, "cortex.sqlite");
      assertSqliteIntegrity(canonicalPath, "restored canonical");
      assertObjectCatalogMatches(canonicalPath, catalog);
      catalog.close();
      catalog = undefined;
      await writePrivateFile(
        join(staging, LOCAL_RECONCILIATION_REQUIRED_MARKER),
        `${JSON.stringify(
          {
            format: "memory-cortex/projection-reconcile-required",
            version: 1,
            snapshotId: verification.manifest.snapshotId,
            reason: "restored-canonical-state",
            snapshotCreatedAt: verification.manifest.createdAt,
            canonicalSha256: verification.manifest.canonicalSha256,
            vectorRestorePolicy: "discard-and-rebuild",
          },
          null,
          2,
        )}\n`,
      );
      if (ownership !== undefined) {
        await writePrivateFile(
          join(staging, LOCAL_RESTORE_OWNERSHIP_MARKER),
          `${JSON.stringify(
            {
              ...ownership,
              snapshotId: verification.manifest.snapshotId,
              canonicalSha256: verification.manifest.canonicalSha256,
            } satisfies LocalRestoreOwnershipMarker,
            null,
            2,
          )}\n`,
        );
      }
      await syncTreeDirectories(staging);
      await publishNewRoot(staging, targetRoot);
      return {
        ...verification,
        targetRoot,
        requiresProjectionReconcile: true,
        reconciliationMarker: LOCAL_RECONCILIATION_REQUIRED_MARKER,
      };
    } catch (error) {
      catalog?.close();
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }
}

/** Read and authenticate an activation ownership marker from a restored root. */
export async function readLocalRestoreOwnershipMarker(
  root: string,
): Promise<LocalRestoreOwnershipMarker | null> {
  const realRoot = await existingRealDirectory(root);
  const path = join(realRoot, LOCAL_RESTORE_OWNERSHIP_MARKER);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await openNoFollow(path);
  } catch (error) {
    if (isFilesystemCode(error, "ENOENT")) return null;
    throw error;
  }
  try {
    const before = await stableOpenStat(path, handle);
    if (
      before.size > BigInt(MAX_RESTORE_OWNERSHIP_MARKER_BYTES) ||
      (before.mode & 0o077n) !== 0n
    ) {
      throw new Error(
        "Local restore ownership marker is not a private bounded file",
      );
    }
    const raw = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    await assertPathStillIdentifies(path, before, after);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8")) as unknown;
    } catch (error) {
      throw new Error("Local restore ownership marker is not valid JSON", {
        cause: error,
      });
    }
    return parseRestoreOwnershipMarker(parsed);
  } finally {
    await handle.close();
  }
}

/** Read and authenticate the private post-restore reconciliation marker. */
export async function readLocalReconciliationMarker(
  root: string,
): Promise<LocalReconciliationMarkerState | null> {
  const realRoot = await existingRealDirectory(root);
  const path = join(realRoot, LOCAL_RECONCILIATION_REQUIRED_MARKER);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await openNoFollow(path);
  } catch (error) {
    if (isFilesystemCode(error, "ENOENT")) return null;
    throw error;
  }
  try {
    const before = await stableOpenStat(path, handle);
    if (
      before.size > BigInt(MAX_RECONCILIATION_MARKER_BYTES) ||
      (before.mode & 0o077n) !== 0n
    ) {
      throw new Error(
        "Local reconciliation marker is not a private bounded file",
      );
    }
    const raw = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    await assertPathStillIdentifies(path, before, after);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8")) as unknown;
    } catch (error) {
      throw new Error("Local reconciliation marker is not valid JSON", {
        cause: error,
      });
    }
    return {
      marker: parseReconciliationMarker(parsed),
      token: `sha256:${createHash("sha256").update(raw).digest("hex")}`,
    };
  } finally {
    await handle.close();
  }
}

export async function localReconciliationRequired(
  root: string,
): Promise<boolean> {
  return (await readLocalReconciliationMarker(root)) !== null;
}

/**
 * Atomically remove exactly the marker that was used to identify a completed
 * rebuild. A concurrently replaced marker is retained and returns false.
 */
export async function clearLocalReconciliationMarker(
  root: string,
  expectedToken: string,
): Promise<boolean> {
  if (!MARKER_TOKEN_PATTERN.test(expectedToken)) {
    throw new TypeError("Local reconciliation marker token is invalid");
  }
  const realRoot = await existingRealDirectory(root);
  const path = join(realRoot, LOCAL_RECONCILIATION_REQUIRED_MARKER);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await openNoFollow(path);
  } catch (error) {
    if (isFilesystemCode(error, "ENOENT")) return false;
    throw error;
  }
  const clearingPath = join(
    realRoot,
    `.${LOCAL_RECONCILIATION_REQUIRED_MARKER}.${randomUUID()}.clearing`,
  );
  try {
    const before = await stableOpenStat(path, handle);
    if (
      before.size > BigInt(MAX_RECONCILIATION_MARKER_BYTES) ||
      (before.mode & 0o077n) !== 0n
    ) {
      throw new Error(
        "Local reconciliation marker is not a private bounded file",
      );
    }
    const raw = await handle.readFile();
    const actualToken = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
    if (actualToken !== expectedToken) return false;
    parseReconciliationMarker(JSON.parse(raw.toString("utf8")) as unknown);

    try {
      await rename(path, clearingPath);
    } catch (error) {
      if (isFilesystemCode(error, "ENOENT")) return false;
      throw error;
    }
    const moved = await lstat(clearingPath, { bigint: true });
    if (!sameIdentity(before, moved)) {
      await restoreUnexpectedClearingFile(clearingPath, path);
      throw new ReplacementRaceError();
    }
    await rm(clearingPath);
    await syncDirectory(realRoot);
  } catch (error) {
    if (isReplacementRace(error)) return false;
    if (error instanceof SyntaxError) {
      throw new Error("Local reconciliation marker is not valid JSON", {
        cause: error,
      });
    }
    throw error;
  } finally {
    await handle.close();
  }
  return (await readLocalReconciliationMarker(realRoot)) === null;
}

async function vacuumInto(
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  await assertAbsent(targetPath, "SQLite snapshot target");
  const before = await lstat(sourcePath, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error("SQLite snapshot source must be a regular file");
  }
  const database = new DatabaseSync(sourcePath, {
    readOnly: true,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
    allowExtension: false,
  });
  try {
    database.exec("PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;");
    database.exec(`VACUUM INTO ${sqlString(targetPath)}`);
  } finally {
    database.close();
  }
  let after: BigIntStats;
  try {
    after = await lstat(sourcePath, { bigint: true });
  } catch (error) {
    if (isFilesystemCode(error, "ENOENT")) throw new ReplacementRaceError();
    throw error;
  }
  if (!sameIdentity(before, after)) {
    await rm(targetPath, { force: true });
    throw new ReplacementRaceError();
  }
}

function* objectReferences(
  canonicalPath: string,
): Generator<ObjectReference, void, undefined> {
  const database = openReadOnlyDatabase(canonicalPath);
  try {
    const catalog = database
      .prepare(
        "SELECT type FROM sqlite_master WHERE name = 'local_objects' LIMIT 1",
      )
      .get() as Record<string, unknown> | undefined;
    if (catalog === undefined) return;
    if (catalog["type"] !== "table") {
      throw new Error("Canonical object catalog is not a table");
    }
    const columns = database
      .prepare("PRAGMA table_info(local_objects)")
      .all() as Record<string, unknown>[];
    const hasPhysicalSha256 = columns.some(
      (column) => column["name"] === "physical_sha256",
    );
    const rows = database
      .prepare(
        `SELECT relative_path, size, ${
          hasPhysicalSha256 ? "physical_sha256" : "checksum"
        } AS physical_sha256
         FROM local_objects ORDER BY relative_path ASC`,
      )
      .iterate();
    let previous: ObjectReference | undefined;
    for (const raw of rows) {
      const row = raw as Record<string, unknown>;
      const relativePath = parseObjectRelativePath(row["relative_path"]);
      const size = parseSize(row["size"], "Object catalog size");
      const sha256 = hasPhysicalSha256
        ? parsePhysicalSha256(row["physical_sha256"])
        : parseCatalogChecksum(row["physical_sha256"]);
      if (previous?.relativePath === relativePath) {
        if (previous.size !== size || previous.sha256 !== sha256) {
          throw new Error(
            "Object catalog contains conflicting physical metadata",
          );
        }
        continue;
      }
      const reference = { relativePath, size, sha256 };
      previous = reference;
      yield reference;
    }
  } finally {
    database.close();
  }
}

function assertObjectCatalogMatches(
  canonicalPath: string,
  catalog: ManifestCatalog,
): void {
  const references = objectReferences(canonicalPath)[Symbol.iterator]();
  const files = catalog.files("object")[Symbol.iterator]();
  try {
    while (true) {
      const reference = references.next();
      const file = files.next();
      if (reference.done || file.done) {
        if (reference.done !== file.done) {
          throw new Error(
            "Snapshot objects do not match the canonical object catalog",
          );
        }
        break;
      }
      const expectedPath = `objects/${reference.value.relativePath}`;
      if (file.value.path !== expectedPath) {
        throw new Error(
          "Snapshot objects do not match the canonical object catalog",
        );
      }
      if (file.value.size !== reference.value.size) {
        throw new Error(
          "Snapshot object size does not match the canonical catalog",
        );
      }
      if (file.value.sha256 !== reference.value.sha256) {
        throw new Error(
          "Snapshot object hash does not match the canonical catalog checksum",
        );
      }
    }
  } finally {
    references.return?.();
    files.return?.();
  }
}

function assertSqliteIntegrity(path: string, label: string): void {
  const database = openReadOnlyDatabase(path);
  try {
    database.exec("PRAGMA trusted_schema = OFF;");
    let rows = 0;
    let result: unknown;
    for (const raw of database.prepare("PRAGMA integrity_check").iterate()) {
      rows = addSafeInteger(rows, 1, "SQLite integrity result count");
      if (rows > 1) break;
      result = Object.values(raw as Record<string, unknown>)[0];
    }
    if (rows !== 1 || result !== "ok") {
      throw new Error(`${label} SQLite integrity check failed`);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("integrity check failed")
    ) {
      throw error;
    }
    throw new Error(`${label} SQLite integrity check failed`, { cause: error });
  } finally {
    database.close();
  }
}

function openReadOnlyDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path, {
    readOnly: true,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
    allowExtension: false,
  });
  try {
    database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA query_only = ON;
      PRAGMA trusted_schema = OFF;
    `);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

interface CopyStableFileOptions {
  readonly attempts: number;
  readonly retryDelayMs: number;
  readonly expectedSize?: number;
  readonly expectedSha256?: string;
}

async function copyStableFile(
  source: string,
  target: string,
  options: CopyStableFileOptions,
): Promise<CopiedFile> {
  let lastRace: unknown;
  for (let attempt = 0; attempt < options.attempts; attempt += 1) {
    const partial = `${target}.partial-${randomUUID()}`;
    try {
      await assertAbsent(target, "Snapshot file target");
      await assertCanonicalDirectory(dirname(source));
      const sourceHandle = await openNoFollow(source);
      const targetHandle = await open(partial, "wx", PRIVATE_FILE_MODE);
      try {
        const before = await stableOpenStat(source, sourceHandle);
        const hash = createHash("sha256");
        let size = 0;
        const buffer = Buffer.allocUnsafe(copyChunkSize(options.expectedSize));
        while (true) {
          const { bytesRead } = await sourceHandle.read(
            buffer,
            0,
            buffer.byteLength,
            null,
          );
          if (bytesRead === 0) break;
          const chunk = buffer.subarray(0, bytesRead);
          hash.update(chunk);
          await writeAll(targetHandle, chunk);
          size = addSafeInteger(size, bytesRead, "Snapshot physical file size");
        }
        await targetHandle.sync();
        const after = await sourceHandle.stat({ bigint: true });
        await assertPathStillIdentifies(source, before, after);
        const sha256 = hash.digest("hex");
        if (
          options.expectedSize !== undefined &&
          size !== options.expectedSize
        ) {
          throw new Error(
            "Source object size does not match its canonical catalog",
          );
        }
        if (
          options.expectedSha256 !== undefined &&
          sha256 !== options.expectedSha256
        ) {
          throw new Error(
            "Source file hash does not match the expected SHA-256",
          );
        }
        await targetHandle.close();
        await sourceHandle.close();
        await chmod(partial, PRIVATE_FILE_MODE);
        await rename(partial, target);
        return { size, sha256 };
      } catch (error) {
        await targetHandle.close().catch(() => undefined);
        await sourceHandle.close().catch(() => undefined);
        throw error;
      }
    } catch (error) {
      await rm(partial, { force: true });
      if (!isReplacementRace(error) || attempt + 1 >= options.attempts) {
        throw error;
      }
      lastRace = error;
      await delay(options.retryDelayMs * 2 ** attempt);
    }
  }
  throw new Error("Stable object copy retry limit was exhausted", {
    cause: lastRace,
  });
}

async function hashStableFile(path: string): Promise<CopiedFile> {
  const handle = await openNoFollow(path);
  try {
    const before = await stableOpenStat(path, handle);
    const hash = createHash("sha256");
    let size = 0;
    const buffer = Buffer.allocUnsafe(copyChunkSize(before.size));
    while (true) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        buffer.byteLength,
        null,
      );
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      size = addSafeInteger(size, bytesRead, "Snapshot physical file size");
    }
    const after = await handle.stat({ bigint: true });
    await assertPathStillIdentifies(path, before, after);
    return { size, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

async function stableOpenStat(
  path: string,
  handle: Awaited<ReturnType<typeof open>>,
): Promise<BigIntStats> {
  const beforePath = await lstat(path, { bigint: true });
  const before = await handle.stat({ bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error("Snapshot source must be a regular file");
  }
  if (!sameIdentity(beforePath, before)) throw new ReplacementRaceError();
  return before;
}

async function assertPathStillIdentifies(
  path: string,
  before: BigIntStats,
  after: BigIntStats,
): Promise<void> {
  let afterPath: BigIntStats;
  try {
    afterPath = await lstat(path, { bigint: true });
  } catch (error) {
    if (
      isFilesystemCode(error, "ENOENT") ||
      isFilesystemCode(error, "ESTALE")
    ) {
      throw new ReplacementRaceError();
    }
    throw error;
  }
  if (
    !sameIdentity(before, after) ||
    !sameIdentity(after, afterPath) ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    throw new ReplacementRaceError();
  }
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

class ReplacementRaceError extends Error {
  constructor() {
    super("Snapshot source was replaced while it was being copied");
    this.name = "ReplacementRaceError";
  }
}

function isReplacementRace(error: unknown): boolean {
  return (
    error instanceof ReplacementRaceError ||
    isFilesystemCode(error, "ENOENT") ||
    isFilesystemCode(error, "ESTALE")
  );
}

async function openNoFollow(path: string) {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  try {
    return await open(path, constants.O_RDONLY | noFollow);
  } catch (error) {
    if (isFilesystemCode(error, "ELOOP")) {
      throw new Error("Symbolic links are not allowed in local snapshots", {
        cause: error,
      });
    }
    throw error;
  }
}

const SNAPSHOT_METADATA_SCHEMA = `CREATE TABLE snapshot_metadata (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  format TEXT NOT NULL CHECK (length(format) BETWEEN 1 AND 64),
  version INTEGER NOT NULL,
  snapshot_id TEXT NOT NULL CHECK (length(snapshot_id) = 36),
  created_at TEXT NOT NULL CHECK (length(created_at) BETWEEN 20 AND 64),
  canonical_sha256 TEXT NOT NULL CHECK (length(canonical_sha256) = 64),
  requires_projection_reconcile INTEGER NOT NULL CHECK (requires_projection_reconcile = 1),
  vector_restore_policy TEXT NOT NULL CHECK (vector_restore_policy = 'discard-and-rebuild'),
  file_count INTEGER NOT NULL CHECK (file_count >= 1),
  byte_count INTEGER NOT NULL CHECK (byte_count >= 0),
  recovery_json TEXT CHECK (
    recovery_json IS NULL OR
    length(CAST(recovery_json AS BLOB)) <= ${MAX_RECOVERY_METADATA_BYTES}
  ),
  recovery_sha256 TEXT,
  CHECK (
    (recovery_json IS NULL AND recovery_sha256 IS NULL) OR
    (recovery_json IS NOT NULL AND recovery_sha256 IS NOT NULL AND
     length(recovery_sha256) = 64 AND
     recovery_sha256 NOT GLOB '*[^0-9a-f]*')
  )
) STRICT`;

const SNAPSHOT_FILES_SCHEMA = `CREATE TABLE snapshot_files (
  path TEXT PRIMARY KEY CHECK (length(CAST(path AS BLOB)) BETWEEN 1 AND 1024),
  kind TEXT NOT NULL CHECK (kind IN ('canonical-database', 'vector-database', 'object')),
  size INTEGER NOT NULL CHECK (size >= 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*')
) STRICT, WITHOUT ROWID`;

function createManifestDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path, {
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
    allowExtension: false,
  });
  try {
    database.exec(`
      PRAGMA trusted_schema = OFF;
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
      PRAGMA temp_store = FILE;
      PRAGMA mmap_size = 0;
      PRAGMA cache_size = -2048;
      PRAGMA application_id = ${MANIFEST_APPLICATION_ID};
      PRAGMA user_version = ${MANIFEST_VERSION};
      ${SNAPSHOT_METADATA_SCHEMA};
      ${SNAPSHOT_FILES_SCHEMA};
    `);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

class ManifestCatalog {
  readonly manifest: LocalSnapshotManifest;
  readonly #database: DatabaseSync;
  readonly #lookupStatement: StatementSync;

  constructor(database: DatabaseSync, manifest: LocalSnapshotManifest) {
    this.#database = database;
    this.manifest = manifest;
    this.#lookupStatement = database.prepare(
      "SELECT path, kind, size, sha256 FROM snapshot_files WHERE path = ?",
    );
  }

  *files(
    kind?: LocalSnapshotFileKind,
  ): Generator<LocalSnapshotFile, void, undefined> {
    const statement =
      kind === undefined
        ? this.#database.prepare(
            "SELECT path, kind, size, sha256 FROM snapshot_files ORDER BY path ASC",
          )
        : this.#database.prepare(
            `SELECT path, kind, size, sha256 FROM snapshot_files
             WHERE kind = ? ORDER BY path ASC`,
          );
    const rows =
      kind === undefined ? statement.iterate() : statement.iterate(kind);
    for (const raw of rows) {
      yield parseManifestFile(raw);
    }
  }

  lookup(path: string): LocalSnapshotFile | null {
    const raw = this.#lookupStatement.get(path);
    return raw === undefined ? null : parseManifestFile(raw);
  }

  close(): void {
    this.#database.close();
  }
}

async function openManifestCatalog(root: string): Promise<ManifestCatalog> {
  const path = join(root, MANIFEST_NAME);
  await assertRegularNoFollow(path, "Snapshot manifest");
  const before = await lstat(path, { bigint: true });
  assertPrivateMode(before, false, MANIFEST_NAME);
  assertPrivateOwnedFile(before, MANIFEST_NAME);
  assertSqliteIntegrity(path, "manifest");
  const database = openReadOnlyDatabase(path);
  try {
    const after = await lstat(path, { bigint: true });
    if (
      !sameIdentity(before, after) ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      throw new ReplacementRaceError();
    }
    validateManifestSchema(database);
    validateManifestStorageBounds(database);
    const manifest = readManifestMetadata(database);
    validateManifestFiles(database, manifest);
    return new ManifestCatalog(database, manifest);
  } catch (error) {
    database.close();
    throw error;
  }
}

function validateManifestSchema(database: DatabaseSync): void {
  const application = database.prepare("PRAGMA application_id").get() as
    Record<string, unknown> | undefined;
  const version = database.prepare("PRAGMA user_version").get() as
    Record<string, unknown> | undefined;
  if (
    application?.["application_id"] !== MANIFEST_APPLICATION_ID ||
    version?.["user_version"] !== MANIFEST_VERSION
  ) {
    throw new Error("Snapshot manifest format is unsupported");
  }
  assertSqliteTextBound(
    database,
    "SELECT MAX(length(CAST(sql AS BLOB))) AS bytes FROM sqlite_schema",
    16 * 1024,
    "Snapshot manifest schema text",
  );
  const expected = new Map([
    ["snapshot_files", normalizedSql(SNAPSHOT_FILES_SCHEMA)],
    ["snapshot_metadata", normalizedSql(SNAPSHOT_METADATA_SCHEMA)],
  ]);
  let rows = 0;
  for (const raw of database
    .prepare(
      `SELECT type, name, sql FROM sqlite_schema
       WHERE name NOT LIKE 'sqlite_%' ORDER BY name ASC`,
    )
    .iterate()) {
    rows = addSafeInteger(rows, 1, "Snapshot manifest schema count");
    const row = strictRecord(raw, ["type", "name", "sql"]);
    const name = row["name"];
    const sql = row["sql"];
    if (
      row["type"] !== "table" ||
      typeof name !== "string" ||
      typeof sql !== "string" ||
      expected.get(name) !== normalizedSql(sql)
    ) {
      throw new Error("Snapshot manifest schema is invalid");
    }
  }
  if (rows !== expected.size) {
    throw new Error("Snapshot manifest schema is invalid");
  }
}

function validateManifestStorageBounds(database: DatabaseSync): void {
  assertSqliteTextBound(
    database,
    "SELECT MAX(length(CAST(recovery_json AS BLOB))) AS bytes FROM snapshot_metadata",
    MAX_RECOVERY_METADATA_BYTES,
    "Snapshot recovery metadata",
  );
  for (const [column, maximum] of [
    ["format", 64],
    ["snapshot_id", 36],
    ["created_at", 64],
    ["canonical_sha256", 64],
    ["vector_restore_policy", 64],
  ] as const) {
    assertSqliteTextBound(
      database,
      `SELECT MAX(length(CAST(${column} AS BLOB))) AS bytes FROM snapshot_metadata`,
      maximum,
      `Snapshot manifest ${column}`,
    );
  }
  for (const [column, maximum] of [
    ["path", 1_024],
    ["kind", 32],
    ["sha256", 64],
  ] as const) {
    assertSqliteTextBound(
      database,
      `SELECT MAX(length(CAST(${column} AS BLOB))) AS bytes FROM snapshot_files`,
      maximum,
      `Snapshot manifest ${column}`,
    );
  }
}

function assertSqliteTextBound(
  database: DatabaseSync,
  sql: string,
  maximum: number,
  label: string,
): void {
  const row = database.prepare(sql).get() as
    Record<string, unknown> | undefined;
  const bytes = row?.["bytes"];
  if (
    bytes !== null &&
    (!Number.isSafeInteger(bytes) || (bytes as number) > maximum)
  ) {
    throw new Error(`${label} exceeds its storage bound`);
  }
}

function readManifestMetadata(database: DatabaseSync): LocalSnapshotManifest {
  let result: LocalSnapshotManifest | undefined;
  let rows = 0;
  for (const raw of database
    .prepare(
      `SELECT
         format,
         version,
         snapshot_id AS snapshotId,
         created_at AS createdAt,
         canonical_sha256 AS canonicalSha256,
         requires_projection_reconcile AS requiresProjectionReconcile,
         vector_restore_policy AS vectorRestorePolicy,
         file_count AS fileCount,
         byte_count AS byteCount,
         recovery_json AS recoveryJson,
         recovery_sha256 AS recoverySha256
       FROM snapshot_metadata ORDER BY singleton ASC`,
    )
    .iterate()) {
    rows = addSafeInteger(rows, 1, "Snapshot manifest metadata count");
    if (rows > 1) break;
    const record = strictRecord(raw, [
      "format",
      "version",
      "snapshotId",
      "createdAt",
      "canonicalSha256",
      "requiresProjectionReconcile",
      "vectorRestorePolicy",
      "fileCount",
      "byteCount",
      "recoveryJson",
      "recoverySha256",
    ]);
    if (
      record["format"] !== MANIFEST_FORMAT ||
      record["version"] !== MANIFEST_VERSION ||
      record["requiresProjectionReconcile"] !== 1 ||
      record["vectorRestorePolicy"] !== "discard-and-rebuild"
    ) {
      throw new Error("Snapshot manifest format is unsupported");
    }
    const recovery = decodeRecoveryMetadata(
      record["recoveryJson"],
      record["recoverySha256"],
    );
    result = {
      format: MANIFEST_FORMAT,
      version: MANIFEST_VERSION,
      snapshotId: validSnapshotId(record["snapshotId"]),
      createdAt: parseTimestamp(record["createdAt"]),
      canonicalSha256: parsePhysicalSha256(record["canonicalSha256"]),
      requiresProjectionReconcile: true,
      vectorRestorePolicy: "discard-and-rebuild",
      fileCount: parsePositiveSize(
        record["fileCount"],
        "Snapshot manifest file count",
      ),
      byteCount: parseSize(record["byteCount"], "Snapshot manifest byte count"),
      ...(recovery === null
        ? {}
        : {
            recoveryMetadata: recovery.value,
            recoverySha256: recovery.sha256,
          }),
    };
  }
  if (rows !== 1 || result === undefined) {
    throw new Error("Snapshot manifest metadata is invalid");
  }
  return result;
}

function validateManifestFiles(
  database: DatabaseSync,
  manifest: LocalSnapshotManifest,
): void {
  let previousPath: string | undefined;
  let files = 0;
  let bytes = 0;
  let canonicalDatabases = 0;
  let vectorDatabases = 0;
  let canonicalSha256: string | undefined;
  for (const raw of database
    .prepare(
      "SELECT path, kind, size, sha256 FROM snapshot_files ORDER BY path ASC",
    )
    .iterate()) {
    const file = parseManifestFile(raw);
    if (previousPath !== undefined && previousPath >= file.path) {
      throw new Error("Snapshot manifest files are not canonically ordered");
    }
    previousPath = file.path;
    files = addSafeInteger(files, 1, "Snapshot manifest file count");
    bytes = addSafeInteger(bytes, file.size, "Snapshot manifest byte count");
    if (file.kind === "canonical-database") {
      canonicalDatabases += 1;
      canonicalSha256 = file.sha256;
    } else if (file.kind === "vector-database") {
      vectorDatabases += 1;
    }
  }
  if (
    files !== manifest.fileCount ||
    bytes !== manifest.byteCount ||
    canonicalDatabases !== 1 ||
    vectorDatabases > 1
  ) {
    throw new Error("Snapshot manifest database set is invalid");
  }
  if (canonicalSha256 !== manifest.canonicalSha256) {
    throw new Error("Snapshot canonical identity is inconsistent");
  }
}

function parseReconciliationMarker(
  value: unknown,
): LocalReconciliationRequiredMarker {
  const record = strictRecord(value, [
    "format",
    "version",
    "snapshotId",
    "reason",
    "snapshotCreatedAt",
    "canonicalSha256",
    "vectorRestorePolicy",
  ]);
  if (
    record["format"] !== "memory-cortex/projection-reconcile-required" ||
    record["version"] !== 1 ||
    record["reason"] !== "restored-canonical-state" ||
    record["vectorRestorePolicy"] !== "discard-and-rebuild"
  ) {
    throw new Error("Local reconciliation marker format is unsupported");
  }
  return {
    format: "memory-cortex/projection-reconcile-required",
    version: 1,
    snapshotId: validSnapshotId(record["snapshotId"]),
    reason: "restored-canonical-state",
    snapshotCreatedAt: parseTimestamp(record["snapshotCreatedAt"]),
    canonicalSha256: parsePhysicalSha256(record["canonicalSha256"]),
    vectorRestorePolicy: "discard-and-rebuild",
  };
}

function parseRestoreOwnership(value: unknown): LocalRestoreOwnership {
  const record = strictRecord(value, [
    "format",
    "version",
    "activationId",
    "bindingSha256",
  ]);
  if (
    record["format"] !== "memory-cortex/local-restore-ownership" ||
    record["version"] !== 1 ||
    typeof record["bindingSha256"] !== "string" ||
    !SHA256_PATTERN.test(record["bindingSha256"])
  ) {
    throw new Error("Local restore ownership format is unsupported");
  }
  return {
    format: "memory-cortex/local-restore-ownership",
    version: 1,
    activationId: validSnapshotId(record["activationId"]),
    bindingSha256: record["bindingSha256"],
  };
}

function parseRestoreOwnershipMarker(
  value: unknown,
): LocalRestoreOwnershipMarker {
  const record = strictRecord(value, [
    "format",
    "version",
    "activationId",
    "bindingSha256",
    "snapshotId",
    "canonicalSha256",
  ]);
  const ownership = parseRestoreOwnership({
    format: record["format"],
    version: record["version"],
    activationId: record["activationId"],
    bindingSha256: record["bindingSha256"],
  });
  return {
    ...ownership,
    snapshotId: validSnapshotId(record["snapshotId"]),
    canonicalSha256: parsePhysicalSha256(record["canonicalSha256"]),
  };
}

function parseManifestFile(value: unknown): LocalSnapshotFile {
  const record = strictRecord(value, ["path", "kind", "size", "sha256"]);
  const path = parseManifestPath(record["path"]);
  const kind = record["kind"];
  if (
    kind !== "canonical-database" &&
    kind !== "vector-database" &&
    kind !== "object"
  ) {
    throw new Error("Snapshot file kind is invalid");
  }
  if (
    (kind === "canonical-database" && path !== "cortex.sqlite") ||
    (kind === "vector-database" && path !== "vectors.sqlite") ||
    (kind === "object" && !path.startsWith("objects/"))
  ) {
    throw new Error("Snapshot file path does not match its kind");
  }
  if (kind === "object") parseObjectRelativePath(path.slice("objects/".length));
  const sha256 = record["sha256"];
  if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
    throw new Error("Snapshot file SHA-256 is invalid");
  }
  return {
    path,
    kind,
    size: parseSize(record["size"], "Snapshot file size"),
    sha256,
  };
}

function strictRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Snapshot manifest value is invalid");
  }
  const record = value as Record<string, unknown>;
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    throw new Error("Snapshot manifest contains unknown or missing fields");
  }
  return record;
}

function parseManifestPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 1_024 ||
    value.includes("\0") ||
    value.includes("\\") ||
    isAbsolute(value) ||
    posix.normalize(value) !== value ||
    value
      .split("/")
      .some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("Snapshot manifest path is unsafe");
  }
  return value;
}

function parseObjectRelativePath(value: unknown): string {
  const path = parseManifestPath(value);
  if (!OBJECT_RELATIVE_PATH_PATTERN.test(path)) {
    throw new Error("Canonical object path is invalid");
  }
  return path;
}

function parseSize(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${label} is invalid`);
  }
  return value as number;
}

function parsePositiveSize(value: unknown, label: string): number {
  const parsed = parseSize(value, label);
  if (parsed === 0) throw new Error(`${label} is invalid`);
  return parsed;
}

function parseCatalogChecksum(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Object catalog checksum is not a SHA-256 digest");
  }
  const parsed = CATALOG_SHA256_PATTERN.exec(value);
  if (parsed?.[1] === undefined) {
    throw new Error("Object catalog checksum is not a SHA-256 digest");
  }
  return parsed[1];
}

function parsePhysicalSha256(value: unknown): string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw new Error("Object catalog physical SHA-256 is invalid");
  }
  return value;
}

interface EncodedRecoveryMetadata {
  readonly json: string;
  readonly sha256: string;
  readonly value: LocalSnapshotRecoveryMetadata;
}

function encodeRecoveryMetadata(
  value: unknown,
): EncodedRecoveryMetadata | null {
  if (value === undefined) return null;
  const json = canonicalRecoveryJson(value);
  return {
    json,
    sha256: createHash("sha256").update(json).digest("hex"),
    value: JSON.parse(json) as LocalSnapshotRecoveryMetadata,
  };
}

function decodeRecoveryMetadata(
  rawJson: unknown,
  rawSha256: unknown,
): EncodedRecoveryMetadata | null {
  if (rawJson === null && rawSha256 === null) return null;
  if (
    typeof rawJson !== "string" ||
    typeof rawSha256 !== "string" ||
    !SHA256_PATTERN.test(rawSha256) ||
    Buffer.byteLength(rawJson, "utf8") > MAX_RECOVERY_METADATA_BYTES
  ) {
    throw new Error("Snapshot recovery metadata is invalid");
  }
  let value: unknown;
  try {
    value = JSON.parse(rawJson) as unknown;
  } catch (error) {
    throw new Error("Snapshot recovery metadata is not valid JSON", {
      cause: error,
    });
  }
  const canonical = canonicalRecoveryJson(value);
  const sha256 = createHash("sha256").update(canonical).digest("hex");
  if (canonical !== rawJson || sha256 !== rawSha256) {
    throw new Error("Snapshot recovery metadata integrity failed");
  }
  return {
    json: canonical,
    sha256,
    value: JSON.parse(canonical) as LocalSnapshotRecoveryMetadata,
  };
}

function canonicalRecoveryJson(value: unknown): string {
  let bytes = 0;
  const ancestors = new Set<object>();
  const emit = (fragment: string): string => {
    bytes += Buffer.byteLength(fragment, "utf8");
    if (bytes > MAX_RECOVERY_METADATA_BYTES) {
      throw new Error("Snapshot recovery metadata exceeds 128 KiB");
    }
    return fragment;
  };
  const visit = (nested: unknown, depth: number): string => {
    if (depth > 64) {
      throw new Error("Snapshot recovery metadata nesting is too deep");
    }
    if (nested === null || typeof nested === "boolean") {
      return emit(JSON.stringify(nested));
    }
    if (typeof nested === "number") {
      if (!Number.isFinite(nested)) {
        throw new Error("Snapshot recovery metadata number is invalid");
      }
      return emit(JSON.stringify(nested));
    }
    if (typeof nested === "string") return emit(JSON.stringify(nested));
    if (typeof nested !== "object") {
      throw new Error("Snapshot recovery metadata must contain only JSON");
    }
    if (ancestors.has(nested)) {
      throw new Error("Snapshot recovery metadata must not contain cycles");
    }
    ancestors.add(nested);
    try {
      if (Array.isArray(nested)) {
        const keys = Object.keys(nested);
        if (
          Object.getOwnPropertySymbols(nested).length !== 0 ||
          Object.getOwnPropertyNames(nested).length !== nested.length + 1 ||
          keys.length !== nested.length ||
          keys.some((key, index) => key !== String(index))
        ) {
          throw new Error("Snapshot recovery metadata array is not dense");
        }
        let output = emit("[");
        for (let index = 0; index < nested.length; index += 1) {
          if (index > 0) output += emit(",");
          const descriptor = Object.getOwnPropertyDescriptor(
            nested,
            String(index),
          );
          if (descriptor === undefined || !("value" in descriptor)) {
            throw new Error("Snapshot recovery metadata contains accessors");
          }
          output += visit(descriptor.value, depth + 1);
        }
        return output + emit("]");
      }
      const prototype = Object.getPrototypeOf(nested);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new Error("Snapshot recovery metadata object is not plain JSON");
      }
      if (Object.getOwnPropertySymbols(nested).length !== 0) {
        throw new Error("Snapshot recovery metadata contains symbol keys");
      }
      const record = nested as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      if (Object.getOwnPropertyNames(record).length !== keys.length) {
        throw new Error(
          "Snapshot recovery metadata contains hidden properties",
        );
      }
      let output = emit("{");
      for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index];
        if (key === undefined) {
          throw new Error("Snapshot recovery metadata key is missing");
        }
        const descriptor = Object.getOwnPropertyDescriptor(record, key);
        if (descriptor === undefined || !("value" in descriptor)) {
          throw new Error("Snapshot recovery metadata contains accessors");
        }
        if (index > 0) output += emit(",");
        output += emit(JSON.stringify(key));
        output += emit(":");
        output += visit(descriptor.value, depth + 1);
      }
      return output + emit("}");
    } finally {
      ancestors.delete(nested);
    }
  };
  return visit(value, 0);
}

function validSnapshotId(value: unknown): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new Error("Snapshot identity is invalid");
  }
  return value;
}

function parseTimestamp(value: unknown): string {
  if (typeof value !== "string")
    throw new Error("Snapshot timestamp is invalid");
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
    throw new Error("Snapshot timestamp is invalid");
  }
  return value;
}

function validTimestamp(date: Date): string {
  if (!Number.isFinite(date.getTime()))
    throw new Error("Snapshot clock is invalid");
  return date.toISOString();
}

async function verifyDirectoryShape(
  root: string,
  catalog: ManifestCatalog,
): Promise<void> {
  assertPrivateMode(await lstat(root, { bigint: true }), true, ".");
  const files = await walkDirectory(root, "", catalog);
  const expected = addSafeInteger(
    catalog.manifest.fileCount,
    1,
    "Snapshot directory file count",
  );
  if (files !== expected) {
    throw new Error("Snapshot directory file count is inconsistent");
  }
}

async function walkDirectory(
  root: string,
  prefix: string,
  catalog: ManifestCatalog,
): Promise<number> {
  const directory = prefix === "" ? root : join(root, ...prefix.split("/"));
  const entries = await opendir(directory);
  let files = 0;
  for await (const entry of entries) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    parseManifestPath(path);
    const absolute = join(root, ...path.split("/"));
    const stat = await lstat(absolute, { bigint: true });
    if (entry.isSymbolicLink() || stat.isSymbolicLink()) {
      throw new Error("Symbolic links are not allowed in local snapshots");
    }
    if (entry.isDirectory() && stat.isDirectory()) {
      assertPrivateMode(stat, true, path);
      const descendants = await walkDirectory(root, path, catalog);
      if (descendants === 0) {
        throw new Error(`Unexpected snapshot directory: ${path}`);
      }
      files = addSafeInteger(
        files,
        descendants,
        "Snapshot directory file count",
      );
      continue;
    }
    if (!entry.isFile() || !stat.isFile()) {
      throw new Error(`Unsupported snapshot filesystem entry: ${path}`);
    }
    const expected =
      path === MANIFEST_NAME && prefix === "" ? true : catalog.lookup(path);
    if (expected === null) {
      throw new Error(`Unexpected snapshot file: ${path}`);
    }
    assertPrivateMode(stat, false, path);
    assertPrivateOwnedFile(stat, path);
    files = addSafeInteger(files, 1, "Snapshot directory file count");
  }
  return files;
}

function assertPrivateMode(
  stat: BigIntStats,
  directory: boolean,
  path: string,
): void {
  if ((stat.mode & 0o077n) !== 0n) {
    throw new Error(
      `Snapshot ${directory ? "directory" : "file"} is not private: ${path}`,
    );
  }
}

function assertPrivateOwnedFile(stat: BigIntStats, path: string): void {
  const getuid = process.getuid;
  if (
    stat.nlink !== 1n ||
    (typeof getuid === "function" && stat.uid !== BigInt(getuid()))
  ) {
    throw new Error(`Snapshot file is not singly linked and owned: ${path}`);
  }
}

async function existingRealDirectory(input: string): Promise<string> {
  const absolute = resolveNonEmpty(input);
  const stat = await lstat(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Snapshot root must be a real directory");
  }
  return await realpath(absolute);
}

async function newRootPath(input: string): Promise<string> {
  const absolute = resolveNonEmpty(input);
  await assertAbsent(absolute, "Destination root");
  const parent = dirname(absolute);
  const realParent = await existingRealDirectory(parent);
  await assertTrustedDestinationParent(realParent);
  return join(realParent, basename(absolute));
}

async function assertTrustedDestinationParent(path: string): Promise<void> {
  const stat = await lstat(path);
  const getuid = process.getuid;
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (typeof getuid === "function" && stat.uid !== getuid()) ||
    (stat.mode & 0o022) !== 0
  ) {
    throw new Error(
      "Snapshot destination parent must be owned by this user and not group/world writable",
    );
  }
}

function resolveNonEmpty(input: string): string {
  if (
    typeof input !== "string" ||
    input.trim().length === 0 ||
    input.includes("\0")
  ) {
    throw new TypeError("Snapshot path must be a non-empty filesystem path");
  }
  return resolve(input);
}

function assertDisjointRoots(left: string, right: string): void {
  const leftPrefix = left.endsWith(sep) ? left : `${left}${sep}`;
  const rightPrefix = right.endsWith(sep) ? right : `${right}${sep}`;
  if (
    left === right ||
    left.startsWith(rightPrefix) ||
    right.startsWith(leftPrefix)
  ) {
    throw new Error("Snapshot source and destination roots must be disjoint");
  }
}

async function createSiblingStaging(
  target: string,
  purpose: string,
): Promise<string> {
  const path = join(
    dirname(target),
    `.${basename(target)}.${purpose}-${randomUUID()}`,
  );
  await mkdir(path, { mode: PRIVATE_DIRECTORY_MODE });
  await chmod(path, PRIVATE_DIRECTORY_MODE);
  return path;
}

async function publishNewRoot(staging: string, target: string): Promise<void> {
  await assertAbsent(target, "Destination root");
  try {
    // The trusted, non-shared parent established by newRootPath is the
    // no-replace boundary. Concurrent complete snapshots are non-empty, so a
    // second directory rename cannot replace the first on POSIX filesystems.
    await rename(staging, target);
  } catch (error) {
    if (
      isFilesystemCode(error, "EEXIST") ||
      isFilesystemCode(error, "ENOTEMPTY") ||
      isFilesystemCode(error, "EISDIR") ||
      isFilesystemCode(error, "ENOTDIR")
    ) {
      throw new Error("Destination root already exists", { cause: error });
    }
    throw error;
  }
  await chmod(target, PRIVATE_DIRECTORY_MODE);
  await syncDirectory(dirname(target));
}

async function restoreUnexpectedClearingFile(
  clearingPath: string,
  markerPath: string,
): Promise<void> {
  if (await pathExists(markerPath)) {
    await rm(clearingPath, { force: true });
  } else {
    await rename(clearingPath, markerPath);
  }
  await syncDirectory(dirname(markerPath));
}

async function ensurePrivateParents(
  root: string,
  relativeDirectory: string,
): Promise<void> {
  if (relativeDirectory === ".") return;
  const parsed = parseManifestPath(relativeDirectory);
  let current = root;
  for (const part of parsed.split("/")) {
    current = join(current, part);
    try {
      await mkdir(current, { mode: PRIVATE_DIRECTORY_MODE });
    } catch (error) {
      if (!isFilesystemCode(error, "EEXIST")) throw error;
    }
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("Snapshot destination parent must be a real directory");
    }
    await chmod(current, PRIVATE_DIRECTORY_MODE);
  }
}

async function assertRealParentPath(
  root: string,
  relativeDirectory: string,
): Promise<void> {
  if (relativeDirectory === ".") return;
  const parsed = parseManifestPath(relativeDirectory);
  let current = root;
  for (const part of parsed.split("/")) {
    current = join(current, part);
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("Snapshot source parent must be a real directory");
    }
    if ((await realpath(current)) !== current) {
      throw new Error("Snapshot source parent must not contain symbolic links");
    }
  }
}

async function assertCanonicalDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Snapshot source parent must be a real directory");
  }
  if ((await realpath(path)) !== path) {
    throw new Error("Snapshot source parent must not contain symbolic links");
  }
}

async function assertNoSqliteSidecars(
  root: string,
  filename: string,
  label: string,
): Promise<void> {
  for (const suffix of ["-journal", "-shm", "-wal"]) {
    if (await pathExists(join(root, `${filename}${suffix}`))) {
      throw new Error(`${label} has an unexpected SQLite sidecar`);
    }
  }
}

async function syncTreeDirectories(root: string): Promise<void> {
  async function syncBottomUp(path: string): Promise<void> {
    const entries = await opendir(path);
    for await (const entry of entries) {
      if (entry.isDirectory()) await syncBottomUp(join(path, entry.name));
    }
    await syncDirectory(path);
  }
  await syncBottomUp(root);
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writePrivateFile(path: string, value: string): Promise<void> {
  const handle = await open(path, "wx", PRIVATE_FILE_MODE);
  try {
    await handle.writeFile(value, { encoding: "utf8" });
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(path, PRIVATE_FILE_MODE);
}

async function writeAll(
  handle: Awaited<ReturnType<typeof open>>,
  chunk: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const result = await handle.write(chunk, offset, chunk.byteLength - offset);
    if (result.bytesWritten <= 0)
      throw new Error("Snapshot copy made no progress");
    offset += result.bytesWritten;
  }
}

async function assertRegularNoFollow(
  path: string,
  label: string,
): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file`);
  }
  if ((await realpath(path)) !== path) {
    throw new Error(`${label} ancestry must not contain symbolic links`);
  }
}

async function assertAbsent(path: string, label: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if (isFilesystemCode(error, "ENOENT")) return;
    throw error;
  }
  throw new Error(`${label} already exists`);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isFilesystemCode(error, "ENOENT")) return false;
    throw error;
  }
}

function isFilesystemCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & { readonly code?: unknown }).code === code
  );
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function normalizedSql(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function addSafeInteger(left: number, right: number, label: string): number {
  const result = left + right;
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new Error(`${label} exceeds the safe integer range`);
  }
  return result;
}

function copyChunkSize(size: number | bigint | undefined): number {
  if (size === undefined) return COPY_CHUNK_BYTES;
  const normalized = typeof size === "bigint" ? size : BigInt(size);
  if (normalized <= 0n) return 1;
  return normalized < BigInt(COPY_CHUNK_BYTES)
    ? Number(normalized)
    : COPY_CHUNK_BYTES;
}

function assertSameManifest(
  expected: LocalSnapshotManifest,
  actual: LocalSnapshotManifest,
): void {
  if (
    expected.format !== actual.format ||
    expected.version !== actual.version ||
    expected.snapshotId !== actual.snapshotId ||
    expected.createdAt !== actual.createdAt ||
    expected.canonicalSha256 !== actual.canonicalSha256 ||
    expected.requiresProjectionReconcile !==
      actual.requiresProjectionReconcile ||
    expected.vectorRestorePolicy !== actual.vectorRestorePolicy ||
    expected.fileCount !== actual.fileCount ||
    expected.byteCount !== actual.byteCount ||
    expected.recoverySha256 !== actual.recoverySha256
  ) {
    throw new ReplacementRaceError();
  }
}

function boundedInteger(
  value: number,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(
      `${label} must be an integer from ${minimum} through ${maximum}`,
    );
  }
  return value;
}
