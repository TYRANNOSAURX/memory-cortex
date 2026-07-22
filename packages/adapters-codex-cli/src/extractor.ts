import { Buffer } from "node:buffer";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  stat,
  symlink,
  type FileHandle,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import process from "node:process";
import {
  AssertFactRequestSchema,
  ExtractionInputSchema,
  ExtractionResultSchema,
  type ExtractedFact,
  type ExtractionInput,
  type ExtractionResult,
  type FactExtractor,
} from "@memory-cortex/contracts";
import { CodexCliExtractorError, ProcessBoundaryError } from "./errors.js";
import { NodeProcessRunner, type ProcessRunner } from "./process.js";
import { buildExtractionPrompt } from "./prompt.js";
import { buildExtractionJsonSchema } from "./schema.js";

export const CODEX_CLI_PROVIDER = "codex-cli" as const;

export type CodexReasoningEffort =
  "minimal" | "low" | "medium" | "high" | "xhigh";

export interface CodexCliExtractorConfig {
  /** Explicit public Codex model slug. No model is hard-coded by this adapter. */
  readonly model: string;
  readonly binary?: string;
  readonly reasoningEffort?: CodexReasoningEffort;
  readonly timeoutMs?: number;
  readonly healthTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly maxInputBytes?: number;
  readonly maxResultBytes?: number;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  readonly temporaryRoot?: string;
  /** Existing Codex home whose auth.json is linked into an isolated run home. */
  readonly codexHome?: string;
  readonly runner?: ProcessRunner;
}

export interface CodexCliExtractionOptions {
  readonly signal?: AbortSignal;
}

export interface CodexCliIdentity {
  readonly provider: typeof CODEX_CLI_PROVIDER;
  readonly model: string;
  readonly reasoningEffort: CodexReasoningEffort;
}

export interface CodexCliHealth {
  readonly provider: typeof CODEX_CLI_PROVIDER;
  readonly model: string;
  readonly available: boolean;
  readonly authenticated: boolean;
}

interface ResolvedConfig {
  readonly binary: string;
  readonly model: string;
  readonly reasoningEffort: CodexReasoningEffort;
  readonly timeoutMs: number;
  readonly healthTimeoutMs: number;
  readonly killGraceMs: number;
  readonly maxInputBytes: number;
  readonly maxResultBytes: number;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly temporaryRoot: string;
  readonly codexHome: string;
}

const DEFAULTS = {
  binary: "codex",
  reasoningEffort: "low",
  timeoutMs: 120_000,
  healthTimeoutMs: 10_000,
  killGraceMs: 1_000,
  maxInputBytes: 512 * 1_024,
  maxResultBytes: 512 * 1_024,
  maxStdoutBytes: 64 * 1_024,
} as const;

/**
 * Codex CLI echoes the entire prompt back on stderr (measured byte ratio ~1.0
 * plus a ~1.2 KiB banner; the answer itself goes to --output-last-message, and
 * stderr is never read). A fixed stderr bound therefore scales with the
 * transcript, not with the response: any prompt larger than the bound trips the
 * process runner's output limit, which SIGTERMs codex within a second and
 * surfaces as a retryable `response-too-large`. Retries cannot help, so the
 * spool burns all five attempts and dead-letters the capture. Track the input
 * bound instead so the cap can only be reached by output the runner asked for.
 */
const STDERR_ECHO_HEADROOM_BYTES = 256 * 1_024;
const MAX_STDERR_BYTES = 8 * 1_024 * 1_024;

const ENV_ALLOWLIST = [
  "CODEX_HOME",
  "HOME",
  "LANG",
  "LC_ALL",
  "NODE_EXTRA_CA_CERTS",
  "PATH",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "WINDIR",
] as const;

const REASONING_EFFORTS: readonly CodexReasoningEffort[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < minimum ||
    resolved > maximum
  ) {
    throw new CodexCliExtractorError("input-invalid");
  }
  return resolved;
}

function safeArgument(value: string, maximumLength: number): string {
  if (
    value.length === 0 ||
    value.length > maximumLength ||
    value.includes("\u0000") ||
    value.includes("\r") ||
    value.includes("\n")
  ) {
    throw new CodexCliExtractorError("input-invalid");
  }
  return value;
}

