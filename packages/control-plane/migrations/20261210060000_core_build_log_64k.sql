-- 20261210060000_core_build_log_64k.sql
-- Keeps the last 64 KiB of each hosted source build log (previously 16 KiB)
-- so early build errors stay visible.

ALTER TABLE hosted_releases DROP CONSTRAINT IF EXISTS hosted_releases_build_log_check;
ALTER TABLE hosted_releases
  ADD CONSTRAINT hosted_releases_build_log_check CHECK (char_length(build_log) <= 65536);
