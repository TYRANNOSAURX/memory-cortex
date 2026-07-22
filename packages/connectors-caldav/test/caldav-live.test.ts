import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type {
  ConnectorHasher,
  ConnectorIncrementalHasher,
  ConnectorJsonValue,
  SourcePage,
} from "@memory-cortex/connector-sdk";

import { CalDavCalendarConnector, createCalDavFetch } from "../src/index.js";

const LIVE = process.env["MEMORY_CORTEX_CALDAV_LIVE"] === "1";
const liveDescribe = LIVE ? describe : describe.skip;

liveDescribe("CalDAV live sandbox", () => {
  it("performs read-only initial and incremental sync", async () => {
    const collectionUrl = required("MEMORY_CORTEX_CALDAV_COLLECTION_URL");
    const authorization = required("MEMORY_CORTEX_CALDAV_AUTHORIZATION");
    const connector = new CalDavCalendarConnector({
      config: {
        connectorInstanceId: "caldav-live-sandbox",
        collectionUrl,
        source: "caldav-live-sandbox",
        pageSize: 100,
      },
      clock: {
        now: () => new Date(),
        sleep: (milliseconds) =>
          new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
      },
      hasher: new NodeHasher(),
      authorization: {
        async getAuthorization() {
          return authorization;
        },
      },
      fetch: createCalDavFetch({ collectionUrl }),
    });
    const initial = await collect(connector.poll(null, context()));
    expect(initial).toHaveLength(1);
    const checkpoint = initial[0]?.checkpoint.cursor;
    expect(checkpoint).toBeDefined();
    const incremental = await collect(
      connector.poll(checkpoint ?? null, context()),
    );
    expect(incremental).toHaveLength(1);
    expect(incremental[0]?.checkpoint.cursor.sequence).toBe(
      (checkpoint?.sequence ?? 0) + 1,
    );
  });
});

class NodeHasher implements ConnectorHasher {
  create(): ConnectorIncrementalHasher {
    const hash = createHash("sha256");
    return {
      update: (chunk) => hash.update(chunk),
      async digest() {
        return hash.digest("hex");
      },
    };
  }

  async digestJson(value: ConnectorJsonValue): Promise<string> {
    return createHash("sha256").update(canonical(value)).digest("hex");
  }
}

function context() {
  return {
    cancellation: {
      cancelled: false,
      wait: () => new Promise<void>(() => undefined),
    },
  };
}

async function collect(
  iterable: AsyncIterable<SourcePage>,
): Promise<SourcePage[]> {
  const output: SourcePage[] = [];
  for await (const page of iterable) output.push(page);
  return output;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${name} is required when live tests are enabled`);
  }
  return value;
}

function canonical(value: ConnectorJsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(",")}}`;
}
