-- Standalone self-hosted local authentication tables.
-- Applied ONLY in single-tenant open-source deployments (never in Cloud).

CREATE TABLE IF NOT EXISTS oss_local_users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS oss_local_sessions (
  session_id    TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES oss_local_users(id) ON DELETE CASCADE,
  created_at    BIGINT NOT NULL,
  expires_at    BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oss_local_sessions_user
  ON oss_local_sessions (user_id, expires_at);
