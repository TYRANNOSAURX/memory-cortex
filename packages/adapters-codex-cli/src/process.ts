import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import process from "node:process";
import { Buffer } from "node:buffer";
import { ProcessBoundaryError } from "./errors.js";

export interface ProcessRunRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: string;
  readonly maxStdinBytes: number;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly timeoutMs: number;
  readonly killGraceMs: number;
  readonly signal?: AbortSignal;
}

export interface ProcessRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly outputLimitExceeded: boolean;
}

export interface ProcessRunner {
  run(request: ProcessRunRequest): Promise<ProcessRunResult>;
}

type StopReason = "aborted" | "output-limit" | "timeout";

function byteLength(chunks: readonly Buffer[]): number {
  return chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
}

function captureBounded(
  chunks: Buffer[],
  chunk: Buffer,
  limit: number,
): boolean {
  const current = byteLength(chunks);
  if (current >= limit) return chunk.byteLength > 0;
  const remaining = limit - current;
  chunks.push(chunk.subarray(0, remaining));
  return chunk.byteLength > remaining;
}

/** Node 22 direct-spawn runner. It never invokes a shell. */
export class NodeProcessRunner implements ProcessRunner {
  async run(request: ProcessRunRequest): Promise<ProcessRunResult> {
    const stdin = Buffer.from(request.stdin, "utf8");
    if (stdin.byteLength > request.maxStdinBytes) {
      throw new ProcessBoundaryError("stdin-too-large");
    }

    if (request.signal?.aborted === true) {
      return {
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: true,
        outputLimitExceeded: false,
      };
    }

    return await new Promise<ProcessRunResult>((resolve, reject) => {
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stopReason: StopReason | undefined;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let hardStopTimer: NodeJS.Timeout | undefined;

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(request.command, [...request.args], {
          cwd: request.cwd,
          detached: process.platform !== "win32",
          env: { ...request.env, NO_COLOR: "1" },
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch {
        reject(new ProcessBoundaryError("spawn-failed"));
        return;
      }

      const clearTimers = (): void => {
        clearTimeout(timeoutTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (hardStopTimer !== undefined) clearTimeout(hardStopTimer);
        request.signal?.removeEventListener("abort", onAbort);
      };

      const finish = (
        exitCode: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve({
          exitCode,
          signal,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
          timedOut: stopReason === "timeout",
          aborted: stopReason === "aborted",
          outputLimitExceeded: stopReason === "output-limit",
        });
      };

      const signalChild = (signal: NodeJS.Signals): void => {
        try {
          if (process.platform !== "win32" && child.pid !== undefined) {
            process.kill(-child.pid, signal);
          } else {
            child.kill(signal);
          }
        } catch {
          // The child may already have exited. The close event remains authoritative.
        }
      };

      const stop = (reason: StopReason): void => {
        if (stopReason !== undefined || settled) return;
        stopReason = reason;
        signalChild("SIGTERM");
        killTimer = setTimeout(
          () => signalChild("SIGKILL"),
          request.killGraceMs,
        );
        killTimer.unref();
        hardStopTimer = setTimeout(
          () => finish(null, "SIGKILL"),
          request.killGraceMs + 1_000,
        );
        hardStopTimer.unref();
      };

      const onAbort = (): void => stop("aborted");
      request.signal?.addEventListener("abort", onAbort, { once: true });

      const timeoutTimer = setTimeout(() => stop("timeout"), request.timeoutMs);
      timeoutTimer.unref();

      child.stdout.on("data", (value: Buffer | string) => {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        if (captureBounded(stdout, chunk, request.maxStdoutBytes)) {
          stop("output-limit");
        }
      });
      child.stderr.on("data", (value: Buffer | string) => {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        if (captureBounded(stderr, chunk, request.maxStderrBytes)) {
          stop("output-limit");
        }
      });
      child.once("error", () => {
        if (settled) return;
        settled = true;
        clearTimers();
        reject(new ProcessBoundaryError("spawn-failed"));
      });
      child.once("close", finish);

      child.stdin.on("error", () => {
        // EPIPE is expected when a child exits or is cancelled before consuming input.
      });
      child.stdin.end(stdin);
    });
  }
}
