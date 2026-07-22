import type {
  BackupManifest,
  LedgerRow,
  SpaceContext,
} from "@memory-cortex/contracts";

export const BACKUP_FORMAT_VERSION = 1 as const;

export type BackupCompression = BackupManifest["compression"];

export interface BackupSnapshot {
  readonly revision: string | null;
  readonly sequence: number;
  readonly chainHead: string | null;
}

export interface BackupMetrics {
  readonly ledgerRecords: number;
  readonly uncompressedBytes: number;
  readonly storedBytes: number;
  readonly maxLogicalChunkBytes: number;
  readonly maxStoredChunkBytes: number;
  /** Core awaits every write; this remains one even when an adapter is slow. */
  readonly maxPendingWrites: number;
}

export interface BackupReceipt {
  readonly manifest: BackupManifest;
  readonly manifestObjectKey: string;
  readonly latestPointerKey: string;
  readonly snapshot: BackupSnapshot;
  readonly metrics: BackupMetrics;
}

export interface BackupOptions {
  readonly compression?: BackupCompression;
  readonly pageSize?: number;
}

export interface RestorePlan {
  readonly backupId: string;
  readonly spaceId: string;
  readonly snapshot: BackupSnapshot;
  /** Credential material is never backed up; every connector must reauthorize. */
  readonly connectorAuthState: "reauth-required";
}

export interface RestoreCommit {
  readonly manifest: BackupManifest;
  readonly snapshot: BackupSnapshot;
  readonly records: number;
  readonly connectorAuthState: "reauth-required";
}

/**
 * A restore session stages rows in a new, disposable target. Implementations
 * must make `commit` atomic, make `abort` discard every staged row, and reset
 * every reconstructed connector to the supplied `reauth-required` state.
 */
export interface ScratchRestoreSession {
  isEmpty(): Promise<boolean>;
  write(row: LedgerRow): Promise<void>;
  commit(result: RestoreCommit): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

export interface ScratchRestoreSink {
  begin(space: SpaceContext, plan: RestorePlan): Promise<ScratchRestoreSession>;
}

export interface RestoreMetrics {
  readonly ledgerRecords: number;
  readonly uncompressedBytes: number;
  readonly storedBytes: number;
  readonly maxLineBytes: number;
  readonly maxStoredChunkBytes: number;
  readonly maxPendingWrites: number;
}

export interface RestoreReceipt {
  readonly manifest: BackupManifest;
  readonly snapshot: BackupSnapshot;
  readonly metrics: RestoreMetrics;
}

export type BackupIntegrityCode =
  | "authorization"
  | "body-checksum-mismatch"
  | "body-metadata-mismatch"
  | "chain-mismatch"
  | "fence-moved"
  | "framing"
  | "manifest-checksum-mismatch"
  | "manifest-invalid"
  | "object-commit-mismatch"
  | "row-invalid"
  | "sequence-mismatch"
  | "target-not-empty"
  | "truncated"
  | "wrong-space";

export class BackupIntegrityError extends Error {
  readonly code: BackupIntegrityCode;

  constructor(code: BackupIntegrityCode, message: string) {
    super(message);
    this.name = "BackupIntegrityError";
    this.code = code;
  }
}

export interface BackupServiceDependencies {
  readonly space: SpaceContext;
  readonly ledger: import("@memory-cortex/contracts").LedgerStore;
  readonly objects: import("@memory-cortex/contracts").ObjectStore;
  readonly compressor: import("@memory-cortex/contracts").Compressor;
  readonly hasher: import("@memory-cortex/contracts").Hasher;
  readonly clock: import("@memory-cortex/contracts").Clock;
  readonly ids: import("@memory-cortex/contracts").IdGenerator;
  readonly maxLineBytes?: number;
}
