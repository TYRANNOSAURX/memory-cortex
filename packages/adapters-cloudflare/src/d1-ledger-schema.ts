/** Compact, one-statement-per-line SQL is intentional for D1 exec(). */
export const D1_LEDGER_COMMAND_SCHEMA_STATEMENTS = Object.freeze([
  "PRAGMA foreign_keys = ON;",
  "CREATE TABLE IF NOT EXISTS mc_facts (space_id TEXT NOT NULL, fact_id TEXT NOT NULL, fact_json TEXT NOT NULL, dedupe_fingerprint TEXT, PRIMARY KEY (space_id, fact_id));",
  "CREATE UNIQUE INDEX IF NOT EXISTS mc_facts_space_dedupe_unique ON mc_facts(space_id, dedupe_fingerprint) WHERE dedupe_fingerprint IS NOT NULL;",
  "CREATE TABLE IF NOT EXISTS mc_current_facts (space_id TEXT NOT NULL, entity_id TEXT NOT NULL, path TEXT NOT NULL, attribute TEXT NOT NULL, fact_id TEXT NOT NULL, PRIMARY KEY (space_id, entity_id, path, attribute), FOREIGN KEY (space_id, fact_id) REFERENCES mc_facts(space_id, fact_id) ON UPDATE RESTRICT ON DELETE RESTRICT);",
  "CREATE TABLE IF NOT EXISTS mc_chain_state (space_id TEXT PRIMARY KEY, revision TEXT, sequence INTEGER NOT NULL DEFAULT 0, hash TEXT);",
  "CREATE TABLE IF NOT EXISTS mc_command_results (space_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, command_id TEXT NOT NULL, envelope_hash TEXT NOT NULL, result_json TEXT NOT NULL, PRIMARY KEY (space_id, idempotency_key));",
  "CREATE TABLE IF NOT EXISTS mc_ledger_rows (space_id TEXT NOT NULL, sequence INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('fact','audit','source-manifest','desired-work')), payload_json TEXT NOT NULL, previous_chain_hash TEXT, payload_hash TEXT NOT NULL, chain_hash TEXT NOT NULL, PRIMARY KEY (space_id, sequence));",
  "CREATE TABLE IF NOT EXISTS mc_ledger_transaction_guards (space_id TEXT NOT NULL, guard_id TEXT NOT NULL, expected_revision TEXT, expected_sequence INTEGER NOT NULL CHECK(expected_sequence >= 0), expected_hash TEXT, PRIMARY KEY (space_id, guard_id));",
]);

/**
 * The conditional SELECT and CHECK constraint form a trigger-free CAS guard.
 * D1 REST cannot create a trigger containing an inner semicolon, while this
 * one statement works identically through REST migrations and Worker batches.
 */
export const D1_LEDGER_GUARD_INSERT_SQL =
  "INSERT INTO mc_ledger_transaction_guards(space_id, guard_id, expected_revision, expected_sequence, expected_hash) SELECT ?, ?, ?, CASE WHEN ((? = 0 AND ? IS NULL AND ? IS NULL AND NOT EXISTS (SELECT 1 FROM mc_chain_state WHERE space_id = ?)) OR EXISTS (SELECT 1 FROM mc_chain_state WHERE space_id = ? AND revision IS ? AND sequence = ? AND hash IS ?)) THEN ? ELSE -1 END, ?";

export const D1_LEDGER_COMMAND_SCHEMA_SQL =
  D1_LEDGER_COMMAND_SCHEMA_STATEMENTS.join("\n");
