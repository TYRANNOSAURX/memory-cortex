import {
  LocalDatabase,
  asRecord,
  parseJson,
  requiredNumber,
  requiredString,
} from "@memory-cortex/adapters-local";

import {
  parseFolderChange,
  persistedFolderChange,
  withApprovalState,
} from "./changes.js";
import { localFolderError } from "./errors.js";
import type {
  LocalFolderApprovalToken,
  LocalFolderChangeProposal,
  LocalFolderPauseReason,
  LocalFolderRuntimeStatus,
  LocalFolderSchedule,
} from "./types.js";

const DEFAULT_SCHEDULE: LocalFolderSchedule = Object.freeze({
  enabled: false,
  intervalMs: 5 * 60_000,
});

interface StoredState {
  readonly approvalId: string;
  readonly bindingDigest: string;
  readonly state: "active" | "paused" | "retiring" | "retired";
  readonly pauseReason: LocalFolderPauseReason | null;
  readonly scheduleEnabled: boolean;
  readonly intervalMs: number;
  readonly scheduleRevision: number;
  readonly nextScanMs: number | null;
  readonly lastRunMs: number | null;
  readonly lastSuccessMs: number | null;
  readonly lastCheckpointSequence: number | null;
  readonly retirementId: string | null;
  readonly retirementStartedMs: number | null;
  readonly retirementCompletedMs: number | null;
}

const EXECUTION_STATE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS local_folder_execution_state (
    space_key TEXT NOT NULL,
    connector_id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    binding_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK (
      state IN ('active','paused','retiring','retired')
    ),
    pause_reason TEXT CHECK (
      pause_reason IS NULL OR pause_reason IN (
        'consent-drift','source-change-safety','source-disappeared'
      )
    ),
    schedule_enabled INTEGER NOT NULL CHECK (schedule_enabled IN (0,1)),
    interval_ms INTEGER NOT NULL CHECK (interval_ms BETWEEN 1000 AND 604800000),
    schedule_revision INTEGER NOT NULL DEFAULT 0 CHECK (schedule_revision >= 0),
    next_scan_ms INTEGER,
    last_run_ms INTEGER,
    last_success_ms INTEGER,
    last_checkpoint_sequence INTEGER,
    retirement_id TEXT,
    retirement_started_ms INTEGER,
    retirement_completed_ms INTEGER,
    PRIMARY KEY (space_key, connector_id),
    CHECK (
      (state = 'active' AND pause_reason IS NULL AND retirement_id IS NULL) OR
      (state = 'paused' AND pause_reason IS NOT NULL AND retirement_id IS NULL) OR
      (state = 'retiring' AND pause_reason IS NULL AND retirement_id IS NOT NULL
        AND retirement_started_ms IS NOT NULL
        AND retirement_completed_ms IS NULL) OR
      (state = 'retired' AND pause_reason IS NULL AND retirement_id IS NOT NULL
        AND retirement_started_ms IS NOT NULL
        AND retirement_completed_ms IS NOT NULL)
    ),
    CHECK (
      state IN ('active','paused') OR
      (schedule_enabled = 0 AND next_scan_ms IS NULL)
    ),
    CHECK (next_scan_ms IS NULL OR next_scan_ms >= 0),
    CHECK (last_run_ms IS NULL OR last_run_ms >= 0),
    CHECK (last_success_ms IS NULL OR last_success_ms >= 0),
    CHECK (
      last_checkpoint_sequence IS NULL OR last_checkpoint_sequence >= 0
    ),
    CHECK (retirement_started_ms IS NULL OR retirement_started_ms >= 0),
    CHECK (retirement_completed_ms IS NULL OR retirement_completed_ms >= 0)
  ) STRICT;
