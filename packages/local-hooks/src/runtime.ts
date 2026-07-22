import type { SearchDocumentRecord } from "@memory-cortex/core";
import {
  ClaudeHookRuntime,
  parseClaudeHookInput,
  type HookCandidateResult,
  type HookExecutionResult,
  type HookMemoryProvider,
  type HookRuntimeOptions,
} from "@memory-cortex/hooks";
import {
  LocalClock,
  LocalHasher,
  type ComposedLocalRuntime,
} from "@memory-cortex/local-runtime";

import { LocalHookStateStore } from "./state.js";

const HOOK_PRUNE_INTERVAL_MS = 15 * 60_000;

export interface LocalClaudeHookRuntimeOptions {
  readonly root: string;
  /** Caller owns and closes this runtime. */
  readonly runtime: ComposedLocalRuntime;
  /** Explicit approved roots; defaults include ~/.claude and CLAUDE_CONFIG_DIR. */
  readonly transcriptRoots?: readonly string[];
  /**
   * Whether SessionEnd captures the transcript into the mining spool. Absent
   * means true. `false` gates capture only; retrieval/injection stays live.
   */
  readonly captureSession?: boolean;
  readonly hooks?: HookRuntimeOptions;
  readonly now?: () => Date;
}

/** Bounded local hook facade. No failure is allowed to block Claude Code. */
export class LocalClaudeHookRuntime {
  readonly state: LocalHookStateStore;
  readonly #runtime: ComposedLocalRuntime;
  readonly #hook: ClaudeHookRuntime;
  readonly #now: () => Date;
  #lastPrunedAt = Number.NEGATIVE_INFINITY;
  #closed = false;

  constructor(options: LocalClaudeHookRuntimeOptions) {
    this.#runtime = options.runtime;
    const clock = new LocalClock();
    const now = options.now ?? (() => clock.now());
    this.#now = now;
    const hasher = new LocalHasher();
    this.state = new LocalHookStateStore({
      root: options.root,
      space: options.runtime.space,
      hasher,
      ...(options.transcriptRoots === undefined
        ? {}
        : { transcriptRoots: options.transcriptRoots }),
      now,
    });
    this.#hook = new ClaudeHookRuntime(
      {
        clock: { now },
        hasher,
        memory: new LocalHookMemory(options.runtime),
        cache: this.state,
        idempotency: this.state,
        transcripts: this.state.transcripts,
        spool: this.state,
      },
      {
        ...options.hooks,
        retainSession:
          options.captureSession ?? options.hooks?.retainSession ?? true,
      },
    );
  }

  async execute(raw: unknown): Promise<HookExecutionResult> {
    if (this.#closed) return unavailable();
    try {
      this.#pruneIfDue();
      if (await this.#runtime.reconciliationRequired()) return unavailable();
      const parsed = parseClaudeHookInput(raw);
      // Exact-only has no extractor. Do not retain session text that cannot be
      // consumed; snapshot and lexical prompt retrieval remain active.
      if (
        this.#runtime.profile === "exact-only" &&
        parsed?.hookEventName === "SessionEnd"
      ) {
        return { exitCode: 0, stdout: "", diagnostics: [] };
      }
      return await this.#hook.execute(raw);
    } catch {
      return unavailable();
    }
  }

  #pruneIfDue(): void {
    const now = this.#now();
    const timestamp = now.getTime();
    if (
      !Number.isFinite(timestamp) ||
      timestamp - this.#lastPrunedAt < HOOK_PRUNE_INTERVAL_MS
    ) {
      return;
    }
    try {
      this.state.prune({ now });
      this.#lastPrunedAt = timestamp;
    } catch {
      // Hook execution must remain fail-open; scheduled maintenance retries.
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.state.close();
  }
}

class LocalHookMemory implements HookMemoryProvider {
  constructor(private readonly runtime: ComposedLocalRuntime) {}

  async sessionSnapshot(signal: AbortSignal): Promise<HookCandidateResult> {
    aborted(signal);
    const records = await this.runtime.projections.listCurrent(
      this.runtime.space,
      20,
    );
    aborted(signal);
    return {
      records,
      status: "ready",
      stale: false,
      partial: false,
    };
  }

  async retrieve(
    query: string,
    signal: AbortSignal,
  ): Promise<HookCandidateResult> {
    aborted(signal);
    const result = await this.runtime.search.search(this.runtime.space, {
      protocolVersion: 1,
      query,
      limit: 20,
      includeProvenance: true,
    });
    const ids = [
      ...new Set([
        ...result.exact.map(({ document }) => document.documentId),
        ...result.semantic.map(({ document }) => document.documentId),
      ]),
    ];
    const records: readonly SearchDocumentRecord[] =
      ids.length === 0
        ? []
        : await this.runtime.projections.getMany(this.runtime.space, ids);
    aborted(signal);
    return {
      records,
      status: result.partial ? "degraded" : "ready",
      stale: result.warnings.some((warning) => warning.includes("stale")),
      partial: result.partial,
    };
  }
}

function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("Local hook request was aborted");
}

function unavailable(): HookExecutionResult {
  return {
    exitCode: 0,
    stdout: "",
    diagnostics: ["provider-unavailable"],
  };
}
