import {
  ScheduledTaskSchema,
  type ScheduledTask,
  type Scheduler,
} from "@memory-cortex/contracts";

import {
  LocalDatabase,
  asRecord,
  parseJson,
  requiredNumber,
  requiredString,
  type LocalPersistenceOptions,
} from "./database.js";

/** Durable desired scheduler registration; execution remains host-owned. */
export class LocalScheduler implements Scheduler {
  readonly #local: LocalDatabase;

  constructor(options: LocalPersistenceOptions) {
    this.#local = new LocalDatabase(options);
    this.#local.database.exec(`
      CREATE TABLE IF NOT EXISTS local_scheduled_tasks (
        task_id TEXT PRIMARY KEY,
        schedule_json TEXT NOT NULL,
        work_kind TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        payload_json TEXT NOT NULL
      ) STRICT;
    `);
  }

  async register(tasks: readonly ScheduledTask[]): Promise<void> {
    const parsed = tasks.map((task) => ScheduledTaskSchema.parse(task));
    this.#local.transaction(() => {
      this.#local.database.exec("DELETE FROM local_scheduled_tasks");
      const insert = this.#local.database.prepare(
        `INSERT INTO local_scheduled_tasks(
           task_id, schedule_json, work_kind, enabled, payload_json
         ) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const task of parsed) {
        insert.run(
          task.id,
          JSON.stringify(task.schedule),
          task.workKind,
          task.enabled ? 1 : 0,
          JSON.stringify(task.payload),
        );
      }
    });
  }

  async listRegistered(): Promise<readonly ScheduledTask[]> {
    return this.#local.database
      .prepare(
        `SELECT task_id, schedule_json, work_kind, enabled, payload_json
         FROM local_scheduled_tasks ORDER BY task_id ASC`,
      )
      .all()
      .map((raw) => {
        const row = asRecord(raw);
        return ScheduledTaskSchema.parse({
          id: requiredString(row, "task_id"),
          schedule: parseJson<unknown>(requiredString(row, "schedule_json")),
          workKind: requiredString(row, "work_kind"),
          enabled: requiredNumber(row, "enabled") === 1,
          payload: parseJson<unknown>(requiredString(row, "payload_json")),
        });
      });
  }

  close(): void {
    this.#local.close();
  }
}
