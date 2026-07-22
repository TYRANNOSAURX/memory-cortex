import {
  assertSpaceContext,
  type Hasher,
  type SpaceContext,
} from "@memory-cortex/contracts";

export interface WorkKeyTarget {
  readonly operation: string;
  readonly collection: string;
  readonly resource: string;
  readonly generation: number;
}

/** The sole canonical desired-work key derivation used by the core. */
export async function canonicalWorkKey(
  hasher: Hasher,
  space: SpaceContext,
  target: WorkKeyTarget,
): Promise<string> {
  assertSpaceContext(space);
  assertTarget(target);
  const digest = await hasher.digestJson(
    {
      protocol: "memory-cortex:desired-work:v1",
      operation: target.operation,
      space: space.spaceId,
      collection: target.collection,
      resource: target.resource,
      generation: target.generation,
    },
    "sha-256",
  );
  if (digest.trim().length === 0) {
    throw new TypeError("Hasher returned an empty desired-work digest");
  }
  return digest;
}

export function assertTarget(target: WorkKeyTarget): void {
  for (const [name, value] of [
    ["operation", target.operation],
    ["collection", target.collection],
    ["resource", target.resource],
  ] as const) {
    if (value.trim().length === 0) {
      throw new TypeError(`${name} must be nonempty`);
    }
  }
  if (!Number.isSafeInteger(target.generation) || target.generation < 0) {
    throw new TypeError("generation must be a nonnegative safe integer");
  }
}
