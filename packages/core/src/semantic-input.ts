/**
 * Portable byte ceiling for text sent to an embedding provider.
 *
 * Canonical facts, stored search documents, and lexical indexes retain their
 * complete text. This boundary applies only to the derived semantic input so
 * providers with finite model contexts fail consistently instead of relying
 * on adapter-specific, silent truncation.
 */
export const MAX_SEMANTIC_INPUT_BYTES = 4_096;

/** Deterministically returns a Unicode-scalar-safe UTF-8 prefix. */
export function boundSemanticInput(
  value: string,
  maxBytes = MAX_SEMANTIC_INPUT_BYTES,
): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("Semantic input byte limit is invalid");
  }

  let bytes = 0;
  const bounded: string[] = [];
  for (let index = 0; index < value.length;) {
    const unit = value.charCodeAt(index);
    const next = value.charCodeAt(index + 1);
    const paired =
      unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
    const loneSurrogate =
      (unit >= 0xd800 && unit <= 0xdfff && !paired) ||
      (unit >= 0xdc00 && unit <= 0xdfff);
    const width = paired ? 2 : 1;
    const scalar = loneSurrogate ? "\uFFFD" : value.slice(index, index + width);
    const scalarBytes = utf8ScalarBytes(scalar.codePointAt(0));
    if (bytes + scalarBytes > maxBytes) break;
    bytes += scalarBytes;
    bounded.push(scalar);
    index += width;
  }
  return bounded.join("");
}

function utf8ScalarBytes(codePoint: number | undefined): number {
  if (codePoint === undefined) return 0;
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}
