import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  InMemorySecretStore,
  InMemoryVectorStore,
  ManualClock,
} from "@memory-cortex/adapters-memory";
import {
  ambientScopeConformance,
  connectorStateConformance,
  ledgerConformance,
  lexicalStoreConformance,
  objectStoreConformance,
  workQueueConformance,
  type ContractCase,
} from "@memory-cortex/conformance";
import { afterAll, describe, it } from "vitest";

import {
  LocalLedgerStore,
  LocalConnectorStateStore,
  LocalLexicalStore,
  LocalObjectStore,
  LocalSingleWriter,
  LocalWorkQueue,
  hashLocalJson,
} from "../src/index.js";

const ledgers: LocalLedgerStore[] = [];
const lexicalStores: LocalLexicalStore[] = [];
const objectStores: LocalObjectStore[] = [];
const workQueues: LocalWorkQueue[] = [];
const connectorStores: LocalConnectorStateStore[] = [];

const suites: readonly (readonly ContractCase[])[] = [
  ledgerConformance({
    digestJson: async (value) => hashLocalJson(value),
    create: () => {
      const ledger = new LocalLedgerStore({ root: temporaryRoot("ledger") });
      ledgers.push(ledger);
      return { ledger, writer: new LocalSingleWriter(ledger) };
    },
  }),
  lexicalStoreConformance(() => {
    const store = new LocalLexicalStore({ root: temporaryRoot("lexical") });
    lexicalStores.push(store);
    return store;
  }),
  objectStoreConformance(() => {
    const store = new LocalObjectStore({
      root: temporaryRoot("object"),
      now: () => new Date("2030-01-01T00:00:00.000Z"),
    });
    objectStores.push(store);
    return store;
  }),
  workQueueConformance(() => {
    const clock = new ManualClock();
    const queue = new LocalWorkQueue({ root: temporaryRoot("work") }, clock);
    workQueues.push(queue);
    return { queue, advance: (milliseconds) => clock.advance(milliseconds) };
  }),
  connectorStateConformance(() => {
    const store = new LocalConnectorStateStore({
      root: temporaryRoot("connector-state"),
    });
    connectorStores.push(store);
    return store;
  }),
  ambientScopeConformance({
    ledger: () => {
      const ledger = new LocalLedgerStore({
        root: temporaryRoot("scope-ledger"),
      });
      ledgers.push(ledger);
      return ledger;
    },
    vector: () =>
      new InMemoryVectorStore({
        model: "synthetic-model",
        dimensions: 2,
        generation: 1,
      }),
    lexical: () => {
      const store = new LocalLexicalStore({
        root: temporaryRoot("scope-lexical"),
      });
      lexicalStores.push(store);
      return store;
    },
    object: () => {
      const store = new LocalObjectStore({
        root: temporaryRoot("scope-object"),
      });
      objectStores.push(store);
      return store;
    },
    secret: () => new InMemorySecretStore(),
    connectorState: () => {
      const store = new LocalConnectorStateStore({
        root: temporaryRoot("scope-connector-state"),
      });
      connectorStores.push(store);
      return store;
    },
    workQueue: () => {
      const queue = new LocalWorkQueue({ root: temporaryRoot("scope-work") });
      workQueues.push(queue);
      return queue;
    },
  }),
];

describe("local persistence adapters", () => {
  for (const contractCase of suites.flat()) {
    it(contractCase.name, contractCase.run);
  }
});

afterAll(async () => {
  await Promise.all(ledgers.map((ledger) => ledger.close()));
  for (const store of lexicalStores) store.close();
  for (const store of objectStores) store.close();
  for (const queue of workQueues) queue.close();
  for (const store of connectorStores) store.close();
});

function temporaryRoot(kind: string): string {
  return mkdtempSync(join(tmpdir(), `memory-cortex-local-${kind}-`));
}
