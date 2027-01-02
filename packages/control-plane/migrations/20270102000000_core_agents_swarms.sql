-- Corevelos Agent Swarms: durable swarm runs, per-task worker records, and
-- the append-only normalized event log that CLI/console clients follow.
-- Secrets (harness env) are stored only as AES-256-GCM envelopes.

CREATE TABLE IF NOT EXISTS agent_swarms (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  owner_sub TEXT NOT NULL,
  organization_id TEXT,
  api_key_id TEXT,
  key_project_id TEXT,
  project_id TEXT,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','provisioning','running','integrating','completed','failed','cancelled')),
  mode TEXT NOT NULL CHECK (mode IN ('template','fork')),
  template TEXT,
  source_sandbox_id TEXT,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  env_envelope TEXT,
  integration_result JSONB,
  task_count INTEGER NOT NULL,
  auto_cleanup BOOLEAN NOT NULL DEFAULT FALSE,
  idempotency_key TEXT,
  error TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  started_at BIGINT,
  finished_at BIGINT
);

CREATE INDEX IF NOT EXISTS agent_swarms_subject_created_idx
  ON agent_swarms (subject_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS agent_swarms_active_idx
  ON agent_swarms (status, created_at)
  WHERE status IN ('queued','provisioning','running','integrating');
CREATE UNIQUE INDEX IF NOT EXISTS agent_swarms_subject_idempotency_idx
  ON agent_swarms (subject_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_swarm_tasks (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES agent_swarms(id) ON DELETE CASCADE,
  task_index INTEGER NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','provisioning','running','completed','failed','interrupted','cancelled')),
  harness TEXT,
  model TEXT,
  cwd TEXT NOT NULL,
  timeout_seconds INTEGER,
  env_envelope TEXT,
  sandbox_id TEXT,
  fork_snapshot_id TEXT,
  agent_prompt_id TEXT,
  conversation_id TEXT,
  summary TEXT,
  error TEXT,
  exit_code INTEGER,
  diff_stat TEXT,
  patch TEXT,
  patch_truncated BOOLEAN NOT NULL DEFAULT FALSE,
  retire_after_terminal BOOLEAN NOT NULL DEFAULT FALSE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  event_cursor BIGINT NOT NULL DEFAULT -1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  started_at BIGINT,
  finished_at BIGINT,
  UNIQUE (swarm_id, task_index)
);

CREATE INDEX IF NOT EXISTS agent_swarm_tasks_swarm_idx
  ON agent_swarm_tasks (swarm_id, task_index, id);

CREATE TABLE IF NOT EXISTS agent_swarm_events (
  swarm_id TEXT NOT NULL REFERENCES agent_swarms(id) ON DELETE CASCADE,
  cursor BIGINT NOT NULL,
  task_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('swarm','task','agent','integration','error')),
  at BIGINT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (swarm_id, cursor)
);

CREATE INDEX IF NOT EXISTS agent_swarm_events_task_idx
  ON agent_swarm_events (swarm_id, task_id, cursor);

-- Account-level AI agent credentials (API keys and vendor subscription logins).
CREATE TABLE IF NOT EXISTS agent_credential_profiles (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  owner_sub TEXT NOT NULL,
  organization_id TEXT,
  name TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (subject_id, name)
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_credential_profiles_default_idx
  ON agent_credential_profiles (subject_id)
  WHERE is_default;

CREATE TABLE IF NOT EXISTS agent_credential_accounts (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES agent_credential_profiles(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL,
  label TEXT,
  summary TEXT,
  secret_envelope TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  last_used_at BIGINT
);

CREATE INDEX IF NOT EXISTS agent_credential_accounts_lookup_idx
  ON agent_credential_accounts (profile_id, credential_id, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS agent_credential_accounts_active_idx
  ON agent_credential_accounts (profile_id, credential_id)
  WHERE is_active;
