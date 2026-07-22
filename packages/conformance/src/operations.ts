import type {
  ConnectorCheckpoint,
  ConnectorStateStore,
  DesiredWorkSchedule,
  SpaceContext,
  WorkLease,
  WorkQueue,
} from "@memory-cortex/contracts";

import {
  assert,
  assertEqual,
  assertRejects,
  syntheticSpace,
  type ContractCase,
} from "./harness.js";

export function connectorStateConformance(
  create: () => ConnectorStateStore,
): readonly ContractCase[] {
  return [
    {
      name: "connector state clones checkpoints and prevents sequence regression",
      run: async () => {
        const store = create();
        const space = syntheticSpace(20);
        const checkpoint = makeCheckpoint(2);
        await store.commit(space, checkpoint);
        const loaded = await store.load(space, "connector-one");
        assert(loaded !== null, "checkpoint expected");
        loaded.cursor.sequence = 99;
        assertEqual(
          (await store.load(space, "connector-one"))?.cursor.sequence,
          2,
        );
        await assertRejects(() => store.commit(space, makeCheckpoint(1)));
      },
    },
    {
      name: "connector checkpoints with identical ids remain space isolated",
      run: async () => {
        const store = create();
        const left = syntheticSpace(21);
        const right = syntheticSpace(22);
        await store.commit(left, makeCheckpoint(1));
        await store.commit(right, makeCheckpoint(2));
        assertEqual(
          (await store.load(left, "connector-one"))?.cursor.sequence,
          1,
        );
        assertEqual(
          (await store.load(right, "connector-one"))?.cursor.sequence,
          2,
        );
      },
    },
  ];
}

export interface WorkQueueHarness {
  readonly queue: WorkQueue;
  advance(milliseconds: number): void;
}

