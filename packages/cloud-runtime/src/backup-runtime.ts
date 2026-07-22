import {
  LedgerRowSchema,
  assertSpaceContext,
  type Compressor,
  type LedgerRow,
  type SpaceContext,
} from "@memory-cortex/contracts";
import {
  D1LedgerStore,
  R2ObjectStore,
  createCloudflareD1LedgerTransactionRunner,
  type D1DatabaseLike,
} from "@memory-cortex/adapters-cloudflare";
import {
  StreamingBackupService,
  type RestoreCommit,
  type RestorePlan,
  type ScratchRestoreSession,
  type ScratchRestoreSink,
} from "@memory-cortex/core";

import type { CloudRuntimeCompositionEnvironment } from "./compose.js";
import {
  SystemClock,
  WebCryptoHasher,
  WebCryptoIdGenerator,
} from "./platform.js";

export const BACKUP_EXECUTE_PATH = "/backups/v1/execute";
export const MAX_BACKUP_COMMAND_BYTES = 16 * 1_024;

export class CloudBackupRuntimeError extends Error {
  constructor(
    readonly code:
      "backup-forbidden" | "backup-invalid" | "backup-operation-failed",
    readonly status: number,
  ) {
    super(
      code === "backup-forbidden"
        ? "Backup operation is forbidden"
        : code === "backup-invalid"
          ? "Backup command is invalid"
          : "Backup operation failed",
    );
    this.name = "CloudBackupRuntimeError";
    this.stack = `${this.name}: ${this.message}`;
  }
}

export type CloudBackupCommand =
  | {
      readonly format: "memory-cortex/backup-command";
      readonly version: 1;
      readonly action: "create";
    }
  | {
      readonly format: "memory-cortex/backup-command";
      readonly version: 1;
      readonly action: "verify-latest";
    };

export async function executeCloudBackupCommand(
  environment: CloudRuntimeCompositionEnvironment,
  space: SpaceContext,
  rawCommand: unknown,
): Promise<Readonly<Record<string, unknown>>> {
  assertSpaceContext(space);
  const command = parseCommand(rawCommand);
  if (
    space.authority !== "admin" ||
    !space.capabilities.has("backup:read") ||
    !space.capabilities.has("backup:write")
  )
    throw new CloudBackupRuntimeError("backup-forbidden", 403);
  try {
    const hasher = new WebCryptoHasher();
    const ids = new WebCryptoIdGenerator();
    const service = new StreamingBackupService({
      space,
      ledger: new D1LedgerStore(
        environment.DB,
        createCloudflareD1LedgerTransactionRunner(hasher),
        [],
      ),
      objects: new R2ObjectStore(environment.BACKUPS),
      compressor: new WebStreamsCompressor(),
      hasher,
      clock: new SystemClock(),
      ids,
    });
    if (command.action === "create") {
      const receipt = await service.createBackup();
      return Object.freeze({
        format: "memory-cortex/backup-result",
        version: 1,
        action: "create",
        backupId: receipt.manifest.backupId,
        manifestObjectKey: receipt.manifestObjectKey,
        records: receipt.metrics.ledgerRecords,
        storedBytes: receipt.metrics.storedBytes,
        chainHead: receipt.snapshot.chainHead,
      });
    }
    const receipt = await service.restoreLatest(
      new D1ScratchRestoreSink(environment.DB, ids),
    );
    return Object.freeze({
      format: "memory-cortex/backup-result",
      version: 1,
      action: "verify-latest",
      backupId: receipt.manifest.backupId,
      records: receipt.metrics.ledgerRecords,
      storedBytes: receipt.metrics.storedBytes,
      chainHead: receipt.snapshot.chainHead,
      connectorAuthState: "reauth-required",
    });
  } catch (error) {
    if (error instanceof CloudBackupRuntimeError) throw error;
    throw new CloudBackupRuntimeError("backup-operation-failed", 500);
  }
}

export class WebStreamsCompressor implements Compressor {
  compress(
    source: AsyncIterable<Uint8Array>,
    format: "gzip",
  ): AsyncIterable<Uint8Array> {
    if (format !== "gzip") throw new TypeError("Compression is unsupported");
    return transformBytes(source, new CompressionStream("gzip"));
  }

  decompress(
    source: AsyncIterable<Uint8Array>,
    format: "gzip",
  ): AsyncIterable<Uint8Array> {
    if (format !== "gzip") throw new TypeError("Compression is unsupported");
    return transformBytes(source, new DecompressionStream("gzip"));
  }
}

export class D1ScratchRestoreSink implements ScratchRestoreSink {
  constructor(
    private readonly database: D1DatabaseLike,
    private readonly ids: WebCryptoIdGenerator,
  ) {}

  async begin(
    space: SpaceContext,
    plan: RestorePlan,
  ): Promise<ScratchRestoreSession> {
    assertSpaceContext(space);
    await initializeRestoreSchema(this.database);
    const restoreId = this.ids.generate("restore");
    return new D1ScratchRestoreSession(this.database, space, restoreId, plan);
  }
}

