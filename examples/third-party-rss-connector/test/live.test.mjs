import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { setTimeout } from "node:timers";

import { createConnectorInstance } from "@memory-cortex/connector-sdk";
import { MockConnectorHost } from "@memory-cortex/connector-sdk/testing";

import { connector } from "../dist/index.js";

const liveEnabled = process.env["RSS_LIVE"] === "1";
const liveUrl = process.env["RSS_LIVE_URL"];

test(
  "opt-in live feed fetch",
  {
    skip: !liveEnabled || !liveUrl ? "set RSS_LIVE=1 and RSS_LIVE_URL" : false,
  },
  async () => {
    const context = {
      clock: {
        now: () => new Date(),
        sleep: (milliseconds) =>
          new Promise((resolve) => setTimeout(resolve, milliseconds)),
      },
      credentials: {
        withSecret: async (_name, operation) => operation(new Uint8Array()),
      },
      hasher: {
        create: () => {
          const hash = createHash("sha256");
          return {
            update: (chunk) => hash.update(chunk),
            digest: async () => hash.digest("hex"),
          };
        },
        digestJson: async (value) =>
          createHash("sha256").update(canonical(value)).digest("hex"),
      },
    };
    const instance = createConnectorInstance(connector, {
      instanceId: "opt-in-live-rss",
      settings: { feedUrl: liveUrl, maxAttempts: 2 },
      context,
    });
    const host = new MockConnectorHost(instance);
    await host.authenticate();
    const result = await host.run();
    assert.ok(result.pagesObserved >= 1);
    assert.ok(host.documents().length >= 1);
  },
);

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key] ?? null)}`)
    .join(",")}}`;
}
