import {
  InMemoryConnectorStateStore,
  InMemoryLedgerStore,
  InMemoryLexicalStore,
  InMemoryObjectStore,
  InMemorySecretStore,
  InMemorySingleWriter,
  InMemoryVectorStore,
  InMemoryWorkQueue,
  ManualClock,
  hashJson,
} from "@memory-cortex/adapters-memory";
import { describe, expect, it } from "vitest";

import {
  ambientScopeConformance,
  connectorStateConformance,
  deterministicRandom,
  ledgerConformance,
  lexicalStoreConformance,
  objectStoreConformance,
  secretStoreConformance,
  syntheticSpace,
  vectorStoreConformance,
  workQueueConformance,
  type ContractCase,
} from "../src/index.js";

const vectorFactory = () =>
  new InMemoryVectorStore({
    model: "synthetic-model",
    dimensions: 2,
    generation: 1,
  });

const suites: readonly (readonly ContractCase[])[] = [
  ledgerConformance({
    digestJson: async (value) => hashJson(value),
    create: () => {
      const ledger = new InMemoryLedgerStore();
      return { ledger, writer: new InMemorySingleWriter(ledger) };
    },
  }),
  vectorStoreConformance(vectorFactory),
  lexicalStoreConformance(() => new InMemoryLexicalStore()),
  objectStoreConformance(
    () =>
      new InMemoryObjectStore({
        now: () => new Date("2030-01-01T00:00:00.000Z"),
        readChunkBytes: 2,
      }),
  ),
  secretStoreConformance(() => new InMemorySecretStore()),
  connectorStateConformance(() => new InMemoryConnectorStateStore()),
  workQueueConformance(() => {
    const clock = new ManualClock();
    const queue = new InMemoryWorkQueue(clock);
    return {
      queue,
      advance: (milliseconds) => clock.advance(milliseconds),
    };
  }),
  ambientScopeConformance({
    ledger: () => new InMemoryLedgerStore(),
    vector: vectorFactory,
    lexical: () => new InMemoryLexicalStore(),
    object: () => new InMemoryObjectStore(),
    secret: () => new InMemorySecretStore(),
    connectorState: () => new InMemoryConnectorStateStore(),
    workQueue: () => new InMemoryWorkQueue(),
  }),
];

describe("reference in-memory adapters", () => {
  for (const contractCase of suites.flat()) {
    it(contractCase.name, contractCase.run);
  }

  it("randomized identical ids stay isolated across many spaces", async () => {
    const random = deterministicRandom(0xc0ffee);
    const secrets = new InMemorySecretStore();
    const vectors = vectorFactory();
    const spaces = Array.from({ length: 32 }, (_, index) =>
      syntheticSpace(index + 100),
    );
    const ref = {
      connectorInstanceId: "connector-shared",
      provider: "synthetic-provider",
      credentialVersion: 1,
      name: "token",
    } as const;

    for (const [index, space] of spaces.entries()) {
      await secrets.put(space, ref, Uint8Array.from([index]));
      await vectors.upsert(space, [
        {
          id: "shared-vector-id",
          values: [1, index / spaces.length],
          model: "synthetic-model",
          generation: 1,
          metadata: { owner: `space-${index}` },
        },
      ]);
    }

    for (let iteration = 0; iteration < 128; iteration += 1) {
      const index = Math.floor(random() * spaces.length);
      const otherIndex =
        (index + 1 + Math.floor(random() * 31)) % spaces.length;
      const space = spaces[index];
      const other = spaces[otherIndex];
      if (space === undefined || other === undefined)
        throw new Error("space expected");
      expect([...(await secrets.get(space, ref))]).toEqual([index]);
      const own = await vectors.query(space, {
        values: [1, index / spaces.length],
        model: "synthetic-model",
        generation: 1,
        limit: 1,
      });
      const foreign = await vectors.query(other, {
        values: [1, index / spaces.length],
        model: "synthetic-model",
        generation: 1,
        limit: 1,
      });
      expect(own[0]?.metadata["owner"]).toBe(`space-${index}`);
      expect(foreign[0]?.metadata["owner"]).toBe(`space-${otherIndex}`);
    }
  });
});
