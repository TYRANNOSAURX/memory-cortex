import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Buffer } from "node:buffer";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";

/**
 * Legacy names exposed during a bounded migration window. These are the read-only
 * tools in the Cortex v4 memory server; mutation and adjudication tools are
 * deliberately absent.
 */
export const LEGACY_READ_ONLY_TOOLS = Object.freeze([
  "get",
  "search",
  "recall",
  "list",
  "query_provenance",
  "pending",
  "health",
] as const);

const READ_ONLY_TOOL_SET = new Set<string>(LEGACY_READ_ONLY_TOOLS);
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_TOOL_LIST_REQUESTS = 4_096;
const MAX_ARGUMENTS = 128;
const MAX_ARGUMENT_BYTES = 8_192;
const MAX_TOTAL_ARGUMENT_BYTES = 64 * 1024;
const MAX_INHERITED_ENVIRONMENT_NAMES = 32;
const CHILD_EXIT_GRACE_MS = 2_000;
const SAFE_BASE_ENVIRONMENT = Object.freeze([
  "HOME",
  "PATH",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "USER",
  "LOGNAME",
  "SystemRoot",
  "WINDIR",
  "PATHEXT",
  "ComSpec",
] as const);
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SECRET_SHAPED_ENVIRONMENT_NAME =
  /(?:AUTH|BEARER|CREDENTIAL|KEY|PASS|SECRET|TOKEN)/iu;

type JsonRpcId = string | number | null;
type JsonRecord = Record<string, unknown>;

export interface LegacyReadonlyBridgeInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly inheritEnvironment: readonly string[];
}

export interface LegacyReadonlyBridgeOptions extends LegacyReadonlyBridgeInvocation {
  readonly input: Readable;
  readonly output: Writable;
  readonly error: Writable;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly installSignalHandlers?: boolean;
}

/**
 * Parse:
 *   legacy-readonly-bridge [--inherit-env NAME] -- /absolute/command [arg ...]
 *
 * Values for inherited variables never enter argv, receipts, or diagnostics. Names
 * that conventionally carry credentials are rejected so this bridge cannot become
 * an accidental secret-forwarding mechanism.
 */
export function parseLegacyReadonlyBridgeArguments(
  args: readonly string[],
): LegacyReadonlyBridgeInvocation {
  const separator = args.indexOf("--");
  if (separator < 0) throw new TypeError("Invalid bridge invocation");

  const options = args.slice(0, separator);
  const commandLine = args.slice(separator + 1);
  if (commandLine.length === 0 || commandLine.length > MAX_ARGUMENTS + 1)
    throw new TypeError("Invalid bridge invocation");

  const inherited = new Set<string>();
  for (let index = 0; index < options.length; index += 2) {
    const flag = options[index];
    const name = options[index + 1];
    if (
      flag !== "--inherit-env" ||
      name === undefined ||
      !ENVIRONMENT_NAME.test(name) ||
      SECRET_SHAPED_ENVIRONMENT_NAME.test(name) ||
      inherited.has(name) ||
      inherited.size >= MAX_INHERITED_ENVIRONMENT_NAMES
    )
      throw new TypeError("Invalid bridge invocation");
    inherited.add(name);
  }

  const command = commandLine[0];
  if (command === undefined || !isAbsolute(command) || !safeArgument(command))
    throw new TypeError("Invalid bridge invocation");
  const childArgs = commandLine.slice(1);
  if (
    childArgs.some((argument) => !safeArgument(argument)) ||
    childArgs.reduce(
      (total, argument) => total + Buffer.byteLength(argument, "utf8"),
      0,
    ) > MAX_TOTAL_ARGUMENT_BYTES
  )
    throw new TypeError("Invalid bridge invocation");

  return Object.freeze({
    command,
    args: Object.freeze(childArgs),
    inheritEnvironment: Object.freeze([...inherited]),
  });
}

/**
 * Supervise a legacy stdio MCP server behind a fail-closed read-only capability
 * filter. Payloads and upstream stderr are never copied to diagnostics.
 */