`;

export class LocalFolderExecutionState {
  readonly #local: LocalDatabase;
  readonly #spaceId: string;
  readonly #connectorId: string;

  constructor(options: {
    readonly root: string;
    readonly spaceId: string;
    readonly connectorId: string;
  }) {
    this.#spaceId = options.spaceId;
    this.#connectorId = options.connectorId;
    this.#local = new LocalDatabase({ root: options.root });
    this.#ensureExecutionStateSchema();
    this.#local.database.exec(`
      CREATE TABLE IF NOT EXISTS local_folder_approval_history (
        space_key TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        binding_digest TEXT NOT NULL,
        consumed_ms INTEGER NOT NULL CHECK (consumed_ms >= 0),
        PRIMARY KEY (space_key, connector_id, approval_id)
      ) STRICT;
      INSERT OR IGNORE INTO local_folder_approval_history(
        space_key, connector_id, approval_id, binding_digest, consumed_ms
      )
      SELECT space_key, connector_id, approval_id, binding_digest,
             COALESCE(last_run_ms, last_success_ms, 0)
      FROM local_folder_execution_state;

      CREATE TABLE IF NOT EXISTS local_folder_pending_change (
        space_key TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        approval_digest TEXT NOT NULL,
        target_snapshot_digest TEXT NOT NULL,
        proposal_json TEXT NOT NULL,
        approval_state TEXT NOT NULL CHECK (
          approval_state IN ('pending','approved')
        ),
        staged_ms INTEGER NOT NULL CHECK (staged_ms >= 0),
        approved_ms INTEGER,
        PRIMARY KEY (space_key, connector_id),
        CHECK (
          (approval_state = 'pending' AND approved_ms IS NULL) OR
          (approval_state = 'approved' AND approved_ms IS NOT NULL)
        )
      ) STRICT;

      CREATE TABLE IF NOT EXISTS local_folder_change_approval_history (
        space_key TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        approval_digest TEXT NOT NULL,
        target_snapshot_digest TEXT NOT NULL,
        consumed_ms INTEGER NOT NULL CHECK (consumed_ms >= 0),
        checkpoint_sequence INTEGER CHECK (checkpoint_sequence >= 0),
        PRIMARY KEY (space_key, connector_id, approval_digest)
      ) STRICT;
    `);
  }

  ensure(
    token: LocalFolderApprovalToken,
    schedule: LocalFolderSchedule | undefined,
    now: number,
  ): void {
    const initialSchedule = validateSchedule(schedule ?? DEFAULT_SCHEDULE);
    assertNow(now);
    this.#local.transaction(() => {
      const existing = this.#read();
      if (existing?.state === "retiring") {
        throw localFolderError("connector-retiring");
      }
      if (existing?.state === "retired") {
        throw localFolderError("connector-retired");
      }
      if (existing !== null && existing.bindingDigest !== token.bindingDigest) {
        throw localFolderError("consent-drift");
      }
      if (existing !== null) {
        // Approval tokens are one-way state. Silently adopting a different
        // token here would let an older restored config roll active consent
        // backwards. A paused connector may be opened with a newly persisted
        // token only so reapprove() can atomically consume it below.
        if (
          existing.state === "active" &&
          existing.approvalId !== token.approvalId
        )
          throw localFolderError("consent-drift");
        if (
          existing.state === "paused" &&
          existing.approvalId !== token.approvalId &&
          this.#approvalSeen(token.approvalId)
        )
          throw localFolderError("reapproval-token-reused");
        this.#reconcileSchedule(existing, initialSchedule, now);
        return;
      }
      this.#local.database
        .prepare(
          `INSERT INTO local_folder_execution_state(
             space_key, connector_id, approval_id, binding_digest, state,
             pause_reason, schedule_enabled, interval_ms, next_scan_ms,
             schedule_revision, last_run_ms, last_success_ms,
             last_checkpoint_sequence
           ) VALUES (?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?, NULL, NULL, NULL)`,
        )
        .run(
          this.#spaceId,
          this.#connectorId,
          token.approvalId,
          token.bindingDigest,
          initialSchedule.enabled ? 1 : 0,
          initialSchedule.intervalMs,
          initialSchedule.enabled ? now : null,
          initialSchedule.revision ?? 0,
        );
      this.#recordApproval(token, now);
    });
  }

  setSchedule(schedule: LocalFolderSchedule, now: number): void {
    const parsed = validateSchedule(schedule);
    assertNow(now);
    this.#local.transaction(() => {
      const current = this.#require();
      this.#assertNotRetiring(current);
      if (
        parsed.revision !== undefined &&
        (parsed.revision < current.scheduleRevision ||
          (parsed.revision === current.scheduleRevision &&
            (parsed.enabled !== current.scheduleEnabled ||
              parsed.intervalMs !== current.intervalMs)))
      )
        throw localFolderError("configuration-invalid");
      this.#local.database
        .prepare(
          `UPDATE local_folder_execution_state
           SET schedule_enabled = ?, interval_ms = ?, schedule_revision = ?,
               next_scan_ms = ?
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(
          parsed.enabled ? 1 : 0,
          parsed.intervalMs,
          parsed.revision ?? current.scheduleRevision,
          parsed.enabled ? now : null,
          this.#spaceId,
          this.#connectorId,
        );
    });
  }

  reapprove(token: LocalFolderApprovalToken, now: number): void {
    assertNow(now);
    this.#local.transaction(() => {
      const current = this.#require();
      this.#assertNotRetiring(current);
      if (current.pauseReason === "source-change-safety") {
        throw localFolderError("change-approval-required");
      }
      if (current.bindingDigest !== token.bindingDigest) {
        throw localFolderError("consent-drift");
      }
      if (this.#approvalSeen(token.approvalId)) {
        throw localFolderError("reapproval-token-reused");
      }
      this.#local.database
        .prepare(
          `UPDATE local_folder_execution_state
           SET approval_id = ?, state = 'active', pause_reason = NULL,
               next_scan_ms = CASE WHEN schedule_enabled = 1 THEN ? ELSE NULL END
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(token.approvalId, now, this.#spaceId, this.#connectorId);
      this.#recordApproval(token, now);
    });
  }

  stagePendingChange(
    proposal: LocalFolderChangeProposal,
    now: number,
  ): LocalFolderChangeProposal {
    assertNow(now);
    const stored = persistedFolderChange(proposal);
    this.#assertChangeIdentity(stored);
    return this.#local.transaction(() => {
      const current = this.#require();
      this.#assertNotRetiring(current);
      if (this.#changeApprovalSeen(stored.approvalDigest)) {
        throw localFolderError("change-approval-reused");
      }
      const existing = this.#pendingChange();
      if (
        existing !== null &&
        existing.proposal.approvalDigest === stored.approvalDigest &&
        existing.proposal.targetSnapshotDigest === stored.targetSnapshotDigest
      ) {
        this.#local.database
          .prepare(
            `UPDATE local_folder_execution_state
             SET state = 'paused', pause_reason = 'source-change-safety',
                 last_run_ms = ?, next_scan_ms = NULL
             WHERE space_key = ? AND connector_id = ?`,
          )
          .run(now, this.#spaceId, this.#connectorId);
        return withApprovalState(stored, existing.approvalState);
      }
      this.#local.database
        .prepare(
          `INSERT INTO local_folder_pending_change(
             space_key, connector_id, approval_digest,
             target_snapshot_digest, proposal_json, approval_state,
             staged_ms, approved_ms
           ) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)
           ON CONFLICT(space_key, connector_id) DO UPDATE SET
             approval_digest = excluded.approval_digest,
             target_snapshot_digest = excluded.target_snapshot_digest,
             proposal_json = excluded.proposal_json,
             approval_state = 'pending', staged_ms = excluded.staged_ms,
             approved_ms = NULL`,
        )
        .run(
          this.#spaceId,
          this.#connectorId,
          stored.approvalDigest,
          stored.targetSnapshotDigest,
          JSON.stringify(withApprovalState(stored, "pending")),
          now,
        );
      this.#local.database
        .prepare(
          `UPDATE local_folder_execution_state
           SET state = 'paused', pause_reason = 'source-change-safety',
               last_run_ms = ?, next_scan_ms = NULL
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(now, this.#spaceId, this.#connectorId);
      return withApprovalState(stored, "pending");
    });
  }

  approvePendingChange(approvalDigest: string, now: number): void {
    assertDigest(approvalDigest);
    assertNow(now);
    this.#local.transaction(() => {
      const current = this.#require();
      this.#assertNotRetiring(current);
      const pending = this.#pendingChange();
      if (pending === null) {
        throw localFolderError(
          this.#changeApprovalSeen(approvalDigest)
            ? "change-approval-reused"
            : "change-approval-required",
        );
      }
      if (pending.proposal.approvalDigest !== approvalDigest) {
        throw localFolderError("change-approval-drift");
      }
      if (pending.approvalState === "approved") return;
      if (
        current.state !== "paused" ||
        current.pauseReason !== "source-change-safety"
      ) {
        throw localFolderError("configuration-invalid");
      }
      this.#local.database
        .prepare(
          `UPDATE local_folder_pending_change
           SET approval_state = 'approved', approved_ms = ?,
               proposal_json = ?
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(
          now,
          JSON.stringify(withApprovalState(pending.proposal, "approved")),
          this.#spaceId,
          this.#connectorId,
        );
    });
  }

  pendingChange(): LocalFolderChangeProposal | null {
    const pending = this.#pendingChange();
    return pending === null
      ? null
      : withApprovalState(pending.proposal, pending.approvalState);
  }

  completePendingChange(
    targetSnapshotDigest: string,
    now: number,
    checkpointSequence: number | null,
  ): void {
    assertDigest(targetSnapshotDigest);
    assertNow(now);
    if (
      checkpointSequence !== null &&
      (!Number.isSafeInteger(checkpointSequence) || checkpointSequence < 0)
    ) {
      throw localFolderError("configuration-invalid");
    }
    this.#local.transaction(() => {
      const current = this.#require();
      this.#assertNotRetiring(current);
      const pending = this.#pendingChange();
      if (
        pending === null ||
        pending.approvalState !== "approved" ||
        pending.proposal.targetSnapshotDigest !== targetSnapshotDigest
      ) {
        throw localFolderError("change-approval-drift");
      }
      this.#local.database
        .prepare(
          `INSERT INTO local_folder_change_approval_history(
             space_key, connector_id, approval_digest,
             target_snapshot_digest, consumed_ms, checkpoint_sequence
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.#spaceId,
          this.#connectorId,
          pending.proposal.approvalDigest,
          targetSnapshotDigest,
          now,
          checkpointSequence,
        );
      this.#local.database
        .prepare(
          `DELETE FROM local_folder_pending_change
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(this.#spaceId, this.#connectorId);
      this.#local.database
        .prepare(
          `UPDATE local_folder_execution_state
           SET state = 'active', pause_reason = NULL,
               last_run_ms = ?, last_success_ms = ?,
               last_checkpoint_sequence = ?,
               next_scan_ms = CASE
                 WHEN schedule_enabled = 1 THEN ? + interval_ms ELSE NULL END
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(
          now,
          now,
          checkpointSequence ?? current.lastCheckpointSequence,
          now,
          this.#spaceId,
          this.#connectorId,
        );
    });
  }

  pause(reason: LocalFolderPauseReason, now: number): void {
    assertNow(now);
    this.#local.transaction(() => {
      const current = this.#require();
      this.#assertNotRetiring(current);
      this.#local.database
        .prepare(
          `UPDATE local_folder_execution_state
           SET state = 'paused', pause_reason = ?, last_run_ms = ?,
               next_scan_ms = NULL
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(reason, now, this.#spaceId, this.#connectorId);
    });
  }

  recordSuccess(now: number, checkpointSequence: number | null): void {
    assertNow(now);
    if (
      checkpointSequence !== null &&
      (!Number.isSafeInteger(checkpointSequence) || checkpointSequence < 0)
    ) {
      throw new TypeError("Checkpoint sequence is invalid");
    }
    this.#local.transaction(() => {
      const current = this.#require();
      this.#assertNotRetiring(current);
      this.#local.database
        .prepare(
          `UPDATE local_folder_execution_state
           SET last_run_ms = ?, last_success_ms = ?,
               last_checkpoint_sequence = ?,
               next_scan_ms = CASE
                 WHEN schedule_enabled = 1 THEN ? + interval_ms ELSE NULL END
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(
          now,
          now,
          checkpointSequence ?? current.lastCheckpointSequence,
          now,
          this.#spaceId,
          this.#connectorId,
        );
    });
  }

  recordFailure(now: number): void {
    assertNow(now);
    this.#local.transaction(() => {
      const current = this.#require();
      this.#assertNotRetiring(current);
      this.#local.database
        .prepare(
          `UPDATE local_folder_execution_state
           SET last_run_ms = ?, next_scan_ms = CASE
             WHEN schedule_enabled = 1 THEN ? + interval_ms ELSE NULL END
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(now, now, this.#spaceId, this.#connectorId);
    });
  }

  beginRetirement(retirementId: string, now: number): void {
    assertRetirementId(retirementId);
    assertNow(now);
    this.#local.transaction(() => {
      const current = this.#require();
      if (current.state === "retired") {
        if (current.retirementId === retirementId) return;
        throw localFolderError("connector-retired");
      }
      if (current.state === "retiring") {
        if (current.retirementId === retirementId) return;
        throw localFolderError("connector-retiring");
      }
      this.#local.database
        .prepare(
          `UPDATE local_folder_execution_state
           SET state = 'retiring', pause_reason = NULL,
               schedule_enabled = 0, next_scan_ms = NULL,
               retirement_id = ?, retirement_started_ms = ?,
               retirement_completed_ms = NULL
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(retirementId, now, this.#spaceId, this.#connectorId);
      this.#local.database
        .prepare(
          `DELETE FROM local_folder_pending_change
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(this.#spaceId, this.#connectorId);
    });
  }

  completeRetirement(retirementId: string, now: number): void {
    assertRetirementId(retirementId);
    assertNow(now);
    this.#local.transaction(() => {
      const current = this.#require();
      if (current.state === "retired") {
        if (current.retirementId === retirementId) return;
        throw localFolderError("connector-retired");
      }
      if (
        current.state !== "retiring" ||
        current.retirementId !== retirementId ||
        current.retirementStartedMs === null ||
        now < current.retirementStartedMs
      ) {
        throw localFolderError("configuration-invalid");
      }
      this.#local.database
        .prepare(
          `UPDATE local_folder_execution_state
           SET state = 'retired', retirement_completed_ms = ?
           WHERE space_key = ? AND connector_id = ?`,
        )
        .run(now, this.#spaceId, this.#connectorId);
    });
  }

  read(): StoredState {
    return this.#require();
  }

  exists(): boolean {
    return this.#read() !== null;
  }

  status(): LocalFolderRuntimeStatus {
    const row = this.#require();
    const pendingChange = this.pendingChange();
    return Object.freeze({
      formatVersion: 1 as const,
      connectorInstanceId: this.#connectorId,
      state: row.state,
      ...(row.pauseReason === null ? {} : { pauseReason: row.pauseReason }),
      reapprovalRequired: row.state === "paused",
      schedule: Object.freeze({
        enabled: row.scheduleEnabled,
        intervalMs: row.intervalMs,
        nextRunAt: timestamp(row.nextScanMs),
      }),
      lastRunAt: timestamp(row.lastRunMs),
      lastSuccessAt: timestamp(row.lastSuccessMs),
      lastCheckpointSequence: row.lastCheckpointSequence,
      ...(pendingChange === null ? {} : { pendingChange }),
      ...(row.retirementId === null || row.retirementStartedMs === null
        ? {}
        : {
            retirement: Object.freeze({
              retirementId: row.retirementId,
              startedAt: timestamp(row.retirementStartedMs) as string,
              completedAt: timestamp(row.retirementCompletedMs),
            }),
          }),
    });
  }

  close(): void {
    this.#local.close();
  }

  #ensureExecutionStateSchema(): void {
    const raw = this.#local.database
      .prepare(
        `SELECT sql FROM sqlite_master
         WHERE type = 'table' AND name = 'local_folder_execution_state'`,
      )
      .get();
    if (raw === undefined) {
      this.#local.database.exec(EXECUTION_STATE_SCHEMA);
      return;
    }
    const sql = requiredString(asRecord(raw), "sql");
    if (sql.includes("'retiring'") && sql.includes("retirement_id")) return;
    const columns = this.#local.database
      .prepare(`PRAGMA table_info(local_folder_execution_state)`)
      .all()
      .map((row) => requiredString(asRecord(row), "name"));
    const scheduleRevision = columns.includes("schedule_revision")
      ? "schedule_revision"
      : "0";
    this.#local.transaction(() => {
      this.#local.database.exec(
        `ALTER TABLE local_folder_execution_state
         RENAME TO local_folder_execution_state_legacy`,
      );
      this.#local.database.exec(EXECUTION_STATE_SCHEMA);
      this.#local.database.exec(
        `INSERT INTO local_folder_execution_state(
           space_key, connector_id, approval_id, binding_digest, state,
           pause_reason, schedule_enabled, interval_ms, schedule_revision,
           next_scan_ms, last_run_ms, last_success_ms,
           last_checkpoint_sequence, retirement_id, retirement_started_ms,
           retirement_completed_ms
         )
         SELECT space_key, connector_id, approval_id, binding_digest, state,
                pause_reason, schedule_enabled, interval_ms,
                ${scheduleRevision}, next_scan_ms, last_run_ms,
                last_success_ms, last_checkpoint_sequence, NULL, NULL, NULL
         FROM local_folder_execution_state_legacy`,
      );
      this.#local.database.exec(
        `DROP TABLE local_folder_execution_state_legacy`,
      );
    });
  }

  #assertNotRetiring(current: StoredState): void {
    if (current.state === "retiring") {
      throw localFolderError("connector-retiring");
    }
    if (current.state === "retired") {
      throw localFolderError("connector-retired");
    }
  }

  #reconcileSchedule(
    current: StoredState,
    schedule: LocalFolderSchedule,
    now: number,
  ): void {
    if (schedule.revision === undefined) return;
    if (schedule.revision < current.scheduleRevision) return;
    if (schedule.revision === current.scheduleRevision) {
      if (
        schedule.enabled !== current.scheduleEnabled ||
        schedule.intervalMs !== current.intervalMs
      )
        throw localFolderError("configuration-invalid");
      return;
    }
    this.#local.database
      .prepare(
        `UPDATE local_folder_execution_state
         SET schedule_enabled = ?, interval_ms = ?, schedule_revision = ?,
             next_scan_ms = CASE
               WHEN state = 'paused' OR ? = 0 THEN NULL
               ELSE ?
             END
         WHERE space_key = ? AND connector_id = ?`,
      )
      .run(
        schedule.enabled ? 1 : 0,
        schedule.intervalMs,
        schedule.revision,
        schedule.enabled ? 1 : 0,
        now,
        this.#spaceId,
        this.#connectorId,
      );
  }

  #approvalSeen(approvalId: string): boolean {
    return (
      this.#local.database
        .prepare(
          `SELECT 1 FROM local_folder_approval_history
           WHERE space_key = ? AND connector_id = ? AND approval_id = ?`,
        )
        .get(this.#spaceId, this.#connectorId, approvalId) !== undefined
    );
  }

  #changeApprovalSeen(approvalDigest: string): boolean {
    return (
      this.#local.database
        .prepare(
          `SELECT 1 FROM local_folder_change_approval_history
           WHERE space_key = ? AND connector_id = ? AND approval_digest = ?`,
        )
        .get(this.#spaceId, this.#connectorId, approvalDigest) !== undefined
    );
  }

  #pendingChange(): {
    readonly proposal: LocalFolderChangeProposal;
    readonly approvalState: "pending" | "approved";
  } | null {
    const raw = this.#local.database
      .prepare(
        `SELECT approval_digest, target_snapshot_digest, proposal_json,
                approval_state
         FROM local_folder_pending_change
         WHERE space_key = ? AND connector_id = ?`,
      )
      .get(this.#spaceId, this.#connectorId);
    if (raw === undefined) return null;
    const row = asRecord(raw);
    const approvalState = requiredString(row, "approval_state");
    if (approvalState !== "pending" && approvalState !== "approved") {
      throw localFolderError("configuration-invalid");
    }
    const proposal = parseFolderChange(
      parseJson<unknown>(requiredString(row, "proposal_json")),
    );
    if (
      proposal.approvalDigest !== requiredString(row, "approval_digest") ||
      proposal.targetSnapshotDigest !==
        requiredString(row, "target_snapshot_digest") ||
      proposal.approvalState !== approvalState
    ) {
      throw localFolderError("configuration-invalid");
    }
    this.#assertChangeIdentity(proposal);
    return { proposal, approvalState };
  }

  #assertChangeIdentity(proposal: LocalFolderChangeProposal): void {
    if (
      proposal.spaceId !== this.#spaceId ||
      proposal.connectorInstanceId !== this.#connectorId
    ) {
      throw localFolderError("configuration-invalid");
    }
  }

  #recordApproval(token: LocalFolderApprovalToken, now: number): void {
    this.#local.database
      .prepare(
        `INSERT INTO local_folder_approval_history(
           space_key, connector_id, approval_id, binding_digest, consumed_ms
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        this.#spaceId,
        this.#connectorId,
        token.approvalId,
        token.bindingDigest,
        now,
      );
  }

  #require(): StoredState {
    const row = this.#read();
    if (row === null) throw localFolderError("configuration-invalid");
    return row;
  }

  #read(): StoredState | null {
    const raw = this.#local.database
      .prepare(
        `SELECT approval_id, binding_digest, state, pause_reason,
                schedule_enabled, interval_ms, schedule_revision,
                next_scan_ms, last_run_ms, last_success_ms,
                last_checkpoint_sequence, retirement_id,
                retirement_started_ms, retirement_completed_ms
         FROM local_folder_execution_state
         WHERE space_key = ? AND connector_id = ?`,
      )
      .get(this.#spaceId, this.#connectorId);
    if (raw === undefined) return null;
    const row = asRecord(raw);
    const state = requiredString(row, "state");
    const pauseReason = optionalPauseReason(row["pause_reason"]);
    const retirementId = optionalString(row["retirement_id"]);
    const retirementStartedMs = optionalNumber(row["retirement_started_ms"]);
    const retirementCompletedMs = optionalNumber(
      row["retirement_completed_ms"],
    );
    if (
      !isExecutionState(state) ||
      ((state === "active" || state === "retiring" || state === "retired") &&
        pauseReason !== null) ||
      (state === "paused" && pauseReason === null) ||
      ((state === "active" || state === "paused") &&
        (retirementId !== null ||
          retirementStartedMs !== null ||
          retirementCompletedMs !== null)) ||
      ((state === "retiring" || state === "retired") &&
        (retirementId === null || retirementStartedMs === null)) ||
      (state === "retiring" && retirementCompletedMs !== null) ||
      (state === "retired" && retirementCompletedMs === null)
    ) {
      throw new Error("Local folder execution state is invalid");
    }
    return {
      approvalId: requiredString(row, "approval_id"),
      bindingDigest: requiredString(row, "binding_digest"),
      state,
      pauseReason,
      scheduleEnabled: requiredNumber(row, "schedule_enabled") === 1,
      intervalMs: requiredNumber(row, "interval_ms"),
      scheduleRevision: requiredNumber(row, "schedule_revision"),
      nextScanMs: optionalNumber(row["next_scan_ms"]),
      lastRunMs: optionalNumber(row["last_run_ms"]),
      lastSuccessMs: optionalNumber(row["last_success_ms"]),
      lastCheckpointSequence: optionalNumber(row["last_checkpoint_sequence"]),
      retirementId,
      retirementStartedMs,
      retirementCompletedMs,
    };
  }
}

function validateSchedule(schedule: LocalFolderSchedule): LocalFolderSchedule {
  if (
    typeof schedule !== "object" ||
    schedule === null ||
    typeof schedule.enabled !== "boolean" ||
    !Number.isSafeInteger(schedule.intervalMs) ||
    schedule.intervalMs < 1_000 ||
    schedule.intervalMs > 7 * 24 * 60 * 60_000 ||
    (schedule.revision !== undefined &&
      (!Number.isSafeInteger(schedule.revision) || schedule.revision < 0))
  ) {
    throw localFolderError("configuration-invalid");
  }
  return Object.freeze({ ...schedule });
}

function optionalNumber(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Local folder timestamp is invalid");
  }
  return value;
}

function optionalString(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Local folder retirement identity is invalid");
  }
  return value;
}

function optionalPauseReason(value: unknown): LocalFolderPauseReason | null {
  if (value === null) return null;
  if (
    value !== "consent-drift" &&
    value !== "source-change-safety" &&
    value !== "source-disappeared"
  ) {
    throw new Error("Local folder pause reason is invalid");
  }
  return value;
}

function isExecutionState(value: string): value is StoredState["state"] {
  return ["active", "paused", "retiring", "retired"].includes(value);
}

function assertNow(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new TypeError("Local folder clock is invalid");
  }
}

function assertRetirementId(retirementId: string): void {
  if (
    typeof retirementId !== "string" ||
    retirementId.length < 1 ||
    retirementId.length > 512 ||
    retirementId !== retirementId.trim()
  ) {
    throw new TypeError("Local folder retirement identity is invalid");
  }
}

function assertDigest(value: string): void {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) {
    throw localFolderError("configuration-invalid");
  }
}

function timestamp(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}
