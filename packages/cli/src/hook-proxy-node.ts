import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";

import { scrubText } from "@memory-cortex/core";
import { cleanClaudeTranscript } from "@memory-cortex/hooks";

import type { PersistentCredentialPort } from "./cloudflare-driver.js";
import { runtimeSpace, type InstalledRuntimeConfig } from "./runtime-config.js";
import type { SessionSpoolEnqueuePort } from "./session-spool.js";

const MAX_INPUT_BYTES = 2 * 1_024 * 1_024;
const MAX_TRANSCRIPT_BYTES = 512 * 1_024;
const MAX_OUTPUT_BYTES = 16 * 1_024;
const RETRIEVAL_TIMEOUT_MS = 1_500;
const SESSION_END_DEADLINE_MS = 500;

/** Fail-open Node entrypoint for the four installed Claude Code hooks. */
export async function runNodeHookProxy(options: {
  readonly config: InstalledRuntimeConfig;
  readonly spaceKey: string;
  readonly credentials: PersistentCredentialPort;
  readonly input: Readable;
  readonly output: Writable;
  readonly error: Writable;
  readonly fetch: typeof globalThis.fetch;
  readonly sessionSpool?: SessionSpoolEnqueuePort | undefined;
  readonly onSessionQueued?: (() => void) | undefined;
  readonly now?: (() => Date) | undefined;
}): Promise<void> {
  try {
    const sanitized = sanitizeHookInput(
      await readBounded(options.input, MAX_INPUT_BYTES),
    );
    if (sanitized === null) return;
    const space = runtimeSpace(options.config, options.spaceKey);
    if (
      sanitized.event === "SessionEnd" &&
      options.config.profile === "exact-only"
    )
      return;
    const sessionEnd = sanitized.event === "SessionEnd";
    if (sessionEnd) {
      if (options.sessionSpool === undefined)
        throw new TypeError("Session spool unavailable");
      const queued = await withinDeadline(
        queueSessionEnd(
          options.sessionSpool,
          sanitized.raw,
          sanitized.transcriptPath,
          options.spaceKey,
          options.now,
        ),
        SESSION_END_DEADLINE_MS,
      );
      if (queued) {
        try {
          options.onSessionQueued?.();
        } catch {
          // The durable scheduler remains the recovery path.
        }
      }
      return;
    }
    const credentialKey = space.credentialKeys.interactive;
    if (credentialKey === undefined)
      throw new TypeError("Credential unavailable");
    const credential = await options.credentials.get(credentialKey);
    try {
      const parsed = parseAccessCredential(credential);
      const endpoint = new URL(options.config.endpoint);
      endpoint.pathname = "/hooks/v1/execute";
      endpoint.search = "";
      const response = await options.fetch(endpoint, {
        method: "POST",
        redirect: "manual",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "CF-Access-Client-ID": parsed.clientId,
          "CF-Access-Client-Secret": parsed.clientSecret,
        },
        body: sanitized.serialized,
        signal: AbortSignal.timeout(RETRIEVAL_TIMEOUT_MS),
      });
      if (response.status !== 200) throw new TypeError("Hook unavailable");
      const responseBody = await response.text();
      if (Buffer.byteLength(responseBody, "utf8") > MAX_OUTPUT_BYTES)
        throw new TypeError("Hook output oversized");
      const value = JSON.parse(responseBody) as unknown;
      if (
        !record(value) ||
        value["format"] !== "memory-cortex/hook-result" ||
        value["version"] !== 1 ||
        typeof value["stdout"] !== "string" ||
        Buffer.byteLength(value["stdout"], "utf8") > 8 * 1_024 ||
        Object.keys(value).length !== 3
      )
        throw new TypeError("Hook result invalid");
      if (value["stdout"].length > 0) options.output.write(value["stdout"]);
    } finally {
      credential.fill(0);
    }
  } catch {
    // Hooks are required to fail open and emit only a fixed diagnostic.
    options.error.write("[memory-cortex] hook-unavailable\n");
  }
}

async function readBounded(input: Readable, maximum: number): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as Uint8Array);
    bytes += buffer.byteLength;
    if (bytes > maximum) throw new TypeError("Hook input oversized");
    chunks.push(buffer);
  }
  return new TextDecoder("utf8", { fatal: true }).decode(
    Buffer.concat(chunks, bytes),
  );
}

function parseAccessCredential(bytes: Uint8Array) {
  const value = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(bytes),
  ) as unknown;
  if (
    !record(value) ||
    typeof value["clientId"] !== "string" ||
    typeof value["clientSecret"] !== "string" ||
    !safe(value["clientId"]) ||
    !safe(value["clientSecret"])
  )
    throw new TypeError("Credential invalid");
  return { clientId: value["clientId"], clientSecret: value["clientSecret"] };
}

