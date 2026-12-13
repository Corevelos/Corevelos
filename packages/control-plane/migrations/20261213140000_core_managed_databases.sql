-- Managed PostgreSQL instances & physical backup catalog (pgBackRest / R2 / S3)

CREATE TABLE IF NOT EXISTS managed_databases (
  id                                TEXT PRIMARY KEY,
  subject_id                        TEXT NOT NULL,
  owner_id                          TEXT NOT NULL,
  project_id                        TEXT REFERENCES projects(id) ON DELETE SET NULL,
  name                              TEXT NOT NULL,
  slug                              TEXT NOT NULL UNIQUE,
  engine                            TEXT NOT NULL DEFAULT 'postgres',
  version                           TEXT NOT NULL DEFAULT '17',
  state                             TEXT NOT NULL,
  sandbox_id                        TEXT,
  parent_database_id                TEXT REFERENCES managed_databases(id) ON DELETE SET NULL,
  branch_name                       TEXT,
  database_name                     TEXT NOT NULL DEFAULT 'app',
  username                          TEXT NOT NULL DEFAULT 'corevelos_admin',
  password_iv                       BYTEA NOT NULL,
  password_tag                      BYTEA NOT NULL,
  password_ciphertext               BYTEA NOT NULL,
  scram_verifier                    TEXT,
  cpu_milli                         INTEGER NOT NULL DEFAULT 1000,
  memory_mib                        INTEGER NOT NULL DEFAULT 1024,
  storage_mib                       INTEGER NOT NULL DEFAULT 4096,
  disk_used_mib                     INTEGER NOT NULL DEFAULT 0,
  auto_pause                        BOOLEAN NOT NULL DEFAULT true,
  idle_timeout_seconds              INTEGER NOT NULL DEFAULT 300,
  cold_archive_after_pause_seconds  INTEGER NOT NULL DEFAULT 1800,
  public_access                     BOOLEAN NOT NULL DEFAULT true,
  pooling_enabled                   BOOLEAN NOT NULL DEFAULT true,
  ip_allowlist                      JSONB NOT NULL DEFAULT '[]'::jsonb,
  backup_stanza                     TEXT NOT NULL UNIQUE,
  backup_s3_prefix                  TEXT NOT NULL,
  pitr_enabled                      BOOLEAN NOT NULL DEFAULT false,
  last_backup_at                    TIMESTAMPTZ,
  last_backup_lsn                   TEXT,
  pitr_earliest_at                  TIMESTAMPTZ,
  pitr_latest_at                    TIMESTAMPTZ,
  active_connections                INTEGER NOT NULL DEFAULT 0,
  last_activity_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_wake_latency_ms              INTEGER,
  paused_at                         TIMESTAMPTZ,
  archived_at                       TIMESTAMPTZ,
  last_error                        TEXT,
  created_at                        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                        TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at                        TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS managed_databases_subject_name_active_idx
  ON managed_databases (subject_id, name)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS managed_databases_subject_idx
  ON managed_databases (subject_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS managed_databases_project_idx
  ON managed_databases (project_id)
  WHERE deleted_at IS NULL AND project_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS managed_databases_state_idx
  ON managed_databases (state, last_activity_at)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS managed_databases_parent_idx
  ON managed_databases (parent_database_id)
  WHERE deleted_at IS NULL AND parent_database_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS managed_databases_sandbox_idx
  ON managed_databases (sandbox_id)
  WHERE deleted_at IS NULL AND sandbox_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS managed_database_backups (
  id               TEXT PRIMARY KEY,
  database_id      TEXT NOT NULL REFERENCES managed_databases(id) ON DELETE CASCADE,
  subject_id       TEXT NOT NULL,
  backup_type      TEXT NOT NULL,
  status           TEXT NOT NULL,
  label            TEXT,
  stanza_label     TEXT,
  lsn_start        TEXT,
  lsn_stop         TEXT,
  size_bytes       BIGINT NOT NULL DEFAULT 0,
  repo_size_bytes  BIGINT NOT NULL DEFAULT 0,
  error            TEXT,
  started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS managed_database_backups_db_idx
  ON managed_database_backups (database_id, started_at DESC);