class D1ScratchRestoreSession implements ScratchRestoreSession {
  #state: "open" | "committed" | "aborted" = "open";

  constructor(
    private readonly database: D1DatabaseLike,
    private readonly space: SpaceContext,
    private readonly restoreId: string,
    private readonly plan: RestorePlan,
  ) {}

  async isEmpty(): Promise<boolean> {
    this.#requireOpen();
    const row = await this.database
      .prepare(
        "SELECT COUNT(*) AS count FROM mc_restore_scratch WHERE space_id = ? AND restore_id = ?",
      )
      .bind(this.space.spaceId, this.restoreId)
      .first<{ readonly count: number }>();
    return row?.count === 0;
  }

  async write(rawRow: LedgerRow): Promise<void> {
    this.#requireOpen();
    const row = LedgerRowSchema.parse(rawRow);
    const result = await this.database
      .prepare(
        "INSERT INTO mc_restore_scratch(space_id, restore_id, sequence, row_json) VALUES (?, ?, ?, ?)",
      )
      .bind(
        this.space.spaceId,
        this.restoreId,
        row.sequence,
        JSON.stringify(row),
      )
      .run();
    if (!result.success) throw new Error("Scratch restore write failed");
  }

  async commit(result: RestoreCommit): Promise<void> {
    this.#requireOpen();
    if (
      result.manifest.backupId !== this.plan.backupId ||
      result.connectorAuthState !== "reauth-required"
    )
      throw new TypeError("Restore commit is invalid");
    const count = await this.database
      .prepare(
        "SELECT COUNT(*) AS count FROM mc_restore_scratch WHERE space_id = ? AND restore_id = ?",
      )
      .bind(this.space.spaceId, this.restoreId)
      .first<{ readonly count: number }>();
    if (count?.count !== result.records)
      throw new Error("Scratch restore count changed");
    const now = Date.now();
    const outcomes = await this.database.batch([
      this.database
        .prepare(
          "INSERT INTO mc_restore_receipts(space_id, restore_id, backup_id, records, chain_head, connector_auth_state, created_at) VALUES (?, ?, ?, ?, ?, 'reauth-required', ?)",
        )
        .bind(
          this.space.spaceId,
          this.restoreId,
          result.manifest.backupId,
          result.records,
          result.snapshot.chainHead,
          now,
        ),
      this.database
        .prepare(
          "DELETE FROM mc_restore_scratch WHERE space_id = ? AND restore_id = ?",
        )
        .bind(this.space.spaceId, this.restoreId),
    ]);
    if (outcomes.some((outcome) => !outcome.success))
      throw new Error("Scratch restore commit failed");
    this.#state = "committed";
  }

  async abort(): Promise<void> {
    if (this.#state !== "open") return;
    this.#state = "aborted";
    await this.database
      .prepare(
        "DELETE FROM mc_restore_scratch WHERE space_id = ? AND restore_id = ?",
      )
      .bind(this.space.spaceId, this.restoreId)
      .run();
  }

  #requireOpen(): void {
    if (this.#state !== "open")
      throw new TypeError("Scratch restore session is closed");
  }
}

async function initializeRestoreSchema(
  database: D1DatabaseLike,
): Promise<void> {
  await database.exec(
    "CREATE TABLE IF NOT EXISTS mc_restore_scratch (space_id TEXT NOT NULL, restore_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK (sequence > 0), row_json TEXT NOT NULL, PRIMARY KEY (space_id, restore_id, sequence))",
  );
  await database.exec(
    "CREATE TABLE IF NOT EXISTS mc_restore_receipts (space_id TEXT NOT NULL, restore_id TEXT NOT NULL, backup_id TEXT NOT NULL, records INTEGER NOT NULL CHECK (records >= 0), chain_head TEXT, connector_auth_state TEXT NOT NULL CHECK (connector_auth_state = 'reauth-required'), created_at INTEGER NOT NULL CHECK (created_at >= 0), PRIMARY KEY (space_id, restore_id))",
  );
}

function parseCommand(value: unknown): CloudBackupCommand {
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(",") !== "action,format,version" ||
    value["format"] !== "memory-cortex/backup-command" ||
    value["version"] !== 1 ||
    (value["action"] !== "create" && value["action"] !== "verify-latest")
  )
    throw new CloudBackupRuntimeError("backup-invalid", 400);
  return value as CloudBackupCommand;
}

async function* transformBytes(
  source: AsyncIterable<Uint8Array>,
  transform: {
    readonly readable: ReadableStream;
    readonly writable: WritableStream;
  },
): AsyncIterable<Uint8Array> {
  const writer = transform.writable.getWriter();
  const reader = transform.readable.getReader();
  const pump = (async () => {
    try {
      for await (const chunk of source) {
        if (!(chunk instanceof Uint8Array))
          throw new TypeError("Compression input is invalid");
        await writer.write(chunk);
      }
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => undefined);
      throw error;
    }
  })();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (!(next.value instanceof Uint8Array))
        throw new TypeError("Compression output is invalid");
      yield next.value;
    }
    await pump;
  } finally {
    await reader.cancel().catch(() => undefined);
    await pump.catch(() => undefined);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
