import type { TrustedInvocationContext } from "./types.js";
import { TimestampSchema } from "@memory-cortex/contracts";

const trusted = new WeakSet<object>();

/** Composition roots create this out-of-band; request JSON can never construct one. */
export function createTrustedInvocationContext(input: {
  readonly invocationId: string;
  readonly observedAt: string;
}): TrustedInvocationContext {
  if (
    input.invocationId.trim().length === 0 ||
    input.invocationId.length > 500
  ) {
    throw new TypeError("A bounded invocationId is required");
  }
  if (!TimestampSchema.safeParse(input.observedAt).success) {
    throw new TypeError("A valid observedAt timestamp is required");
  }
  const value = Object.freeze({
    invocationId: input.invocationId,
    observedAt: input.observedAt,
  });
  trusted.add(value);
  return value;
}

export function assertTrustedInvocationContext(
  value: unknown,
): asserts value is TrustedInvocationContext {
  if (typeof value !== "object" || value === null || !trusted.has(value)) {
    throw new TypeError("Trusted invocation context is required");
  }
}
