-- Per-sandbox SSH access grants. Tokens are stored as SHA-256 hashes; a public
-- key grant keeps the canonical OpenSSH public key for gateway signature checks.
CREATE TABLE IF NOT EXISTS sandbox_ssh_access (
  id TEXT PRIMARY KEY,
  sandbox_id TEXT NOT NULL,
  owner_sub TEXT NOT NULL,
  organization_id TEXT,
  project_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('token', 'key')),
  token_hash TEXT,
  public_key TEXT,
  fingerprint TEXT,
  label TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT,
  revoked_at BIGINT,
  last_used_at BIGINT,
  CHECK (
    (kind = 'token' AND token_hash IS NOT NULL)
    OR (kind = 'key' AND public_key IS NOT NULL AND fingerprint IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS sandbox_ssh_access_token_hash_idx
  ON sandbox_ssh_access (token_hash)
  WHERE token_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS sandbox_ssh_access_sandbox_idx
  ON sandbox_ssh_access (sandbox_id, created_at DESC);

CREATE INDEX IF NOT EXISTS sandbox_ssh_access_key_idx
  ON sandbox_ssh_access (sandbox_id, fingerprint)
  WHERE kind = 'key';
