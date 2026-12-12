-- 20261212100000_core_hosted_multi_build_slots.sql
-- Replace the hardcoded single-build unique index with a configurable DB-level
-- concurrent build slot cap (defaults to 1 unless the claiming transaction sets
-- transaction-local `corevelos.max_concurrent_builds`).

DROP INDEX IF EXISTS hosted_build_single_claim;

CREATE INDEX IF NOT EXISTS hosted_releases_active_build_claim
  ON hosted_releases (build_claim_until)
  WHERE (build_claim_until IS NOT NULL);

CREATE OR REPLACE FUNCTION hosted_serialize_build_claim() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  max_builds integer;
  active_builds integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(current_schema(), 6241));
  max_builds := GREATEST(
    1,
    COALESCE(NULLIF(current_setting('corevelos.max_concurrent_builds', true), '')::integer, 1)
  );
  SELECT count(*)::integer INTO active_builds
  FROM hosted_releases r
  WHERE r.id <> NEW.id AND (
    r.build_claim_until IS NOT NULL OR r.builder_sandbox_id IS NOT NULL OR
    (r.status = 'deploying' AND r.spec #>> '{source,kind}' = 'github' AND r.built_image IS NULL)
  );
  IF active_builds >= max_builds THEN
    RETURN NULL;
  END IF;
  IF NEW.build_claim_until IS NULL THEN
    NEW.build_claim_until := NEW.lease_until;
    NEW.build_started_at := now();
  END IF;
  RETURN NEW;
END;
$$;
