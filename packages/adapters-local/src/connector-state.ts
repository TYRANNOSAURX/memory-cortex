import {
  ConnectorCheckpointSchema,
  assertSpaceContext,
  type ConnectorCheckpoint,
  type ConnectorStateStore,
  type SpaceContext,
} from "@memory-cortex/contracts";

import {
  LocalDatabase,
  asRecord,
  canonicalJson,
  parseJson,
  requiredNumber,
  requiredString,
  type LocalPersistenceOptions,
} from "./database.js";

/** Durable, monotonic connector cursors partitioned by ambient space. */
export class LocalConnectorStateStore implements ConnectorStateStore {
  readonly #local: LocalDatabase;

  constructor(options: LocalPersistenceOptions) {
    this.#local = new LocalDatabase(options);
    this.#local.database.exec(`
      CREATE TABLE IF NOT EXISTS local_connector_state (
        space_key TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 0),
        checkpoint_json TEXT NOT NULL,
        PRIMARY KEY (space_key, connector_id)
      ) STRICT;
    `);
  }

  async load(
    space: SpaceContext,
    connectorId: string,
  ): Promise<ConnectorCheckpoint | null> {
    assertSpaceContext(space);
    const raw = this.#local.database
      .prepare(
        `SELECT checkpoint_json FROM local_connector_state
         WHERE space_key = ? AND connector_id = ?`,
      )
      .get(space.spaceId, connectorId);
    if (raw === undefined) return null;
    return ConnectorCheckpointSchema.parse(
      parseJson<unknown>(requiredString(asRecord(raw), "checkpoint_json")),
    );
  }

  async commit(
    space: SpaceContext,
    checkpoint: ConnectorCheckpoint,
  ): Promise<void> {
    assertSpaceContext(space);
    const input = ConnectorCheckpointSchema.parse(checkpoint);
    if (input.connectorId !== input.cursor.connectorId) {
      throw new TypeError("Connector checkpoint identity is invalid");
    }
    this.#local.transaction(() => {
      const raw = this.#local.database
        .prepare(
          `SELECT sequence, checkpoint_json FROM local_connector_state
           WHERE space_key = ? AND connector_id = ?`,
        )
        .get(space.spaceId, input.connectorId);
      if (raw !== undefined) {
        const row = asRecord(raw);
        const sequence = requiredNumber(row, "sequence");
        if (input.cursor.sequence < sequence) {
          throw new Error(
            "Connector checkpoint sequence cannot move backwards",
          );
        }
        if (input.cursor.sequence === sequence) {
          if (
            canonicalJson(input) ===
            canonicalJson(
              parseJson<unknown>(requiredString(row, "checkpoint_json")),
            )
          )
            return;
          throw new Error("Connector checkpoint sequence cannot be rewritten");
        }
      }
      this.#local.database
        .prepare(
          `INSERT INTO local_connector_state(
             space_key, connector_id, sequence, checkpoint_json
           ) VALUES (?, ?, ?, ?)
           ON CONFLICT(space_key, connector_id) DO UPDATE SET
             sequence = excluded.sequence,
             checkpoint_json = excluded.checkpoint_json`,
        )
        .run(
          space.spaceId,
          input.connectorId,
          input.cursor.sequence,
          JSON.stringify(input),
        );
    });
  }

  close(): void {
    this.#local.close();
  }
}
