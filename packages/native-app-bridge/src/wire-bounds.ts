export const NATIVE_APP_MAX_JSON_DEPTH = 24;
export const NATIVE_APP_MAX_JSON_NODES = 10_000;
export const NATIVE_APP_MAX_JSON_KEY_CODE_UNITS = 512;
export const NATIVE_APP_MAX_JSON_STRING_CODE_UNITS = 131_072;
export const NATIVE_APP_MAX_FACT_VALUE_BYTES = 131_072;
export const NATIVE_APP_MAX_HEALTH_COMPONENTS = 128;
export const NATIVE_APP_MAX_TIMESTAMP_CODE_UNITS = 64;

/**
 * JSON numbers cross the Node/Swift boundary without an arbitrary-precision
 * representation. Integral values therefore have to remain exactly
 * representable by both runtimes.
 */
export function isProtocolSafeNumber(value: number): boolean {
  return (
    Number.isFinite(value) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value))
  );
}

/**
 * Iterative structural budget for decoded wire JSON. The root is depth zero;
 * every container and scalar counts as one node. Object keys are bounded but
 * are not counted as nodes.
 */
export function isBoundedNativeJson(value: unknown): boolean {
  const pending: { readonly value: unknown; readonly depth: number }[] = [
    { value, depth: 0 },
  ];
  let nodes = 0;
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === undefined) break;
    nodes += 1;
    if (
      nodes > NATIVE_APP_MAX_JSON_NODES ||
      next.depth > NATIVE_APP_MAX_JSON_DEPTH
    ) {
      return false;
    }
    if (typeof next.value === "string") {
      if (next.value.length > NATIVE_APP_MAX_JSON_STRING_CODE_UNITS) {
        return false;
      }
      continue;
    }
    if (
      next.value === null ||
      typeof next.value === "boolean" ||
      (typeof next.value === "number" && isProtocolSafeNumber(next.value))
    ) {
      continue;
    }
    if (Array.isArray(next.value)) {
      for (const child of next.value) {
        pending.push({ value: child, depth: next.depth + 1 });
      }
      continue;
    }
    if (typeof next.value === "object") {
      for (const [key, child] of Object.entries(next.value)) {
        if (
          key.length > NATIVE_APP_MAX_JSON_KEY_CODE_UNITS ||
          child === undefined
        ) {
          return false;
        }
        pending.push({ value: child, depth: next.depth + 1 });
      }
      continue;
    }
    return false;
  }
  return true;
}

export function encodedJsonBytes(value: unknown): number {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return Number.POSITIVE_INFINITY;
    return new TextEncoder().encode(encoded).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}
