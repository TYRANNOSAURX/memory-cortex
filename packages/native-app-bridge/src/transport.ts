import {
  NATIVE_APP_PROTOCOL_VERSION,
  NativeAppUncorrelatableFrameError,
  failure,
  parseNativeAppRequest,
  type NativeAppDispatch,
  type NativeAppEvent,
  type NativeAppMethod,
  type NativeAppResponse,
} from "./protocol.js";
import {
  parseNativeAppEvent,
  parseNativeAppMethodResult,
  parseNativeAppResponse,
} from "./schemas.js";
import type { NativeAppBridge } from "./bridge.js";

const DEFAULT_MAX_LINE_BYTES = 1_048_576;
const MIN_LINE_BYTES = 1_024;
const MAX_LINE_BYTES = 1_048_576;

export interface NativeAppStdioOutput {
  write(chunk: string): boolean;
  waitForDrain(): Promise<void>;
}

export interface NativeAppTransportDiagnostic {
  readonly severity: "error" | "warning";
  readonly code:
    | "app_bridge_incomplete_line"
    | "app_bridge_input_failed"
    | "app_bridge_invalid_frame"
    | "app_bridge_output_failed"
    | "app_bridge_oversized_frame";
}

export interface NativeAppTransportOptions {
  readonly input: AsyncIterable<Uint8Array>;
  readonly output: NativeAppStdioOutput;
  readonly diagnostics: {
    report(diagnostic: NativeAppTransportDiagnostic): void | Promise<void>;
  };
  readonly maxLineBytes?: number;
}

/**
 * One bounded NDJSON request produces exactly one correlated response. A frame
 * that cannot supply a trustworthy request ID produces one `protocol.fatal`
 * event and closes the channel; the bridge never fabricates correlation IDs.
 */
export async function runNativeAppStdioTransport(
  bridge: Pick<NativeAppBridge, "handle">,
  options: NativeAppTransportOptions,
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
  let stopped = false;

  const fatal = async (
    code: "invalid_frame" | "output_failed",
  ): Promise<void> => {
    const event: NativeAppEvent = {
      version: NATIVE_APP_PROTOCOL_VERSION,
      event: "protocol.fatal",
      payload: { code },
    };
    await writeFrame(options.output, event, maxLineBytes).catch(
      () => undefined,
    );
    stopped = true;
  };

  const processLine = async (): Promise<void> => {
    if (discarding) {
      await report(options, {
        severity: "warning",
        code: "app_bridge_oversized_frame",
      });
      await fatal("invalid_frame");
      return;
    }
    let decoded: string;
    try {
      decoded = decodeLine(chunks, lineBytes);
    } catch {
      await report(options, {
        severity: "warning",
        code: "app_bridge_invalid_frame",
      });
      await fatal("invalid_frame");
      return;
    }
    let input: unknown;
    try {
      input = JSON.parse(decoded) as unknown;
    } catch {
      await report(options, {
        severity: "warning",
        code: "app_bridge_invalid_frame",
      });
      await fatal("invalid_frame");
      return;
    }

    const expectedResponseId = requestId(input);
    let requestMethod: NativeAppMethod | undefined;
    try {
      requestMethod = parseNativeAppRequest(input).method;
    } catch {
      // The bridge still owns correlated invalid-request responses. A method
      // schema is only available when the original request was itself valid.
    }

    let dispatch: NativeAppDispatch;
    try {
      dispatch = await bridge.handle(input);
    } catch (error) {
      if (error instanceof NativeAppUncorrelatableFrameError) {
        await report(options, {
          severity: "warning",
          code: "app_bridge_invalid_frame",
        });
        await fatal("invalid_frame");
        return;
      }
      if (expectedResponseId === null) {
        await fatal("invalid_frame");
        return;
      }
      dispatch = {
        response: failure(expectedResponseId, "internal"),
        events: [],
      };
    }

    try {
      await writeResponse(
        options.output,
        dispatch.response,
        expectedResponseId,
        requestMethod,
        maxLineBytes,
      );
      for (const event of dispatch.events) {
        const checkedEvent = parseNativeAppEvent(event);
        await writeFrame(options.output, checkedEvent, maxLineBytes);
        if (checkedEvent.event === "protocol.fatal") {
          stopped = true;
          break;
        }
      }
    } catch {
      await report(options, {
        severity: "error",
        code: "app_bridge_output_failed",
      });
      await fatal("output_failed");
    }
  };

  try {
    for await (const incoming of options.input) {
      if (stopped) return;
      let start = 0;
      for (let index = 0; index < incoming.byteLength; index += 1) {
        if (incoming[index] !== 0x0a) continue;
        if (!discarding) {
          const segment = incoming.slice(start, index);
          lineBytes += segment.byteLength;
          if (lineBytes <= maxLineBytes) chunks.push(segment);
          else {
            chunks = [];
            discarding = true;
          }
        }
        await processLine();
        chunks = [];
        lineBytes = 0;
        discarding = false;
        start = index + 1;
        if (stopped) return;
      }
      if (start < incoming.byteLength && !discarding) {
        const remainder = incoming.slice(start);
        lineBytes += remainder.byteLength;
        if (lineBytes <= maxLineBytes) chunks.push(remainder);
        else {
          chunks = [];
          discarding = true;
        }
      }
    }
  } catch {
    await report(options, {
      severity: "error",
      code: "app_bridge_input_failed",
    });
    return;
  }

  if (discarding || lineBytes > 0) {
    await report(options, {
      severity: "warning",
      code: discarding
        ? "app_bridge_oversized_frame"
        : "app_bridge_incomplete_line",
    });
    await fatal("invalid_frame");
  }
}

