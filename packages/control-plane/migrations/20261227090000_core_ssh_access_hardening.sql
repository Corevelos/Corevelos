-- SSH access hardening (pre-GA):
-- 1. Persist the guest login account on each grant so revocation/cleanup targets
--    the account that actually received the authorized_keys marker, even after
--    SSH_ACCESS_USERNAME changes.
-- 2. Lease table used to serialize SSH mutations for one sandbox across API
--    replicas (the in-process resource lock only covers one process).
-- 3. At most one active (unrevoked) key grant per (sandbox_id, fingerprint).
--    Expired-but-unrevoked rows are revoked before inserting a replacement by
--    the service; production had zero rows when this migration was written.

ALTER TABLE sandbox_ssh_access ADD COLUMN IF NOT EXISTS username TEXT;

CREATE TABLE IF NOT EXISTS sandbox_ssh_locks (
  sandbox_id TEXT PRIMARY KEY,
  lock_token TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS sandbox_ssh_locks_expires_idx
  ON sandbox_ssh_locks (expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS sandbox_ssh_access_active_key_idx
  ON sandbox_ssh_access (sandbox_id, fingerprint)
  WHERE kind = 'key' AND revoked_at IS NULL;
