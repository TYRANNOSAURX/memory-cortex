import type {
  Clock,
  ConnectorConfig,
  ConnectorStateStore,
  Hasher,
  SingleWriter,
  SourceConnector,
  SpaceContext,
} from "@memory-cortex/contracts";
import type { ChunkOptions, IngestRunSummary } from "@memory-cortex/core";

import type { ConnectorHostErrorCode } from "./errors.js";

export interface ConnectorCancellationSignal {
  readonly cancelled: boolean;
  /** Resolves once cancellation is requested. It must never reject. */
  wait(): Promise<void>;
}

export interface ConnectorHostDiagnostic {
  readonly phase: "authenticate" | "poll";
  readonly code: ConnectorHostErrorCode;
  readonly attempt: number;
  readonly disposition: "cancelled" | "dead-lettered" | "retry-scheduled";
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
}

/** Implementations must treat this closed record as the complete log event. */
export interface ConnectorDiagnosticSink {
  record(diagnostic: ConnectorHostDiagnostic): Promise<void> | void;
}

export interface ConnectorHostLimits {
  readonly maxPagesPerRun: number;
  readonly maxEventsPerPage: number;
  readonly maxEventsPerRun: number;
  readonly maxPageChars: number;
  readonly maxPageNodes: number;
  readonly maxJsonDepth: number;
  readonly maxSourceChars: number;
  readonly maxAuthMetadataChars: number;
  readonly pageTimeoutMs: number;
  readonly authenticationTimeoutMs: number;
  readonly runTimeoutMs: number;
  readonly maxAttempts: number;
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
}

/** Mutable host-private budget shared across retry attempts. */
export interface ConnectorRunBudget {
  eventsObserved: number;
  pagesObserved: number;
}

/**
 * Only the host receives storage and ambient-space services. The SourceConnector
 * is never passed these dependencies by this package.
 */
export interface ConnectorHostDependencies {
  readonly space: SpaceContext;
  readonly connector: SourceConnector;
  readonly connectorState: ConnectorStateStore;
  readonly writer: SingleWriter;
  readonly hasher: Hasher;
  readonly clock: Clock;
  readonly chunkOptions: ChunkOptions;
  readonly diagnosticSink?: ConnectorDiagnosticSink;
  readonly limits?: Partial<ConnectorHostLimits>;
}

export interface ConnectorRunOptions {
  readonly cancellation?: ConnectorCancellationSignal;
}

export interface ConnectorAuthenticationOptions {
  readonly cancellation?: ConnectorCancellationSignal;
}

export interface ConnectorHostRunResult extends IngestRunSummary {
  readonly attempts: number;
}

export interface ConnectorAuthenticationRequest {
  readonly config: ConnectorConfig;
}
