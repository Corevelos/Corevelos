-- 20261213160000_core_hosted_rootfs_size.sql
-- Persist desired runtime writable rootfs size (Kubernetes binary quantity,
-- e.g. '10Gi', '50Gi') on hosted services and linked GitHub sources.

ALTER TABLE hosted_services
  ADD COLUMN IF NOT EXISTS rootfs_size text;

ALTER TABLE hosted_services
  DROP CONSTRAINT IF EXISTS hosted_services_rootfs_size_check,
  ADD CONSTRAINT hosted_services_rootfs_size_check
    CHECK (rootfs_size IS NULL OR rootfs_size ~ '^[1-9][0-9]*(Mi|Gi|Ti|Pi)$');

ALTER TABLE hosting_service_sources
  ADD COLUMN IF NOT EXISTS rootfs_size text;

ALTER TABLE hosting_service_sources
  DROP CONSTRAINT IF EXISTS hosting_service_sources_rootfs_size_check,
  ADD CONSTRAINT hosting_service_sources_rootfs_size_check
    CHECK (rootfs_size IS NULL OR rootfs_size ~ '^[1-9][0-9]*(Mi|Gi|Ti|Pi)$');
