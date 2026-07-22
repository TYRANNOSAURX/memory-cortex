import { DurableObject } from "cloudflare:workers";

import { DurableAdapterError } from "../../src/durable-routing.js";
import {
  createMemoryCortexDurableObjectClass,
  type DurableObjectBaseConstructor,
} from "../../src/durable-runtime.js";
import { DurableSpaceCoordinatorObject } from "../../src/durable-space-object.js";
import { DurableWorkQueueObject } from "../../src/durable-work.js";
import { DurableSingleWriterObject } from "../../src/durable-writer.js";

interface WorkerdEnvironment {
  readonly MEMORY_CORTEX_SPACE: DurableObjectNamespace;
  readonly CONTEXT_ATTESTATIONS: D1Database;
}

const Runtime = createMemoryCortexDurableObjectClass(
  DurableObject as unknown as DurableObjectBaseConstructor<WorkerdEnvironment>,
  ({ state }) => {
    const workClock = {
      now: () => new Date("2030-01-01T00:00:00.000Z"),
    };
    const work = new DurableWorkQueueObject(
      state.storage,
      {
        async drain(port) {
          const leases = await port.claim({
            workerId: "workerd-alarm",
            kinds: ["index"],
            limit: 100,
            leaseDurationMs: 5_000,
          });
          for (const lease of leases) {
            await port.acknowledge(lease, {
              completedAt: workClock.now().toISOString(),
            });
          }
        },
      },
      workClock,
    );
    const writer = new DurableSingleWriterObject(
      {
        async resolve() {
          throw new DurableAdapterError(
            "invalid-durable-attestation",
            "Durable writer attestation is invalid or expired",
          );
        },
      },
      {
        async submit() {
          throw new DurableAdapterError(
            "durable-operation-failed",
            "Durable writer command failed",
          );
        },
      },
    );
    return new DurableSpaceCoordinatorObject(writer, work);
  },
);

export class MemoryCortexSpaceDurableObject extends Runtime {}

export default {
  async fetch(): Promise<Response> {
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<WorkerdEnvironment>;
