export type CodexCliExtractorErrorCode =
  | "cancelled"
  | "cleanup-failed"
  | "input-invalid"
  | "input-too-large"
  | "provider-failed"
  | "provider-unavailable"
  | "response-invalid"
  | "response-too-large"
  | "timed-out";

const MESSAGES: Readonly<Record<CodexCliExtractorErrorCode, string>> = {
  cancelled: "Codex CLI extraction was cancelled",
  "cleanup-failed": "Codex CLI extraction cleanup failed",
  "input-invalid": "Codex CLI extraction input is invalid",
  "input-too-large": "Codex CLI extraction input exceeded its limit",
  "provider-failed": "Codex CLI extraction failed",
  "provider-unavailable": "Codex CLI is unavailable",
  "response-invalid": "Codex CLI returned an invalid extraction result",
  "response-too-large": "Codex CLI extraction output exceeded its limit",
  "timed-out": "Codex CLI extraction timed out",
};

/** Stable, provider-neutral error. Raw CLI output and causes are discarded. */
export class CodexCliExtractorError extends Error {
  readonly code: CodexCliExtractorErrorCode;

  constructor(code: CodexCliExtractorErrorCode) {
    super(MESSAGES[code]);
    this.name = "CodexCliExtractorError";
    this.code = code;
    Object.freeze(this);
  }
}

export type ProcessBoundaryErrorCode = "spawn-failed" | "stdin-too-large";

/** Internal error with a fixed code and no retained process cause. */
export class ProcessBoundaryError extends Error {
  readonly code: ProcessBoundaryErrorCode;

  constructor(code: ProcessBoundaryErrorCode) {
    super("Process boundary failed");
    this.name = "ProcessBoundaryError";
    this.code = code;
    Object.freeze(this);
  }
}
