import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createConnectorInstance } from "@memory-cortex/connector-sdk";
import {
  MockConnectorHost,
  MockConnectorHostError,
  runConnectorConformance,
} from "@memory-cortex/connector-sdk/testing";
import { connector, manifest } from "../dist/index.js";

let testRoot;

before(async () => {
  testRoot = await mkdtemp(join(tmpdir(), "memory-cortex-local-folder-"));
});

after(async () => {
  if (testRoot !== undefined) {
    await rm(testRoot, { recursive: true, force: true });
  }
});

const context = {
  clock: {
    now: () => new Date("2030-01-02T03:04:05.000Z"),
    sleep: async () => undefined,
  },
  credentials: {
    withSecret: async (_name, operation) => {
      const value = new Uint8Array();
      try {
        return await operation(value);
      } finally {
        value.fill(0);
      }
    },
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

test("tracks stable identities across modifications and authoritative deletes", async () => {
  const root = await fixtureDirectory("lifecycle");
  const alpha = join(root, "alpha.txt");
  await writeFile(alpha, "alpha\n", "utf8");
  await setTime(alpha, "2030-01-02T03:04:05.000Z");
  const host = new MockConnectorHost(createConnector(root, "lifecycle"));

  const initial = await host.run();
  assert.equal(initial.eventsObserved, 1);
  const first = host.documents()[0];
  assert.equal(first?.body, "alpha\n");
  assert.equal(first?.metadata.relativePath, "alpha.txt");
  assert.equal(first?.metadata.allowRoot, undefined);

  await writeFile(alpha, "alpha changed\n", "utf8");
  await setTime(alpha, "2030-01-02T03:04:06.000Z");
  const modified = await host.run();
  assert.equal(modified.eventsObserved, 1);
  assert.equal(host.documents()[0]?.external_id, first?.external_id);
  assert.equal(host.documents()[0]?.body, "alpha changed\n");

  await unlink(alpha);
  const deleted = await host.run();
  assert.equal(deleted.eventsObserved, 1);
  assert.deepEqual(host.documents(), []);
});

test("bounds recursion and never follows a symlink outside the allowed root", async () => {
  const root = await fixtureDirectory("links");
  const outside = await fixtureDirectory("outside");
  await writeFile(join(root, "inside.txt"), "inside", "utf8");
  await writeFile(join(outside, "secret.txt"), "outside", "utf8");
  await symlink(join(outside, "secret.txt"), join(root, "escape.txt"));
  const host = new MockConnectorHost(createConnector(root, "links"));

  await host.run();
  assert.deepEqual(
    host.documents().map((document) => document.metadata.relativePath),
    ["inside.txt"],
  );

  const limited = createConnector(root, "bounded", { maxEntries: 1 });
  const pages = limited.poll(null, { cancellation: neverCancelled });
  const iterator = pages[Symbol.asyncIterator]();
  await assert.rejects(iterator.next(), hasSourceCode("response-too-large"));
});

test("rejects a traversal path injected through an untrusted cursor", async () => {
  const root = await fixtureDirectory("cursor-path");
  await writeFile(join(root, "alpha.txt"), "alpha", "utf8");
  const connectorInstance = createConnector(root, "cursor-path");
  const host = new MockConnectorHost(connectorInstance);
  await host.run();
  const cursor = JSON.parse(JSON.stringify(host.checkpoint.cursor));
  cursor.position.baseline[0].relativePath = "../outside.txt";
  const pages = connectorInstance.poll(cursor, {
    cancellation: neverCancelled,
  });
  const iterator = pages[Symbol.asyncIterator]();

  await assert.rejects(iterator.next(), hasSourceCode("cursor-invalid"));
});

test("replays the same page after apply-before-checkpoint crash", async () => {
  const root = await fixtureDirectory("replay");
  await writeFile(join(root, "alpha.txt"), "alpha", "utf8");
  await setTime(join(root, "alpha.txt"), "2030-01-02T03:04:05.000Z");
  const host = new MockConnectorHost(createConnector(root, "replay"));

  await assert.rejects(
    host.run({ crashAfterApplyAtSequence: 0 }),
    (error) =>
      error instanceof MockConnectorHostError &&
      error.code === "injected-crash",
  );
  assert.equal(host.documents().length, 1);

  const restarted = host.restart(createConnector(root, "replay"));
  const recovered = await restarted.run();
  assert.equal(recovered.pagesObserved, 1);
  assert.equal(recovered.pagesApplied, 0);
  assert.equal(recovered.checkpoint?.cursor.sequence, 0);
  assert.equal(restarted.documents().length, 1);
});

test("expires a staged cursor instead of mixing filesystem states", async () => {
  const root = await fixtureDirectory("staged-drift");
  await writeFile(join(root, "alpha.txt"), "alpha", "utf8");
  await writeFile(join(root, "beta.txt"), "beta", "utf8");
  const host = new MockConnectorHost(
    createConnector(root, "staged-drift", { pageSize: 1 }),
  );

  await host.run();
  await unlink(join(root, "beta.txt"));
  await assert.rejects(host.run(), hasSourceCode("cursor-expired"));
});

test("checks cancellation before local I/O", async () => {
  const root = await fixtureDirectory("cancelled");
  const instance = createConnector(root, "cancelled");

  await assert.rejects(
    instance.authenticate({ cancellation: alreadyCancelled }),
    hasSourceCode("cancelled"),
  );
  const pages = instance.poll(null, { cancellation: alreadyCancelled });
  const iterator = pages[Symbol.asyncIterator]();
  await assert.rejects(iterator.next(), hasSourceCode("cancelled"));
});

test("passes the public SDK connector conformance suite", async () => {
  const roots = [];
  const report = await runConnectorConformance({
    createSubject: async () => {
      const root = await fixtureDirectory(`conformance-${roots.length}`);
      roots.push(root);
      const alpha = join(root, "alpha.txt");
      const beta = join(root, "beta.txt");
      await writeFile(alpha, "alpha", "utf8");
      await setTime(alpha, "2030-01-02T03:04:05.000Z");
      const instanceId = "local-folder-conformance";
      const externalId = `local-folder:${await context.hasher.digestJson({
        connectorInstanceId: instanceId,
        relativePath: "alpha.txt",
      })}`;
      return {
        connector: createConnector(root, instanceId),
        crashAfterApplyAtSequence: 0,
        async advanceIncremental() {
          await writeFile(beta, "beta", "utf8");
          await setTime(beta, "2030-01-02T03:04:06.000Z");
        },
        async advanceDelete() {
          await unlink(alpha);
          return externalId;
        },
      };
    },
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
  assert.equal(
    report.checks.find(({ id }) => id === "cancellation")?.status,
    "passed",
  );
});

test("exports a frozen public manifest with no authentication requirement", () => {
  assert.equal(Object.isFrozen(manifest), true);
  assert.equal(manifest.authType, "none");
  assert.deepEqual(manifest.capabilities, [
    "initial-sync",
    "incremental-sync",
    "deletes",
  ]);
});

function createConnector(root, instanceId, overrides = {}) {
  return createConnectorInstance(connector, {
    instanceId,
    settings: {
      allowRoot: root,
      extensions: [".md", ".txt"],
      pageSize: 100,
      maxDepth: 4,
      maxEntries: 100,
      maxFiles: 50,
      maxFileBytes: 64 * 1024,
      maxTotalBytes: 1024 * 1024,
      ...overrides,
    },
    context,
  });
}

async function fixtureDirectory(name) {
  const root = join(testRoot, name);
  await mkdir(root, { recursive: false });
  return root;
}

async function setTime(path, iso) {
  const date = new Date(iso);
  await utimes(path, date, date);
}

function hasSourceCode(code) {
  return (error) => {
    assert.equal(error?.protocolVersion, 1);
    assert.equal(error?.code, code);
    return true;
  };
}

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key] ?? null)}`)
    .join(",")}}`;
}

const neverCancelled = Object.freeze({
  cancelled: false,
  wait: () => new Promise(() => undefined),
});

const alreadyCancelled = Object.freeze({
  cancelled: true,
  wait: () => Promise.resolve(),
});
