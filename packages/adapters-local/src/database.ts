import {
  closeSync,
  constants,
  chmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export interface LocalPersistenceOptions {
  readonly root: string;
}

export class LocalDatabase {
  readonly database: DatabaseSync;
  readonly root: string;
  readonly path: string;

  constructor(options: LocalPersistenceOptions) {
    this.root = preparePrivateDirectory(options.root);
    this.path = join(this.root, "cortex.sqlite");
    assertPrivateFilePath(this.path, true);
    this.database = new DatabaseSync(this.path, {
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
    });
    chmodSync(this.path, PRIVATE_FILE_MODE);
    assertPrivateFilePath(this.path, false);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      PRAGMA trusted_schema = OFF;
    `);
    this.secureFiles();
  }

  close(): void {
    this.secureFiles();
    this.database.close();
  }

  transaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      this.secureFiles();
      return result;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original database error.
      }
      throw error;
    }
  }

  secureFiles(): void {
    chmodIfPresent(this.path, PRIVATE_FILE_MODE);
    chmodIfPresent(`${this.path}-wal`, PRIVATE_FILE_MODE);
    chmodIfPresent(`${this.path}-shm`, PRIVATE_FILE_MODE);
  }
}

export function preparePrivateDirectory(path: string): string {
  const absolute = resolve(path);
  try {
    mkdirSync(absolute, { mode: PRIVATE_DIRECTORY_MODE });
  } catch (error) {
    if (!isFilesystemCode(error, "EEXIST")) throw error;
  }
  const descriptor = openSync(
    absolute,
    constants.O_RDONLY |
      (constants.O_DIRECTORY ?? 0) |
      (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const opened = fstatSync(descriptor);
    const named = lstatSync(absolute);
    const canonical = realpathSync(absolute);
    const canonicalStat = lstatSync(canonical);
    if (
      !opened.isDirectory() ||
      named.isSymbolicLink() ||
      opened.dev !== named.dev ||
      opened.ino !== named.ino ||
      opened.dev !== canonicalStat.dev ||
      opened.ino !== canonicalStat.ino ||
      !isOwnedByCurrentUser(opened) ||
      !isPrivateMode(opened.mode, PRIVATE_DIRECTORY_MODE)
    ) {
      throw new Error("Local persistence root is not owned and private");
    }
    return canonical;
  } finally {
    closeSync(descriptor);
  }
}

export function ensurePrivateChildDirectory(
  root: string,
  name: string,
): string {
  const path = join(root, name);
  return preparePrivateDirectory(path);
}

export function chmodPrivateFile(path: string): void {
  chmodSync(path, PRIVATE_FILE_MODE);
}

/** Reject existing links/shared files before a pathname-based SQLite open. */
export function assertPrivateFilePath(
  path: string,
  allowMissing: boolean,
): void {
  let metadata: Stats;
  try {
    metadata = lstatSync(path);
  } catch (error) {
    if (allowMissing && isFilesystemCode(error, "ENOENT")) return;
    throw error;
  }
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1 ||
    !isOwnedByCurrentUser(metadata) ||
    !isPrivateMode(metadata.mode, PRIVATE_FILE_MODE)
  ) {
    throw new Error("Local persistence file is not owned and private");
  }
}

function chmodIfPresent(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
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

function isOwnedByCurrentUser(metadata: Stats): boolean {
  return (
    typeof process.getuid !== "function" || metadata.uid === process.getuid()
  );
}

function isPrivateMode(mode: number, expected: number): boolean {
  return process.platform === "win32" || (mode & 0o777) === expected;
}

function isFilesystemCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("SQLite row must be an object");
  }
  return value as Record<string, unknown>;
}

export function requiredString(
  row: Record<string, unknown>,
  key: string,
): string {
  const value = row[key];
  if (typeof value !== "string") throw new Error(`SQLite ${key} is invalid`);
  return value;
}

export function requiredNumber(
  row: Record<string, unknown>,
  key: string,
): number {
  const value = row[key];
  if (typeof value !== "number") throw new Error(`SQLite ${key} is invalid`);
  return value;
}

export function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
}