function resolveConfig(config: CodexCliExtractorConfig): ResolvedConfig {
  const reasoningEffort = config.reasoningEffort ?? DEFAULTS.reasoningEffort;
  if (!REASONING_EFFORTS.includes(reasoningEffort)) {
    throw new CodexCliExtractorError("input-invalid");
  }

  const maxInputBytes = boundedInteger(
    config.maxInputBytes,
    DEFAULTS.maxInputBytes,
    1_024,
    4 * 1_024 * 1_024,
  );

  return {
    binary: safeArgument(config.binary ?? DEFAULTS.binary, 4_096),
    model: safeArgument(config.model, 256),
    reasoningEffort,
    timeoutMs: boundedInteger(
      config.timeoutMs,
      DEFAULTS.timeoutMs,
      1_000,
      10 * 60_000,
    ),
    healthTimeoutMs: boundedInteger(
      config.healthTimeoutMs,
      DEFAULTS.healthTimeoutMs,
      250,
      60_000,
    ),
    killGraceMs: boundedInteger(
      config.killGraceMs,
      DEFAULTS.killGraceMs,
      0,
      10_000,
    ),
    maxInputBytes,
    maxResultBytes: boundedInteger(
      config.maxResultBytes,
      DEFAULTS.maxResultBytes,
      1_024,
      4 * 1_024 * 1_024,
    ),
    maxStdoutBytes: boundedInteger(
      config.maxStdoutBytes,
      DEFAULTS.maxStdoutBytes,
      0,
      1_024 * 1_024,
    ),
    maxStderrBytes: boundedInteger(
      config.maxStderrBytes,
      maxInputBytes + STDERR_ECHO_HEADROOM_BYTES,
      0,
      MAX_STDERR_BYTES,
    ),
    temporaryRoot: config.temporaryRoot ?? tmpdir(),
    codexHome: safeAbsolutePath(
      config.codexHome ??
        process.env["CODEX_HOME"] ??
        join(homedir(), ".codex"),
    ),
  };
}

function safeAbsolutePath(value: string): string {
  if (
    !isAbsolute(value) ||
    value.length > 4_096 ||
    value.includes("\u0000") ||
    value.includes("\r") ||
    value.includes("\n")
  )
    throw new CodexCliExtractorError("input-invalid");
  return value;
}

function minimalEnvironment(
  codexHome?: string,
): Readonly<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const name of ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  if (codexHome !== undefined) env["CODEX_HOME"] = codexHome;
  return env;
}

