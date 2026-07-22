import type { JsonRpcFailure } from "../types.js";
import type { TrustedInvocationContext } from "../types.js";
import type {
  McpMessageEngine,
  TransportDiagnostic,
  TransportDiagnosticSink,
} from "./types.js";

export interface StdioOutput {
  /** Mirrors Node Writable.write: false means waitForDrain before continuing. */
  write(chunk: string): boolean;
  waitForDrain(): Promise<void>;
}

export interface StdioTransportOptions {
  readonly input: AsyncIterable<Uint8Array>;
  readonly output: StdioOutput;
  readonly diagnostics: TransportDiagnosticSink;
  /** Trusted local composition callback; it receives no client-authored data. */
  readonly createInvocation: () =>
    TrustedInvocationContext | Promise<TrustedInvocationContext>;
  readonly maxLineBytes?: number;
}

const DEFAULT_MAX_LINE_BYTES = 1_048_576;
const MIN_LINE_BYTES = 1_024;
const MAX_LINE_BYTES = 4_194_304;

function parseFailure(): JsonRpcFailure {
  return {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32700, message: "Parse error" },
  };
}

async function report(
  sink: TransportDiagnosticSink,
  diagnostic: TransportDiagnostic,
): Promise<void> {
  try {
    await sink.report(diagnostic);
  } catch {
    // Diagnostics must never take down the protocol channel.
  }
}

async function writeMessage(
  output: StdioOutput,
  value: unknown,
): Promise<void> {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError("Invalid protocol response");
  const ready = output.write(`${encoded}\n`);
  if (!ready) await output.waitForDrain();
}

function decodeLine(chunks: readonly Uint8Array[], bytes: number): string {
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(joined);
  return decoded.endsWith("\r") ? decoded.slice(0, -1) : decoded;
}

/**
 * Runs one direct local MCP connection. The injected output is the only stdout
 * seam; diagnostics are fixed machine codes for an injected stderr adapter.
 */
export async function runStdioTransport(
  engine: McpMessageEngine,
  options: StdioTransportOptions,
): Promise<void> {
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  if (
    !Number.isSafeInteger(maxLineBytes) ||
    maxLineBytes < MIN_LINE_BYTES ||
    maxLineBytes > MAX_LINE_BYTES
  ) {
    throw new TypeError(
      `maxLineBytes must be between ${MIN_LINE_BYTES} and ${MAX_LINE_BYTES}`,
    );
  }

  let chunks: Uint8Array[] = [];
  let lineBytes = 0;
  let discarding = false;

  const processLine = async (): Promise<boolean> => {
    let line: string;
    try {
      line = decodeLine(chunks, lineBytes);
    } catch {
      await report(options.diagnostics, {
        severity: "warning",
        code: "stdio_invalid_utf8",
      });
      try {
        await writeMessage(options.output, parseFailure());
      } catch {
        await report(options.diagnostics, {
          severity: "error",
          code: "stdio_output_failed",
        });
        return false;
      }
      return true;
    }

    let input: unknown;
    try {
      input = JSON.parse(line) as unknown;
    } catch {
      input = undefined;
    }
    let response: unknown | null;
    try {
      if (input === undefined) response = parseFailure();
      else {
        const invocation =
          recordWithId(input) === true
            ? await options.createInvocation()
            : undefined;
        response = await engine.handle(input, invocation);
      }
    } catch {
      response = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: "Internal error" },
      };
    }
    if (response === null) return true;
    if (!isJsonRpcResponse(response)) {
      response = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: "Internal error" },
      };
    }
    try {
      await writeMessage(options.output, response);
      return true;
    } catch {
      await report(options.diagnostics, {
        severity: "error",
        code: "stdio_output_failed",
      });
      return false;
    }
  };

  try {
    for await (const incoming of options.input) {
      let start = 0;
      for (let index = 0; index < incoming.byteLength; index += 1) {
        if (incoming[index] !== 0x0a) continue;
        if (!discarding) {
          const segment = incoming.slice(start, index);
          lineBytes += segment.byteLength;
          if (lineBytes <= maxLineBytes) chunks.push(segment);
          else {
            await report(options.diagnostics, {
              severity: "warning",
              code: "stdio_line_oversized",
            });
            discarding = true;
          }
        }
        if (!discarding && !(await processLine())) return;
        chunks = [];
        lineBytes = 0;
        discarding = false;
        start = index + 1;
      }
      if (start < incoming.byteLength && !discarding) {
        const remainder = incoming.slice(start);
        lineBytes += remainder.byteLength;
        if (lineBytes <= maxLineBytes) chunks.push(remainder);
        else {
          chunks = [];
          await report(options.diagnostics, {
            severity: "warning",
            code: "stdio_line_oversized",
          });
          discarding = true;
        }
      }
    }
  } catch {
    await report(options.diagnostics, {
      severity: "error",
      code: "stdio_input_failed",
    });
    return;
  }

  if (discarding || lineBytes > 0) {
    await report(options.diagnostics, {
      severity: "warning",
      code: "stdio_incomplete_line",
    });
  }
}

function recordWithId(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, "id")
  );
}

function isJsonRpcResponse(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate["jsonrpc"] === "2.0" &&
    Object.prototype.hasOwnProperty.call(candidate, "id") &&
    Object.prototype.hasOwnProperty.call(candidate, "result") !==
      Object.prototype.hasOwnProperty.call(candidate, "error")
  );
}
