import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

import { scrubText } from "@memory-cortex/core";
import { cleanClaudeTranscript } from "@memory-cortex/hooks";

import { LocalHookError } from "./errors.js";

export const MAX_LOCAL_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
export const MAX_LOCAL_SESSION_SOURCE_BYTES = 2 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

export interface SecureTranscriptReadOptions {
  /** Canonical Claude project roots. Defaults include CLAUDE_CONFIG_DIR. */
  readonly allowedRoots?: readonly string[];
  readonly maxTranscriptBytes?: number;
  readonly maxSourceBytes?: number;
  /** Runs after the descriptor is verified. Useful for deterministic race tests. */
  readonly afterDescriptorOpened?: () => void | Promise<void>;
}

/**
 * Opens one Claude JSONL transcript without following its final path, verifies
 * an owner-only single-link regular file, cleans it through the shared hook
 * parser, and returns only bounded scrubbed source text.
 */
export async function readSanitizedClaudeTranscript(
  path: string,
  options: SecureTranscriptReadOptions = {},
): Promise<string> {
  const maxTranscriptBytes = boundedMaximum(
    options.maxTranscriptBytes ?? MAX_LOCAL_TRANSCRIPT_BYTES,
    MAX_LOCAL_TRANSCRIPT_BYTES,
  );
  const maxSourceBytes = boundedMaximum(
    options.maxSourceBytes ?? MAX_LOCAL_SESSION_SOURCE_BYTES,
    MAX_LOCAL_SESSION_SOURCE_BYTES,
  );
  if (!isAbsolute(path) || !path.endsWith(".jsonl")) throw refused();
  const roots = normalizeRoots(
    options.allowedRoots ?? defaultClaudeTranscriptRoots(),
  );

  let handle: FileHandle | undefined;
  try {
    const before = await lstat(path, { bigint: true });
    assertPrivateRegularFile(before, maxTranscriptBytes);
    const canonicalPath = await realpath(path);
    if (!(await hasCanonicalAncestor(canonicalPath, roots))) throw refused();
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = await handle.stat({ bigint: true });
    assertPrivateRegularFile(opened, maxTranscriptBytes);
    assertSameDescriptor(before, opened);
    await options.afterDescriptorOpened?.();

    const transcript = await cleanClaudeTranscript(
      descriptorLines(handle, Number(opened.size)),
    );
    const source = transcript.turns
      .map(
        (turn) =>
          `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`,
      )
      .join("\n\n");
    const scrubbed = scrubText(source, "body");
    if (scrubbed.quarantined) throw refused();

    const after = await handle.stat({ bigint: true });
    assertPrivateRegularFile(after, maxTranscriptBytes);
    assertStableDescriptor(opened, after);
    const finalPath = await lstat(path, { bigint: true });
    assertPrivateRegularFile(finalPath, maxTranscriptBytes);
    assertSameDescriptor(after, finalPath);
    return truncateUtf8(scrubbed.text, maxSourceBytes);
  } catch {
    throw refused();
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface DefaultClaudeTranscriptRootsOptions {
  readonly homeDirectory?: string;
  readonly claudeConfigDirectory?: string | undefined;
}

/** Roots used by Claude Code for project JSONL files, including its env override. */
export function defaultClaudeTranscriptRoots(
  options: DefaultClaudeTranscriptRootsOptions = {},
): readonly string[] {
  const homeDirectory = options.homeDirectory ?? homedir();
  const claudeConfigDirectory =
    options.claudeConfigDirectory ?? process.env["CLAUDE_CONFIG_DIR"];
  const roots = [join(homeDirectory, ".claude", "projects")];
  if (
    claudeConfigDirectory !== undefined &&
    isAbsolute(claudeConfigDirectory)
  ) {
    roots.push(join(claudeConfigDirectory, "projects"));
  }
  return Object.freeze([...new Set(roots)]);
}

async function* descriptorLines(
  handle: FileHandle,
  expectedBytes: number,
): AsyncIterable<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const buffer = Buffer.allocUnsafe(
    Math.min(READ_CHUNK_BYTES, Math.max(1, expectedBytes)),
  );
  let offset = 0;
  let pending = "";
  while (offset < expectedBytes) {
    const length = Math.min(buffer.byteLength, expectedBytes - offset);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    if (bytesRead === 0) throw refused();
    offset += bytesRead;
    pending += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline);
      yield line.endsWith("\r") ? line.slice(0, -1) : line;
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
  }
  pending += decoder.decode();
  if (pending.length > 0)
    yield pending.endsWith("\r") ? pending.slice(0, -1) : pending;
}

function assertPrivateRegularFile(
  metadata: BigIntStats,
  maximumBytes: number,
): void {
  const owner = typeof process.getuid === "function" ? process.getuid() : null;
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1n ||
    metadata.size < 0n ||
    metadata.size > BigInt(maximumBytes) ||
    (metadata.mode & 0o077n) !== 0n ||
    (owner !== null && metadata.uid !== BigInt(owner))
  ) {
    throw refused();
  }
}

function assertSameDescriptor(left: BigIntStats, right: BigIntStats): void {
  if (left.dev !== right.dev || left.ino !== right.ino) throw refused();
}

function assertStableDescriptor(left: BigIntStats, right: BigIntStats): void {
  if (
    left.dev !== right.dev ||
    left.ino !== right.ino ||
    left.size !== right.size ||
    left.mode !== right.mode ||
    left.uid !== right.uid ||
    left.nlink !== right.nlink ||
    left.mtimeNs !== right.mtimeNs ||
    left.ctimeNs !== right.ctimeNs
  ) {
    throw refused();
  }
}

async function hasCanonicalAncestor(
  canonicalPath: string,
  roots: readonly string[],
): Promise<boolean> {
  for (const root of roots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(root);
    } catch {
      continue;
    }
    const child = relative(canonicalRoot, canonicalPath);
    if (
      child.length > 0 &&
      child !== ".." &&
      !child.startsWith(`..${sep}`) &&
      !isAbsolute(child)
    ) {
      return true;
    }
  }
  return false;
}

function normalizeRoots(roots: readonly string[]): readonly string[] {
  if (
    roots.length === 0 ||
    roots.length > 32 ||
    roots.some(
      (root) =>
        typeof root !== "string" ||
        root.length === 0 ||
        root.length > 16 * 1024 ||
        !isAbsolute(root),
    )
  ) {
    throw refused();
  }
  return Object.freeze([...new Set(roots)]);
}

function boundedMaximum(value: number, hardMaximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > hardMaximum) {
    throw new RangeError("Transcript bound is invalid");
  }
  return value;
}

function truncateUtf8(value: string, maximumBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maximumBytes) return value;
  const characters = [...value];
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (
      Buffer.byteLength(characters.slice(0, middle).join(""), "utf8") <=
      maximumBytes
    ) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return characters.slice(0, low).join("");
}

function refused(): LocalHookError {
  return new LocalHookError("transcript-refused");
}
