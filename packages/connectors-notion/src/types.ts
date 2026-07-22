import type {
  ConnectorClock,
  ConnectorHasher,
} from "@memory-cortex/connector-sdk";

export type NotionRoot =
  | { readonly kind: "data_source"; readonly id: string }
  | { readonly kind: "database"; readonly id: string }
  | { readonly kind: "page"; readonly id: string };

export interface NotionConnectorConfig {
  readonly connectorInstanceId: string;
  /** Explicit roots are required because Notion Search is not exhaustive. */
  readonly roots: readonly NotionRoot[];
  readonly source: string;
  readonly pageSize?: number;
  readonly maxPagesPerList?: number;
  readonly maxRequestsPerPoll?: number;
  readonly maxResourcesPerPoll?: number;
  readonly maxBlocksPerPage?: number;
  readonly maxBlockDepth?: number;
  readonly maxBodyChars?: number;
  readonly maxResponseBytes?: number;
  readonly maxResponseChars?: number;
  readonly maxScanCharacters?: number;
  readonly maxEventsPerPage?: number;
  readonly maxThrottleRetries?: number;
  readonly maxTransientRetries?: number;
  readonly maxRetryAfterMs?: number;
  /** A poll with more tombstones than this requires exact runtime approval. */
  readonly deleteCircuitBreakerThreshold?: number;
}

/** Content-free description of one exact destructive poll plan. */
export interface NotionDeletePlanProposal {
  readonly formatVersion: 1;
  readonly connectorInstanceId: string;
  readonly planId: string;
  readonly previousSequence: number;
  readonly deleteCount: number;
  readonly eventCount: number;
}

export interface NotionApprovedDeletePlan {
  readonly approved: true;
  readonly planId: string;
}

/** Runtime-only capability. It is never valid serialized configuration. */
export interface NotionDeletePlanApproval {
  approveDeletePlan(
    proposal: NotionDeletePlanProposal,
  ): NotionApprovedDeletePlan | null | Promise<NotionApprovedDeletePlan | null>;
}

export interface NotionAccessTokenProvider {
  getAccessToken(request: { readonly forceRefresh: boolean }): Promise<string>;
}

export interface NotionResponseHeaders {
  get(name: string): string | null;
}

export interface NotionFetchResponse {
  readonly status: number;
  readonly headers: NotionResponseHeaders;
  readonly body: AsyncIterable<Uint8Array>;
  cancelBody?(): Promise<void> | void;
}

export interface NotionFetchRequest {
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
}

export type NotionFetch = (
  url: string,
  request: NotionFetchRequest,
) => Promise<NotionFetchResponse>;

export interface NotionConnectorDependencies {
  readonly config: NotionConnectorConfig;
  readonly accessTokens: NotionAccessTokenProvider;
  readonly fetch: NotionFetch;
  readonly clock: ConnectorClock;
  readonly hasher: ConnectorHasher;
  readonly deletePlanApproval?: NotionDeletePlanApproval;
}
