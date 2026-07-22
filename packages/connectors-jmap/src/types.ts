import type {
  ConnectorClock,
  ConnectorHasher,
} from "@memory-cortex/connector-sdk";

export interface JmapConnectorConfig {
  readonly connectorInstanceId: string;
  /** Canonical Session resource or `/.well-known/jmap` discovery URL. */
  readonly sessionUrl: string;
  /** Additional origins that may receive the bearer token after validation. */
  readonly approvedOrigins?: readonly string[];
  readonly accountId: string;
  readonly mailboxId: string;
  readonly source: string;
  readonly queryPageSize?: number;
  readonly maxPagesPerPoll?: number;
  readonly maxInitialItems?: number;
  readonly maxBodyChars?: number;
  readonly maxBodyParts?: number;
  readonly maxMailboxIds?: number;
  readonly maxResponseBytes?: number;
  readonly maxResponseChars?: number;
  readonly maxThrottleRetries?: number;
  readonly maxRetryAfterMs?: number;
  readonly maxSessionRedirects?: number;
  readonly deleteCircuitBreakerThreshold?: number;
}

export interface JmapAccessTokenProvider {
  getAccessToken(request: { readonly forceRefresh: boolean }): Promise<string>;
}

export interface JmapResponseHeaders {
  get(name: string): string | null;
}

export interface JmapFetchResponse {
  readonly status: number;
  readonly headers: JmapResponseHeaders;
  readonly body: AsyncIterable<Uint8Array>;
  cancelBody(): Promise<void> | void;
}

export interface JmapFetchRequest {
  readonly purpose: "api" | "session";
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
}

export type JmapFetch = (
  url: string,
  request: JmapFetchRequest,
) => Promise<JmapFetchResponse>;

export interface JmapDeleteBatchProposal {
  readonly proposalVersion: 1;
  readonly connectorInstanceId: string;
  readonly pageId: string;
  readonly previousSequence: number;
  readonly nextSequence: number;
  readonly deleteCount: number;
  readonly eventCount: number;
  readonly digest: string;
}

export interface JmapApprovedDeleteBatch {
  readonly proposalVersion: 1;
  readonly connectorInstanceId: string;
  readonly digest: string;
}

export interface JmapDeleteBatchApproval {
  approveDeleteBatch(
    proposal: JmapDeleteBatchProposal,
  ): JmapApprovedDeleteBatch | null | Promise<JmapApprovedDeleteBatch | null>;
}

export interface JmapConnectorDependencies {
  readonly config: JmapConnectorConfig;
  readonly accessTokens: JmapAccessTokenProvider;
  readonly fetch: JmapFetch;
  readonly clock: ConnectorClock;
  readonly hasher: ConnectorHasher;
  readonly deleteBatchApproval?: JmapDeleteBatchApproval;
}
