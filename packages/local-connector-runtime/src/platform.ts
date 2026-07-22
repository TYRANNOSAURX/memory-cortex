import { createHash } from "node:crypto";

import type {
  Clock,
  Hasher,
  IncrementalHasher,
  JsonValue,
} from "@memory-cortex/contracts";

export class LocalConnectorClock implements Clock {
  now(): Date {
    return new Date();
  }

  async sleep(milliseconds: number): Promise<void> {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
      throw new RangeError("Sleep duration is invalid");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
  }
}

export class LocalConnectorHasher implements Hasher {
  create(algorithm: "sha-256"): IncrementalHasher {
    if (algorithm !== "sha-256") throw new TypeError("Unsupported hash");
    const hash = createHash("sha256");
    let finalized = false;
    return Object.freeze({
      update(chunk: Uint8Array): void {
        if (finalized || !(chunk instanceof Uint8Array)) {
          throw new TypeError("Hasher state is invalid");
        }
        hash.update(chunk);
      },
      async digest(): Promise<string> {
        if (finalized) throw new TypeError("Hasher was already finalized");
        finalized = true;
        return `sha256:${hash.digest("hex")}`;
      },
    });
  }

  async digestJson(value: JsonValue, algorithm: "sha-256"): Promise<string> {
    if (algorithm !== "sha-256") throw new TypeError("Unsupported hash");
    return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
  }
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new TypeError("JSON number is invalid");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return `{${entries
    .map(([key, entry]) => {
      if (entry === undefined) throw new TypeError("JSON value is invalid");
      return `${JSON.stringify(key)}:${canonicalJson(entry)}`;
    })
    .join(",")}}`;
}