async function createIsolatedCodexHome(
  extractionDirectory: string,
  sourceCodexHome: string,
): Promise<{ readonly home: string; readonly authTarget: string }> {
  const authTarget = await realpath(join(sourceCodexHome, "auth.json"));
  const metadata = await stat(authTarget);
  if (
    !metadata.isFile() ||
    metadata.nlink < 1 ||
    (metadata.mode & 0o077) !== 0 ||
    metadata.size < 2 ||
    metadata.size > 1024 * 1024
  )
    throw new CodexCliExtractorError("provider-unavailable");
  const home = join(extractionDirectory, "codex-home");
  await mkdir(home, { mode: 0o700 });
  await chmod(home, 0o700);
  await symlink(authTarget, join(home, "auth.json"), "file");
  await writePrivateFile(
    join(home, "config.toml"),
    isolatedCodexConfig(extractionDirectory, authTarget),
  );
  return { home, authTarget };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function isolatedCodexConfig(
  extractionDirectory: string,
  authTarget: string,
): string {
  const extractionRoot = safeAbsolutePath(extractionDirectory);
  const exactAuthTarget = safeAbsolutePath(authTarget);
  return [
    'default_permissions = "memory-cortex-extraction"',
    'approval_policy = "never"',
    'history.persistence = "none"',
    'web_search = "disabled"',
    "project_doc_max_bytes = 0",
    "project_doc_fallback_filenames = []",
    "allow_login_shell = false",
    "check_for_update_on_startup = false",
    "feedback.enabled = false",
    "analytics.enabled = false",
    'otel.exporter = "none"',
    'otel.trace_exporter = "none"',
    'otel.metrics_exporter = "none"',
    "otel.log_user_prompt = false",
    "features.apps = false",
    "features.hooks = false",
    "features.multi_agent = false",
    "features.goals = false",
    "features.memories = false",
    "features.plugins = false",
    "features.plugin_sharing = false",
    "features.remote_plugin = false",
    "features.shell_tool = false",
    "features.shell_snapshot = false",
    "features.skill_mcp_dependency_install = false",
    "features.unified_exec = false",
    "features.network_proxy = false",
    "",
    "[permissions.memory-cortex-extraction]",
    'description = "Memory Cortex fact extraction with no user-filesystem access."',
    "",
    "[permissions.memory-cortex-extraction.filesystem]",
    '":root" = "deny"',
    '":minimal" = "read"',
    `${tomlString(extractionRoot)} = "write"`,
    `${tomlString(exactAuthTarget)} = "read"`,
    "",
    "[permissions.memory-cortex-extraction.network]",
    "enabled = true",
    'mode = "full"',
    "",
    "[permissions.memory-cortex-extraction.network.domains]",
    '"*" = "allow"',
    "",
  ].join("\n");
}

async function assertAuthLinkUnchanged(
  isolatedHome: string,
  expectedTarget: string,
): Promise<void> {
  const link = join(isolatedHome, "auth.json");
  const metadata = await lstat(link);
  if (!metadata.isSymbolicLink() || (await realpath(link)) !== expectedTarget)
    throw new CodexCliExtractorError("provider-failed");
}

async function writePrivateFile(path: string, contents: string): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function createPrivateEmptyFile(path: string): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  await handle.close();
}

async function readBoundedPrivateFile(
  path: string,
  maximumBytes: number,
): Promise<string> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o077) !== 0
    ) {
      throw new CodexCliExtractorError("response-invalid");
    }
    if (metadata.size > maximumBytes) {
      throw new CodexCliExtractorError("response-too-large");
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength > maximumBytes) {
      throw new CodexCliExtractorError("response-too-large");
    }
    return bytes.toString("utf8");
  } catch (error) {
    if (error instanceof CodexCliExtractorError) throw error;
    throw new CodexCliExtractorError("response-invalid");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function execArgs(
  config: ResolvedConfig,
  schemaPath: string,
  resultPath: string,
): readonly string[] {
  return [
    "exec",
    "--strict-config",
    "--ephemeral",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--color",
    "never",
    "--model",
    config.model,
    "--config",
    `model_reasoning_effort=${JSON.stringify(config.reasoningEffort)}`,
    "--output-schema",
    schemaPath,
    "--output-last-message",
    resultPath,
    "-",
  ];
}

function invalidOutput(): never {
  throw new CodexCliExtractorError("response-invalid");
}

function strictRecord(
  raw: unknown,
  required: readonly string[],
): Readonly<Record<string, unknown>> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return invalidOutput();
  }
  const record = raw as Readonly<Record<string, unknown>>;
  const keys = Object.keys(record);
  if (
    required.some((key) => !Object.hasOwn(record, key)) ||
    keys.some((key) => !required.includes(key))
  ) {
    return invalidOutput();
  }
  return record;
}

function boundedCandidateString(raw: unknown, maximumBytes: number): string {
  if (
    typeof raw !== "string" ||
    raw.trim().length === 0 ||
    Buffer.byteLength(raw, "utf8") > maximumBytes
  ) {
    return invalidOutput();
  }
  return raw;
}

function parseCandidateValue(
  raw: unknown,
): Readonly<
  | { type: "string"; value: string }
  | { type: "number"; value: number }
  | { type: "boolean"; value: boolean }
> {
  const value = strictRecord(raw, ["type", "value"]);
  const type = value["type"];
  const candidate = value["value"];
  if (type === "string" && typeof candidate === "string") {
    return { type, value: candidate };
  }
  if (
    type === "number" &&
    typeof candidate === "number" &&
    Number.isFinite(candidate)
  ) {
    return { type, value: candidate };
  }
  if (type === "boolean" && typeof candidate === "boolean") {
    return { type, value: candidate };
  }
  return invalidOutput();
}

