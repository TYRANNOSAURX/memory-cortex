import type {
  ConnectorCheckpoint,
  ConnectorStateStore,
  SpaceContext,
} from "@memory-cortex/contracts";

import { scopeKey } from "./shared.js";

export class InMemoryConnectorStateStore implements ConnectorStateStore {
  readonly #spaces = new Map<string, Map<string, ConnectorCheckpoint>>();

  async load(
    space: SpaceContext,
    connectorId: string,
  ): Promise<ConnectorCheckpoint | null> {
    const checkpoint = this.#values(space).get(connectorId);
    return checkpoint === undefined ? null : structuredClone(checkpoint);
  }

  async commit(
    space: SpaceContext,
    checkpoint: ConnectorCheckpoint,
  ): Promise<void> {
    const values = this.#values(space);
    const current = values.get(checkpoint.connectorId);
    if (
      current !== undefined &&
      checkpoint.cursor.sequence < current.cursor.sequence
    ) {
      throw new Error("Connector checkpoint sequence cannot move backwards");
    }
    values.set(checkpoint.connectorId, structuredClone(checkpoint));
  }

  #values(space: SpaceContext): Map<string, ConnectorCheckpoint> {
    const key = scopeKey(space);
    const existing = this.#spaces.get(key);
    if (existing !== undefined) return existing;
    const created = new Map<string, ConnectorCheckpoint>();
    this.#spaces.set(key, created);
    return created;
  }
}
