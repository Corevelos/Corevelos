-- Allow soft-deleted TCP hosted services to release their allocated public_port
-- back to the shared TCP pool while preserving uniqueness among active services.
ALTER TABLE hosted_services
  DROP CONSTRAINT IF EXISTS hosted_services_public_port_key;

CREATE UNIQUE INDEX IF NOT EXISTS hosted_services_active_public_port_idx
  ON hosted_services (public_port)
  WHERE deleted_at IS NULL AND public_port IS NOT NULL;
