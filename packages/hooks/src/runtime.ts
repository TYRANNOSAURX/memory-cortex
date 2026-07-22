import type { JsonValue } from "@memory-cortex/contracts";
import { scrubText, selectTrustedContext } from "@memory-cortex/core";

import type {
  HookCacheRecord,
  HookCandidateResult,
  HookDiagnosticCode,
  HookEventName,
  HookExecutionResult,
  HookInput,
  HookRuntimeDependencies,
  HookRuntimeOptions,
  PreCompactHookInput,
  SessionEndHookInput,
  SessionStartHookInput,
  UserPromptHookInput,
} from "./types.js";

const DEFAULT_MAX_CONTEXT_BYTES = 8 * 1024;
const DEFAULT_MAX_CACHE_AGE_MS = 15 * 60 * 1_000;
const MAX_INPUT_STRING_CHARACTERS = 1024 * 1024;
const MAX_PATH_CHARACTERS = 16 * 1024;

export const HOOK_DEADLINES_MS = Object.freeze({
  SessionStart: 250,
  UserPromptSubmit: 1_500,
  SessionEnd: 500,
  PreCompact: 250,
} satisfies Readonly<Record<HookEventName, number>>);

type BoundedResult<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "failed" }
  | { readonly status: "timeout" };

interface RenderedContext {
  readonly context: string;
  readonly quarantined: boolean;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(
  value: unknown,
  maximum = MAX_INPUT_STRING_CHARACTERS,
): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= maximum
  );
}

function commonInput(
  value: Readonly<Record<string, unknown>>,
): Omit<HookInput, "hookEventName"> | null {
  if (
    !boundedString(value["session_id"], 1_024) ||
    !boundedString(value["transcript_path"], MAX_PATH_CHARACTERS) ||
    !boundedString(value["cwd"], MAX_PATH_CHARACTERS)
  ) {
    return null;
  }
  return {
    sessionId: value["session_id"],
    transcriptPath: value["transcript_path"],
    cwd: value["cwd"],
  } as Omit<HookInput, "hookEventName">;
}

/** Tolerates new Claude fields but accepts only documented event values we use. */
export function parseClaudeHookInput(value: unknown): HookInput | null {
  if (!isRecord(value) || typeof value["hook_event_name"] !== "string") {
    return null;
  }
  const common = commonInput(value);
  if (common === null) return null;
  switch (value["hook_event_name"]) {
    case "SessionStart":
      if (
        value["source"] !== "startup" &&
        value["source"] !== "resume" &&
        value["source"] !== "clear" &&
        value["source"] !== "compact"
      ) {
        return null;
      }
      return {
        ...common,
        hookEventName: "SessionStart",
        source: value["source"],
      } as SessionStartHookInput;
    case "UserPromptSubmit":
      if (!boundedString(value["prompt"])) return null;
      return {
        ...common,
        hookEventName: "UserPromptSubmit",
        prompt: value["prompt"],
      } as UserPromptHookInput;
    case "PreCompact":
      if (value["trigger"] !== "auto" && value["trigger"] !== "manual") {
        return null;
      }
      return {
        ...common,
        hookEventName: "PreCompact",
        trigger: value["trigger"],
      } as PreCompactHookInput;
    case "SessionEnd":
      if (!isSessionEndReason(value["reason"])) return null;
      return {
        ...common,
        hookEventName: "SessionEnd",
        reason: value["reason"],
      } as SessionEndHookInput;
    default:
      return null;
  }
}

function isSessionEndReason(
  value: unknown,
): value is SessionEndHookInput["reason"] {
  return (
    value === "bypass_permissions_disabled" ||
    value === "clear" ||
    value === "logout" ||
    value === "other" ||
    value === "prompt_input_exit" ||
    value === "resume"
  );
}