export async function runLegacyReadonlyBridge(
  options: LegacyReadonlyBridgeOptions,
): Promise<number> {
  validateInvocation(options);
  const diagnostics = new FixedDiagnostics(options.error);
  const childEnvironment = restrictedEnvironment(
    options.environment ?? process.env,
    options.inheritEnvironment,
  );

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(options.command, [...options.args], {
      env: childEnvironment,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch {
    diagnostics.report("legacy_readonly_bridge_upstream_start_failed");
    return 1;
  }

  const output = new SerialJsonWriter(options.output);
  const pendingToolLists = new Set<string>();
  let failed = false;
  let inputEnded = false;
  let childClosed = false;
  let childSpawnError = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;

  const fail = (code: BridgeDiagnostic): void => {
    if (failed) return;
    failed = true;
    diagnostics.report(code);
    stopChild(child);
    graceTimer = setTimeout(() => {
      if (!childClosed) stopChild(child, "SIGKILL");
    }, CHILD_EXIT_GRACE_MS);
    graceTimer.unref();
  };

  child.stderr.on("data", () => {
    diagnostics.report("legacy_readonly_bridge_upstream_stderr");
  });
  child.stderr.resume();

  const closeResult = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once("error", () => {
      childSpawnError = true;
      fail("legacy_readonly_bridge_upstream_start_failed");
    });
    child.once("close", (code, signal) => {
      childClosed = true;
      resolve({ code, signal });
    });
  });

  const onSignal = (): void => {
    fail("legacy_readonly_bridge_terminated");
  };
  if (options.installSignalHandlers === true) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  const clientPump = readNdjson(options.input, async (message) => {
    const action = inspectClientMessage(message, pendingToolLists);
    if (action.kind === "reject") {
      if (action.id !== undefined)
        await output.write(readOnlyRejection(action.id));
      return;
    }
    if (action.kind === "protocol-error") throw new BridgeProtocolError();
    await writeJsonFrame(child.stdin, message);
  })
    .then(() => {
      inputEnded = true;
      child.stdin.end();
      if (graceTimer === undefined) {
        graceTimer = setTimeout(() => {
          if (!childClosed) {
            fail("legacy_readonly_bridge_upstream_exit_timeout");
            stopChild(child, "SIGKILL");
          }
        }, CHILD_EXIT_GRACE_MS);
      }
      graceTimer.unref();
    })
    .catch(() => {
      if (!childClosed) fail("legacy_readonly_bridge_client_protocol_error");
    });

  const upstreamPump = readNdjson(child.stdout, async (message) => {
    const filtered = inspectUpstreamMessage(message, pendingToolLists);
    await output.write(filtered);
  }).catch(() => {
    if (!childClosed) {
      fail("legacy_readonly_bridge_upstream_protocol_error");
    } else {
      failed = true;
      diagnostics.report("legacy_readonly_bridge_upstream_protocol_error");
    }
  });

  const result = await closeResult;
  if (graceTimer !== undefined) clearTimeout(graceTimer);
  if (!inputEnded) {
    failed = true;
    if (!childSpawnError)
      diagnostics.report("legacy_readonly_bridge_upstream_exit_unexpected");
    options.input.destroy();
  }

  await Promise.allSettled([clientPump, upstreamPump, output.flush()]);
  if (pendingToolLists.size > 0) {
    failed = true;
    diagnostics.report("legacy_readonly_bridge_upstream_protocol_error");
  }
  if (options.installSignalHandlers === true) {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }

  if (result.code !== 0 || result.signal !== null) {
    failed = true;
    if (!childSpawnError)
      diagnostics.report("legacy_readonly_bridge_upstream_exit_failed");
  }
  return failed ? 1 : 0;
}

type ClientAction =
  | { readonly kind: "forward" }
  | { readonly kind: "reject"; readonly id?: JsonRpcId }
  | { readonly kind: "protocol-error" };

