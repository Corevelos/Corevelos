-- 20261210150000_core_hosted_compute_size.sql
-- Persist desired runtime compute sizing (CPU millicores & memory MiB) on
-- hosted services and linked GitHub sources, and allow 'resize' release triggers.

ALTER TABLE hosted_services
  ADD COLUMN IF NOT EXISTS cpu integer,
  ADD COLUMN IF NOT EXISTS memory integer;

ALTER TABLE hosted_services
  DROP CONSTRAINT IF EXISTS hosted_services_cpu_check,
  ADD CONSTRAINT hosted_services_cpu_check
    CHECK (cpu IS NULL OR (cpu BETWEEN 1000 AND 64000 AND cpu % 1000 = 0)),
  DROP CONSTRAINT IF EXISTS hosted_services_memory_check,
  ADD CONSTRAINT hosted_services_memory_check
    CHECK (memory IS NULL OR (memory BETWEEN 128 AND 262144 AND memory % 128 = 0));

ALTER TABLE hosting_service_sources
  ADD COLUMN IF NOT EXISTS cpu integer,
  ADD COLUMN IF NOT EXISTS memory integer;

ALTER TABLE hosting_service_sources
  DROP CONSTRAINT IF EXISTS hosting_service_sources_cpu_check,
  ADD CONSTRAINT hosting_service_sources_cpu_check
    CHECK (cpu IS NULL OR (cpu BETWEEN 1000 AND 64000 AND cpu % 1000 = 0)),
  DROP CONSTRAINT IF EXISTS hosting_service_sources_memory_check,
  ADD CONSTRAINT hosting_service_sources_memory_check
    CHECK (memory IS NULL OR (memory BETWEEN 128 AND 262144 AND memory % 128 = 0));

ALTER TABLE hosted_releases
  DROP CONSTRAINT IF EXISTS hosted_releases_trigger_kind_check,
  ADD CONSTRAINT hosted_releases_trigger_kind_check
    CHECK (trigger_kind = ANY (ARRAY['manual'::text, 'push'::text, 'pull_request'::text, 'rollback'::text, 'recovery'::text, 'resize'::text]));
