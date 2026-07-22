export interface JsonBounds {
  readonly maxDepth: number;
  readonly maxNodes: number;
  readonly maxStringCharacters: number;
}

export const MCP_JSON_BOUNDS: JsonBounds = Object.freeze({
  maxDepth: 32,
  maxNodes: 10_000,
  maxStringCharacters: 1_048_576,
});

/** Iterative preflight that rejects cycles and unsupported non-JSON values. */
export function isBoundedJson(
  value: unknown,
  bounds: JsonBounds = MCP_JSON_BOUNDS,
): boolean {
  const pending: { readonly value: unknown; readonly depth: number }[] = [
    { value, depth: 0 },
  ];
  const seen = new WeakSet<object>();
  let nodes = 0;
  let characters = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || current.depth > bounds.maxDepth) return false;
    nodes += 1;
    if (nodes > bounds.maxNodes) return false;
    const candidate = current.value;
    if (typeof candidate === "string") {
      characters += candidate.length;
      if (characters > bounds.maxStringCharacters) return false;
      continue;
    }
    if (
      candidate === null ||
      typeof candidate === "boolean" ||
      (typeof candidate === "number" && Number.isFinite(candidate))
    ) {
      continue;
    }
    if (typeof candidate !== "object") return false;
    if (seen.has(candidate)) return false;
    seen.add(candidate);
    if (Array.isArray(candidate)) {
      if (nodes + candidate.length > bounds.maxNodes) return false;
      for (const nested of candidate) {
        pending.push({ value: nested, depth: current.depth + 1 });
      }
      continue;
    }
    const entries = Object.entries(candidate);
    if (nodes + entries.length > bounds.maxNodes) return false;
    for (const [key, nested] of entries) {
      characters += key.length;
      if (characters > bounds.maxStringCharacters) return false;
      pending.push({ value: nested, depth: current.depth + 1 });
    }
  }
  return true;
}
