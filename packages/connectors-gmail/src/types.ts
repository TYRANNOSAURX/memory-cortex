import type {
  ConnectorClock,
  ConnectorHasher,
} from "@memory-cortex/connector-sdk";

export interface GmailConnectorConfig {
  readonly connectorInstanceId: string;
  readonly userId: string;
  readonly labelId: string;
  readonly source: string;
  readonly pageSize?: number;
  readonly maxPagesPerPoll?: number;
  readonly maxMessagesPerPage?: number;
  readonly maxResponseBytes?: number;
  readonly maxResponseChars?: number;
  readonly maxBodyChars?: number;
  readonly maxDecodedMimeBytes?: number;
  readonly maxMimeDepth?: number;
  readonly maxMimeParts?: number;
  readonly maxThrottleRetries?: number;
  readonly maxRetryAfterMs?: number;
  /** Delete batches larger than this require runtime approval before yield. */
  readonly deleteCircuitBreakerThreshold?: number;
}

/** Content-free description of one exact provider page awaiting approval. */
export interface GmailDeleteBatchProposal {
  readonly formatVersion: 1;
  readonly connectorInstanceId: string;
  readonly pageId: string;
  readonly previousSequence: number;
  readonly nextSequence: number;
  readonly deleteCount: number;
  readonly eventCount: number;
}

/** Exact content-bound approval returned by the runtime approval capability. */
export interface GmailApprovedDeleteBatch {
  readonly approved: true;
  readonly pageId: string;
}

/**
 * Runtime-only approval capability. Implementations should approve only a
 * previously reviewed exact `pageId`; this object must not be serialized into
 * connector configuration.
 */
export interface GmailDeleteBatchApproval {
  approveDeleteBatch(
    proposal: GmailDeleteBatchProposal,
  ): GmailApprovedDeleteBatch | null | Promise<GmailApprovedDeleteBatch | null>;
}

export interface GmailAccessTokenProvider {
  getAccessToken(request: { readonly forceRefresh: boolean }): Promise<string>;
}

export interface GmailResponseHeaders {
  get(name: string): string | null;
}

export interface GmailFetchResponse {
  readonly status: number;
  readonly headers: GmailResponseHeaders;
  readonly body: AsyncIterable<Uint8Array>;
  cancelBody?(): Promise<void> | void;
}

export interface GmailFetchRequest {
  readonly method: "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export type GmailFetch = (
  url: string,
  request: GmailFetchRequest,
) => Promise<GmailFetchResponse>;

export interface GmailConnectorDependencies {
  readonly config: GmailConnectorConfig;
  readonly accessTokens: GmailAccessTokenProvider;
  readonly fetch: GmailFetch;
  readonly hasher: ConnectorHasher;
  readonly clock: ConnectorClock;
  readonly deleteBatchApproval?: GmailDeleteBatchApproval;
}
