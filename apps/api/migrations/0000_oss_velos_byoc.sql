-- 0000_oss_velos_byoc.sql
-- OSS-only encrypted-at-rest Bring-Your-Own-Credentials (BYOC) LLM key storage
-- for Velos AI Agent. Applied ONLY by OSS self-hosted deployments (never Cloud,
-- where customer LLM keys are intentionally prohibited in Postgres).
-- Secrets are stored strictly as AES-256-GCM BYTEA triples (iv, auth_tag, ciphertext).

CREATE TABLE IF NOT EXISTS velos_credentials (
  id               TEXT PRIMARY KEY,
  subject_id       TEXT NOT NULL,
  owner_sub        TEXT NOT NULL,
  organization_id  TEXT,
  project_id       TEXT REFERENCES projects(id) ON DELETE SET NULL,
  provider_id      TEXT NOT NULL,
  label            TEXT NOT NULL,
  base_url         TEXT,
  iv               BYTEA NOT NULL,
  auth_tag         BYTEA NOT NULL,
  ciphertext       BYTEA NOT NULL,
  created_at       BIGINT NOT NULL,
  updated_at       BIGINT NOT NULL,
  last_used_at     BIGINT
);

CREATE INDEX IF NOT EXISTS ix_velos_credentials_subject
  ON velos_credentials (subject_id, created_at DESC, id);

CREATE UNIQUE INDEX IF NOT EXISTS ux_velos_credentials_subject_provider_label
  ON velos_credentials (subject_id, provider_id, label);

ALTER TABLE velos_conversations
  ADD COLUMN IF NOT EXISTS credential_id TEXT REFERENCES velos_credentials (id) ON DELETE SET NULL;
