import type {
  Clock,
  Hasher,
  SingleWriter,
  SpaceContext,
} from "@memory-cortex/contracts";
import type { ChunkOptions } from "@memory-cortex/core";
import type {
  FilesystemChangeCounts,
  FilesystemChangeReason,
  FilesystemChangeRoot,
  FilesystemConnectorConfig,
  FilesystemExclusionReason,
} from "@memory-cortex/connectors-filesystem";

export type LocalFolderConfig = Omit<FilesystemConnectorConfig, "consent">;

export interface LocalFolderPreviewRoot {
  readonly requestedPath: string;
  readonly canonicalPath: string;
  readonly device: string;
  readonly includedFiles: number;
  readonly includedBytes: number;
  readonly excluded: Readonly<Record<FilesystemExclusionReason, number>>;
  readonly samples: readonly string[];
}

/** Human-reviewable proposal. Paths appear only at this explicit consent boundary. */
export interface LocalFolderPreview {
  readonly formatVersion: 1;
  readonly spaceId: string;
  readonly connectorInstanceId: string;
  readonly source: string;
  readonly policyFingerprint: string;
  readonly bindingDigest: string;
  readonly roots: readonly LocalFolderPreviewRoot[];
  readonly policy: {
    readonly extensions: readonly string[];
    readonly maxFileBytes: number;
    readonly maxFiles: number;
    readonly maxTotalBytes: number;
    readonly deniedPathSegments: readonly string[];
    readonly deniedFileNames: readonly string[];
    readonly maxEventsPerPage: number;
    readonly maxPreviewSamples: number;
    readonly allowInitiallyEmptyRoots: boolean;
    readonly circuitBreakerMinimumFiles: number;
    readonly maxDeleteFraction: number;
    readonly maxRewriteFraction: number;
  };
}

/** Non-secret proof that a particular preview was explicitly approved. */
export interface LocalFolderApprovalToken {
  readonly formatVersion: 1;
  readonly approved: true;
  readonly approvalId: string;
  readonly spaceId: string;
  readonly connectorInstanceId: string;
  readonly source: string;
  readonly policyFingerprint: string;
  readonly bindingDigest: string;
}

export interface LocalFolderSchedule {
  readonly enabled: boolean;
  readonly intervalMs: number;
  /** Optional monotonic config revision; omitted for direct programmatic use. */
  readonly revision?: number;
}

export type LocalFolderPauseReason =
  "consent-drift" | "source-change-safety" | "source-disappeared";

/** Sanitized, exact-target proposal persisted when a breaker trips. */
export interface LocalFolderChangeProposal {
  readonly formatVersion: 1;
  readonly spaceId: string;
  readonly connectorInstanceId: string;
  readonly source: string;
  readonly bindingDigest: string;
  readonly policyFingerprint: string;
  readonly baselineSequence: number | null;
  readonly targetSnapshotDigest: string;
  readonly connectorProposalDigest: string;
  readonly approvalDigest: string;
  readonly approvalState: "pending" | "approved";
  readonly reasons: readonly FilesystemChangeReason[];
  readonly counts: FilesystemChangeCounts;
  readonly roots: readonly FilesystemChangeRoot[];
  /** Present only from the explicit changes preview API; never persisted. */
  readonly pathSamples?: {
    readonly added: readonly string[];
    readonly deleted: readonly string[];
    readonly rewritten: readonly string[];
    readonly renamed: readonly string[];
  };
}

export interface LocalFolderChangePreviewOptions {
  readonly includePathSamples?: boolean;
  readonly maxPathSamples?: number;
}

export type LocalFolderFailureCode =
  | "cancelled"
  | "checkpoint-unavailable"
  | "commit-ambiguous"
  | "configuration-invalid"
  | "deadline-exceeded"
  | "source-unavailable"
  | "sync-failed";

export interface LocalFolderRuntimeStatus {
  readonly formatVersion: 1;
  readonly connectorInstanceId: string;
  readonly state: "active" | "paused" | "retiring" | "retired";
  readonly pauseReason?: LocalFolderPauseReason;
  readonly reapprovalRequired: boolean;
  readonly schedule: {
    readonly enabled: boolean;
    readonly intervalMs: number;
    readonly nextRunAt: string | null;
  };
  readonly lastRunAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly lastCheckpointSequence: number | null;
  readonly pendingChange?: LocalFolderChangeProposal;
  readonly retirement?: {
    readonly retirementId: string;
    readonly startedAt: string;
    readonly completedAt: string | null;
  };
}

export interface LocalFolderRetirementStateOptions {
  /** The same private data root used by the local runtime. */
  readonly root: string;
  readonly spaceId: string;
  readonly connectorInstanceId: string;
  readonly retirementId: string;
  readonly observedAt: string;
  /**
   * Allows a configured connector to be fenced before its first source scan.
   * The token is validated against this exact space/connector and no root is
   * opened. Existing execution state remains authoritative when present.
   */
  readonly initialize?: {
    readonly approval: LocalFolderApprovalToken;
    readonly schedule?: LocalFolderSchedule;
  };
}

export type LocalFolderSyncResult =
  | {
      readonly formatVersion: 1;
      readonly outcome: "synced";
      readonly connectorInstanceId: string;
      readonly pagesCommitted: number;
      readonly eventsCommitted: number;
      readonly sourcesQuarantined: number;
      readonly lastCheckpointSequence: number | null;
      readonly attempts: number;
      readonly nextRunAt: string | null;
    }
  | {
      readonly formatVersion: 1;
      readonly outcome: "paused";
      readonly connectorInstanceId: string;
      readonly reason: LocalFolderPauseReason;
      readonly reapprovalRequired: true;
      readonly pendingChange?: LocalFolderChangeProposal;
    }
  | {
      readonly formatVersion: 1;
      readonly outcome: "failed";
      readonly connectorInstanceId: string;
      readonly code: LocalFolderFailureCode;
      readonly retryable: boolean;
    }
  | {
      readonly formatVersion: 1;
      readonly outcome: "not-due" | "schedule-disabled";
      readonly connectorInstanceId: string;
      readonly nextRunAt: string | null;
    };

export interface LocalFolderRuntimeTarget {
  /** This exact frozen context is passed to the provided space-bound writer. */
  readonly space: SpaceContext;
  readonly writer: SingleWriter;
}

export interface OpenLocalFolderRuntimeOptions {
  /** The same private data root used by the local runtime. */
  readonly root: string;
  readonly target: LocalFolderRuntimeTarget;
  readonly config: LocalFolderConfig;
  readonly approval: LocalFolderApprovalToken;
  readonly schedule?: LocalFolderSchedule;
  readonly chunkOptions?: ChunkOptions;
  readonly clock?: Clock;
  readonly hasher?: Hasher;
}