function sanitizeHookInput(serialized: string): {
  readonly event:
    "PreCompact" | "SessionEnd" | "SessionStart" | "UserPromptSubmit";
  readonly serialized: string;
  readonly raw: Readonly<Record<string, unknown>>;
  readonly transcriptPath: string;
} | null {
  const raw = JSON.parse(serialized) as unknown;
  if (!record(raw)) return null;
  const transcriptPath = raw["transcript_path"];
  if (typeof transcriptPath !== "string") return null;
  const event = raw["hook_event_name"];
  if (
    event !== "PreCompact" &&
    event !== "SessionEnd" &&
    event !== "SessionStart" &&
    event !== "UserPromptSubmit"
  )
    return null;
  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") {
      const result = scrubText(value, "body");
      if (result.quarantined) throw new TypeError("Hook input quarantined");
      return result.text;
    }
    if (Array.isArray(value)) return value.map((item) => scrub(item));
    if (!record(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, scrub(nested)]),
    );
  };
  try {
    const sanitized = scrub(raw);
    if (!record(sanitized)) return null;
    const output = JSON.stringify(sanitized);
    return Buffer.byteLength(output, "utf8") <= MAX_INPUT_BYTES
      ? { event, raw: sanitized, serialized: output, transcriptPath }
      : null;
  } catch {
    return null;
  }
}

async function queueSessionEnd(
  spool: SessionSpoolEnqueuePort,
  hook: Readonly<Record<string, unknown>>,
  transcriptPath: string,
  spaceKey: string,
  now?: (() => Date) | undefined,
): Promise<boolean> {
  const sessionId = hook["session_id"];
  if (typeof sessionId !== "string") throw new TypeError("Hook input invalid");
  const source = await readTranscriptFile(transcriptPath);
  const transcript = await cleanClaudeTranscript(lines(source), {
    maxCharacters: MAX_TRANSCRIPT_BYTES,
    maxLineCharacters: MAX_TRANSCRIPT_BYTES,
    maxLines: 100_000,
    maxTurns: 10_000,
  });
  if (transcript.userTurns === 0) return false;
  const normalized = transcript.turns
    .map(
      ({ role, text }) => `${role === "user" ? "User" : "Assistant"}: ${text}`,
    )
    .join("\n\n");
  const observedAt = (now ?? (() => new Date()))().toISOString();
  await spool.enqueue({
    spaceKey,
    sessionId,
    observedAt,
    sourceText: normalized,
  });
  return true;
}

async function withinDeadline<T>(
  operation: Promise<T>,
  milliseconds: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new TypeError("Hook deadline exceeded")),
          milliseconds,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function readTranscriptFile(
  path: string,
  testing: {
    readonly maxReadBytes?: number | undefined;
    readonly afterFirstRead?: (() => Promise<void>) | undefined;
  } = {},
): Promise<string> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = await handle.stat();
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      (uid !== null && before.uid !== uid) ||
      (before.mode & 0o022) !== 0 ||
      before.size > MAX_TRANSCRIPT_BYTES
    )
      throw new TypeError("Transcript unavailable");
    const buffer = Buffer.alloc(MAX_TRANSCRIPT_BYTES + 1);
    const maxReadBytes = testing.maxReadBytes ?? buffer.byteLength;
    if (
      !Number.isSafeInteger(maxReadBytes) ||
      maxReadBytes < 1 ||
      maxReadBytes > buffer.byteLength
    )
      throw new TypeError("Transcript unavailable");
    let offset = 0;
    let first = true;
    while (offset < buffer.byteLength) {
      const read = await handle.read(
        buffer,
        offset,
        Math.min(buffer.byteLength - offset, maxReadBytes),
        offset,
      );
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
      if (first) {
        first = false;
        await testing.afterFirstRead?.();
      }
    }
    if (offset > MAX_TRANSCRIPT_BYTES)
      throw new TypeError("Transcript unavailable");
    const after = await handle.stat();
    if (
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.nlink !== before.nlink ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      offset !== before.size
    )
      throw new TypeError("Transcript unavailable");
    return new TextDecoder("utf8", { fatal: true }).decode(
      buffer.subarray(0, offset),
    );
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function* lines(source: string): AsyncIterable<string> {
  let start = 0;
  for (let index = 0; index <= source.length; index += 1) {
    if (index === source.length || source[index] === "\n") {
      yield source.slice(start, index).replace(/\r$/u, "");
      start = index + 1;
    }
  }
}

function safe(value: string): boolean {
  return (
    value.length >= 8 &&
    value.length <= 4096 &&
    ![...value].some((character) => character.charCodeAt(0) <= 31)
  );
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
