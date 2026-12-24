-- 20261224120000_core_hosting_ci_cd.sql
-- CI/CD workflow features for app hosting:
--   * per-service deploy hook credentials (secret URL triggers, shown once)
--   * monorepo build path filters and automation toggles on GitHub sources
--   * wait-for-CI gates that hold a queued release until GitHub checks finish
--   * release lifecycle webhook dedupe (`hosting_release_webhook_events`)
--   * a `deploy_hook` release trigger kind

ALTER TABLE hosted_releases
  DROP CONSTRAINT IF EXISTS hosted_releases_trigger_kind_check;
ALTER TABLE hosted_releases
  ADD CONSTRAINT hosted_releases_trigger_kind_check
  CHECK (trigger_kind = ANY (ARRAY[
    'manual'::text, 'push'::text, 'pull_request'::text, 'rollback'::text,
    'recovery'::text, 'resize'::text, 'deploy_hook'::text
  ]));

-- One row per (release, observed status) so lifecycle webhook emission is
-- idempotent across duplicate transition hooks/restarts. Only a FK KEY SHARE
-- check touches `hosted_releases`, which is compatible with the claim's FOR NO
-- KEY UPDATE lock (no UPDATE of the release row).
CREATE TABLE IF NOT EXISTS hosting_release_webhook_events (
  release_id uuid NOT NULL REFERENCES hosted_releases(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('queued','active','failed','cancelled')),
  published_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (release_id, status)
);

ALTER TABLE hosting_service_sources
  ADD COLUMN IF NOT EXISTS wait_for_ci boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cancel_in_progress boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS build_paths text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS ignored_paths text[] NOT NULL DEFAULT '{}';

-- One secret deploy hook URL per hosted service. Only the SHA-256 digest of
-- the 32-byte token is stored; the URL is revealed once on create/rotate.
CREATE TABLE IF NOT EXISTS hosting_deploy_hooks (
  service_id text PRIMARY KEY REFERENCES hosted_services(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  actor_sub text NOT NULL,
  organization_id text,
  actor_role text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  rotated_at timestamp with time zone,
  last_used_at timestamp with time zone
);

-- A release enqueued with `waitForCi` is held in `queued` until its head
-- commit's GitHub checks complete. The gate row is deleted when the release
-- reaches a terminal state or is superseded.
CREATE TABLE IF NOT EXISTS hosting_release_ci_gates (
  release_id uuid PRIMARY KEY REFERENCES hosted_releases(id) ON DELETE CASCADE,
  service_id text NOT NULL REFERENCES hosted_services(id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  repository text NOT NULL,
  head_sha text NOT NULL,
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'passed', 'failed')),
  failure text,
  deadline_at timestamp with time zone NOT NULL,
  last_checked_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS hosting_release_ci_gates_waiting_commit
  ON hosting_release_ci_gates (installation_id, repository, head_sha)
  WHERE state = 'waiting';

CREATE INDEX IF NOT EXISTS hosting_release_ci_gates_waiting_due
  ON hosting_release_ci_gates (last_checked_at)
  WHERE state = 'waiting';
