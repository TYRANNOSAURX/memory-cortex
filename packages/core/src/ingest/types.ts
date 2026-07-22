import type {
  ConnectorCancellationSignal,
  ConnectorStateStore,
  Hasher,
  SingleWriter,
  SourceConnector,
  SpaceContext,
} from "@memory-cortex/contracts";

import type { ChunkOptions } from "../types.js";

export interface IngestServiceDependencies {
  readonly space: SpaceContext;
  readonly connector: SourceConnector;
  readonly connectorState: ConnectorStateStore;
  readonly writer: SingleWriter;
  readonly hasher: Hasher;
  readonly chunkOptions: ChunkOptions;
  /** Host-owned time at which this run accepted provider observations. */
  readonly acceptedAt: string;
  /** Active host operation signal; checked before any durable submit begins. */
  readonly cancellation: ConnectorCancellationSignal;
  /** Complete source character budget, checked before outbound preparation. */
  readonly maxSourceChars?: number;
  /** Safety bound for one invocation. */
  readonly maxPagesPerRun?: number;
}

export type IngestStopReason = "rejected" | "stale-precondition";

export interface IngestRunSummary {
  readonly pagesCommitted: number;
  readonly eventsCommitted: number;
  readonly sourcesQuarantined: number;
  readonly lastCheckpointSequence: number | null;
  readonly stopReason?: IngestStopReason;
}

export type IngestServiceErrorCode =
  | "cancelled"
  | "checkpoint-commit-failed"
  | "connector-poll-failed"
  | "invalid-configuration"
  | "invalid-page"
  | "page-too-large"
  | "page-preparation-failed"
  | "writer-transport-ambiguous";

/** Fixed-code host error. Connector content and provider errors are never copied. */
export class IngestServiceError extends Error {
  constructor(readonly code: IngestServiceErrorCode) {
    super(messageFor(code));
    this.name = "IngestServiceError";
  }
}

function messageFor(code: IngestServiceErrorCode): string {
  switch (code) {
    case "cancelled":
      return "Connector ingest was cancelled";
    case "checkpoint-commit-failed":
      return "Connector checkpoint commit failed";
    case "connector-poll-failed":
      return "Connector polling failed";
    case "invalid-configuration":
      return "Ingest service configuration is invalid";
    case "invalid-page":
      return "Connector page is invalid";
    case "page-too-large":
      return "Connector page exceeds the resource budget";
    case "page-preparation-failed":
      return "Connector page preparation failed";
    case "writer-transport-ambiguous":
      return "Ingest page commit has an ambiguous transport result";
  }
}