export function workQueueConformance(
  create: () => WorkQueueHarness,
): readonly ContractCase[] {
  return [
    {
      name: "work queue leases, acknowledges, and never reclaims completed work",
      run: async () => {
        const harness = create();
        const space = syntheticSpace(30);
        assertEqual(await harness.queue.schedule(space, workInput()), {
          disposition: "scheduled",
          workId: "work-one-generation-one",
          generation: 1,
          currentGeneration: 1,
        });
        const lease = await oneLease(harness.queue, space);
        assertEqual(
          await harness.queue.acknowledge(space, lease, {
            completedAt: "2030-01-01T00:00:01.000Z",
            output: { ok: true },
          }),
          { disposition: "acknowledged" },
        );
        assertEqual(await claim(harness.queue, space), []);
      },
    },
    {
      name: "work scheduling is idempotent and claims atomically",
      run: async () => {
        const harness = create();
        const space = syntheticSpace(31);
        const schedules = await Promise.all(
          Array.from({ length: 20 }, () =>
            harness.queue.schedule(space, workInput()),
          ),
        );
        assertEqual(schedules[0]?.disposition, "scheduled");
        assert(
          schedules
            .slice(1)
            .every(({ disposition }) => disposition === "unchanged"),
          "equal desired generations must be unchanged",
        );
        await assertRejects(() =>
          harness.queue.schedule(space, {
            ...workInput(),
            payload: { fixture: "conflicting-payload" },
          }),
        );
        const claims = await Promise.all(
          Array.from({ length: 20 }, (_, index) =>
            harness.queue.claim(space, {
              workerId: `worker-${index}`,
              kinds: ["index"],
              limit: 1,
              leaseDurationMs: 1_000,
            }),
          ),
        );
        assertEqual(claims.flat().length, 1);
      },
    },
    {
      name: "work queue retries failures and expired leases with incremented attempts",
      run: async () => {
        const harness = create();
        const space = syntheticSpace(32);
        await harness.queue.schedule(space, workInput());
        const first = await oneLease(harness.queue, space);
        assertEqual(
          await harness.queue.fail(space, first, {
            failedAt: "2030-01-01T00:00:00.000Z",
            code: "temporary",
            message: "Synthetic retry",
            retryable: true,
            retryAfterMs: 500,
          }),
          { disposition: "retry-scheduled" },
        );
        assertEqual(await claim(harness.queue, space), []);
        harness.advance(500);
        const second = await oneLease(harness.queue, space);
        assertEqual(second.attempt, 2);
        harness.advance(1_001);
        const third = await oneLease(harness.queue, space);
        assertEqual(third.attempt, 3);
      },
    },
    {
      name: "renewal extends a current lease and expired leases recover",
      run: async () => {
        const harness = create();
        const space = syntheticSpace(33);
        await harness.queue.schedule(space, workInput());
        const first = await oneLease(harness.queue, space);
        harness.advance(900);
        const renewed = await harness.queue.renew(space, first, 1_000);
        assertEqual(renewed.disposition, "renewed");
        harness.advance(200);
        assertEqual(await claim(harness.queue, space), []);
        harness.advance(800);
        assertEqual(await harness.queue.renew(space, first, 1_000), {
          disposition: "lease-lost",
        });
        const recovered = await oneLease(harness.queue, space);
        assertEqual(recovered.attempt, 2);
      },
    },
    {
      name: "newer work fences older leases and older schedules",
      run: async () => {
        const harness = create();
        const space = syntheticSpace(34);
        await harness.queue.schedule(space, workInput());
        const staleLease = await oneLease(harness.queue, space);
        assertEqual(await harness.queue.schedule(space, workInput(2)), {
          disposition: "superseded",
          workId: "work-one-generation-two",
          generation: 2,
          currentGeneration: 2,
        });
        assertEqual(await harness.queue.renew(space, staleLease, 1_000), {
          disposition: "stale",
        });
        assertEqual(
          await harness.queue.acknowledge(space, staleLease, {
            completedAt: "2030-01-01T00:00:00.000Z",
          }),
          { disposition: "stale" },
        );
        assertEqual(
          await harness.queue.fail(space, staleLease, {
            failedAt: "2030-01-01T00:00:00.000Z",
            code: "stale-failure",
            message: "Synthetic stale completion",
            retryable: true,
          }),
          { disposition: "stale" },
        );
        assertEqual((await oneLease(harness.queue, space)).generation, 2);
        assertEqual(await harness.queue.schedule(space, workInput()), {
          disposition: "stale",
          workId: "work-one-generation-one",
          generation: 1,
          currentGeneration: 2,
        });
      },
    },
    {
      name: "deterministic refusal dead-letters without another attempt",
      run: async () => {
        const harness = create();
        const space = syntheticSpace(35);
        await harness.queue.schedule(space, workInput());
        const lease = await oneLease(harness.queue, space);
        assertEqual(
          await harness.queue.fail(space, lease, {
            failedAt: "2030-01-01T00:00:00.000Z",
            code: "provider-refused",
            message: "Synthetic deterministic refusal",
            retryable: false,
          }),
          { disposition: "dead-lettered" },
        );
        assertEqual(await claim(harness.queue, space), []);
      },
    },
    {
      name: "work leases and identical work ids remain space isolated",
      run: async () => {
        const harness = create();
        const left = syntheticSpace(36);
        const right = syntheticSpace(37);
        await harness.queue.schedule(left, workInput());
        await harness.queue.schedule(right, workInput());
        const leftLease = await oneLease(harness.queue, left);
        const rightLease = await oneLease(harness.queue, right);
        assertEqual(
          await harness.queue.acknowledge(right, leftLease, {
            completedAt: "2030-01-01T00:00:00.000Z",
          }),
          { disposition: "lease-lost" },
        );
        assertEqual(leftLease.workId, rightLease.workId);
      },
    },
  ];
}

function makeCheckpoint(sequence: number): ConnectorCheckpoint {
  return {
    connectorId: "connector-one",
    cursor: {
      connectorId: "connector-one",
      position: { offset: sequence },
      sequence,
    },
    pageId: `page-${sequence}`,
    eventCount: 0,
    observedAt: "2030-01-01T00:00:00.000Z",
  };
}

function workInput(generation = 1): DesiredWorkSchedule {
  return {
    workId: `work-one-generation-${generation === 1 ? "one" : "two"}`,
    operation: "index",
    collection: "synthetic-collection",
    resourceKey: "resource-one",
    generation,
    payload: { fixture: "synthetic" },
    maxAttempts: 4,
  };
}

async function claim(queue: WorkQueue, space: SpaceContext) {
  return queue.claim(space, {
    workerId: "worker-one",
    kinds: ["index"],
    limit: 10,
    leaseDurationMs: 1_000,
  });
}

async function oneLease(
  queue: WorkQueue,
  space: SpaceContext,
): Promise<WorkLease> {
  const leases = await claim(queue, space);
  const lease = leases[0];
  if (lease === undefined) throw new Error("Expected one work lease");
  return lease;
}
