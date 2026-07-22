import {
  createSpaceContext,
  type Capability,
  type SpaceContext,
} from "@memory-cortex/contracts";

export interface ContractCase {
  readonly name: string;
  readonly run: () => Promise<void>;
}

export async function runConformanceSuite(
  cases: readonly ContractCase[],
): Promise<void> {
  for (const contractCase of cases) await contractCase.run();
}

export function syntheticSpace(index: number): SpaceContext {
  const capabilities: Capability[] = [
    "memory:read",
    "memory:write",
    "source:read",
    "source:manage",
    "backup:read",
    "backup:write",
  ];
  return createSpaceContext({
    spaceId: `space-${index}`,
    principalId: `principal-${index}`,
    authority: "interactive",
    capabilities,
  });
}

export function deterministicRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

export function assertEqual(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
    );
  }
}

export function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function assertRejects(
  operation: () => Promise<unknown>,
): Promise<void> {
  try {
    await operation();
  } catch {
    return;
  }
  throw new Error("Expected operation to reject");
}
