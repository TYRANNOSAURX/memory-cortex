import { createHash } from "node:crypto";

import {
  assertSpaceContext,
  type JsonValue,
  type SpaceContext,
} from "@memory-cortex/contracts";

export function scopeKey(space: SpaceContext): string {
  assertSpaceContext(space);
  return space.spaceId;
}

export function cloneBytes(value: Uint8Array): Uint8Array {
  return Uint8Array.from(value);
}

export function cloneJson<T extends JsonValue>(value: T): T {
  return structuredClone(value);
}

export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  // RFC 8785 orders property names by UTF-16 code units, independent of locale.
  const entries = Object.entries(value).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
}

export function hashJson(value: JsonValue): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

export function metadataMatches(
  actual: Readonly<Record<string, JsonValue>>,
  expected: Readonly<Record<string, JsonValue>> | undefined,
): boolean {
  if (expected === undefined) return true;
  return Object.entries(expected).every(
    ([key, value]) =>
      key in actual &&
      canonicalJson(actual[key] ?? null) === canonicalJson(value),
  );
}

export function iso(date: Date): string {
  return date.toISOString();
}
