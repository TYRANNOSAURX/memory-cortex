import { describe, expect, it } from "vitest";

import {
  createMemoryCortexDurableObjectClass,
  type CloudflareDurableObjectStateLike,
  type DurableSpaceCoordinatorLike,
} from "../src/durable-runtime.js";
import type { DurableSqlLike } from "../src/durable-work.js";

const inertSql: DurableSqlLike = {
  exec: <Row>() => ({ toArray: () => [] as Row[] }),
};

function state(name: string | undefined): CloudflareDurableObjectStateLike {
  return {
    id: name === undefined ? {} : { name },
    storage: {
      sql: inertSql,
      transactionSync: (closure) => closure(),
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
  };
}

class FakeDurableObjectBase {
  runtimeBase(): true {
    return true;
  }
}

describe("Durable Object runtime subclass factory", () => {
  it("delegates RPC, alarm, and doctor without retaining env on its public shape", async () => {
    const events: string[] = [];
    const coordinator: DurableSpaceCoordinatorLike = {
      async submitSerialized(request) {
        events.push(`rpc:${request}`);
        return "serialized-response";
      },
      async alarm() {
        events.push("alarm");
      },
      verifyIntegrity() {
        events.push("doctor");
      },
    };
    const Runtime = createMemoryCortexDurableObjectClass<
      Readonly<Record<string, string>>
    >(FakeDurableObjectBase, ({ objectName, environment }) => {
      expect(objectName).toBe("a".repeat(64));
      expect(environment["PRIVATE_BINDING"]).toBe("runtime-canary");
      return coordinator;
    });
    const instance = new Runtime(state("a".repeat(64)), {
      PRIVATE_BINDING: "runtime-canary",
    });
    await expect(instance.submitSerialized("request")).resolves.toBe(
      "serialized-response",
    );
    await instance.alarm();
    instance.verifyIntegrity();
    expect(events).toEqual(["rpc:request", "alarm", "doctor"]);
    expect(Object.keys(instance)).toEqual([]);
    expect(JSON.stringify(instance)).not.toContain("runtime-canary");
  });

  it("fails with stable messages for unnamed objects and composition errors", () => {
    const Runtime = createMemoryCortexDurableObjectClass<
      Readonly<Record<string, string>>
    >(FakeDurableObjectBase, () => {
      throw new Error("private-runtime-composition-canary");
    });
    expect(() => new Runtime(state(undefined), {})).toThrow(
      "Durable Object name is invalid",
    );
    try {
      new Runtime(state("b".repeat(64)), {});
      throw new Error("expected construction failure");
    } catch (error) {
      expect(String(error)).toContain("Durable Object initialization failed");
      expect(String(error)).not.toContain("private-runtime-composition-canary");
    }
  });
});
