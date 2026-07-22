import { createHash, randomBytes } from "node:crypto";

import type {
  Clock,
  IncrementalHasher,
  JsonValue,
} from "@memory-cortex/contracts";

export class NodeClock implements Clock {
  now(): Date {
    return new Date();
  }
  sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }
}

export class NodeIdGenerator {
  generate(prefix: string): string {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(prefix)) {
      throw new TypeError("Identifier prefix is invalid");
    }
    return `${prefix}-${randomBytes(16).toString("hex")}`;
  }
}

export class NodeJsonHasher {
  create(algorithm: "sha-256"): IncrementalHasher {
    if (algorithm !== "sha-256")
      throw new TypeError("Hash algorithm is invalid");
    const hash = createHash("sha256");
    let complete = false;
    return {
      update(chunk) {
        if (complete) throw new TypeError("Hash is already complete");
        hash.update(chunk);
      },
      async digest() {
        if (complete) throw new TypeError("Hash is already complete");
        complete = true;
        return `sha256:${hash.digest("hex")}`;
      },
    };
  }

  async digestJson(value: JsonValue, algorithm: "sha-256"): Promise<string> {
    if (algorithm !== "sha-256")
      throw new TypeError("Hash algorithm is invalid");
    return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
  }
}

function canonicalJson(value: JsonValue): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("JSON number is invalid");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const object = value as { readonly [key: string]: JsonValue };
  return `{${Object.keys(object)
    .sort()
    .map((key) => {
      const nested = object[key];
      if (nested === undefined) throw new TypeError("JSON value is invalid");
      return `${JSON.stringify(key)}:${canonicalJson(nested)}`;
    })
    .join(",")}}`;
}
