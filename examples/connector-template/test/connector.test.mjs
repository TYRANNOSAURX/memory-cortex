import assert from "node:assert/strict";
import test from "node:test";

import { createConnectorInstance } from "@memory-cortex/connector-sdk";
import {
  MockConnectorHost,
  MockConnectorHostError,
  runConnectorConformance,
} from "@memory-cortex/connector-sdk/testing";
import {
  connector,
  createExampleConnectorDefinition,
  manifest,
} from "../dist/index.js";

const context = {
  clock: {
    now: () => new Date("2030-01-02T03:04:05.000Z"),
    sleep: async () => undefined,
  },
  credentials: {
    withSecret: async (_name, operation) => {
      const value = new Uint8Array([1, 2, 3]);
      try {
        return await operation(value);
      } finally {
        value.fill(0);
      }
    },
  },
  hasher: {
    create: () => {
      let size = 0;
      return {
        update: (chunk) => {
          size += chunk.byteLength;
        },
        digest: async () => `fixture-${size}`,
      };
    },
    digestJson: async (value) => `fixture-${canonical(value).length}`,
  },
};

const settings = {
  pageSize: 1,
  changes: [
    {
      kind: "upsert",
      id: "note-alpha",
      revision: "revision-1",
      observedAt: "2030-01-02T03:04:05.000Z",
      body: "Alpha",
    },
    {
      kind: "upsert",
      id: "note-beta",
      revision: "revision-1",
      observedAt: "2030-01-02T03:04:06.000Z",
      body: "Beta",
    },
    {
      kind: "delete",
      id: "note-alpha",
      revision: "revision-2",
      observedAt: "2030-01-02T03:04:07.000Z",
    },
  ],
};

test("runs in the standalone mock host and replays a pre-checkpoint crash", async () => {
  const instance = createExample();
  const host = new MockConnectorHost(instance);

  assert.equal(Object.isFrozen(manifest), true);
  assert.equal(Object.isFrozen(connector.manifest), true);
  assert.equal(Object.isFrozen(instance.manifest), true);

  await assert.doesNotReject(host.authenticate());
  await assert.rejects(
    host.run({ crashAfterApplyAtSequence: 0 }),
    (error) =>
      error instanceof MockConnectorHostError &&
      error.code === "injected-crash",
  );
  assert.equal(host.documents().length, 1);

  const recovered = await host.run();
  assert.equal(recovered.pagesApplied, 0);
  assert.equal(recovered.checkpoint?.cursor.sequence, 0);

  const incremental = await host.run();
  assert.equal(incremental.pagesApplied, 1);
  assert.equal(incremental.checkpoint?.cursor.sequence, 1);
  assert.equal(host.documents().length, 2);

  const deleted = await host.run();
  assert.equal(deleted.pagesApplied, 1);
  assert.equal(deleted.checkpoint?.cursor.sequence, 2);
  assert.deepEqual(
    host.documents().map(({ external_id }) => external_id),
    ["note-beta"],
  );

  const replay = await host.run();
  assert.equal(replay.pagesObserved, 0);
  assert.equal(replay.pagesApplied, 0);
});

test("passes conformance without a Memory Cortex installation", async () => {
  const report = await runConnectorConformance({
    createSubject: createConformanceSubject,
  });

  assert.equal(report.status, "passed");
  assert.equal(
    report.checks.find(({ id }) => id === "checkpoint-replay")?.status,
    "passed",
  );
  assert.equal(
    report.checks.find(({ id }) => id === "deletes")?.status,
    "passed",
  );
});

test("maps malformed provider changes to a provider response failure", async () => {
  const definition = createExampleConnectorDefinition({
    async readChanges() {
      return [{ kind: "upsert" }];
    },
  });
  const instance = createConnectorInstance(definition, {
    instanceId: "malformed-provider",
    settings: { pageSize: 1, changes: [] },
    context,
  });
  const pages = instance.poll(null, {
    cancellation: {
      cancelled: false,
      wait: () => new Promise(() => undefined),
    },
  });
  const iterator = pages[Symbol.asyncIterator]();

  await assert.rejects(iterator.next(), (error) => {
    assert.equal(error.code, "response-invalid");
    assert.equal(error.retryable, false);
    return true;
  });
});

function createConformanceSubject() {
  let visibleChanges = 1;
  const definition = createExampleConnectorDefinition({
    async readChanges({ offset, limit }) {
      return settings.changes.slice(
        offset,
        Math.min(visibleChanges, offset + limit),
      );
    },
  });
  return {
    connector: createConnectorInstance(definition, {
      instanceId: "conformance-installation",
      settings: { pageSize: 100, changes: [] },
      context,
    }),
    crashAfterApplyAtSequence: 0,
    advanceIncremental() {
      visibleChanges = 2;
    },
    advanceDelete() {
      visibleChanges = 3;
      return "note-alpha";
    },
  };
}

function createExample() {
  return createConnectorInstance(connector, {
    instanceId: "example-installation",
    settings,
    context,
  });
}

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key] ?? null)}`)
    .join(",")}}`;
}