function inspectClientMessage(
  message: unknown,
  pendingToolLists: Set<string>,
): ClientAction {
  if (!validJsonRpcEnvelope(message)) return { kind: "protocol-error" };
  const method = message["method"];
  if (method === undefined) {
    return validJsonRpcResponse(message)
      ? { kind: "forward" }
      : { kind: "protocol-error" };
  }
  if (typeof method !== "string") return { kind: "protocol-error" };
  if (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))
    return { kind: "protocol-error" };
  if (Object.hasOwn(message, "id") && !validId(message["id"]))
    return { kind: "protocol-error" };

  if (method === "tools/call") {
    const params = message["params"];
    const name = record(params) ? params["name"] : undefined;
    if (typeof name !== "string" || !READ_ONLY_TOOL_SET.has(name)) {
      const id = requestId(message);
      return id.present ? { kind: "reject", id: id.value } : { kind: "reject" };
    }
  }

  if (method === "tools/list") {
    const id = requestId(message);
    if (id.present) {
      const key = idKey(id.value);
      if (
        pendingToolLists.has(key) ||
        pendingToolLists.size >= MAX_PENDING_TOOL_LIST_REQUESTS
      )
        return { kind: "protocol-error" };
      pendingToolLists.add(key);
    }
  }
  return { kind: "forward" };
}

function inspectUpstreamMessage(
  message: unknown,
  pendingToolLists: Set<string>,
): JsonRecord {
  if (!validJsonRpcEnvelope(message)) throw new BridgeProtocolError();
  const method = message["method"];
  if (method !== undefined) {
    if (
      typeof method !== "string" ||
      Object.hasOwn(message, "result") ||
      Object.hasOwn(message, "error") ||
      (Object.hasOwn(message, "id") && !validId(message["id"]))
    )
      throw new BridgeProtocolError();
    return message;
  }
  if (!validJsonRpcResponse(message)) throw new BridgeProtocolError();
  const id = responseId(message);
  if (id === undefined) throw new BridgeProtocolError();
  const key = idKey(id);
  if (!pendingToolLists.has(key)) return message;
  pendingToolLists.delete(key);

  if (Object.hasOwn(message, "error")) {
    if (!record(message["error"])) throw new BridgeProtocolError();
    return message;
  }
  const result = message["result"];
  if (!record(result) || !Array.isArray(result["tools"]))
    throw new BridgeProtocolError();
  return {
    ...message,
    result: {
      ...result,
      tools: result["tools"].filter(
        (tool) =>
          record(tool) &&
          typeof tool["name"] === "string" &&
          READ_ONLY_TOOL_SET.has(tool["name"]),
      ),
    },
  };
}

function readOnlyRejection(id: JsonRpcId): JsonRecord {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32601,
      message: "Tool is unavailable through this read-only bridge",
    },
  };
}

async function readNdjson(
  input: Readable,
  receive: (message: unknown) => Promise<void>,
): Promise<void> {
  const decoder = new BoundedNdjsonDecoder(MAX_FRAME_BYTES);
  for await (const chunk of input) {
    const frames = decoder.push(
      typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.from(chunk),
    );
    for (const frame of frames) await receive(parseFrame(frame));
  }
  const finalFrame = decoder.finish();
  if (finalFrame !== null) await receive(parseFrame(finalFrame));
}

function parseFrame(frame: Buffer): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(frame);
  } catch {
    throw new BridgeProtocolError();
  }
  if (text.trim().length === 0) throw new BridgeProtocolError();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BridgeProtocolError();
  }
}

class BoundedNdjsonDecoder {
  #storage = Buffer.alloc(0);
  #size = 0;

  constructor(private readonly maximumFrameBytes: number) {}

