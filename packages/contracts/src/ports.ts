import type { ConnectorCheckpoint, SecretRef } from "./connectors.js";
import { SecretRefSchema } from "./connectors.js";
import type { ExtractionInput, ExtractionResult } from "./extraction.js";
import { assertSpaceContext, type SpaceContext } from "./identity.js";
import type {
  LedgerCommandEnvelope,
  LedgerCommandResult,
  LedgerRead,
  LedgerReadResult,
  LedgerRow,
  LedgerScan,
  LedgerTransaction,
  MigrationPlan,
  MigrationResult,
} from "./ledger.js";
import type { JsonValue } from "./primitives.js";
import type {
  HealthReport,
  PendingFactsPage,
  PendingFactsRequest,
  SearchIndexStatus,
} from "./operations.js";
import type {
  CommitMetadata,
  LexicalDocument,
  LexicalHit,
  LexicalMutation,
  LexicalQuery,
  MutationReceipt,
  ObjectMetadata,
  VectorHit,
  VectorIndexState,
  VectorQuery,
  VectorRecord,
  WriteOptions,
} from "./storage.js";
import type {
  ClaimRequest,
  DesiredWorkSchedule,
  ScheduleResult,
  ScheduledTask,
  WorkAcknowledgeResult,
  WorkFailure,
  WorkFailureResult,
  WorkLease,
  WorkRenewalResult,
  WorkResult,
} from "./work.js";

export interface LedgerStore {
  read(space: SpaceContext, operation: LedgerRead): Promise<LedgerReadResult>;
  transact(
    space: SpaceContext,
    operation: LedgerTransaction,
  ): Promise<LedgerCommandResult>;
  scan(space: SpaceContext, request: LedgerScan): AsyncIterable<LedgerRow>;
  migrate(plan: MigrationPlan): Promise<MigrationResult>;
}

