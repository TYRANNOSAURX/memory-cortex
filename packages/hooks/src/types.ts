import type {
  FactExtractor,
  Hasher,
  JsonValue,
  SpaceContext,
} from "@memory-cortex/contracts";
import type {
  LedgerApplicationService,
  SearchDocumentRecord,
} from "@memory-cortex/core";

export type HookEventName =
  "PreCompact" | "SessionEnd" | "SessionStart" | "UserPromptSubmit";

export interface CommonHookInput {
  readonly hookEventName: HookEventName;
  readonly sessionId: string;
  readonly transcriptPath: string;
  readonly cwd: string;
}

export interface SessionStartHookInput extends CommonHookInput {
  readonly hookEventName: "SessionStart";
  readonly source: "clear" | "compact" | "resume" | "startup";
}

export interface UserPromptHookInput extends CommonHookInput {
  readonly hookEventName: "UserPromptSubmit";
  readonly prompt: string;
}

export interface PreCompactHookInput extends CommonHookInput {
  readonly hookEventName: "PreCompact";
  readonly trigger: "auto" | "manual";
}

export interface SessionEndHookInput extends CommonHookInput {
  readonly hookEventName: "SessionEnd";
  readonly reason:
    | "bypass_permissions_disabled"
    | "clear"
    | "logout"
    | "other"
    | "prompt_input_exit"
    | "resume";
}

export type HookInput =
  | PreCompactHookInput
  | SessionEndHookInput
  | SessionStartHookInput
  | UserPromptHookInput;

export type HookDiagnosticCode =
  | "cache-unavailable"
  | "context-quarantined"
  | "deadline-exceeded"
  | "input-invalid"
  | "provider-unavailable"
  | "prompt-quarantined"
  | "spool-unavailable";

export interface HookExecutionResult {
  readonly exitCode: 0;
  readonly stdout: string;
  readonly diagnostics: readonly HookDiagnosticCode[];
}

export interface HookCandidateResult {
  readonly records: readonly SearchDocumentRecord[];
  readonly status: "ready" | "degraded" | "offline";
  readonly stale: boolean;
  readonly partial: boolean;
}

export interface HookMemoryProvider {
  sessionSnapshot(signal: AbortSignal): Promise<HookCandidateResult>;
  retrieve(
    scrubbedQuery: string,
    signal: AbortSignal,
  ): Promise<HookCandidateResult>;
}

export interface HookCacheRecord {
  readonly context: string;
  readonly generatedAt: string;
  readonly status: HookCandidateResult["status"];
  readonly stale: boolean;
  readonly partial: boolean;
}

export interface HookContextCache {
  read(sessionKey: string): Promise<HookCacheRecord | null>;
  write(sessionKey: string, record: HookCacheRecord): Promise<void>;
}

export interface HookIdempotencyStore {
  /** Atomically returns true only for the first claim of this opaque key. */
  claim(key: string): Promise<boolean>;
}

export interface TranscriptLocator {
  /** Validates the local path and returns a non-path opaque local reference. */
  register(input: {
    readonly sessionId: string;
    readonly transcriptPath: string;
    readonly cwd: string;
  }): Promise<string>;
}

export interface SessionSpoolRecord {
  readonly protocolVersion: 1;
  readonly spoolId: string;
  readonly sessionKey: string;
  readonly transcriptRef: string;
  readonly observedAt: string;
  readonly reason: SessionEndHookInput["reason"];
  readonly deferMining: boolean;
}

export interface SessionSpool {
  enqueue(record: SessionSpoolRecord): Promise<"created" | "duplicate">;
}

export interface HookClock {
  now(): Date;
}

export interface HookRuntimeDependencies {
  readonly clock: HookClock;
  readonly hasher: Pick<Hasher, "digestJson">;
  readonly memory: HookMemoryProvider;
  readonly cache: HookContextCache;
  readonly idempotency: HookIdempotencyStore;
  readonly transcripts: TranscriptLocator;
  readonly spool: SessionSpool;
}

export interface HookRuntimeOptions {
  /** Suppresses SessionStart's full snapshot; PreCompact still restores it. */
  readonly clientLoadsContextFile?: boolean;
  readonly retrievalEnabled?: boolean;
  /**
   * Whether SessionEnd captures the transcript into the mining spool. Absent
   * means true. `false` gates ONLY capture — the expensive, quota-consuming
   * half — and leaves every retrieval/injection path (SessionStart,
   * UserPromptSubmit, PreCompact) fully live, since recall is a local read that
   * costs no remote quota.
   */
  readonly retainSession?: boolean;
  readonly maxContextBytes?: number;
  readonly maxContextItems?: number;
  readonly maxCacheAgeMs?: number;
}

export interface CleanTranscriptTurn {
  readonly role: "assistant" | "user";
  readonly text: string;
}

export interface CleanTranscript {
  readonly turns: readonly CleanTranscriptTurn[];
  readonly userTurns: number;
  readonly characters: number;
  readonly totalLines: number;
  readonly parseErrors: number;
  readonly quarantinedTurns: number;
  readonly truncated: boolean;
}

export interface TranscriptBounds {
  readonly maxLines: number;
  readonly maxLineCharacters: number;
  readonly maxTurns: number;
  readonly maxCharacters: number;
}

export interface SessionMiningResult {
  readonly extracted: number;
  readonly accepted: number;
  readonly refusedEvidence: number;
  readonly refusedSecret: number;
  readonly ledgerRejected: number;
  readonly transcript: Omit<CleanTranscript, "turns">;
}

export interface SessionMiningDependencies {
  readonly space: SpaceContext;
  readonly ledger: Pick<LedgerApplicationService, "assertFact" | "isBoundTo">;
  readonly extractor: FactExtractor;
  readonly maxFacts?: number;
  readonly transcriptBounds?: Partial<TranscriptBounds>;
}

export type HookJson = JsonValue;
