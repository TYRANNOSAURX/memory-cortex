import type {
  ChunkHasher,
  ChunkLocation,
  ChunkOptions,
  PreparedChunk,
  SessionRole,
  SourceMetadataValue,
  TableRowSpan,
} from "./types.js";

interface TextSpan {
  readonly start: number;
  readonly endExclusive: number;
}

interface DraftChunk {
  readonly storedText: string;
  readonly embeddingText: string;
  readonly location: ChunkLocation;
}

export type SanitizedContent =
  | {
      readonly kind: "prose";
      readonly text: string;
      readonly contextHeader?: string;
    }
  | {
      readonly kind: "table";
      readonly header: string;
      readonly rows: readonly string[];
      readonly contextHeader?: string;
    }
  | {
      readonly kind: "session";
      readonly turns: readonly {
        readonly role: SessionRole;
        readonly text: string;
      }[];
      readonly contextHeader?: string;
    };

export class ChunkConfigurationError extends Error {
  readonly code = "invalid-chunk-configuration";

  constructor(message: string) {
    super(message);
    this.name = "ChunkConfigurationError";
  }
}

export function validateChunkOptions(
  options: ChunkOptions,
): Required<ChunkOptions> {
  const values = [options.targetChars, options.maxChars, options.overlapChars];
  if (!values.every(Number.isSafeInteger)) {
    throw new ChunkConfigurationError("chunk sizes must be safe integers");
  }
  if (options.targetChars <= 0 || options.maxChars <= 0) {
    throw new ChunkConfigurationError(
      "targetChars and maxChars must be positive",
    );
  }
  if (options.targetChars > options.maxChars) {
    throw new ChunkConfigurationError("targetChars must not exceed maxChars");
  }
  if (options.overlapChars < 0 || options.overlapChars >= options.targetChars) {
    throw new ChunkConfigurationError(
      "overlapChars must be non-negative and less than targetChars",
    );
  }
  const maxTableRows = options.maxTableRows ?? 50;
  if (
    !Number.isSafeInteger(maxTableRows) ||
    maxTableRows <= 0 ||
    maxTableRows > 1_000
  ) {
    throw new ChunkConfigurationError(
      "maxTableRows must be an integer between 1 and 1000",
    );
  }
  return { ...options, maxTableRows };
}

function contextPrefix(contextHeader: string | undefined): string {
  return contextHeader === undefined || contextHeader.length === 0
    ? ""
    : `${contextHeader}\n\n`;
}

function contentLimits(
  options: Required<ChunkOptions>,
  fixedPrefixLength: number,
): { readonly target: number; readonly max: number } {
  const target = options.targetChars - fixedPrefixLength;
  const max = options.maxChars - fixedPrefixLength;
  if (target <= 0 || max <= 0 || options.overlapChars >= target) {
    throw new ChunkConfigurationError(
      "context or structural headers leave insufficient room for content",
    );
  }
  return { target, max };
}

function chooseEnd(
  text: string,
  start: number,
  target: number,
  max: number,
): number {
  if (start + max >= text.length) return text.length;
  const preferred = Math.min(start + target, text.length);
  const minimum = Math.min(
    start + Math.max(1, Math.floor(target / 2)),
    preferred,
  );

  for (let index = preferred - 1; index >= minimum; index -= 1) {
    if (/\s/u.test(text[index] ?? "")) return index + 1;
  }
  const hardEnd = Math.min(start + max, text.length);
  for (let index = preferred; index < hardEnd; index += 1) {
    if (/\s/u.test(text[index] ?? "")) return index + 1;
  }
  return hardEnd;
}

function splitText(
  text: string,
  target: number,
  max: number,
  overlap: number,
): TextSpan[] {
  if (text.length === 0) return [];
  const spans: TextSpan[] = [];
  let start = 0;
  while (start < text.length) {
    const endExclusive = chooseEnd(text, start, target, max);
    if (endExclusive <= start) {
      throw new Error("chunker failed to make forward progress");
    }
    spans.push({ start, endExclusive });
    if (endExclusive === text.length) break;
    start = Math.max(start + 1, endExclusive - overlap);
  }
  return spans;
}

function proseChunks(
  text: string,
  context: string | undefined,
  options: Required<ChunkOptions>,
): DraftChunk[] {
  const prefix = contextPrefix(context);
  const limits = contentLimits(options, prefix.length);
  return splitText(text, limits.target, limits.max, options.overlapChars).map(
    (span) => {
      const storedText = text.slice(span.start, span.endExclusive);
      return {
        storedText,
        embeddingText: prefix + storedText,
        location: { kind: "prose", ...span },
      };
    },
  );
}

function makeTableChunk(
  header: string,
  rows: readonly string[],
  spans: readonly TableRowSpan[],
  prefix: string,
): DraftChunk {
  const storedText = [header, ...rows].join("\n");
  return {
    storedText,
    embeddingText: prefix + storedText,
    location: { kind: "table", rows: spans },
  };
}