export interface SingleWriter {
  submit(
    space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult>;
}

export interface VectorStore {
  upsert(
    space: SpaceContext,
    records: readonly VectorRecord[],
  ): Promise<MutationReceipt>;
  deleteExact(
    space: SpaceContext,
    ids: readonly string[],
  ): Promise<MutationReceipt>;
  query(space: SpaceContext, query: VectorQuery): Promise<readonly VectorHit[]>;
  describe(space: SpaceContext): Promise<VectorIndexState>;
}

export interface LexicalStore {
  apply(space: SpaceContext, mutation: LexicalMutation): Promise<void>;
  search(
    space: SpaceContext,
    query: LexicalQuery,
  ): Promise<readonly LexicalHit[]>;
  rebuild(
    space: SpaceContext,
    rows: AsyncIterable<LexicalDocument>,
  ): Promise<void>;
}

export interface Embedder {
  identity(): Promise<{
    readonly model: string;
    readonly dimensions: number;
    readonly metric: "cosine";
  }>;
  embed(texts: readonly string[]): Promise<readonly Float32Array[]>;
}

export interface FactExtractor {
  extract(input: ExtractionInput): Promise<ExtractionResult>;
}

export interface ObjectWriter {
  write(chunk: Uint8Array): Promise<void>;
  commit(metadata: CommitMetadata): Promise<ObjectMetadata>;
  abort(reason?: unknown): Promise<void>;
}

export interface ObjectReader extends AsyncIterable<Uint8Array> {}

export interface ObjectStore {
  createWriter(
    space: SpaceContext,
    key: string,
    options: WriteOptions,
  ): Promise<ObjectWriter>;
  openReader(space: SpaceContext, key: string): Promise<ObjectReader>;
  head(space: SpaceContext, key: string): Promise<ObjectMetadata | null>;
  list(space: SpaceContext, prefix: string): AsyncIterable<ObjectMetadata>;
}

/** Secret material is intentionally non-JSON and must never enter a wire envelope. */
export type SecretValue = Uint8Array;

export interface SecretStore {
  put(space: SpaceContext, ref: SecretRef, value: SecretValue): Promise<void>;
  get(space: SpaceContext, ref: SecretRef): Promise<SecretValue>;
  delete(space: SpaceContext, ref: SecretRef): Promise<void>;
}

export interface ScopedSecretStore {
  put(ref: SecretRef, value: SecretValue): Promise<void>;
  get(ref: SecretRef): Promise<SecretValue>;
  delete(ref: SecretRef): Promise<void>;
}

/**
 * Binds and runtime-checks ambient scope once. Application code can receive the
 * returned handle without ever handling a space identifier.
 */
export function bindSecretStore(
  space: SpaceContext,
  store: SecretStore,
): ScopedSecretStore {
  assertSpaceContext(space);
  return Object.freeze({
    async put(ref: SecretRef, value: SecretValue): Promise<void> {
      await store.put(space, SecretRefSchema.parse(ref), value);
    },
    async get(ref: SecretRef): Promise<SecretValue> {
      return store.get(space, SecretRefSchema.parse(ref));
    },
    async delete(ref: SecretRef): Promise<void> {
      await store.delete(space, SecretRefSchema.parse(ref));
    },
  });
}

export interface ConnectorStateStore {
  load(
    space: SpaceContext,
    connectorId: string,
  ): Promise<ConnectorCheckpoint | null>;
  commit(space: SpaceContext, checkpoint: ConnectorCheckpoint): Promise<void>;
}

export interface WorkQueue {
  /**
   * Atomically records desired work for a logical target. Equal generations
   * are idempotent, newer generations supersede, and older generations return
   * stale without changing current state.
   */
  schedule(
    space: SpaceContext,
    desired: DesiredWorkSchedule,
  ): Promise<ScheduleResult>;
  claim(
    space: SpaceContext,
    request: ClaimRequest,
  ): Promise<readonly WorkLease[]>;
  /** Renews only the current generation's active lease. */
  renew(
    space: SpaceContext,
    lease: WorkLease,
    leaseDurationMs: number,
  ): Promise<WorkRenewalResult>;
  /** Completes only the exact current lease and generation. */
  acknowledge(
    space: SpaceContext,
    lease: WorkLease,
    result: WorkResult,
  ): Promise<WorkAcknowledgeResult>;
  /** Classifies the exact current lease as retryable or terminal. */
  fail(
    space: SpaceContext,
    lease: WorkLease,
    failure: WorkFailure,
  ): Promise<WorkFailureResult>;
}

export interface Scheduler {
  register(tasks: readonly ScheduledTask[]): Promise<void>;
}

export interface Clock {
  now(): Date;
  sleep(milliseconds: number): Promise<void>;
}

export interface IdGenerator {
  generate(kind: string): string;
}

/** Current lower-authority fact view; adapters must not derive this from search indexes. */
export interface FactQueryStore {
  listPending(
    space: SpaceContext,
    request: PendingFactsRequest,
  ): Promise<PendingFactsPage>;
}

/** Evidence-based, sanitized health view. Provider exception text is never returned. */
export interface HealthProvider {
  health(space: SpaceContext): Promise<HealthReport>;
}

/** Source-of-truth status for lexical and vector index generations. */
export interface SearchIndexStatusProvider {
  indexStatus(space: SpaceContext): Promise<SearchIndexStatus>;
}

export interface IncrementalHasher {
  update(chunk: Uint8Array): void;
  digest(): Promise<string>;
}

export interface Hasher {
  create(algorithm: "sha-256"): IncrementalHasher;
  /** SHA-256 of RFC 8785 JSON Canonicalization Scheme bytes. */
  digestJson(value: JsonValue, algorithm: "sha-256"): Promise<string>;
}

export interface Compressor {
  compress(
    source: AsyncIterable<Uint8Array>,
    format: "gzip",
  ): AsyncIterable<Uint8Array>;
  decompress(
    source: AsyncIterable<Uint8Array>,
    format: "gzip",
  ): AsyncIterable<Uint8Array>;
}

export interface Notification {
  readonly kind: "quarantine" | "connector-auth" | "backup" | "operations";
  readonly severity: "info" | "warning" | "error";
  readonly message: string;
  readonly metadata: Readonly<Record<string, JsonValue>>;
}

export interface Notifier {
  notify(space: SpaceContext, notification: Notification): Promise<void>;
}
