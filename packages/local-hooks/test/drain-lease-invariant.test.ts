import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  composeLocalRuntime,
  type ComposedLocalRuntime,
  type LocalRuntimeIdentity,
} from "@memory-cortex/local-runtime";
import { afterEach, describe, expect, it } from "vitest";

import { LocalSessionSpoolDrainer } from "../src/index.js";

/**
 * A claim is only valid while its lease is live. If a batch can take longer
 * than the lease, the row becomes re-claimable while its worker is still
 * running, and the worker's later complete()/fail() hits a stale lease token.
 * The drainer must refuse that pairing instead of discovering it under load.
 */
const ITEM_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_ITEMS = 12;
const DEFAULT_LEASE_MS = 30 * 60_000;

const roots: string[] = [];
const resources: { close(): unknown | Promise<unknown> }[] = [];

afterEach(async () => {
  for (const resource of resources.splice(0).reverse()) {
    await resource.close();
  }
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("session drain lease invariant", () => {
  it("keeps the built-in defaults inside the lease with headroom", () => {
    expect(DEFAULT_MAX_ITEMS * ITEM_TIMEOUT_MS).toBeLessThanOrEqual(
      DEFAULT_LEASE_MS,
    );
    expect(DEFAULT_LEASE_MS - DEFAULT_MAX_ITEMS * ITEM_TIMEOUT_MS).toBe(
      6 * 60_000,
    );
  });

  it("drains with the defaults when no bounds are supplied", async () => {
    const drainer = await drainerFor("a");

    await expect(drainer.drain()).resolves.toMatchObject({
      exactOnly: true,
      claimed: 0,
    });
  });

  it("accepts a batch that fits the configured lease", async () => {
    const drainer = await drainerFor("b", { leaseMilliseconds: 40 * 60_000 });

    await expect(drainer.drain({ maxItems: 20 })).resolves.toMatchObject({
      claimed: 0,
    });
  });

  it("refuses a batch that could outlive the configured lease", async () => {
    const drainer = await drainerFor("c", { leaseMilliseconds: 15 * 60_000 });

    // 20 * 120_000 = 2_400_000 ms of worst-case work against a 900_000 ms lease.
    await expect(drainer.drain({ maxItems: 20 })).rejects.toThrow(RangeError);
  });

  it("refuses a batch that could outlive the default lease", async () => {
    const drainer = await drainerFor("d");
    // The default lease admits exactly floor(1_800_000 / 120_000) = 15 items.
    const largestSafe = DEFAULT_LEASE_MS / ITEM_TIMEOUT_MS;
    expect(largestSafe).toBe(15);
    expect(largestSafe).toBeGreaterThan(DEFAULT_MAX_ITEMS);

    await expect(
      drainer.drain({ maxItems: largestSafe }),
    ).resolves.toMatchObject({ claimed: 0 });
    await expect(drainer.drain({ maxItems: largestSafe + 1 })).rejects.toThrow(
      RangeError,
    );
  });

  it("still rejects batch sizes outside the hard bounds", async () => {
    const drainer = await drainerFor("e", { leaseMilliseconds: 60 * 60_000 });

    for (const maxItems of [0, -1, 1.5, 101]) {
      await expect(drainer.drain({ maxItems })).rejects.toThrow(RangeError);
    }
  });

  it("rejects a lease outside the store's accepted range", async () => {
    const root = await temporaryRoot();
    const runtime = await minerRuntime(root, "f");

    for (const leaseMilliseconds of [999, 60 * 60_000 + 1]) {
      expect(
        () =>
          new LocalSessionSpoolDrainer({ root, runtime, leaseMilliseconds }),
      ).toThrow(RangeError);
    }
  });
});

async function drainerFor(
  seed: string,
  options: { readonly leaseMilliseconds?: number } = {},
): Promise<LocalSessionSpoolDrainer> {
  const root = await temporaryRoot();
  const runtime = await minerRuntime(root, seed);
  return tracked(
    new LocalSessionSpoolDrainer({
      root,
      runtime,
      ...(options.leaseMilliseconds === undefined
        ? {}
        : { leaseMilliseconds: options.leaseMilliseconds }),
    }),
  );
}

async function minerRuntime(
  root: string,
  seed: string,
): Promise<ComposedLocalRuntime> {
  return tracked(
    await composeLocalRuntime({
      root,
      profile: "exact-only",
      identity: identity(seed),
    }),
  );
}

function identity(seed: string): LocalRuntimeIdentity {
  return {
    spaceId: `spc-v1:${seed.repeat(64)}`,
    principalId: `local-session-miner-${seed}`,
    authority: "session-miner",
    capabilities: ["memory:read", "memory:write", "operations:read"],
  };
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-drain-lease-"));
  roots.push(root);
  return root;
}

function tracked<T extends { close(): unknown | Promise<unknown> }>(
  value: T,
): T {
  resources.push(value);
  return value;
}
