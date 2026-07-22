import { createHash, randomBytes } from "node:crypto";

import type {
  Clock,
  Hasher,
  IdGenerator,
  IncrementalHasher,
  JsonValue,
} from "@memory-cortex/contracts";

export class LocalClock implements Clock {
  now(): Date {
    return new Date();
  }

  async sleep(milliseconds: number): Promise<void> {
    if (!Number.isFinite(milliseconds) || milliseconds < 0)
      throw new RangeError("Sleep duration is invalid");
    await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
  }
}

export class LocalIdGenerator implements IdGenerator {
  generate(kind: string): string {
    if (!/^[a-z][a-z0-9-]{0,63}$/u.test(kind))
      throw new TypeError("Identifier kind is invalid");
    return `${kind}:${randomBytes(24).toString("hex")}`;
  }
}

export class LocalHasher implements Hasher {
  create(algorithm: "sha-256"): IncrementalHasher {
    if (algorithm !== "sha-256") throw new TypeError("Unsupported hash");
    const hash = createHash("sha256");
    let finalized = false;
    return Object.freeze({
      update(chunk: Uint8Array): void {
        if (finalized || !(chunk instanceof Uint8Array))
          throw new TypeError("Hasher state is invalid");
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
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return `{${entries
    .map(([key, item]) => {
      if (item === undefined) throw new TypeError("JSON value is invalid");
      return `${JSON.stringify(key)}:${canonicalJson(item)}`;
    })
    .join(",")}}`;
}
