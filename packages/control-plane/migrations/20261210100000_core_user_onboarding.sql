-- 20261210100000_core_user_onboarding.sql
-- Durable, monotonic per-user Quickstart onboarding graduation state.
--
-- Once a user has ever created a VM, created/deployed an app, or explicitly
-- dismissed Quickstart, `/machines` never automatically hijacks the screen
-- with Quickstart again (explicit `?quickstart=true` remains available).

CREATE TABLE IF NOT EXISTS user_onboarding_state (
  user_sub text PRIMARY KEY,
  first_vm_at bigint,
  first_app_at bigint,
  quickstart_dismissed_at bigint,
  updated_at bigint NOT NULL
);

-- One-time backfill from existing durable core history so experienced users
-- who currently have zero live VMs or apps graduate immediately on upgrade.
WITH historical_vms AS (
  SELECT subject_id AS user_sub, MIN(occurred_at_ms)::bigint AS first_vm_at
  FROM audit_events
  WHERE action IN ('sandbox.create', 'sandbox.fork')
  GROUP BY subject_id
  UNION ALL
  SELECT owner_sub AS user_sub, MIN(created_at)::bigint AS first_vm_at
  FROM velos_conversations
  WHERE sandbox_id IS NOT NULL
  GROUP BY owner_sub
),
merged_vms AS (
  SELECT user_sub, MIN(first_vm_at) AS first_vm_at
  FROM historical_vms
  WHERE user_sub IS NOT NULL AND user_sub <> ''
  GROUP BY user_sub
),
historical_apps AS (
  SELECT subject_id AS user_sub, MIN(occurred_at_ms)::bigint AS first_app_at
  FROM audit_events
  WHERE action IN ('hosting.service.create', 'hosting.catalog.deploy', 'hosting.release.create')
  GROUP BY subject_id
  UNION ALL
  SELECT actor_sub AS user_sub, (EXTRACT(EPOCH FROM MIN(created_at)) * 1000)::bigint AS first_app_at
  FROM hosted_releases
  GROUP BY actor_sub
  UNION ALL
  SELECT p.workspace_id AS user_sub, (EXTRACT(EPOCH FROM MIN(s.created_at)) * 1000)::bigint AS first_app_at
  FROM hosted_services s
  JOIN projects p ON p.id = s.project_id
  WHERE p.workspace_kind = 'personal'
  GROUP BY p.workspace_id
),
merged_apps AS (
  SELECT user_sub, MIN(first_app_at) AS first_app_at
  FROM historical_apps
  WHERE user_sub IS NOT NULL AND user_sub <> ''
  GROUP BY user_sub
),
combined AS (
  SELECT
    COALESCE(v.user_sub, a.user_sub) AS user_sub,
    v.first_vm_at,
    a.first_app_at,
    GREATEST(COALESCE(v.first_vm_at, 0), COALESCE(a.first_app_at, 0)) AS updated_at
  FROM merged_vms v
  FULL OUTER JOIN merged_apps a ON a.user_sub = v.user_sub
)
INSERT INTO user_onboarding_state (user_sub, first_vm_at, first_app_at, quickstart_dismissed_at, updated_at)
SELECT user_sub, first_vm_at, first_app_at, NULL, updated_at
FROM combined
ON CONFLICT (user_sub) DO UPDATE SET
  first_vm_at = COALESCE(user_onboarding_state.first_vm_at, EXCLUDED.first_vm_at),
  first_app_at = COALESCE(user_onboarding_state.first_app_at, EXCLUDED.first_app_at),
  updated_at = GREATEST(user_onboarding_state.updated_at, EXCLUDED.updated_at);