async function writeResponse(
  output: NativeAppStdioOutput,
  response: NativeAppResponse,
  expectedId: string | null,
  method: NativeAppMethod | undefined,
  maxLineBytes: number,
): Promise<void> {
  const encoded = encodeFrame(response);
  if (new TextEncoder().encode(encoded).byteLength > maxLineBytes) {
    assertOversizedResponseFallbackCandidate(response, expectedId);
    await writeEncoded(output, encodeFrame(failure(response.id, "internal")));
    return;
  }

  const checked = parseNativeAppResponse(response);
  if (expectedId === null || checked.id !== expectedId) {
    throw new TypeError("Native app response correlation failed");
  }
  if ("result" in checked && method !== undefined) {
    const result = parseNativeAppMethodResult(method, checked.result);
    await writeEncoded(
      output,
      encodeFrame({
        id: checked.id,
        version: checked.version,
        result,
      }),
    );
    return;
  }
  await writeEncoded(output, encodeFrame(checked));
}

async function writeFrame(
  output: NativeAppStdioOutput,
  value: NativeAppEvent,
  maxLineBytes: number,
): Promise<void> {
  const encoded = encodeFrame(value);
  if (new TextEncoder().encode(encoded).byteLength > maxLineBytes) {
    throw new TypeError("Native app output frame is oversized");
  }
  await writeEncoded(output, encoded);
}

async function writeEncoded(
  output: NativeAppStdioOutput,
  encoded: string,
): Promise<void> {
  if (!output.write(`${encoded}\n`)) await output.waitForDrain();
}

function encodeFrame(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError("Invalid native app frame");
  return encoded;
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

function requestId(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const id = (value as Record<string, unknown>)["id"];
  return typeof id === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(id)
    ? id
    : null;
}

function assertOversizedResponseFallbackCandidate(
  response: NativeAppResponse,
  expectedId: string | null,
): void {
  const keys = Object.keys(response).sort().join(",");
  if (
    expectedId === null ||
    response.id !== expectedId ||
    response.version !== NATIVE_APP_PROTOCOL_VERSION ||
    typeof response.id !== "string" ||
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(response.id) ||
    keys !== "id,result,version" ||
    !("result" in response) ||
    "error" in response
  ) {
    throw new TypeError("Invalid oversized native app response envelope");
  }
}

async function report(
  options: NativeAppTransportOptions,
  diagnostic: NativeAppTransportDiagnostic,
): Promise<void> {
  try {
    await options.diagnostics.report(diagnostic);
  } catch {
    // Diagnostics are deliberately out-of-band and cannot break the channel.
  }
}
