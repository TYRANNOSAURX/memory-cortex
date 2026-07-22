import {
  chunkSanitizedContent,
  validateChunkOptions,
  type SanitizedContent,
} from "./chunker.js";
import { evaluateFilename } from "./filename-policy.js";
import { scrubMetadata, scrubText } from "./scrubber.js";
import type {
  ChunkHasher,
  ChunkOptions,
  OutboundPreparationResult,
  OutboundSourceRequest,
  PreparedSourceManifest,
  RawSourceContent,
  ScrubFinding,
  ScrubScope,
} from "./types.js";

function optionalScrub(
  value: string | undefined,
  scope: ScrubScope,
): {
  readonly value?: string;
  readonly findings: readonly ScrubFinding[];
  readonly quarantined: boolean;
} {
  if (value === undefined) return { findings: [], quarantined: false };
  const result = scrubText(value, scope);
  return {
    value: result.text,
    findings: result.findings,
    quarantined: result.quarantined,
  };
}

function sanitizeContent(content: RawSourceContent): {
  readonly content: SanitizedContent;
  readonly findings: readonly ScrubFinding[];
  readonly quarantined: boolean;
} {
  const findings: ScrubFinding[] = [];
  let quarantined = false;
  const context = optionalScrub(content.contextHeader, "context");
  findings.push(...context.findings);
  quarantined ||= context.quarantined;

  if (content.kind === "prose") {
    const text = scrubText(content.text, "body");
    findings.push(...text.findings);
    quarantined ||= text.quarantined;
    return {
      content: {
        kind: "prose",
        text: text.text,
        ...(context.value === undefined
          ? {}
          : { contextHeader: context.value }),
      },
      findings,
      quarantined,
    };
  }

  if (content.kind === "table") {
    const header = scrubText(content.header, "body");
    findings.push(...header.findings);
    quarantined ||= header.quarantined;
    const rows: string[] = [];
    for (const row of content.rows) {
      const result = scrubText(row, "body");
      rows.push(result.text);
      findings.push(...result.findings);
      quarantined ||= result.quarantined;
    }
    return {
      content: {
        kind: "table",
        header: header.text,
        rows,
        ...(context.value === undefined
          ? {}
          : { contextHeader: context.value }),
      },
      findings,
      quarantined,
    };
  }

  const turns: { role: "user" | "assistant"; text: string }[] = [];
  for (const turn of content.turns) {
    if (turn.role !== "user" && turn.role !== "assistant") {
      throw new TypeError("session turns must use user or assistant roles");
    }
    const result = scrubText(turn.text, "body");
    turns.push({ role: turn.role, text: result.text });
    findings.push(...result.findings);
    quarantined ||= result.quarantined;
  }
  return {
    content: {
      kind: "session",
      turns,
      ...(context.value === undefined ? {} : { contextHeader: context.value }),
    },
    findings,
    quarantined,
  };
}

/**
 * The sole raw-source entry point for this package. Policy and complete-source
 * scrubbing finish before chunk generation begins.
 */
export async function prepareOutboundSource(
  request: OutboundSourceRequest,
  options: ChunkOptions,
  hasher: ChunkHasher,
): Promise<OutboundPreparationResult> {
  const denial = evaluateFilename(request.filename);
  if (denial !== null) {
    return { outcome: "denied", denial, chunks: [] };
  }
  validateChunkOptions(options);

  const content = await request.load();
  const sourceId = scrubText(request.sourceId, "source-id");
  const filename = scrubText(request.filename, "filename");
  const label = optionalScrub(request.label, "label");
  const errorSummary = optionalScrub(request.errorSummary, "error-summary");
  const metadata = scrubMetadata(request.metadata ?? {});
  const sanitizedContent = sanitizeContent(content);

  const findings = [
    ...sourceId.findings,
    ...filename.findings,
    ...label.findings,
    ...errorSummary.findings,
    ...metadata.findings,
    ...sanitizedContent.findings,
  ];
  const quarantined =
    sourceId.quarantined ||
    filename.quarantined ||
    label.quarantined ||
    errorSummary.quarantined ||
    metadata.quarantined ||
    sanitizedContent.quarantined;
  if (quarantined) {
    return { outcome: "quarantined", findings, chunks: [] };
  }

  const manifest: PreparedSourceManifest = {
    sourceId: sourceId.text,
    filename: filename.text,
    ...(label.value === undefined ? {} : { label: label.value }),
    ...(errorSummary.value === undefined
      ? {}
      : { errorSummary: errorSummary.value }),
    metadata: metadata.metadata,
    kind: content.kind,
  };
  const chunks = await chunkSanitizedContent(
    manifest.sourceId,
    sanitizedContent.content,
    options,
    hasher,
  );
  return { outcome: "prepared", manifest, findings, chunks };
}
