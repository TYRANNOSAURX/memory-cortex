import type {
  SearchDocumentRecord,
  TrustedContextItem,
  TrustedContextLimits,
  TrustedContextSelection,
} from "./types.js";

function isExplicitlyPromoted(record: SearchDocumentRecord): boolean {
  return (
    record.authority === "interactive" &&
    record.document.provenance.some((entry) => entry.kind === "promotion")
  );
}

/**
 * Connector, session-miner, and model-derived text is evidence, not trusted
 * instruction context. It becomes eligible only through an explicit promotion
 * that creates an interactive-authority record and preserves provenance.
 */
export function isTrustedContextRecord(record: SearchDocumentRecord): boolean {
  if (!record.current) return false;

  if (record.origin === "interactive") {
    return record.authority === "interactive";
  }
  if (record.origin === "admin") return false;

  return isExplicitlyPromoted(record);
}

function validateLimits(limits: TrustedContextLimits): void {
  if (!Number.isInteger(limits.maxItems) || limits.maxItems < 0) {
    throw new RangeError("maxItems must be a non-negative integer");
  }
  if (!Number.isInteger(limits.maxCharacters) || limits.maxCharacters < 0) {
    throw new RangeError("maxCharacters must be a non-negative integer");
  }
}

function toItem(record: SearchDocumentRecord): TrustedContextItem {
  const base = {
    documentId: record.document.documentId,
    excerpt: record.document.excerpt,
    sourceKind: record.document.sourceKind,
    provenance: record.document.provenance,
  };
  return record.document.title === undefined
    ? base
    : { ...base, title: record.document.title };
}

/** Preserves candidate order while enforcing hard item and character caps. */
export function selectTrustedContext(
  candidates: readonly SearchDocumentRecord[],
  limits: TrustedContextLimits,
): TrustedContextSelection {
  validateLimits(limits);

  const items: TrustedContextItem[] = [];
  const seen = new Set<string>();
  let characters = 0;
  let excludedUntrusted = 0;
  let excludedOverBudget = 0;

  for (const candidate of candidates) {
    if (seen.has(candidate.document.documentId)) continue;
    seen.add(candidate.document.documentId);

    if (!isTrustedContextRecord(candidate)) {
      excludedUntrusted += 1;
      continue;
    }

    const itemCharacters = candidate.document.excerpt.length;
    if (
      items.length >= limits.maxItems ||
      characters + itemCharacters > limits.maxCharacters
    ) {
      excludedOverBudget += 1;
      continue;
    }

    items.push(toItem(candidate));
    characters += itemCharacters;
  }

  return Object.freeze({
    items: Object.freeze(items),
    characters,
    excludedUntrusted,
    excludedOverBudget,
  });
}
