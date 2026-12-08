-- 20261208200000_core_api_key_expiry.sql
-- Adds optional epoch-ms expiration timestamp (`expires_at`) to `api_keys`
-- for clean E2B/Daytona-style key lifecycle management in both OSS and Cloud.

ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS expires_at BIGINT;

CREATE INDEX IF NOT EXISTS ix_api_keys_expires_at
  ON api_keys (expires_at)
  WHERE expires_at IS NOT NULL AND revoked_at IS NULL;
