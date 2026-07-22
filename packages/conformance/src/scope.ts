import type {
  ConnectorStateStore,
  LedgerStore,
  LexicalStore,
  ObjectStore,
  SecretStore,
  SpaceContext,
  VectorStore,
  WorkQueue,
} from "@memory-cortex/contracts";

import { assertRejects, type ContractCase } from "./harness.js";

export interface AmbientScopeFactories {
  readonly ledger: () => LedgerStore;
  readonly vector: () => VectorStore;
  readonly lexical: () => LexicalStore;
  readonly object: () => ObjectStore;
  readonly secret: () => SecretStore;
  readonly connectorState: () => ConnectorStateStore;
  readonly workQueue: () => WorkQueue;
}

export function ambientScopeConformance(
  factories: AmbientScopeFactories,
): readonly ContractCase[] {
  return [
    {
      name: "all ambient-space adapters reject forged context lookalikes",
      run: async () => {
        const forged = Object.freeze({
          spaceId: "forged-space",
          principalId: "forged-principal",
          authority: "interactive",
          capabilities: new Set(["memory:read"]),
        }) as unknown as SpaceContext;
        await assertRejects(() =>
          factories.ledger().read(forged, { type: "get-chain-head" }),
        );
        await assertRejects(() => factories.vector().describe(forged));
        await assertRejects(() =>
          factories.lexical().search(forged, { query: "synthetic", limit: 1 }),
        );
        await assertRejects(() => factories.object().head(forged, "object"));
        await assertRejects(() =>
          factories.secret().get(forged, {
            connectorInstanceId: "connector",
            provider: "synthetic",
            credentialVersion: 1,
            name: "token",
          }),
        );
        await assertRejects(() =>
          factories.connectorState().load(forged, "connector"),
        );
        await assertRejects(() =>
          factories.workQueue().claim(forged, {
            workerId: "worker",
            kinds: ["index"],
            limit: 1,
            leaseDurationMs: 1_000,
          }),
        );
      },
    },
  ];
}
