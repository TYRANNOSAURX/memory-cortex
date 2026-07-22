import type {
  ConnectorCancellationSignal,
  ConnectorClock,
  ConnectorHasher,
} from "@memory-cortex/connector-sdk";

export interface CalDavConnectorConfig {
  readonly connectorInstanceId: string;
  readonly collectionUrl: string;
  readonly source: string;
  readonly pageSize?: number;
  readonly maxItemsPerPage?: number;
  readonly maxBodyChars?: number;
  readonly maxResponseBytes?: number;
  readonly maxThrottleRetries?: number;
  readonly maxRetryAfterMs?: number;
  readonly deleteCircuitBreakerThreshold?: number;
}

export interface CalDavAuthorizationRequest {
  readonly forceRefresh: boolean;
}

export interface CalDavAuthorizationProvider {
  getAuthorization(request: CalDavAuthorizationRequest): Promise<string>;
}

export interface CalDavResponseHeaders {
  get(name: string): string | null;
}

export interface CalDavFetchResponse {
  readonly status: number;
  readonly headers: CalDavResponseHeaders;
  readonly body: AsyncIterable<Uint8Array>;
  cancelBody(): void;
}

export interface CalDavFetchRequest {
  readonly method: "REPORT";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly cancellation: ConnectorCancellationSignal;
}

export type CalDavFetch = (
  url: string,
  request: CalDavFetchRequest,
) => Promise<CalDavFetchResponse>;

export interface CalDavDeleteBatchProposal {
  readonly proposalVersion: 1;
  readonly connectorInstanceId: string;
  readonly pageId: string;
  readonly previousSequence: number;
  readonly nextSequence: number;
  readonly deleteCount: number;
  readonly eventCount: number;
  readonly digest: string;
}

export interface CalDavApprovedDeleteBatch {
  readonly proposalVersion: 1;
  readonly connectorInstanceId: string;
  readonly digest: string;
}

export interface CalDavDeleteBatchApproval {
  approveDeleteBatch(
    proposal: CalDavDeleteBatchProposal,
  ):
    | CalDavApprovedDeleteBatch
    | null
    | Promise<CalDavApprovedDeleteBatch | null>;
}

export interface CalDavConnectorDependencies {
  readonly config: CalDavConnectorConfig;
  readonly clock: ConnectorClock;
  readonly hasher: ConnectorHasher;
  readonly authorization: CalDavAuthorizationProvider;
  readonly fetch: CalDavFetch;
  readonly deleteBatchApproval?: CalDavDeleteBatchApproval;
}
