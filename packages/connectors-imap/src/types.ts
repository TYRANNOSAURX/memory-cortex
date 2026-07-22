import type {
  ConnectorCancellationSignal,
  ConnectorClock as Clock,
  ConnectorHasher as Hasher,
} from "@memory-cortex/connector-sdk";

export interface ImapConnectorConfig {
  readonly connectorInstanceId: string;
  readonly host: string;
  readonly port: number;
  readonly account: string;
  readonly folders: readonly string[];
  readonly source: string;
  /** Delete batches larger than this require runtime approval before yield. */
  readonly deleteCircuitBreakerThreshold?: number;
}

/** Content-free description of one exact provider page awaiting approval. */
export interface ImapDeleteBatchProposal {
  readonly formatVersion: 1;
  readonly connectorInstanceId: string;
  readonly pageId: string;
  readonly previousSequence: number;
  readonly nextSequence: number;
  readonly deleteCount: number;
  readonly eventCount: number;
}

/** Exact content-bound approval returned by the runtime approval capability. */
export interface ImapApprovedDeleteBatch {
  readonly approved: true;
  readonly pageId: string;
}

/** Runtime-only approval capability; never serialize it into configuration. */
export interface ImapDeleteBatchApproval {
  approveDeleteBatch(
    proposal: ImapDeleteBatchProposal,
  ): ImapApprovedDeleteBatch | null | Promise<ImapApprovedDeleteBatch | null>;
}

export type ImapCredentialKind = "app-password" | "oauth2" | "password";

export interface ImapCredential {
  readonly kind: ImapCredentialKind;
  readonly value: string;
}

export interface ImapSecretProvider {
  getCredential(request: {
    readonly host: string;
    readonly account: string;
    readonly forceRefresh: boolean;
    readonly timeoutMs: number;
    readonly cancellation: ImapCancellationSignal;
  }): Promise<ImapCredential>;
}

export type ImapCancellationSignal = ConnectorCancellationSignal;

export interface ImapTlsPolicy {
  readonly mode: "implicit-tls";
  readonly allowStartTls: false;
  readonly rejectUnauthorized: true;
  readonly serverName: string;
  readonly minimumVersion: "TLSv1.2";
}

export interface ImapConnectRequest {
  readonly host: string;
  readonly port: number;
  readonly account: string;
  readonly credential: ImapCredential;
  readonly tls: ImapTlsPolicy;
  readonly timeoutMs: number;
  readonly cancellation: ImapCancellationSignal;
}

export interface ImapSecurityState {
  readonly encrypted: boolean;
  readonly peerVerified: boolean;
  readonly serverName: string;
  readonly protocol: string;
}

export interface ImapOperationContext {
  readonly timeoutMs: number;
  readonly cancellation: ImapCancellationSignal;
}

export interface ImapFolderSnapshot {
  readonly uidValidity: string;
  readonly uidNext: number;
  readonly highestModSeq: string;
}

export interface ImapHeader {
  readonly name: string;
  readonly value: string;
}

export interface ImapMimePart {
  readonly mimeType: string;
  readonly charset?: string;
  readonly disposition?: string;
  readonly filename?: string;
  readonly parts?: readonly ImapMimePart[];
  readonly content?: AsyncIterable<Uint8Array>;
  cancelContent?(): Promise<void> | void;
}

export interface ImapMessage {
  readonly uid: number;
  readonly modSeq: string;
  readonly flags: readonly string[];
  readonly internalDate?: string;
  readonly headers: readonly ImapHeader[];
  readonly mime: ImapMimePart;
}

export interface ImapFetchPolicy {
  readonly peek: true;
  readonly bodyParts: "inline-text-only";
  readonly includeAttachments: false;
  readonly includeHeaders: true;
  readonly includeFlags: true;
  readonly includeModSeq: true;
}

export interface ImapInitialPageRequest extends ImapOperationContext {
  readonly folder: string;
  readonly uidValidity: string;
  readonly afterUid: number;
  readonly beforeUid: number;
  readonly maxMessages: number;
  readonly fetchPolicy: ImapFetchPolicy;
}

export interface ImapInitialPage {
  readonly uidValidity: string;
  readonly lastUid: number;
  readonly complete: boolean;
  readonly messages: readonly ImapMessage[];
}

export interface ImapIncrementalCheckpoint {
  readonly uidValidity: string;
  readonly uidNext: number;
  readonly lastUid: number;
  readonly highestModSeq: string;
}

export interface ImapIncrementalPageRequest extends ImapOperationContext {
  readonly folder: string;
  readonly checkpoint: ImapIncrementalCheckpoint;
  readonly maxChanges: number;
  readonly fetchPolicy: ImapFetchPolicy;
}

export type ImapIncrementalChange =
  | { readonly type: "upsert"; readonly message: ImapMessage }
  | {
      readonly type: "vanished";
      readonly uid: number;
      readonly earlier: boolean;
    };

export interface ImapIncrementalPage {
  readonly uidValidity: string;
  readonly uidNext: number;
  readonly lastUid: number;
  readonly highestModSeq: string;
  readonly complete: boolean;
  readonly changes: readonly ImapIncrementalChange[];
}

export interface ImapSession {
  security(context: ImapOperationContext): Promise<ImapSecurityState>;
  capabilities(context: ImapOperationContext): Promise<readonly string[]>;
  snapshotFolder(
    folder: string,
    context: ImapOperationContext,
  ): Promise<ImapFolderSnapshot>;
  fetchInitialPage(request: ImapInitialPageRequest): Promise<ImapInitialPage>;
  fetchIncrementalPage(
    request: ImapIncrementalPageRequest,
  ): Promise<ImapIncrementalPage>;
  close(): Promise<void> | void;
}

export interface ImapClient {
  connect(request: ImapConnectRequest): Promise<ImapSession>;
}

export interface ImapConnectorDependencies {
  readonly config: ImapConnectorConfig;
  readonly secrets: ImapSecretProvider;
  readonly client: ImapClient;
  readonly hasher: Hasher;
  readonly clock: Clock;
  readonly cancellation: ImapCancellationSignal;
  readonly deleteBatchApproval?: ImapDeleteBatchApproval;
}
