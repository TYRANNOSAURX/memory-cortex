import type {
  ConnectorClock,
  ConnectorHasher,
} from "@memory-cortex/connector-sdk";

export type MicrosoftGraphCloud =
  "china" | "global" | "us-gov-l4" | "us-gov-l5";

export type MicrosoftGraphMailbox =
  { readonly kind: "me" } | { readonly kind: "user"; readonly userId: string };

export interface MicrosoftGraphConnectorConfig {
  readonly connectorInstanceId: string;
  readonly cloud: MicrosoftGraphCloud;
  readonly mailbox: MicrosoftGraphMailbox;
  readonly folderId: string;
  readonly source: string;
  readonly pageSize?: number;
  readonly maxPagesPerPoll?: number;
  readonly maxItemsPerPage?: number;
  readonly maxBodyChars?: number;
  readonly maxResponseBytes?: number;
  readonly maxResponseChars?: number;
  readonly maxThrottleRetries?: number;
  readonly maxRetryAfterMs?: number;
  /** Delete batches larger than this require runtime approval before yield. */
  readonly deleteCircuitBreakerThreshold?: number;
}

/** Content-free description of one exact provider page awaiting approval. */
export interface MicrosoftGraphDeleteBatchProposal {
  readonly formatVersion: 1;
  readonly connectorInstanceId: string;
  readonly pageId: string;
  readonly previousSequence: number;
  readonly nextSequence: number;
  readonly deleteCount: number;
  readonly eventCount: number;
}

/** Exact content-bound approval returned by the runtime approval capability. */
export interface MicrosoftGraphApprovedDeleteBatch {
  readonly approved: true;
  readonly pageId: string;
}

/** Runtime-only approval capability; never serialize it into configuration. */
export interface MicrosoftGraphDeleteBatchApproval {
  approveDeleteBatch(
    proposal: MicrosoftGraphDeleteBatchProposal,
  ):
    | MicrosoftGraphApprovedDeleteBatch
    | null
    | Promise<MicrosoftGraphApprovedDeleteBatch | null>;
}

export interface GraphAccessTokenProvider {
  getAccessToken(request: { readonly forceRefresh: boolean }): Promise<string>;
}

export interface GraphResponseHeaders {
  get(name: string): string | null;
}

export interface GraphFetchResponse {
  readonly status: number;
  readonly headers: GraphResponseHeaders;
  readonly body: AsyncIterable<Uint8Array>;
  cancelBody?(): Promise<void> | void;
}

export interface GraphFetchRequest {
  readonly method: "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export type GraphFetch = (
  url: string,
  request: GraphFetchRequest,
) => Promise<GraphFetchResponse>;

export interface MicrosoftGraphConnectorDependencies {
  readonly config: MicrosoftGraphConnectorConfig;
  readonly accessTokens: GraphAccessTokenProvider;
  readonly fetch: GraphFetch;
  readonly clock: ConnectorClock;
  readonly hasher: ConnectorHasher;
  readonly deleteBatchApproval?: MicrosoftGraphDeleteBatchApproval;
}
