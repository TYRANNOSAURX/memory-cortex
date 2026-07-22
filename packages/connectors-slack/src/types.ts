import type {
  AuthState,
  ConnectorClock,
  ConnectorHasher,
  ConnectorJsonObject,
} from "@memory-cortex/connector-sdk";

export type SlackConnectorSettings = ConnectorJsonObject & {
  readonly workspaceId: string;
  readonly channelIds: readonly string[];
  readonly source: string;
  readonly pageSize?: number;
  readonly maxPagesPerPoll?: number;
  readonly maxResponseBytes?: number;
  readonly maxResponseChars?: number;
  readonly maxBodyChars?: number;
  readonly maxTrackedDocuments?: number;
  readonly maxThrottleRetries?: number;
  readonly maxRetryAfterMs?: number;
  readonly deletePageSize?: number;
  readonly deleteCircuitBreakerThreshold?: number;
};

export interface SlackAccessTokenProvider {
  getAccessToken(request: { readonly forceRefresh: boolean }): Promise<string>;
  /** Optional bridge to the public OAuth manager's serializable auth state. */
  authState?(): Promise<AuthState>;
}

export interface SlackResponseHeaders {
  get(name: string): string | null;
}

export interface SlackFetchResponse {
  readonly status: number;
  readonly headers: SlackResponseHeaders;
  readonly body: AsyncIterable<Uint8Array>;
  cancelBody?(): Promise<void> | void;
}

export interface SlackFetchRequest {
  readonly method: "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export type SlackFetch = (
  url: string,
  request: SlackFetchRequest,
) => Promise<SlackFetchResponse>;

export interface SlackDeleteBatchProposal {
  readonly formatVersion: 1;
  readonly connectorInstanceId: string;
  readonly pageId: string;
  readonly previousSequence: number;
  readonly nextSequence: number;
  readonly deleteCount: number;
  readonly eventCount: number;
}

export interface SlackApprovedDeleteBatch {
  readonly approved: true;
  readonly pageId: string;
}

export interface SlackDeleteBatchApproval {
  approveDeleteBatch(
    proposal: SlackDeleteBatchProposal,
  ): SlackApprovedDeleteBatch | null | Promise<SlackApprovedDeleteBatch | null>;
}

export interface SlackConnectorDependencies {
  readonly instanceId: string;
  readonly settings: SlackConnectorSettings;
  readonly accessTokens: SlackAccessTokenProvider;
  readonly fetch: SlackFetch;
  readonly clock: ConnectorClock;
  readonly hasher: ConnectorHasher;
  readonly deleteBatchApproval?: SlackDeleteBatchApproval;
}

export interface SlackConnectorDefinitionOptions {
  readonly accessTokens: SlackAccessTokenProvider;
  readonly fetch?: SlackFetch;
  readonly deleteBatchApproval?: SlackDeleteBatchApproval;
}
