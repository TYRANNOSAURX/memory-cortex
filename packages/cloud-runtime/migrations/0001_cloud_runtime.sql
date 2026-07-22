PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS mc_schema_migrations (
  version INTEGER PRIMARY KEY,
  step_id TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mc_facts (
  space_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  fact_json TEXT NOT NULL,
  dedupe_fingerprint TEXT,
  PRIMARY KEY (space_id, fact_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS mc_facts_space_dedupe_unique
  ON mc_facts(space_id, dedupe_fingerprint)
  WHERE dedupe_fingerprint IS NOT NULL;
CREATE TABLE IF NOT EXISTS mc_current_facts (
  space_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  path TEXT NOT NULL,
  attribute TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  PRIMARY KEY (space_id, entity_id, path, attribute),
  FOREIGN KEY (space_id, fact_id) REFERENCES mc_facts(space_id, fact_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS mc_chain_state (
  space_id TEXT PRIMARY KEY,
  revision TEXT,
  sequence INTEGER NOT NULL DEFAULT 0,
  hash TEXT
);
CREATE TABLE IF NOT EXISTS mc_command_results (
  space_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  command_id TEXT NOT NULL,
  envelope_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  PRIMARY KEY (space_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS mc_ledger_rows (
  space_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('fact','audit','source-manifest','desired-work')),
  payload_json TEXT NOT NULL,
  previous_chain_hash TEXT,
  payload_hash TEXT NOT NULL,
  chain_hash TEXT NOT NULL,
  PRIMARY KEY (space_id, sequence)
);
CREATE TABLE IF NOT EXISTS mc_ledger_transaction_guards (
  space_id TEXT NOT NULL,
  guard_id TEXT NOT NULL,
  expected_revision TEXT,
  expected_sequence INTEGER NOT NULL CHECK(expected_sequence >= 0),
  expected_hash TEXT,
  PRIMARY KEY (space_id, guard_id)
);
CREATE TABLE IF NOT EXISTS mc_lexical_documents (
  space_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT,
  body TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  generation INTEGER NOT NULL,
  PRIMARY KEY (space_id, document_id)
);
CREATE VIRTUAL TABLE IF NOT EXISTS mc_lexical_fts USING fts5(
  space_id UNINDEXED,
  document_id UNINDEXED,
  title,
  body,
  tokenize = 'unicode61'
);
CREATE TABLE IF NOT EXISTS mc_lexical_rebuild_documents (
  rebuild_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT,
  body TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  generation INTEGER NOT NULL,
  PRIMARY KEY (rebuild_id, space_id, document_id)
);

CREATE TABLE IF NOT EXISTS mc_spaces (
  space_id TEXT PRIMARY KEY CHECK (
    length(space_id) = 71 AND substr(space_id, 1, 7) = 'spc-v1:'
    AND substr(space_id, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  display_name TEXT NOT NULL CHECK (
    length(display_name) > 0 AND length(CAST(display_name AS BLOB)) <= 256
  ),
  status TEXT NOT NULL CHECK (status IN ('active','disabled')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
);
CREATE TABLE IF NOT EXISTS mc_access_bindings (
  credential_key TEXT PRIMARY KEY CHECK (
    length(credential_key) = 64
    AND credential_key NOT GLOB '*[^0-9a-f]*'
  ),
  credential_kind TEXT NOT NULL CHECK (
    credential_kind IN ('service-token','human')
  ),
  space_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (
    role IN ('interactive','ingest','session-miner','backup','install-admin')
  ),
  status TEXT NOT NULL CHECK (status IN ('active','disabled')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  FOREIGN KEY(space_id) REFERENCES mc_spaces(space_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS mc_access_bindings_space_idx
  ON mc_access_bindings(space_id, status, role);

CREATE TABLE IF NOT EXISTS mc_context_attestations (
  attestation_id TEXT PRIMARY KEY,
  object_name TEXT NOT NULL,
  envelope_hash TEXT NOT NULL,
  space_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  authority TEXT NOT NULL CHECK (
    authority IN ('interactive','session-miner','connector','admin')
  ),
  capabilities_json TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at)
);
CREATE INDEX IF NOT EXISTS mc_context_attestations_expiry_idx
  ON mc_context_attestations(expires_at);
CREATE INDEX IF NOT EXISTS mc_context_attestations_binding_idx
  ON mc_context_attestations(object_name, envelope_hash, attestation_id);

CREATE TABLE IF NOT EXISTS mc_internal_nonces (
  nonce TEXT PRIMARY KEY CHECK (
    length(nonce) = 73 AND substr(nonce, 1, 9) = 'nonce-v1:'
  ),
  expires_at INTEGER NOT NULL CHECK (expires_at >= 0)
);
CREATE INDEX IF NOT EXISTS mc_internal_nonces_expiry_idx
  ON mc_internal_nonces(expires_at);
CREATE TABLE IF NOT EXISTS mc_search_documents (
  space_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  logical_key TEXT NOT NULL,
  source_key TEXT,
  source_generation INTEGER CHECK (
    source_generation IS NULL OR source_generation > 0
  ),
  document_json TEXT NOT NULL,
  authority TEXT NOT NULL CHECK (
    authority IN ('interactive','session-miner','connector','admin')
  ),
  origin TEXT NOT NULL CHECK (
    origin IN ('admin','connector','interactive','model-derived','session')
  ),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  fact_sequence INTEGER NOT NULL CHECK (fact_sequence >= 0),
  current INTEGER NOT NULL CHECK (current IN (0,1)),
  PRIMARY KEY (space_id, document_id),
  CHECK (
    (source_key IS NULL AND source_generation IS NULL)
    OR
    (source_key IS NOT NULL AND source_generation IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS mc_search_documents_current_idx
  ON mc_search_documents(space_id, current, generation, document_id);
CREATE INDEX IF NOT EXISTS mc_search_documents_source_idx
  ON mc_search_documents(
    space_id, source_key, current, source_generation, fact_sequence
  );
CREATE UNIQUE INDEX IF NOT EXISTS mc_search_documents_one_current
  ON mc_search_documents(space_id, logical_key) WHERE current = 1;
CREATE TABLE IF NOT EXISTS mc_projection_state (
  space_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  status TEXT NOT NULL CHECK (
    status IN ('pending','projecting','ready','failed','dead')
  ),
  code TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at INTEGER NOT NULL CHECK (next_attempt_at >= 0),
  lease_token TEXT,
  lease_expires_at INTEGER,
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (space_id, fact_id),
  CHECK (
    (status = 'projecting' AND lease_token IS NOT NULL
      AND lease_expires_at IS NOT NULL)
    OR
    (status <> 'projecting' AND lease_token IS NULL
      AND lease_expires_at IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS mc_projection_state_status_idx
  ON mc_projection_state(space_id, status, next_attempt_at, generation);
CREATE TABLE IF NOT EXISTS mc_projection_space_locks (
  space_id TEXT PRIMARY KEY,
  lease_token TEXT NOT NULL,
  lease_expires_at INTEGER NOT NULL CHECK (lease_expires_at >= 0)
);