  push(chunk: Buffer): readonly Buffer[] {
    const frames: Buffer[] = [];
    let start = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      if (chunk[index] !== 0x0a) continue;
      this.append(chunk.subarray(start, index));
      frames.push(this.take());
      start = index + 1;
    }
    this.append(chunk.subarray(start));
    return frames;
  }

  finish(): Buffer | null {
    if (this.#size === 0) return null;
    return this.take();
  }

  append(part: Buffer): void {
    if (part.length === 0) return;
    if (this.#size + part.length > this.maximumFrameBytes)
      throw new BridgeProtocolError();
    const required = this.#size + part.length;
    if (required > this.#storage.length) {
      const capacity = Math.min(
        this.maximumFrameBytes,
        Math.max(
          required,
          this.#storage.length === 0 ? 4_096 : this.#storage.length * 2,
        ),
      );
      const expanded = Buffer.allocUnsafe(capacity);
      this.#storage.copy(expanded, 0, 0, this.#size);
      this.#storage = expanded;
    }
    part.copy(this.#storage, this.#size);
    this.#size += part.length;
  }

  take(): Buffer {
    const joined = Buffer.from(this.#storage.subarray(0, this.#size));
    this.#size = 0;
    return joined.at(-1) === 0x0d
      ? joined.subarray(0, joined.length - 1)
      : joined;
  }
}

class SerialJsonWriter {
  #queue: Promise<void> = Promise.resolve();

  constructor(private readonly output: Writable) {}

  write(message: unknown): Promise<void> {
    const current = this.#queue.then(() =>
      writeJsonFrame(this.output, message),
    );
    this.#queue = current.catch(() => undefined);
    return current;
  }

  flush(): Promise<void> {
    return this.#queue;
  }
}

async function writeJsonFrame(
  output: Writable,
  message: unknown,
): Promise<void> {
  const frame = Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
  if (frame.length - 1 > MAX_FRAME_BYTES) throw new BridgeProtocolError();
  await new Promise<void>((resolve, reject) => {
    output.write(frame, (error: Error | null | undefined) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function validJsonRpcEnvelope(value: unknown): value is JsonRecord {
  return record(value) && value["jsonrpc"] === "2.0";
}

function validJsonRpcResponse(value: JsonRecord): boolean {
  const id = responseId(value);
  if (id === undefined) return false;
  const hasResult = Object.hasOwn(value, "result");
  const hasError = Object.hasOwn(value, "error");
  return hasResult !== hasError && (!hasError || record(value["error"]));
}

function requestId(
  value: JsonRecord,
):
  | { readonly present: false }
  | { readonly present: true; readonly value: JsonRpcId } {
  if (!Object.hasOwn(value, "id")) return { present: false };
  const id = value["id"];
  if (!validId(id)) throw new BridgeProtocolError();
  return { present: true, value: id };
}

function responseId(value: JsonRecord): JsonRpcId | undefined {
  if (!Object.hasOwn(value, "id")) return undefined;
  const id = value["id"];
  if (!validId(id)) throw new BridgeProtocolError();
  return id;
}

function validId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function idKey(id: JsonRpcId): string {
  return `${id === null ? "null" : typeof id}:${String(id)}`;
}

function restrictedEnvironment(
  source: Readonly<NodeJS.ProcessEnv>,
  inherited: readonly string[],
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of [...SAFE_BASE_ENVIRONMENT, ...inherited]) {
    const value = source[name];
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

function validateInvocation(options: LegacyReadonlyBridgeInvocation): void {
  const parsed = parseLegacyReadonlyBridgeArguments([
    ...options.inheritEnvironment.flatMap((name) => ["--inherit-env", name]),
    "--",
    options.command,
    ...options.args,
  ]);
  if (
    parsed.command !== options.command ||
    parsed.args.length !== options.args.length ||
    parsed.inheritEnvironment.length !== options.inheritEnvironment.length
  )
    throw new TypeError("Invalid bridge invocation");
}

function safeArgument(value: string): boolean {
  return (
    Buffer.byteLength(value, "utf8") <= MAX_ARGUMENT_BYTES &&
    ![...value].some((character) => character.charCodeAt(0) <= 31)
  );
}

function record(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stopChild(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals = "SIGTERM",
): void {
  if (child.exitCode === null && child.signalCode === null) child.kill(signal);
}

type BridgeDiagnostic =
  | "legacy_readonly_bridge_client_protocol_error"
  | "legacy_readonly_bridge_terminated"
  | "legacy_readonly_bridge_upstream_exit_failed"
  | "legacy_readonly_bridge_upstream_exit_timeout"
  | "legacy_readonly_bridge_upstream_exit_unexpected"
  | "legacy_readonly_bridge_upstream_protocol_error"
  | "legacy_readonly_bridge_upstream_start_failed"
  | "legacy_readonly_bridge_upstream_stderr";

class FixedDiagnostics {
  readonly #reported = new Set<BridgeDiagnostic>();

  constructor(private readonly error: Writable) {}

  report(code: BridgeDiagnostic): void {
    if (this.#reported.has(code)) return;
    this.#reported.add(code);
    this.error.write(`[memory-cortex] ${code}\n`);
  }
}

class BridgeProtocolError extends Error {
  constructor() {
    super("Invalid bridge protocol frame");
    this.name = "BridgeProtocolError";
  }
}
