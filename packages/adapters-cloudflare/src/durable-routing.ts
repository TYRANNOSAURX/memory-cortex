import {
  assertSpaceContext,
  type SpaceContext,
} from "@memory-cortex/contracts";

import { sha256Hex } from "./util.js";

const SPACE_OBJECT_NAME_DOMAIN = "memory-cortex:space-object:v1\u0000";

/**
 * Minimal namespace surface shared by the writer and work-queue routers.
 * Cloudflare runtime types intentionally do not escape this adapter package.
 */
export interface DurableObjectNamespaceLike<Stub> {
  getByName(name: string): Stub;
}

/**
 * Produces the only Durable Object instance name used by this adapter. The
 * logical space identifier never crosses the namespace boundary.
 */
export async function opaqueSpaceObjectName(
  space: SpaceContext,
): Promise<string> {
  assertSpaceContext(space);
  return sha256Hex(`${SPACE_OBJECT_NAME_DOMAIN}${space.spaceId}`);
}

export class DurableAdapterError extends Error {
  readonly code:
    | "invalid-durable-request"
    | "invalid-durable-response"
    | "invalid-durable-attestation"
    | "durable-operation-failed"
    | "durable-state-invalid";

  constructor(code: DurableAdapterError["code"], message: string) {
    super(message);
    this.name = "DurableAdapterError";
    this.code = code;
  }
}

export function parseStrictObject(
  value: unknown,
  keys: readonly string[],
): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new DurableAdapterError(
      "invalid-durable-request",
      "Durable Object request is invalid",
    );
  }
  const record = value as Readonly<Record<string, unknown>>;
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    throw new DurableAdapterError(
      "invalid-durable-request",
      "Durable Object request is invalid",
    );
  }
  return record;
}

export function parseWireJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new DurableAdapterError(
      "invalid-durable-request",
      "Durable Object request is invalid",
    );
  }
}

export function stableOperationFailure(message: string): DurableAdapterError {
  return new DurableAdapterError("durable-operation-failed", message);
}