function parseCandidate(raw: unknown, input: ExtractionInput): ExtractedFact {
  const candidate = strictRecord(raw, ["fact", "confidence", "evidence"]);
  const rawFact = strictRecord(candidate["fact"], [
    "entityId",
    "path",
    "attribute",
    "value",
  ]);
  const confidence = candidate["confidence"];
  const evidence = boundedCandidateString(candidate["evidence"], 8_192);
  if (
    typeof confidence !== "number" ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 1 ||
    !input.text.includes(evidence)
  ) {
    return invalidOutput();
  }

  const fact = AssertFactRequestSchema.safeParse({
    entityId: boundedCandidateString(rawFact["entityId"], 512),
    path: boundedCandidateString(rawFact["path"], 1_024),
    attribute: boundedCandidateString(rawFact["attribute"], 512),
    value: parseCandidateValue(rawFact["value"]),
  });
  if (!fact.success) return invalidOutput();

  return {
    fact: fact.data,
    confidence,
    evidence,
    provenance: {
      kind: input.sourceKind === "session" ? "session" : "connector",
      sourceId: input.sourceId,
      observedAt: input.observedAt,
    },
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}

function immutableResult(
  model: string,
  facts: readonly ExtractedFact[],
): ExtractionResult {
  const parsed = ExtractionResultSchema.safeParse({
    model,
    facts,
    warnings: [],
  });
  if (!parsed.success) return invalidOutput();
  return deepFreeze(parsed.data);
}

function validateOutput(
  raw: string,
  input: ExtractionInput,
  model: string,
): ExtractionResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return invalidOutput();
  }

  const payload = strictRecord(json, ["facts"]);
  const candidates = payload["facts"];
  if (!Array.isArray(candidates) || candidates.length > input.maxFacts) {
    return invalidOutput();
  }
  return immutableResult(
    model,
    candidates.map((candidate) => parseCandidate(candidate, input)),
  );
}

export class CodexCliFactExtractor implements FactExtractor {
  readonly #config: ResolvedConfig;
  readonly #runner: ProcessRunner;

  constructor(config: CodexCliExtractorConfig) {
    this.#config = resolveConfig(config);
    this.#runner = config.runner ?? new NodeProcessRunner();
  }

  identity(): CodexCliIdentity {
    return Object.freeze({
      provider: CODEX_CLI_PROVIDER,
      model: this.#config.model,
      reasoningEffort: this.#config.reasoningEffort,
    });
  }

  async checkHealth(signal?: AbortSignal): Promise<CodexCliHealth> {
    if (signal?.aborted === true) {
      return {
        provider: CODEX_CLI_PROVIDER,
        model: this.#config.model,
        available: false,
        authenticated: false,
      };
    }

    let directory: string | undefined;
    try {
      directory = await mkdtemp(
        join(this.#config.temporaryRoot, "memory-cortex-codex-health-"),
      );
      await chmod(directory, 0o700);
      const result = await this.#runner.run({
        command: this.#config.binary,
        args: ["login", "status"],
        cwd: directory,
        env: minimalEnvironment(this.#config.codexHome),
        stdin: "",
        maxStdinBytes: 0,
        maxStdoutBytes: 4_096,
        maxStderrBytes: 4_096,
        timeoutMs: this.#config.healthTimeoutMs,
        killGraceMs: this.#config.killGraceMs,
        ...(signal === undefined ? {} : { signal }),
      });
      return {
        provider: CODEX_CLI_PROVIDER,
        model: this.#config.model,
        available:
          !result.timedOut &&
          !result.aborted &&
          !result.outputLimitExceeded &&
          result.exitCode !== null,
        authenticated:
          !result.timedOut &&
          !result.aborted &&
          !result.outputLimitExceeded &&
          result.exitCode === 0,
      };
    } catch {
      return {
        provider: CODEX_CLI_PROVIDER,
        model: this.#config.model,
        available: false,
        authenticated: false,
      };
    } finally {
      if (directory !== undefined) {
        await rm(directory, { force: true, recursive: true }).catch(() => {});
      }
    }
  }

