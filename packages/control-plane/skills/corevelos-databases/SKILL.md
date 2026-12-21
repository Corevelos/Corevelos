---
name: corevelos-databases
description: Provision and manage Corevelos Managed PostgreSQL 17 databases with PgBouncer pooling, two-tier auto-pause and cold archive to object storage, instant CoW and PITR branching, pgBackRest backups and restore, curated extensions (`vector`, `postgis`, `pg_trgm`, `pg_cron`), SQL execution, table inspection, metrics, and logs across MCP, CLI (`corevelos database`), TypeScript/Python SDKs, and REST (`/api/v1/databases`). Use whenever creating, scaling, branching, backing up, restoring, querying, or debugging a Managed PostgreSQL database. Do not use for disposable sandbox volumes (`corevelos-state`) or self-hosted control-plane Postgres setup (`corevelos-self-hosting`).
license: Apache-2.0
metadata:
  author: corevelos
  version: "1.0.0"
---

# Managed PostgreSQL 17

Use `corevelos` for auth checks, response envelopes, and cleanup discipline. Read [references/database-cli-and-sdk.md](references/database-cli-and-sdk.md) for the full CLI command table, SDK method signatures, and curated extensions catalog.

## 1. Architecture & Policy First

1. **Inspect existing databases and active tier policy first:** Call `list_databases` (MCP) or `corevelos database list --json` (CLI). The response includes `policy` (`maxDatabases`, `maxBranchesPerDatabase`, `maxCpuMilli`, `maxMemoryMib`, `maxStorageMib`, `allowDisableAutoPause`, `allowPublicEndpoint`, `allowPointInTimeRecovery`, `allowBranching`), `backupConfigured`, and `proxyConfigured`.
2. **Baseline sizing & scaling:** PostgreSQL 17 boots on a `1000` mCPU (`1 vCPU`) / `2048` MiB (`2 GiB`) baseline and scales up via `update_database` / `PATCH /api/v1/databases/:id` up to `16000` mCPU / `32768` MiB / `262144` MiB storage (bounded by workspace `policy`).
3. **Two-tier scale-to-zero:**
   - **Warm pause (`autoPause: true`, `idleTimeoutSeconds` default `300`):** Flushes WAL (`CHECKPOINT` + incremental backup when configured) and pauses the MicroVM so compute stops billing; incoming connections or `resume_database` wake it in hundreds of milliseconds.
   - **Cold archive (`coldArchiveAfterPauseSeconds`, `archive_database`):** Reclaims host NVMe disk while keeping verified pgBackRest backups in object storage; `resume_database` or an inbound connection rehydrates automatically.

## 2. Provision, Configure & Lifecycle

- **Create (`create_database` / `corevelos database create <name>`):**
  - `name` must be 2–48 lowercase letters, digits, or hyphens starting with a letter (`^[a-z][a-z0-9-]{1,47}$`).
  - Optional: `projectId`, `databaseName` (default `"app"`), `username` (default `"corevelos_admin"`), `cpuMilli`, `memoryMib`, `storageMib`, `autoPause`, `idleTimeoutSeconds`, `coldArchiveAfterPauseSeconds`, `publicAccess`, `poolingEnabled`, `ipAllowlist` (CIDR entries), and `extensions`.
- **Update settings (`update_database` / `corevelos database update <id>`):** Adjust `cpuMilli`, `memoryMib`, `storageMib`, `autoPause`, `idleTimeoutSeconds`, `coldArchiveAfterPauseSeconds`, `publicAccess`, `poolingEnabled`, or `ipAllowlist`.
- **Pause, resume, cold-archive, delete:**
  - `pause_database(databaseId)` / `corevelos database pause <id>`
  - `resume_database(databaseId)` / `corevelos database resume <id>`
  - `archive_database(databaseId)` / `corevelos database archive <id>`
  - `delete_database(databaseId)` / `corevelos database delete <id>` (**permanent**, purges backups and MicroVM).

## 3. Credentials & Secret Safety

- **MCP withholds plaintext database passwords:** `create_database`, `branch_database`, `restore_database`, and `get_database` return masked URIs (`directUriMasked`, `poolerUriMasked`) and host/port metadata only. Never echo plaintext database passwords into logs or chat transcripts.
- **Querying from MCP:** Use `list_database_tables`, `get_database_table`, and `run_database_sql` directly through authenticated control-plane routes without exposing passwords.
- **Retrieving or rotating credentials (CLI / SDK / Console):**
  - CLI masks secrets by default; pass `--show-password` only when explicitly piping credentials into a secret store or `.env` setup:
    ```bash
    corevelos database connection-string <databaseId> --show-password
    corevelos database rotate-password <databaseId> --show-password
    ```
  - Use the pooled host (`<slug>-pooler.<domain>:5432`, PgBouncer transaction pooling) for serverless/high-concurrency apps and the direct host (`<slug>.<domain>:5432`) for schema migrations (`DATABASE_URL_UNPOOLED`).

## 4. Branching, Backups & PITR Restore

- **Instant CoW or PITR branching (`branch_database` / `corevelos database branch <id> <name>`):**
  - Omit `pointInTime` for an instant copy-on-write clone of current state; pass an ISO-8601 `pointInTime` (within `pitrEarliestAt..pitrLatestAt`) for a point-in-time branch.
  - Branches get an isolated pgBackRest stanza and fresh credentials; parent data is untouched.
- **Physical backups (`list_database_backups`, `create_database_backup`):**
  - Trigger `full`, `diff`, or `incr` physical backups with an optional `label`. Inspect `pitrEnabled`, `pitrEarliestAt`, and `pitrLatestAt` before attempting PITR restore.
- **Restore (`restore_database` / `corevelos database restore <id> <targetName>`):**
  - Restores into a **new** database instance (`targetName`) using either `backupId` or `pointInTime` without overwriting the source database.

## 5. Extensions, SQL, Metrics & Logs

- **Extensions (`list_database_extensions`, `enable_database_extension`, `disable_database_extension`):** Toggle curated extensions safely without PostgreSQL `SUPERUSER` (e.g., `vector` for pgvector, `postgis`, `pg_trgm`, `pgcrypto`, `uuid-ossp`, `citext`, `pg_stat_statements`, `pg_cron`).
- **Schema, Row CRUD & SQL (`list_database_tables`, `get_database_table`, `list_database_table_rows`, `insert_database_table_row`, `update_database_table_row`, `delete_database_table_row`, `run_database_sql`):**
  - Pass `readOnly: true` on `run_database_sql` for inspection queries; set bounded `maxRows` (`1..1000`, default `250`) and `timeoutMs` (`500..30000`, default `10000`).
  - CLI (`database table-rows`, `row-insert`, `row-update`, `row-delete`), MCP, SDK, and REST all provide parameterized row CRUD.
- **Telemetry (`get_database_metrics`, `get_database_logs`):** Inspect active/max connections, disk usage, cache hit ratio, transactions, WAL bytes, and recent server log lines (`tail` `1..500`).
- **Verification:** Confirm `state === "running"`, verify migrations/queries with real readback rows, and clean up temporary test databases or branches explicitly when finished.
