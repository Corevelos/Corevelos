# Managed PostgreSQL CLI, SDK & REST Reference

## 1. CLI Commands (`corevelos database`)

| Command | Invocation | Notes |
| --- | --- | --- |
| List | `corevelos database list [--project <id>] [--parent <db_id>] [--state <state>] [--json]` | Table or JSON (includes `policy`, `backupConfigured`, `proxyConfigured`) |
| Create | `corevelos database create <name> [--project <id>] [--database-name <id>] [--username <id>] [--cpu-milli <n>] [--memory-mib <n>] [--storage-mib <n>] [--auto-pause true\|false] [--idle-timeout-seconds <n>] [--cold-archive-seconds <n>] [--public-access true\|false] [--pooling true\|false] [--ip-allowlist <cidr>]... [--extension <name>]... [--show-password]` | JSON output; masks password unless `--show-password` |
| Inspect | `corevelos database get <databaseId> [--json]` | Text summary or full JSON |
| Update | `corevelos database update <databaseId> [--auto-pause true\|false] [--idle-timeout-seconds <n>] [--cold-archive-seconds <n>] [--public-access true\|false] [--pooling true\|false] [--ip-allowlist <cidr>]... [--clear-ip-allowlist] [--cpu-milli <n>] [--memory-mib <n>] [--storage-mib <n>]` | Scales compute/storage or updates policy |
| Delete | `corevelos database delete <databaseId>` | Permanently deletes database, MicroVM, and backups |
| Pause / Resume / Archive | `corevelos database pause <databaseId>` · `resume <databaseId>` · `archive <databaseId>` | Two-tier scale-to-zero lifecycle |
| Branch | `corevelos database branch <databaseId> <name> [--branch-name <label>] [--point-in-time <iso>] [--auto-pause true\|false] [--idle-timeout-seconds <n>] [--cold-archive-seconds <n>] [--show-password]` | Instant CoW or PITR branch |
| Credentials | `corevelos database connection-string <databaseId> [--show-password]` · `rotate-password <databaseId> [--show-password]` | Masked unless `--show-password` |
| Backups & Restore | `corevelos database backups <databaseId>` · `backup-create <databaseId> [--type full\|diff\|incr] [--label <text>]` · `restore <databaseId> <targetName> (--backup-id <dbb_...> \| --point-in-time <iso>) [--show-password]` | Physical pgBackRest + PITR |
| Extensions | `corevelos database extensions <databaseId>` · `extension-enable <databaseId> <name> [--schema <schema>]` · `extension-disable <databaseId> <name>` | Curated PostgreSQL 17 extensions |
| Studio SQL & Tables | `corevelos database tables <databaseId> [--schema <schema>]` · `database table-rows <databaseId> <tableName> [--schema <s>] [--limit <n>] [--offset <n>] [--order-by <col>] [--order-dir asc\|desc]` · `database row-insert <databaseId> <tableName> --values <json> [--schema <s>]` · `database row-update <databaseId> <tableName> --pk <json> --values <json> [--schema <s>]` · `database row-delete <databaseId> <tableName> --pk <json> [--schema <s>]` · `database query <databaseId> <sql> [--read-only] [--max-rows <n>] [--timeout-ms <n>]` | JSON results |
| Telemetry | `corevelos database metrics <databaseId>` · `database logs <databaseId> [--tail <1-500>]` | Live metrics and log tail |

## 2. TypeScript & Python SDK Surface

- **TypeScript (`@corevelos/sdk`):** `const dbs = new Databases(client)`
  - Lifecycle: `list(query?)`, `create(body)`, `get(id)`, `update(id, changes)`, `delete(id)`, `pause(id)`, `resume(id)`, `archive(id)`
  - Credentials: `revealConnection(id)`, `rotatePassword(id)`
  - Branching & Backups: `branch(id, body)`, `listBackups(id)`, `createBackup(id, body?)`, `restore(id, body)`
  - Extensions: `listExtensions(id)`, `enableExtension(id, body)`, `disableExtension(id, name)`
  - Studio & Telemetry: `listTables(id, schema?)`, `getTable(id, table, schema?)`, `listTableRows(id, table, query?)`, `insertTableRow(id, table, body)`, `updateTableRow(id, table, body)`, `deleteTableRow(id, table, body)`, `runQuery(id, body)`, `getMetrics(id)`, `getLogs(id, tail?)`
- **Python (`corevelos`):** Sync `Databases(client)` and async `AsyncDatabases(async_client)` expose snake_case equivalents for all 26 endpoints (`list`, `create`, `get`, `update`, `delete`, `reveal_connection`, `rotate_password`, `pause`, `resume`, `archive`, `branch`, `list_backups`, `create_backup`, `restore`, `list_extensions`, `enable_extension`, `disable_extension`, `list_tables`, `get_table`, `list_table_rows`, `insert_table_row`, `update_table_row`, `delete_table_row`, `run_query`, `get_metrics`, `get_logs`).

## 3. Curated PostgreSQL 17 Extensions

| Category | Extensions |
| --- | --- |
| AI / Embeddings | `vector` (pgvector) |
| Geospatial | `postgis`, `cube`, `earthdistance` |
| Full-Text / Fuzzy Search | `pg_trgm`, `unaccent`, `fuzzystrmatch` |
| Monitoring & Scheduling | `pg_stat_statements`, `hypopg`, `pg_cron` |
| Security & Utility | `pgcrypto`, `uuid-ossp`, `citext`, `hstore`, `ltree`, `btree_gin`, `btree_gist`, `tablefunc`, `intarray`, `isn` |

## 4. Webhook Events

Subscribe via `Webhooks` / `create_webhook` to track asynchronous lifecycle transitions:
`database.created`, `database.paused`, `database.resumed`, `database.archived`, `database.branched`, `database.backup_completed`, `database.deleted`.