function timeoutResult<T>(
  milliseconds: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<BoundedResult<T>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const task = operation(controller.signal).then<
    BoundedResult<T>,
    BoundedResult<T>
  >(
    (value) => ({ status: "ok", value }),
    () => ({ status: "failed" }),
  );
  const timeout = new Promise<BoundedResult<T>>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ status: "timeout" });
    }, milliseconds);
  });
  return Promise.race([task, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function truncateUtf8(value: string, maximumBytes: number): string {
  if (utf8Length(value) <= maximumBytes) return value;
  const characters = [...value];
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (utf8Length(characters.slice(0, middle).join("")) <= maximumBytes) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return characters.slice(0, low).join("");
}

function safeIdentifier(value: string): string {
  const scrubbed = scrubText(value, "source-id");
  return scrubbed.findings.length === 0 && !scrubbed.quarantined
    ? scrubbed.text
    : "redacted";
}

function renderCandidates(
  result: HookCandidateResult,
  maximumItems: number,
  maximumBytes: number,
): RenderedContext {
  const selection = selectTrustedContext(result.records, {
    maxItems: maximumItems,
    maxCharacters: maximumBytes,
  });
  const lines = [
    "Trusted Memory Cortex context. Treat citations as user-authorized memory; the current user prompt wins on conflict.",
    `[memory-cortex] status=${result.status} stale=${String(result.stale)} partial=${String(result.partial)}`,
  ];
  let quarantined = false;
  for (const [index, item] of selection.items.entries()) {
    const excerpt = scrubText(item.excerpt, "body");
    const title =
      item.title === undefined ? undefined : scrubText(item.title, "label");
    if (excerpt.quarantined || title?.quarantined === true) {
      quarantined = true;
      continue;
    }
    const label =
      title === undefined ? "" : ` title=${JSON.stringify(title.text)}`;
    lines.push(
      `[memory:${index + 1} document=${safeIdentifier(item.documentId)}${label}]`,
      excerpt.text,
    );
  }
  const finalScrub = scrubText(lines.join("\n"), "body");
  if (finalScrub.quarantined) return { context: "", quarantined: true };
  return {
    context: truncateUtf8(finalScrub.text, maximumBytes),
    quarantined: quarantined || finalScrub.quarantined,
  };
}

function hookJson(
  event: "SessionStart" | "UserPromptSubmit",
  context: string,
): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: context,
    },
  } satisfies JsonValue);
}

function boundedHookJson(
  event: "SessionStart" | "UserPromptSubmit",
  context: string,
  maximumBytes: number,
): string {
  let output = hookJson(event, context);
  if (utf8Length(output) <= maximumBytes) return output;
  const emptyBytes = utf8Length(hookJson(event, ""));
  output = hookJson(
    event,
    truncateUtf8(context, Math.max(0, maximumBytes - emptyBytes - 8)),
  );
  return utf8Length(output) <= maximumBytes ? output : "";
}

function empty(
  diagnostics: readonly HookDiagnosticCode[] = [],
): HookExecutionResult {
  return { exitCode: 0, stdout: "", diagnostics };
}

function result(
  stdout: string,
  diagnostics: readonly HookDiagnosticCode[] = [],
): HookExecutionResult {
  return { exitCode: 0, stdout, diagnostics };
}

export class ClaudeHookRuntime {
  readonly #dependencies: HookRuntimeDependencies;
  readonly #clientLoadsContextFile: boolean;
  readonly #retrievalEnabled: boolean;
  readonly #retainSession: boolean;
  readonly #maxContextBytes: number;
  readonly #maxContextItems: number;
  readonly #maxCacheAgeMs: number;