  async extract(
    candidate: ExtractionInput,
    options: CodexCliExtractionOptions = {},
  ): Promise<ExtractionResult> {
    if (options.signal?.aborted === true) {
      throw new CodexCliExtractorError("cancelled");
    }

    const parsedInput = ExtractionInputSchema.safeParse(candidate);
    if (!parsedInput.success) {
      throw new CodexCliExtractorError("input-invalid");
    }
    const input = parsedInput.data;
    if (Buffer.byteLength(input.text, "utf8") > this.#config.maxInputBytes) {
      throw new CodexCliExtractorError("input-too-large");
    }
    if (input.text.trim().length === 0) {
      return immutableResult(this.#config.model, []);
    }

    const prompt = buildExtractionPrompt(input);
    const promptBytes = Buffer.byteLength(prompt, "utf8");
    const maxStdinBytes = this.#config.maxInputBytes + 16 * 1_024;
    if (promptBytes > maxStdinBytes) {
      throw new CodexCliExtractorError("input-too-large");
    }

    let directory: string | undefined;
    let cleanupFailed = false;
    let extractionResult: ExtractionResult | undefined;
    let extractionError: CodexCliExtractorError | undefined;
    try {
      directory = await mkdtemp(
        join(this.#config.temporaryRoot, "memory-cortex-codex-extract-"),
      );
      await chmod(directory, 0o700);
      const schemaPath = join(directory, "output.schema.json");
      const resultPath = join(directory, "result.json");
      await writePrivateFile(
        schemaPath,
        JSON.stringify(buildExtractionJsonSchema(input.maxFacts)),
      );
      await createPrivateEmptyFile(resultPath);
      let isolatedAuth:
        { readonly home: string; readonly authTarget: string } | undefined;
      try {
        isolatedAuth = await createIsolatedCodexHome(
          directory,
          this.#config.codexHome,
        );
      } catch (error) {
        if (error instanceof CodexCliExtractorError) throw error;
        throw new CodexCliExtractorError("provider-unavailable");
      }

      let processResult;
      try {
        processResult = await this.#runner.run({
          command: this.#config.binary,
          args: execArgs(this.#config, schemaPath, resultPath),
          cwd: directory,
          env: minimalEnvironment(isolatedAuth.home),
          stdin: prompt,
          maxStdinBytes,
          maxStdoutBytes: this.#config.maxStdoutBytes,
          maxStderrBytes: this.#config.maxStderrBytes,
          timeoutMs: this.#config.timeoutMs,
          killGraceMs: this.#config.killGraceMs,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
      } catch (error) {
        if (
          error instanceof ProcessBoundaryError &&
          error.code === "stdin-too-large"
        ) {
          throw new CodexCliExtractorError("input-too-large");
        }
        throw new CodexCliExtractorError("provider-unavailable");
      }

      if (processResult.aborted) {
        throw new CodexCliExtractorError("cancelled");
      }
      if (processResult.timedOut) {
        throw new CodexCliExtractorError("timed-out");
      }
      if (processResult.outputLimitExceeded) {
        throw new CodexCliExtractorError("response-too-large");
      }
      if (processResult.exitCode !== 0) {
        throw new CodexCliExtractorError("provider-failed");
      }
      await assertAuthLinkUnchanged(isolatedAuth.home, isolatedAuth.authTarget);

      const raw = await readBoundedPrivateFile(
        resultPath,
        this.#config.maxResultBytes,
      );
      extractionResult = validateOutput(raw, input, this.#config.model);
    } catch (error) {
      extractionError =
        error instanceof CodexCliExtractorError
          ? error
          : new CodexCliExtractorError("provider-failed");
    } finally {
      if (directory !== undefined) {
        try {
          await rm(directory, { force: true, recursive: true });
        } catch {
          cleanupFailed = true;
        }
      }
    }

    if (cleanupFailed) throw new CodexCliExtractorError("cleanup-failed");
    if (extractionError !== undefined) throw extractionError;
    if (extractionResult === undefined) {
      throw new CodexCliExtractorError("provider-failed");
    }
    return extractionResult;
  }
}