function tableChunks(
  header: string,
  rows: readonly string[],
  context: string | undefined,
  options: Required<ChunkOptions>,
): DraftChunk[] {
  if (header.length === 0) {
    throw new ChunkConfigurationError("table header must not be empty");
  }
  const prefix = contextPrefix(context);
  const limits = contentLimits(options, prefix.length);
  if (header.length > limits.max) {
    throw new ChunkConfigurationError("table header exceeds maxChars");
  }
  if (rows.length === 0) {
    return [makeTableChunk(header, [], [], prefix)];
  }
  const rowCapacity = limits.max - header.length - 1;
  if (rowCapacity <= 0) {
    throw new ChunkConfigurationError(
      "table header leaves insufficient room for a row",
    );
  }

  const chunks: DraftChunk[] = [];
  let pendingRows: string[] = [];
  let pendingSpans: TableRowSpan[] = [];

  const flush = (): void => {
    if (pendingRows.length === 0) return;
    chunks.push(makeTableChunk(header, pendingRows, pendingSpans, prefix));
    pendingRows = [];
    pendingSpans = [];
  };

  rows.forEach((row, rowIndex) => {
    if (row.length > rowCapacity) {
      flush();
      let start = 0;
      while (start < row.length) {
        const endExclusive = Math.min(start + rowCapacity, row.length);
        chunks.push(
          makeTableChunk(
            header,
            [row.slice(start, endExclusive)],
            [{ rowIndex, start, endExclusive }],
            prefix,
          ),
        );
        start = endExclusive;
      }
      return;
    }

    const candidateLength =
      header.length +
      1 +
      pendingRows.reduce((total, item) => total + item.length + 1, 0) +
      row.length;
    if (
      pendingRows.length > 0 &&
      (candidateLength > limits.target ||
        pendingRows.length >= options.maxTableRows)
    ) {
      flush();
    }
    pendingRows.push(row);
    pendingSpans.push({ rowIndex, start: 0, endExclusive: row.length });
  });
  flush();
  return chunks;
}

function sessionChunks(
  turns: readonly { readonly role: SessionRole; readonly text: string }[],
  context: string | undefined,
  options: Required<ChunkOptions>,
): DraftChunk[] {
  const prefix = contextPrefix(context);
  const chunks: DraftChunk[] = [];
  turns.forEach((turn, turnIndex) => {
    const rolePrefix = `${turn.role}: `;
    const limits = contentLimits(options, prefix.length + rolePrefix.length);
    if (turn.text.length === 0) {
      const storedText = rolePrefix.trimEnd();
      chunks.push({
        storedText,
        embeddingText: prefix + storedText,
        location: {
          kind: "session",
          turnIndex,
          role: turn.role,
          start: 0,
          endExclusive: 0,
        },
      });
      return;
    }
    for (const span of splitText(
      turn.text,
      limits.target,
      limits.max,
      options.overlapChars,
    )) {
      const storedText =
        rolePrefix + turn.text.slice(span.start, span.endExclusive);
      chunks.push({
        storedText,
        embeddingText: prefix + storedText,
        location: {
          kind: "session",
          turnIndex,
          role: turn.role,
          ...span,
        },
      });
    }
  });
  return chunks;
}

function safeDigest(value: string): string {
  const normalized = value
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9._~-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  return normalized.length === 0 ? "digest" : normalized;
}

function locationAsMetadata(location: ChunkLocation): SourceMetadataValue {
  if (location.kind === "table") {
    return {
      kind: location.kind,
      rows: location.rows.map((row) => ({
        rowIndex: row.rowIndex,
        start: row.start,
        endExclusive: row.endExclusive,
      })),
    };
  }
  return { ...location };
}

export async function chunkSanitizedContent(
  sourceId: string,
  content: SanitizedContent,
  rawOptions: ChunkOptions,
  hasher: ChunkHasher,
): Promise<readonly PreparedChunk[]> {
  const options = validateChunkOptions(rawOptions);
  const drafts =
    content.kind === "prose"
      ? proseChunks(content.text, content.contextHeader, options)
      : content.kind === "table"
        ? tableChunks(
            content.header,
            content.rows,
            content.contextHeader,
            options,
          )
        : sessionChunks(content.turns, content.contextHeader, options);

  const collisions = new Map<string, number>();
  const chunks: PreparedChunk[] = [];
  for (const [ordinal, draft] of drafts.entries()) {
    const digest = await hasher.digestJson(
      {
        sourceId,
        kind: content.kind,
        ordinal,
        storedText: draft.storedText,
        location: locationAsMetadata(draft.location),
      },
      "sha-256",
    );
    const base = `chunk-${safeDigest(digest)}`;
    const collision = (collisions.get(base) ?? 0) + 1;
    collisions.set(base, collision);
    const suffix = collision === 1 ? "" : `~${collision}`;
    const id = base.slice(0, 80 - suffix.length) + suffix;
    chunks.push({ id, ordinal, ...draft });
  }
  return chunks;
}
