export const DASHBOARD_PROTOCOL_VERSION = 1 as const;

export type DashboardHealthStatus = "healthy" | "degraded" | "unavailable";

export interface DashboardHealthComponent {
  readonly name: string;
  readonly status: DashboardHealthStatus;
  readonly code: string;
}

export interface DashboardSource {
  readonly name: string;
  readonly type: string;
  readonly lastSyncAt: string | null;
  readonly documentCount: number;
  readonly status: DashboardHealthStatus;
}

export interface DashboardBackup {
  readonly createdAt: string;
  readonly snapshotId: string;
  readonly chainHeight: number;
  readonly storedBytes: number;
  readonly verified: boolean;
}

export interface DashboardOverview {
  readonly updatedAt: string;
  readonly status: DashboardHealthStatus;
  readonly chain: {
    readonly sequence: number;
    readonly head: string | null;
  };
  readonly components: readonly DashboardHealthComponent[];
  readonly sources: readonly DashboardSource[];
  readonly backups: readonly DashboardBackup[];
}

export interface DashboardBootstrapResponse {
  readonly protocolVersion: typeof DASHBOARD_PROTOCOL_VERSION;
  readonly csrfToken: string;
  readonly space: {
    readonly displayName: string;
  };
  readonly overview: DashboardOverview;
}

export interface DashboardProvenance {
  readonly kind: "interactive" | "session" | "connector" | "promotion";
  readonly sourceId: string;
  readonly documentId: string;
  readonly factOrChunkId: string | null;
  readonly observedAt: string;
  readonly hash: string | null;
}

export interface DashboardSearchHit {
  readonly title: string | null;
  readonly excerpt: string;
  readonly score: number;
  readonly source: string;
  readonly documentId: string;
  readonly provenance: readonly DashboardProvenance[];
}

export interface DashboardSearchResponse {
  readonly protocolVersion: typeof DASHBOARD_PROTOCOL_VERSION;
  readonly exact: readonly DashboardSearchHit[];
  readonly semantic: readonly DashboardSearchHit[];
  readonly partial: boolean;
  readonly warnings: readonly string[];
}

export interface DashboardSearchInput {
  readonly query: string;
  readonly limit: number;
}

export interface DashboardErrorResponse {
  readonly protocolVersion: typeof DASHBOARD_PROTOCOL_VERSION;
  readonly error: {
    readonly code: DashboardErrorCode;
  };
}

export type DashboardErrorCode =
  | "authentication_required"
  | "dashboard_forbidden"
  | "dashboard_unavailable"
  | "invalid_content_type"
  | "invalid_csrf"
  | "invalid_origin"
  | "invalid_request"
  | "method_not_allowed"
  | "not_found"
  | "response_invalid";
