import { scrubText } from "@memory-cortex/core";

import type {
  CleanTranscript,
  CleanTranscriptTurn,
  TranscriptBounds,
} from "./types.js";

export const DEFAULT_TRANSCRIPT_BOUNDS: TranscriptBounds = Object.freeze({
  maxLines: 100_000,
  maxLineCharacters: 2 * 1024 * 1024,
  maxTurns: 10_000,
  maxCharacters: 2 * 1024 * 1024,
});

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/giu;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textBlocks(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const output: string[] = [];
  for (const block of value) {
    if (!isRecord(block)) continue;
    if (block["type"] === "text" && typeof block["text"] === "string") {
      output.push(block["text"]);
    }
  }
  return output.join("\n");
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

function normalizeBounds(
  overrides: Partial<TranscriptBounds> = {},
): TranscriptBounds {
  const result = { ...DEFAULT_TRANSCRIPT_BOUNDS, ...overrides };
  positiveInteger(result.maxLines, "maxLines");
  positiveInteger(result.maxLineCharacters, "maxLineCharacters");
  positiveInteger(result.maxTurns, "maxTurns");
  positiveInteger(result.maxCharacters, "maxCharacters");
  return Object.freeze(result);
}

function extractTurn(value: unknown): CleanTranscriptTurn | null {
  if (!isRecord(value)) return null;
  const type = value["type"];
  if (type !== "user" && type !== "assistant") return null;
  if (
    value["isSidechain"] === true ||
    value["isCompactSummary"] === true ||
    value["isVisibleInTranscriptOnly"] === true ||
    (type === "user" && value["isMeta"] === true)
  ) {
    return null;
  }
  const message = value["message"];
  if (!isRecord(message)) return null;
  if (
    (type === "user" &&
      (value["userType"] !== "external" || message["role"] !== "user")) ||
    (type === "assistant" && message["role"] !== "assistant")
  ) {
    return null;
  }
  let text = textBlocks(message["content"]);
  if (type === "user") text = text.replace(SYSTEM_REMINDER, " ");
  text = text.trim();
  return text.length === 0 ? null : { role: type, text };
}

/**
 * Tolerant JSONL parser. It keeps only externally-authored user text and
 * assistant text blocks, mechanically excluding tool, thinking, sidechain,
 * metadata, compact-summary, image, attachment, and injected reminder bodies.
 */
export async function cleanClaudeTranscript(
  lines: AsyncIterable<string>,
  overrides: Partial<TranscriptBounds> = {},
): Promise<CleanTranscript> {
  const bounds = normalizeBounds(overrides);
  const turns: CleanTranscriptTurn[] = [];
  let userTurns = 0;
  let characters = 0;
  let totalLines = 0;
  let parseErrors = 0;
  let quarantinedTurns = 0;
  let truncated = false;

  for await (const rawLine of lines) {
    totalLines += 1;
    if (totalLines > bounds.maxLines) {
      truncated = true;
      break;
    }
    if (rawLine.length > bounds.maxLineCharacters) {
      parseErrors += 1;
      continue;
    }
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      parseErrors += 1;
      continue;
    }
    const turn = extractTurn(parsed);
    if (turn === null) continue;
    const scrubbed = scrubText(turn.text, "body");
    if (scrubbed.quarantined) {
      quarantinedTurns += 1;
      continue;
    }
    if (
      turns.length >= bounds.maxTurns ||
      characters + scrubbed.text.length > bounds.maxCharacters
    ) {
      truncated = true;
      break;
    }
    turns.push({ role: turn.role, text: scrubbed.text });
    characters += scrubbed.text.length;
    if (turn.role === "user") userTurns += 1;
  }

  return Object.freeze({
    turns: Object.freeze(turns),
    userTurns,
    characters,
    totalLines,
    parseErrors,
    quarantinedTurns,
    truncated,
  });
}
