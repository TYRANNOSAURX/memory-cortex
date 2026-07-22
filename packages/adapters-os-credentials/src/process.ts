import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { credentialUnavailable } from "./errors.js";

const MAX_CAPTURE_BYTES = 64 * 1_024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;

export interface ChildProcessRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin?: Uint8Array | undefined;
}

export interface ChildProcessResult {
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr?: Uint8Array | undefined;
  readonly stdoutTruncated?: boolean | undefined;
  readonly stderrTruncated?: boolean | undefined;
}

export interface ChildProcessRunner {
  run(request: ChildProcessRequest): Promise<ChildProcessResult>;
}

export interface NodeChildProcessRunnerOptions {
  readonly timeoutMs?: number | undefined;
}

export class NodeChildProcessRunner implements ChildProcessRunner {
  readonly #timeoutMs: number;

  constructor(options: NodeChildProcessRunnerOptions = {}) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > MAX_TIMEOUT_MS
    )
      throw credentialUnavailable();
    this.#timeoutMs = timeoutMs;
  }

  async run(request: ChildProcessRequest): Promise<ChildProcessResult> {
    return new Promise((resolve, reject) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let settled = false;
      let timeoutTimer: NodeJS.Timeout | undefined;

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(request.command, [...request.args], {
          // A new session prevents terminal-aware credential tools from reading
          // the invoking terminal instead of the private stdin pipe.
          detached: process.platform !== "win32",
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch {
        reject(credentialUnavailable());
        return;
      }

      const clearTimer = (): void => {
        if (timeoutTimer === undefined) return;
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      };

      const rejectUnavailable = (terminate: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        if (terminate) killChildProcess(child);
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        wipeChunks(stdoutChunks);
        wipeChunks(stderrChunks);
        reject(credentialUnavailable());
      };

      child.stdout.on("data", (chunk: Buffer) => {
        if (settled) {
          chunk.fill(0);
          return;
        }
        if (stdoutBytes + chunk.byteLength > MAX_CAPTURE_BYTES) {
          stdoutTruncated = true;
          chunk.fill(0);
          killChildProcess(child);
          return;
        }
        stdoutBytes += chunk.byteLength;
        stdoutChunks.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (settled) {
          chunk.fill(0);
          return;
        }
        if (stderrBytes + chunk.byteLength > MAX_CAPTURE_BYTES) {
          stderrTruncated = true;
          chunk.fill(0);
          killChildProcess(child);
          return;
        }
        stderrBytes += chunk.byteLength;
        stderrChunks.push(chunk);
      });
      child.once("error", () => rejectUnavailable(false));
      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimer();
        const stdout = copyAndWipe(stdoutChunks, stdoutBytes);
        const stderr = copyAndWipe(stderrChunks, stderrBytes);
        resolve({
          exitCode: code ?? 1,
          stdout,
          stderr,
          stdoutTruncated,
          stderrTruncated,
        });
      });

      child.stdin.on("error", () => {
        // EPIPE is expected when the child exits before consuming all input.
      });
      timeoutTimer = setTimeout(() => rejectUnavailable(true), this.#timeoutMs);
      timeoutTimer.unref();

      try {
        if (request.stdin === undefined) child.stdin.end();
        else child.stdin.end(request.stdin);
      } catch {
        rejectUnavailable(true);
      }
    });
  }
}

function killChildProcess(child: ChildProcessWithoutNullStreams): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // The process may have exited or failed to form a new process group.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // The child may already have exited. Settlement does not depend on close.
  }
}

function copyAndWipe(chunks: Buffer[], bytes: number): Uint8Array {
  const combined = Buffer.concat(chunks, bytes);
  const copy = Uint8Array.from(combined);
  combined.fill(0);
  wipeChunks(chunks);
  return copy;
}

function wipeChunks(chunks: Buffer[]): void {
  for (const chunk of chunks) chunk.fill(0);
  chunks.length = 0;
}
