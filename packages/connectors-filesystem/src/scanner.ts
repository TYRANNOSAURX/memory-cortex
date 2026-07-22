import { createHash } from "node:crypto";
import { constants as fsConstants, type Dirent, type Stats } from "node:fs";
import {
  lstat,
  open,
  readdir,
  realpath,
  stat,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";

import type {
  ConnectorCancellationSignal,
  ConnectorJsonValue as JsonValue,
} from "@memory-cortex/connector-sdk";

import type { NormalizedFilesystemConfig } from "./config.js";
import { FilesystemConnectorError, filesystemError } from "./errors.js";
import type {
  FilesystemExclusionReason,
  FilesystemSourcePreview,
  FilesystemSourcePreviewRoot,
} from "./types.js";

export interface ResolvedRoot {
  readonly requestedPath: string;
  readonly canonicalPath: string;
  readonly device: string;
}

export interface ScannedFile {
  readonly rootIndex: number;
  readonly relativePath: string;
  readonly canonicalPath: string;
  readonly externalId: string;
  readonly contentHash: string;
  readonly size: number;
  readonly modifiedMs: number;
}

export interface ScanResult {
  readonly roots: readonly ResolvedRoot[];
  readonly files: readonly ScannedFile[];
  readonly countsByRoot: readonly number[];
}

interface EnumeratedFile {
  readonly rootIndex: number;
  readonly relativePath: string;
  readonly candidatePath: string;
  readonly size: number;
}

interface Enumeration {
  readonly roots: readonly ResolvedRoot[];
  readonly files: readonly EnumeratedFile[];
  readonly previews: readonly FilesystemSourcePreviewRoot[];
}

const REASON_KEYS: readonly FilesystemExclusionReason[] = [
  "denied-path",
  "not-regular-file",
  "outside-root",
  "size-limit",
  "symlink",
  "unsupported-extension",
];

export async function previewSources(
  config: NormalizedFilesystemConfig,
  cancellation?: ConnectorCancellationSignal,
): Promise<FilesystemSourcePreview> {
  assertActive(cancellation);
  const enumeration = await enumerate(config, cancellation);
  assertActive(cancellation);
  const fingerprint = policyFingerprint(config, enumeration.roots);
  return deepFreeze({
    policyFingerprint: fingerprint,
    roots: enumeration.previews,
    policy: {
      extensions: config.extensions,
      maxFileBytes: config.maxFileBytes,
      maxFiles: config.maxFiles,
      maxTotalBytes: config.maxTotalBytes,
      deniedPathSegments: config.deniedPathSegments,
      deniedFileNames: config.deniedFileNames,
    },
  });
}

export async function scanSources(
  config: NormalizedFilesystemConfig,
  cancellation?: ConnectorCancellationSignal,
): Promise<ScanResult> {
  assertActive(cancellation);
  const enumeration = await enumerate(config, cancellation);
  assertActive(cancellation);
  const fingerprint = policyFingerprint(config, enumeration.roots);
  if (
    config.consent === undefined ||
    config.consent.policyFingerprint !== fingerprint
  ) {
    throw filesystemError("permission-denied", false, "consent-required");
  }
  const files: ScannedFile[] = [];
  const countsByRoot = enumeration.roots.map(() => 0);
  let totalBytes = 0;
  for (const candidate of enumeration.files) {
    assertActive(cancellation);
    const root = enumeration.roots[candidate.rootIndex];
    if (root === undefined) throw filesystemError("response-invalid", false);
    const read = await protectedRead(
      candidate,
      root,
      config.maxFileBytes,
      cancellation,
    );
    assertActive(cancellation);
    validateText(read.bytes);
    totalBytes += read.bytes.byteLength;
    if (totalBytes > config.maxTotalBytes) {
      throw filesystemError("response-too-large", false, "scan-limit");
    }
    countsByRoot[candidate.rootIndex] =
      (countsByRoot[candidate.rootIndex] ?? 0) + 1;
    files.push(
      Object.freeze({
        rootIndex: candidate.rootIndex,
        relativePath: candidate.relativePath,
        canonicalPath: read.canonicalPath,
        externalId: sha256(
          `${config.source}\u0000${root.canonicalPath}\u0000${candidate.relativePath}`,
        ),
        contentHash: sha256(read.bytes),
        size: read.bytes.byteLength,
        modifiedMs: read.stats.mtimeMs,
      }),
    );
  }
  return deepFreeze({ roots: enumeration.roots, files, countsByRoot });
}

export async function readScannedFile(
  file: ScannedFile,
  root: ResolvedRoot,
  maxFileBytes: number,
  cancellation?: ConnectorCancellationSignal,
): Promise<string> {
  assertActive(cancellation);
  const read = await protectedRead(
    {
      rootIndex: file.rootIndex,
      relativePath: file.relativePath,
      candidatePath: file.canonicalPath,
      size: file.size,
    },
    root,
    maxFileBytes,
    cancellation,
  );
  assertActive(cancellation);
  if (sha256(read.bytes) !== file.contentHash) {
    throw filesystemError("response-invalid", true, "source-raced");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
  } catch {
    throw filesystemError("response-invalid", false);
  }
}

export function policyFingerprint(
  config: NormalizedFilesystemConfig,
  roots: readonly ResolvedRoot[],
): string {
  const value: JsonValue = {
    formatVersion: 1,
    roots: roots.map((root) => root.canonicalPath),
    extensions: [...config.extensions],
    deniedPathSegments: [...config.deniedPathSegments],
    deniedFileNames: [...config.deniedFileNames],
    maxFileBytes: config.maxFileBytes,
    maxFiles: config.maxFiles,
    maxTotalBytes: config.maxTotalBytes,
  };
  return sha256(JSON.stringify(value));
}

async function enumerate(
  config: NormalizedFilesystemConfig,
  cancellation?: ConnectorCancellationSignal,
): Promise<Enumeration> {
  assertActive(cancellation);
  const roots = await resolveRoots(config.allowedRoots, cancellation);
  assertActive(cancellation);
  const files: EnumeratedFile[] = [];
  const previews: FilesystemSourcePreviewRoot[] = [];
  let totalBytes = 0;
  for (let rootIndex = 0; rootIndex < roots.length; rootIndex += 1) {
    assertActive(cancellation);
    const root = roots[rootIndex];
    if (root === undefined) throw filesystemError("response-invalid", false);
    const excluded = blankReasons();
    const samples: string[] = [];
    let includedFiles = 0;
    let includedBytes = 0;
    const pending = [root.canonicalPath];
    while (pending.length > 0) {
      assertActive(cancellation);
      const directory = pending.pop();
      if (directory === undefined) break;
      let children: Dirent[];
      try {
        children = await protectedReadDirectory(
          directory,
          root.canonicalPath,
          cancellation,
        );
      } catch (error) {
        if (error instanceof FilesystemConnectorError) throw error;
        throw filesystemError("provider-unavailable", true, "root-unavailable");
      }
      children.sort((left, right) => left.name.localeCompare(right.name, "en"));
      for (const child of children) {
        assertActive(cancellation);
        const relativePath = path.relative(
          root.canonicalPath,
          path.join(directory, child.name),
        );
        if (!withinRoot(relativePath) || relativePath.includes("\u0000")) {
          excluded["outside-root"] += 1;
          continue;
        }
        if (denied(relativePath, config)) {
          excluded["denied-path"] += 1;
          continue;
        }
        if (child.isSymbolicLink()) {
          excluded.symlink += 1;
          continue;
        }
        const candidatePath = path.join(root.canonicalPath, relativePath);
        if (child.isDirectory()) {
          pending.push(candidatePath);
          continue;
        }
        if (!child.isFile()) {
          excluded["not-regular-file"] += 1;
          continue;
        }
        if (
          !config.extensions.includes(path.extname(child.name).toLowerCase())
        ) {
          excluded["unsupported-extension"] += 1;
          continue;
        }
        let metadata: Stats;
        try {
          metadata = await lstat(candidatePath);
          assertActive(cancellation);
        } catch (error) {
          if (error instanceof FilesystemConnectorError) throw error;
          throw filesystemError("provider-unavailable", true, "source-raced");
        }
        if (metadata.isSymbolicLink()) {
          excluded.symlink += 1;
          continue;
        }
        if (!metadata.isFile()) {
          excluded["not-regular-file"] += 1;
          continue;
        }
        if (metadata.size > config.maxFileBytes) {
          excluded["size-limit"] += 1;
          continue;
        }
        includedFiles += 1;
        includedBytes += metadata.size;
        totalBytes += metadata.size;
        if (
          includedFiles > config.maxFiles ||
          files.length + 1 > config.maxFiles ||
          totalBytes > config.maxTotalBytes
        ) {
          throw filesystemError("response-too-large", false, "scan-limit");
        }
        if (samples.length < config.maxPreviewSamples)
          samples.push(relativePath);
        files.push({
          rootIndex,
          relativePath,
          candidatePath,
          size: metadata.size,
        });
      }
    }
    previews.push(
      deepFreeze({
        requestedPath: root.requestedPath,
        canonicalPath: root.canonicalPath,
        device: root.device,
        includedFiles,
        includedBytes,
        excluded,
        samples,
      }),
    );
  }
  files.sort(
    (left, right) =>
      left.rootIndex - right.rootIndex ||
      left.relativePath.localeCompare(right.relativePath, "en"),
  );
  return deepFreeze({ roots, files, previews });
}

async function protectedReadDirectory(
  directory: string,
  root: string,
  cancellation?: ConnectorCancellationSignal,
): Promise<Dirent[]> {
  assertActive(cancellation);
  const beforePath = await realpath(directory);
  assertActive(cancellation);
  if (beforePath !== root) assertCanonicalFile(beforePath, root);
  const before = await lstat(beforePath);
  assertActive(cancellation);
  if (!before.isDirectory() || before.isSymbolicLink()) {
    throw filesystemError("response-invalid", true, "source-raced");
  }
  const children = await readdir(directory, { withFileTypes: true });
  assertActive(cancellation);
  const afterPath = await realpath(directory);
  assertActive(cancellation);
  if (afterPath !== root) assertCanonicalFile(afterPath, root);
  const after = await lstat(afterPath);
  assertActive(cancellation);
  if (
    !after.isDirectory() ||
    after.isSymbolicLink() ||
    after.dev !== before.dev ||
    after.ino !== before.ino
  ) {
    throw filesystemError("response-invalid", true, "source-raced");
  }
  return children;
}

async function resolveRoots(
  paths: readonly string[],
  cancellation?: ConnectorCancellationSignal,
): Promise<ResolvedRoot[]> {
  const roots: ResolvedRoot[] = [];
  for (const requestedPath of paths) {
    assertActive(cancellation);
    try {
      const canonicalPath = await realpath(requestedPath);
      assertActive(cancellation);
      const metadata = await stat(canonicalPath);
      assertActive(cancellation);
      if (
        !metadata.isDirectory() ||
        path.parse(canonicalPath).root === canonicalPath
      ) {
        throw filesystemError("configuration-invalid", false);
      }
      roots.push(
        Object.freeze({
          requestedPath,
          canonicalPath,
          device: String(metadata.dev),
        }),
      );
    } catch (error) {
      if (error instanceof Error && error.name === "FilesystemConnectorError") {
        throw error;
      }
      throw filesystemError("provider-unavailable", true, "root-unavailable");
    }
  }
  roots.sort((left, right) =>
    left.canonicalPath.localeCompare(right.canonicalPath, "en"),
  );
  for (let index = 0; index < roots.length; index += 1) {
    const root = roots[index];
    if (root === undefined)
      throw filesystemError("configuration-invalid", false);
    for (let candidateIndex = 0; candidateIndex < index; candidateIndex += 1) {
      const candidate = roots[candidateIndex];
      if (
        candidate !== undefined &&
        (root.canonicalPath === candidate.canonicalPath ||
          isPathInside(root.canonicalPath, candidate.canonicalPath) ||
          isPathInside(candidate.canonicalPath, root.canonicalPath))
      ) {
        throw filesystemError("configuration-invalid", false);
      }
    }
  }
  return roots;
}

async function protectedRead(
  file: EnumeratedFile,
  root: ResolvedRoot,
  maxFileBytes: number,
  cancellation?: ConnectorCancellationSignal,
): Promise<{
  readonly bytes: Uint8Array;
  readonly canonicalPath: string;
  readonly stats: Stats;
}> {
  if (!Number.isSafeInteger(fsConstants.O_NOFOLLOW)) {
    throw filesystemError("configuration-invalid", false);
  }
  let handle: FileHandle | undefined;
  try {
    assertActive(cancellation);
    const beforePath = await realpath(file.candidatePath);
    assertActive(cancellation);
    assertCanonicalFile(beforePath, root.canonicalPath);
    const before = await lstat(beforePath);
    assertActive(cancellation);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw filesystemError("response-invalid", true, "source-raced");
    }
    handle = await open(
      file.candidatePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
    assertActive(cancellation);
    const opened = await handle.stat();
    assertActive(cancellation);
    if (
      !opened.isFile() ||
      opened.size > maxFileBytes ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    ) {
      throw filesystemError("response-invalid", true, "source-raced");
    }
    const afterPath = await realpath(file.candidatePath);
    assertActive(cancellation);
    assertCanonicalFile(afterPath, root.canonicalPath);
    const after = await lstat(afterPath);
    assertActive(cancellation);
    if (after.dev !== opened.dev || after.ino !== opened.ino) {
      throw filesystemError("response-invalid", true, "source-raced");
    }
    const bytes = new Uint8Array(opened.size);
    let offset = 0;
    while (offset < bytes.byteLength) {
      assertActive(cancellation);
      const result = await handle.read(
        bytes,
        offset,
        bytes.byteLength - offset,
        offset,
      );
      assertActive(cancellation);
      if (result.bytesRead === 0) {
        throw filesystemError("response-invalid", true, "source-raced");
      }
      offset += result.bytesRead;
    }
    const final = await handle.stat();
    assertActive(cancellation);
    if (
      final.size !== opened.size ||
      final.mtimeMs !== opened.mtimeMs ||
      final.dev !== opened.dev ||
      final.ino !== opened.ino
    ) {
      throw filesystemError("response-invalid", true, "source-raced");
    }
    return { bytes, canonicalPath: afterPath, stats: final };
  } catch (error) {
    if (error instanceof Error && error.name === "FilesystemConnectorError") {
      throw error;
    }
    throw filesystemError("response-invalid", true, "source-raced");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function assertActive(cancellation?: ConnectorCancellationSignal): void {
  if (cancellation?.cancelled === true) {
    throw filesystemError("cancelled", false);
  }
}

function denied(
  relativePath: string,
  config: NormalizedFilesystemConfig,
): boolean {
  const segments = relativePath.split(path.sep);
  return segments.some((segment, index) => {
    const lower = segment.toLowerCase();
    return (
      config.deniedPathSegments.includes(lower) ||
      (index === segments.length - 1 &&
        (config.deniedFileNames.includes(lower) ||
          lower === ".env" ||
          lower.startsWith(".env.")))
    );
  });
}

function assertCanonicalFile(candidate: string, root: string): void {
  if (!isPathInside(candidate, root)) {
    throw filesystemError("permission-denied", false);
  }
}

function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return withinRoot(relative) && relative.length > 0;
}

function withinRoot(relative: string): boolean {
  return (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`)
  );
}

function blankReasons(): Record<FilesystemExclusionReason, number> {
  return Object.fromEntries(REASON_KEYS.map((key) => [key, 0])) as Record<
    FilesystemExclusionReason,
    number
  >;
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function validateText(bytes: Uint8Array): void {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\u0000")) {
      throw filesystemError("response-invalid", false);
    }
  } catch (error) {
    if (error instanceof FilesystemConnectorError) throw error;
    throw filesystemError("response-invalid", false);
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
