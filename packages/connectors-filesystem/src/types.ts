import type {
  ConnectorClock as Clock,
  ConnectorCursor,
} from "@memory-cortex/connector-sdk";

export const FILESYSTEM_TEXT_EXTENSIONS = Object.freeze([
  ".adoc",
  ".csv",
  ".json",
  ".log",
  ".markdown",
  ".md",
  ".rst",
  ".text",
  ".tsv",
  ".txt",
  ".yaml",
  ".yml",
] as const);

export interface FilesystemPreviewConsent {
  readonly approved: true;
  readonly policyFingerprint: string;
}

export interface FilesystemConnectorConfig {
  readonly connectorInstanceId: string;
  readonly source: string;
  /** Absolute roots are required. Relative paths and the filesystem root are rejected. */
  readonly allowedRoots: readonly string[];
  readonly consent?: FilesystemPreviewConsent;
  readonly extensions?: readonly string[];
  readonly deniedPathSegments?: readonly string[];
  readonly deniedFileNames?: readonly string[];
  readonly maxFileBytes?: number;
  readonly maxFiles?: number;
  readonly maxTotalBytes?: number;
  readonly maxEventsPerPage?: number;
  readonly maxPreviewSamples?: number;
  readonly allowInitiallyEmptyRoots?: boolean;
  readonly circuitBreakerMinimumFiles?: number;
  readonly maxDeleteFraction?: number;
  readonly maxRewriteFraction?: number;
}

export interface FilesystemConnectorDependencies {
  readonly config: FilesystemConnectorConfig;
  readonly clock: Clock;
  /**
   * Runtime-issued, one-shot authorization for one exact target snapshot.
   * This is deliberately a constructor capability, not serializable connector
   * configuration, so changing user policy cannot bypass a circuit breaker.
   */
  readonly approvedChange?: FilesystemApprovedChange;
}

export interface FilesystemApprovedChange {
  readonly approved: true;
  readonly targetSnapshotDigest: string;
}

export type FilesystemChangeReason =
  "delete-circuit-breaker" | "rewrite-circuit-breaker";

export interface FilesystemChangeCounts {
  readonly beforeFiles: number;
  readonly afterFiles: number;
  readonly addedFiles: number;
  readonly deletedFiles: number;
  readonly rewrittenFiles: number;
  readonly renamedFiles: number;
}

export interface FilesystemChangeRoot extends FilesystemChangeCounts {
  readonly rootIndex: number;
  readonly deleteFraction: number;
  readonly rewriteFraction: number;
  readonly reasons: readonly FilesystemChangeReason[];
}

/**
 * Content-free, deterministic assessment of the transition from a checkpoint
 * to the filesystem as it exists now. Path samples are opt-in and never part
 * of either digest.
 */
export interface FilesystemChangeProposal {
  readonly formatVersion: 1;
  readonly connectorInstanceId: string;
  readonly policyFingerprint: string;
  readonly baselineSequence: number | null;
  readonly targetSnapshotDigest: string;
  readonly proposalDigest: string;
  readonly requiresApproval: boolean;
  readonly reasons: readonly FilesystemChangeReason[];
  readonly counts: FilesystemChangeCounts;
  readonly roots: readonly FilesystemChangeRoot[];
  readonly pathSamples?: {
    readonly added: readonly string[];
    readonly deleted: readonly string[];
    readonly rewritten: readonly string[];
    readonly renamed: readonly string[];
  };
}

export interface FilesystemChangePreviewOptions {
  /** Relative paths are returned only when this explicit preview flag is set. */
  readonly includePathSamples?: boolean;
  readonly maxPathSamples?: number;
}

export type FilesystemChangeCursor = ConnectorCursor | null;

export type FilesystemExclusionReason =
  | "denied-path"
  | "not-regular-file"
  | "outside-root"
  | "size-limit"
  | "symlink"
  | "unsupported-extension";

export interface FilesystemSourcePreviewRoot {
  readonly requestedPath: string;
  readonly canonicalPath: string;
  readonly device: string;
  readonly includedFiles: number;
  readonly includedBytes: number;
  readonly excluded: Readonly<Record<FilesystemExclusionReason, number>>;
  readonly samples: readonly string[];
}

export interface FilesystemSourcePreview {
  readonly policyFingerprint: string;
  readonly roots: readonly FilesystemSourcePreviewRoot[];
  readonly policy: {
    readonly extensions: readonly string[];
    readonly maxFileBytes: number;
    readonly maxFiles: number;
    readonly maxTotalBytes: number;
    readonly deniedPathSegments: readonly string[];
    readonly deniedFileNames: readonly string[];
  };
}
