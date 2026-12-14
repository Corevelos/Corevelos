# Managed PostgreSQL

Corevelos provides fully managed **PostgreSQL 17** running inside hardware-isolated MicroVMs with PgBouncer connection pooling, two-tier scale-to-zero auto-pause, continuous WAL archiving & Point-in-Time Recovery (PITR) to S3-compatible object storage (Cloudflare R2, MinIO, AWS S3), instant copy-on-write (CoW) branching, curated extensions, and a built-in **Database Studio** UI.

## Architecture

- **Storage & ACID durability:** PostgreSQL `PGDATA` lives on the MicroVM's local XFS-backed writable block disk (never over FUSE/virtiofs) for native POSIX `fsync()` speed and crash safety. Continuous WAL archiving and physical full/differential/incremental backups run via **pgBackRest** (`archive-async=y`, `zstd` compression, path-style S3) directly to Cloudflare R2 / S3 / MinIO.
- **Two-tier auto-pause:**
  1. **Warm Pause:** After `idleTimeoutSeconds` with zero active connections, Corevelos runs `CHECKPOINT` + `pg_switch_wal()` (and optional incremental backup) inside the guest and calls Cube `pause()`. Compute stops immediately; incoming connections wake the MicroVM in hundreds of milliseconds with warm `shared_buffers`.
  2. **Cold Archive:** After `coldArchiveAfterPauseSeconds` while paused (when S3/R2 PITR is configured and a verified backup exists), Corevelos reclaims the MicroVM to free 100% of host NVMe disk. The next connection rehydrates a fresh MicroVM from R2/S3 automatically.
- **PostgreSQL SNI & Wake Proxy (`ManagedPgProxy`):** Speaks PostgreSQL v3 `SSLRequest` → TLS SNI (and PostgreSQL 17 direct TLS, plus `options=endpoint=<slug>` / `user=<role>.<slug>` fallbacks). Enforces `publicAccess`, CIDR IP allowlists, and policy hooks **before waking** a sleeping VM, routes `<slug>.<domain>` → `:5432` (direct) and `<slug>-pooler.<domain>` → `:6432` (PgBouncer transaction pooling), and tracks active connections for idle auto-pause.
- **Instant Branching:** Creates an isolated child MicroVM via CubeCoW (`fs-only` snapshot / fork) or PITR timestamp restore, switches to an isolated pgBackRest stanza so branch WALs never collide with the parent, and rotates credentials.
- **Curated Extensions:** Pre-installed in `templates/postgres-17/` (`vector` / pgvector, `postgis`, `pg_stat_statements`, `pg_trgm`, `pgcrypto`, `uuid-ossp`, `citext`, `hstore`, `ltree`, `unaccent`, `pg_cron`, `hypopg`, etc.) and toggled safely via API/Studio without exposing `SUPERUSER` to customers.

## Configuration

```env
MANAGED_PG_ENABLED=true
MANAGED_PG_TEMPLATE_ID=corevelos-postgres-17
MANAGED_PG_DOMAIN=db.yourdomain.com
MANAGED_PG_PUBLIC_PORT=5432
# Set > 0 to run the SNI/Wake proxy inside the API process (0 disables embedded listener)
MANAGED_PG_PROXY_PORT=5432
MANAGED_PG_TLS_CERT_PATH=/etc/corevelos/certs/db-wildcard.crt
MANAGED_PG_TLS_KEY_PATH=/etc/corevelos/certs/db-wildcard.key
MANAGED_PG_DEFAULT_IDLE_PAUSE_SECONDS=300
MANAGED_PG_DEFAULT_COLD_ARCHIVE_SECONDS=1800

# S3-compatible object storage (Cloudflare R2, MinIO, AWS S3) for continuous WAL & PITR
MANAGED_PG_BACKUP_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
MANAGED_PG_BACKUP_S3_BUCKET=corevelos-managed-pg
MANAGED_PG_BACKUP_S3_REGION=auto
MANAGED_PG_BACKUP_S3_ACCESS_KEY_ID=<key-id>
MANAGED_PG_BACKUP_S3_SECRET_ACCESS_KEY=<secret>
MANAGED_PG_BACKUP_S3_PREFIX=managed-pg
```

> **DNS note:** Point wildcard DNS (`*.db.yourdomain.com`) directly to your PostgreSQL proxy host (**DNS-only**, not an HTTP-only reverse proxy) with a wildcard TLS certificate so PostgreSQL TCP/TLS connections on port `5432` negotiate SNI directly.

## Building & Registering the `postgres-17` Template

```bash
docker build -f templates/postgres-17/Dockerfile -t corevelos-postgres-17:v1 .
./scripts/verify-template-image.sh postgres-17 corevelos-postgres-17:v1

cubemastercli tpl create-from-image \
  --image ghcr.io/corevelos/templates/postgres-17:v1 \
  --cpu 1000 --memory 2048 \
  --max-cpu 16000 --max-memory 32768 \
  --writable-layer-size 4G \
  --expose-port 49983 --expose-port 5432 --expose-port 6432 \
  --probe 49983 --probe-path /health
```

## API & Studio Surfaces

- **REST API (`/api/v1/databases`):** CRUD, password reveal/rotation, pause/resume/archive, CoW & PITR branching, physical backups & PITR restore, curated extensions, live metrics/logs, and Database Studio SQL/table/row endpoints.
- **Console Database Studio (`/databases` & `/databases/:id`):** Fleet table, connection string panel (Direct vs Pooled), Monaco SQL Editor (`Cmd/Ctrl+Enter`, Read-Only guard, CSV/JSON export), Table Explorer with row CRUD and schema/index viewer, Branches, Backups/PITR, Extensions catalog, and Auto-Pause/IP Allowlist settings.
- **MCP Tools (`/mcp`):** `list_databases`, `create_database`, `get_database`, `update_database`, `pause_database`, `resume_database`, `archive_database`, `branch_database`, `list_database_backups`, `create_database_backup`, `restore_database`, `list_database_extensions`, `enable_database_extension`, `disable_database_extension`, `list_database_tables`, `get_database_table`, `run_database_sql`, `get_database_metrics`, `get_database_logs`, `delete_database` (plaintext passwords are withheld from MCP output; use `run_database_sql` or retrieve credentials via CLI/SDK/Console).
- **Policy / Tier Integration (`ports/policy.ts`):** `ResourcePolicyHooks.getDatabasePolicy`, `assertCanCreateDatabase`, `assertCanResumeDatabase`, and `database*` recorder callbacks allow deployments to enforce custom tier limits and metering cleanly without changing core orchestration.