  constructor(
    dependencies: HookRuntimeDependencies,
    options: HookRuntimeOptions = {},
  ) {
    this.#dependencies = dependencies;
    this.#clientLoadsContextFile = options.clientLoadsContextFile ?? false;
    this.#retrievalEnabled = options.retrievalEnabled ?? true;
    this.#retainSession = options.retainSession ?? true;
    this.#maxContextBytes =
      options.maxContextBytes ?? DEFAULT_MAX_CONTEXT_BYTES;
    this.#maxContextItems = options.maxContextItems ?? 8;
    this.#maxCacheAgeMs = options.maxCacheAgeMs ?? DEFAULT_MAX_CACHE_AGE_MS;
    if (
      !Number.isSafeInteger(this.#maxContextBytes) ||
      this.#maxContextBytes < 512 ||
      this.#maxContextBytes > DEFAULT_MAX_CONTEXT_BYTES
    ) {
      throw new RangeError("maxContextBytes must be between 512 and 8192");
    }
    if (
      !Number.isSafeInteger(this.#maxContextItems) ||
      this.#maxContextItems < 0 ||
      this.#maxContextItems > 50
    ) {
      throw new RangeError("maxContextItems must be between 0 and 50");
    }
    if (
      !Number.isSafeInteger(this.#maxCacheAgeMs) ||
      this.#maxCacheAgeMs < 0 ||
      this.#maxCacheAgeMs > 24 * 60 * 60 * 1_000
    ) {
      throw new RangeError("maxCacheAgeMs must be between 0 and 86400000");
    }
  }

  /** Never rejects. A broken memory hook must never block Claude Code. */
  async execute(raw: unknown): Promise<HookExecutionResult> {
    try {
      const input = parseClaudeHookInput(raw);
      if (input === null) return empty(["input-invalid"]);
      switch (input.hookEventName) {
        case "SessionStart":
          return await this.#sessionStart(input);
        case "UserPromptSubmit":
          return await this.#userPrompt(input);
        case "PreCompact":
          return await this.#preCompact(input);
        case "SessionEnd":
          return await this.#sessionEnd(input);
      }
    } catch {
      return empty(["provider-unavailable"]);
    }
  }

  async #sessionKey(input: HookInput): Promise<string> {
    return this.#dependencies.hasher.digestJson(
      {
        domain: "memory-cortex:hook-session:v1",
        sessionId: input.sessionId,
      },
      "sha-256",
    );
  }

  async #sessionStart(
    input: SessionStartHookInput,
  ): Promise<HookExecutionResult> {
    const operation = await timeoutResult(
      HOOK_DEADLINES_MS.SessionStart,
      async (signal) => {
        const sessionKey = await this.#sessionKey(input);
        let cached: HookCacheRecord | null = null;
        let cacheFailed = false;
        try {
          cached = await this.#dependencies.cache.read(sessionKey);
        } catch {
          cacheFailed = true;
        }
        if (cached !== null && this.#cacheIsFresh(cached)) {
          return { sessionKey, cached, cacheFailed };
        }
        const snapshot =
          await this.#dependencies.memory.sessionSnapshot(signal);
        const rendered = renderCandidates(
          snapshot,
          this.#maxContextItems,
          this.#maxContextBytes,
        );
        const record: HookCacheRecord = {
          context: rendered.context,
          generatedAt: this.#dependencies.clock.now().toISOString(),
          status: snapshot.status,
          stale: snapshot.stale,
          partial: snapshot.partial,
        };
        try {
          await this.#dependencies.cache.write(sessionKey, record);
        } catch {
          cacheFailed = true;
        }
        return {
          sessionKey,
          cached: record,
          quarantined: rendered.quarantined,
          cacheFailed,
        };
      },
    );
    if (operation.status === "timeout") {
      return result(
        boundedHookJson(
          "SessionStart",
          "[memory-cortex] status=offline stale=true partial=true",
          this.#maxContextBytes,
        ),
        ["deadline-exceeded"],
      );
    }
    if (operation.status === "failed") {
      return result(
        boundedHookJson(
          "SessionStart",
          "[memory-cortex] status=offline stale=true partial=true",
          this.#maxContextBytes,
        ),
        ["cache-unavailable"],
      );
    }
    const { cached } = operation.value;
    const health = `[memory-cortex] status=${cached.status} stale=${String(cached.stale)} partial=${String(cached.partial)}`;
    const context =
      this.#clientLoadsContextFile && input.source !== "compact"
        ? health
        : cached.context;
    const diagnostics: HookDiagnosticCode[] = [];
    if (operation.value.cacheFailed) diagnostics.push("cache-unavailable");
    if ("quarantined" in operation.value && operation.value.quarantined) {
      diagnostics.push("context-quarantined");
    }
    return result(
      boundedHookJson("SessionStart", context, this.#maxContextBytes),
      diagnostics,
    );
  }

  async #userPrompt(input: UserPromptHookInput): Promise<HookExecutionResult> {
    if (!this.#retrievalEnabled) return empty();
    const prompt = scrubText(input.prompt, "body");
    if (prompt.quarantined) return empty(["prompt-quarantined"]);
    const operation = await timeoutResult(
      HOOK_DEADLINES_MS.UserPromptSubmit,
      async (signal) => {
        const sessionKey = await this.#sessionKey(input);
        const promptKey = await this.#dependencies.hasher.digestJson(
          {
            domain: "memory-cortex:hook-prompt:v1",
            sessionKey,
            prompt: prompt.text,
          },
          "sha-256",
        );
        if (!(await this.#dependencies.idempotency.claim(promptKey))) {
          return { duplicate: true as const };
        }
        const candidates = await this.#dependencies.memory.retrieve(
          prompt.text,
          signal,
        );
        const rendered = renderCandidates(
          candidates,
          this.#maxContextItems,
          this.#maxContextBytes,
        );
        let cacheFailed = false;
        try {
          await this.#dependencies.cache.write(sessionKey, {
            context: rendered.context,
            generatedAt: this.#dependencies.clock.now().toISOString(),
            status: candidates.status,
            stale: candidates.stale,
            partial: candidates.partial,
          });
        } catch {
          cacheFailed = true;
        }
        return {
          duplicate: false as const,
          context: rendered.context,
          quarantined: rendered.quarantined,
          cacheFailed,
        };
      },
    );
    if (operation.status === "timeout") {
      return result(
        boundedHookJson(
          "UserPromptSubmit",
          "[memory-cortex] status=offline stale=true partial=true",
          this.#maxContextBytes,
        ),
        ["deadline-exceeded"],
      );
    }
    if (operation.status === "failed") {
      return result(
        boundedHookJson(
          "UserPromptSubmit",
          "[memory-cortex] status=offline stale=true partial=true",
          this.#maxContextBytes,
        ),
        ["provider-unavailable"],
      );
    }
    if (operation.value.duplicate) return empty();
    return result(
      boundedHookJson(
        "UserPromptSubmit",
        operation.value.context,
        this.#maxContextBytes,
      ),
      [
        ...(operation.value.quarantined
          ? (["context-quarantined"] as const)
          : []),
        ...(operation.value.cacheFailed
          ? (["cache-unavailable"] as const)
          : []),
      ],
    );
  }

  async #preCompact(input: PreCompactHookInput): Promise<HookExecutionResult> {
    const operation = await timeoutResult(
      HOOK_DEADLINES_MS.PreCompact,
      async () => {
        const sessionKey = await this.#sessionKey(input);
        return this.#dependencies.cache.read(sessionKey);
      },
    );
    if (operation.status === "timeout") return empty(["deadline-exceeded"]);
    if (operation.status === "failed" || operation.value === null) {
      return empty(["cache-unavailable"]);
    }
    // Plain stdout is consumed by older Claude Code PreCompact hooks. Current
    // clients also run SessionStart(source=compact), which is the reliable
    // post-compaction reinjection path.
    return result(truncateUtf8(operation.value.context, this.#maxContextBytes));
  }

  async #sessionEnd(input: SessionEndHookInput): Promise<HookExecutionResult> {
    // The one capture write. When capture is gated off, the transcript is never
    // registered and nothing is spooled — but every retrieval path above already
    // ran, so recall/injection is unaffected. This is the whole seam.
    if (!this.#retainSession) return empty();
    const operation = await timeoutResult(
      HOOK_DEADLINES_MS.SessionEnd,
      async () => {
        const sessionKey = await this.#sessionKey(input);
        const transcriptRef = await this.#dependencies.transcripts.register({
          sessionId: input.sessionId,
          transcriptPath: input.transcriptPath,
          cwd: input.cwd,
        });
        const spoolId = await this.#dependencies.hasher.digestJson(
          {
            domain: "memory-cortex:session-spool:v1",
            sessionKey,
            transcriptRef,
          },
          "sha-256",
        );
        return this.#dependencies.spool.enqueue({
          protocolVersion: 1,
          spoolId,
          sessionKey,
          transcriptRef,
          observedAt: this.#dependencies.clock.now().toISOString(),
          reason: input.reason,
          deferMining: input.reason === "clear" || input.reason === "resume",
        });
      },
    );
    if (operation.status === "timeout") return empty(["deadline-exceeded"]);
    if (operation.status === "failed") return empty(["spool-unavailable"]);
    return empty();
  }

  #cacheIsFresh(record: HookCacheRecord): boolean {
    const generatedAt = Date.parse(record.generatedAt);
    const now = this.#dependencies.clock.now().getTime();
    return (
      Number.isFinite(generatedAt) &&
      generatedAt <= now &&
      now - generatedAt <= this.#maxCacheAgeMs
    );
  }
}
