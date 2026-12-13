/**
 * Database guest execution abstraction (`DatabaseExecutor`).
 *
 * - `CubeGuestDatabaseExecutor`: invokes `/usr/local/bin/corevelos-pg-ctl` inside
 *   the Managed PostgreSQL MicroVM over `envd` (`commands.run`), passing all JSON
 *   inputs/secrets via base64-encoded env piped to stdin (never on argv) with
 *   strict `timeoutMs`.
 * - `DirectPgDatabaseExecutor`: executes Studio, extension, and metrics operations
 *   directly against a PostgreSQL connection (`pg.Pool`) for deterministic local
 *   integration tests against real PostgreSQL 17.
 */
import type { Pool } from 'pg'
import type {
  DatabaseMetrics,
  DatabaseQueryResult,
  DatabaseTableDetail,
  DatabaseTableMutationResponse,
  DatabaseTableSummary,
  ListDatabaseTableRowsResponse,
  ManagedDatabaseBackupType,
} from '@corevelos/contract'

import { AppError, badRequest, notFound } from '../errors.js'
import type { AuthActor } from '../ports/auth.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import type { ManagedDatabaseBackupS3Config } from './config.js'

export interface DatabaseInitPayload {
  databaseName: string
  username: string
  password: string
  stanza: string
  cpuMilli: number
  memoryMib: number
  extensions: string[]
  backup?: ManagedDatabaseBackupS3Config
}

export interface DatabaseBackupExecResult {
  stanzaLabel?: string | null
  lsnStart?: string | null
  lsnStop?: string | null
  sizeBytes: number
  repoSizeBytes: number
  pitrEarliestAt?: string | null
  pitrLatestAt?: string | null
}

export interface DatabaseInitResult {
  ready: boolean
  lsn?: string | null
  diskUsedMib: number
  scramVerifier?: string | null
  pitrEnabled: boolean
  initialBackup?: DatabaseBackupExecResult | null
}

export interface DatabaseQuiesceResult {
  lsn?: string | null
  diskUsedMib: number
  backup?: DatabaseBackupExecResult | null
}

export interface RawExtensionStatus {
  name: string
  defaultVersion: string | null
  installedVersion: string | null
  installed: boolean
  schema: string | null
  description: string
  curated: boolean
}

export interface DatabaseExecTarget {
  databaseId: string
  sandboxId: string
  actor: AuthActor
  databaseName: string
  username: string
  password: string
}

export interface DatabaseExecutor {
  init(target: DatabaseExecTarget, payload: DatabaseInitPayload): Promise<DatabaseInitResult>
  quiesce(
    target: DatabaseExecTarget,
    options: { stanza?: string; takeBackup?: boolean },
  ): Promise<DatabaseQuiesceResult>
  reinitBranch(target: DatabaseExecTarget, payload: Omit<DatabaseInitPayload, 'extensions'>): Promise<DatabaseInitResult>
  backup(
    target: DatabaseExecTarget,
    options: { stanza: string; type: ManagedDatabaseBackupType },
  ): Promise<DatabaseBackupExecResult>
  restore(
    target: DatabaseExecTarget,
    options: {
      sourceStanza: string
      targetStanza: string
      sourceBackup: ManagedDatabaseBackupS3Config
      targetBackup?: ManagedDatabaseBackupS3Config
      stanzaLabel?: string
      pointInTime?: string
      cpuMilli: number
      memoryMib: number
    },
  ): Promise<DatabaseInitResult>
  rotatePassword(
    target: DatabaseExecTarget,
    options: { newPassword: string; memoryMib: number },
  ): Promise<{ scramVerifier?: string | null }>
  resize(
    target: DatabaseExecTarget,
    options: { stanza: string; cpuMilli: number; memoryMib: number },
  ): Promise<void>
  extensions(
    target: DatabaseExecTarget,
    options: { action: 'list' | 'enable' | 'disable'; name?: string; schema?: string },
  ): Promise<RawExtensionStatus[]>
  listTables(
    target: DatabaseExecTarget,
    options: { schema?: string },
  ): Promise<{ schemas: string[]; tables: DatabaseTableSummary[] }>
  getTableDetail(
    target: DatabaseExecTarget,
    options: { schema: string; table: string },
  ): Promise<DatabaseTableDetail>
  listTableRows(
    target: DatabaseExecTarget,
    options: { schema: string; table: string; limit: number; offset: number; orderBy?: string; orderDir: 'asc' | 'desc' },
  ): Promise<ListDatabaseTableRowsResponse>
  insertRow(
    target: DatabaseExecTarget,
    options: { schema: string; table: string; values: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse>
  updateRow(
    target: DatabaseExecTarget,
    options: { schema: string; table: string; primaryKey: Record<string, unknown>; values: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse>
  deleteRow(
    target: DatabaseExecTarget,
    options: { schema: string; table: string; primaryKey: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse>
  runQuery(
    target: DatabaseExecTarget,
    options: { sql: string; readOnly: boolean; maxRows: number; timeoutMs: number },
  ): Promise<DatabaseQueryResult>
  metrics(target: DatabaseExecTarget, storageLimitBytes: number): Promise<Omit<DatabaseMetrics, 'databaseId' | 'state'>>
  logs(target: DatabaseExecTarget, tail: number): Promise<string[]>
}

export class CubeGuestDatabaseExecutor implements DatabaseExecutor {
  private readonly sandboxes: CubeSandboxService

  constructor(sandboxes: CubeSandboxService) {
    this.sandboxes = sandboxes
  }

  private async invoke<T>(
    target: DatabaseExecTarget,
    command: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T> {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
    const res = await this.sandboxes.runCommand(target.actor, target.sandboxId, {
      command: `printf '%s' "$COREVELOS_PG_PAYLOAD" | base64 -d | /usr/local/bin/corevelos-pg-ctl ${command}`,
      envs: { COREVELOS_PG_PAYLOAD: encoded },
      timeoutMs,
      background: false,
      stdin: false,
    })

    const rawOut = (res.stdout || '').trim()
    let parsed: Record<string, unknown> | null = null
    if (rawOut) {
      const lastLine = rawOut.split(/\r?\n/).filter(Boolean).at(-1) ?? rawOut
      try {
        parsed = JSON.parse(lastLine) as Record<string, unknown>
      } catch {
        parsed = null
      }
    }

    if (res.exitCode !== 0 || !parsed || parsed.ok !== true) {
      const errCode = typeof parsed?.code === 'string' ? parsed.code : 'upstream_error'
      const errMsg =
        typeof parsed?.error === 'string'
          ? parsed.error
          : (res.stderr || res.stdout || `Guest database command '${command}' failed`).trim().slice(0, 600)
      if (errCode === 'not_found') throw notFound(errMsg)
      if (errCode === 'sql_error' || errCode === 'invalid_identifier' || errCode === 'extension_not_allowed' || errCode === 'bad_request') {
        throw badRequest(errMsg, {
          ...(parsed?.pgCode ? { pgCode: parsed.pgCode } : {}),
          ...(parsed?.detail ? { detail: parsed.detail } : {}),
          ...(parsed?.hint ? { hint: parsed.hint } : {}),
        })
      }
      throw new AppError(502, 'upstream_error', errMsg)
    }

    return parsed as unknown as T
  }

  init(target: DatabaseExecTarget, payload: DatabaseInitPayload): Promise<DatabaseInitResult> {
    return this.invoke<DatabaseInitResult>(target, 'init', payload as unknown as Record<string, unknown>, 180_000)
  }

  quiesce(
    target: DatabaseExecTarget,
    options: { stanza?: string; takeBackup?: boolean },
  ): Promise<DatabaseQuiesceResult> {
    return this.invoke<DatabaseQuiesceResult>(
      target,
      'quiesce',
      { databaseName: target.databaseName, ...options },
      options.takeBackup ? 300_000 : 60_000,
    )
  }

  reinitBranch(
    target: DatabaseExecTarget,
    payload: Omit<DatabaseInitPayload, 'extensions'>,
  ): Promise<DatabaseInitResult> {
    return this.invoke<DatabaseInitResult>(
      target,
      'reinit-branch',
      payload as unknown as Record<string, unknown>,
      180_000,
    )
  }

  backup(
    target: DatabaseExecTarget,
    options: { stanza: string; type: ManagedDatabaseBackupType },
  ): Promise<DatabaseBackupExecResult> {
    return this.invoke<DatabaseBackupExecResult>(target, 'backup', options, 300_000)
  }

  restore(
    target: DatabaseExecTarget,
    options: {
      sourceStanza: string
      targetStanza: string
      sourceBackup: ManagedDatabaseBackupS3Config
      targetBackup?: ManagedDatabaseBackupS3Config
      stanzaLabel?: string
      pointInTime?: string
      cpuMilli: number
      memoryMib: number
    },
  ): Promise<DatabaseInitResult> {
    return this.invoke<DatabaseInitResult>(
      target,
      'restore',
      {
        databaseName: target.databaseName,
        username: target.username,
        password: target.password,
        ...options,
      },
      300_000,
    )
  }

  rotatePassword(
    target: DatabaseExecTarget,
    options: { newPassword: string; memoryMib: number },
  ): Promise<{ scramVerifier?: string | null }> {
    return this.invoke<{ scramVerifier?: string | null }>(
      target,
      'rotate-password',
      { username: target.username, password: options.newPassword, memoryMib: options.memoryMib },
      30_000,
    )
  }

  async resize(
    target: DatabaseExecTarget,
    options: { stanza: string; cpuMilli: number; memoryMib: number },
  ): Promise<void> {
    await this.invoke(
      target,
      'resize',
      {
        databaseName: target.databaseName,
        username: target.username,
        ...options,
      },
      60_000,
    )
  }

  async extensions(
    target: DatabaseExecTarget,
    options: { action: 'list' | 'enable' | 'disable'; name?: string; schema?: string },
  ): Promise<RawExtensionStatus[]> {
    const res = await this.invoke<{ extensions: RawExtensionStatus[] }>(
      target,
      'extensions',
      { databaseName: target.databaseName, ...options },
      45_000,
    )
    return res.extensions
  }

  listTables(
    target: DatabaseExecTarget,
    options: { schema?: string },
  ): Promise<{ schemas: string[]; tables: DatabaseTableSummary[] }> {
    return this.invoke<{ schemas: string[]; tables: DatabaseTableSummary[] }>(
      target,
      'studio-tables',
      { databaseName: target.databaseName, ...options },
      20_000,
    )
  }

  getTableDetail(
    target: DatabaseExecTarget,
    options: { schema: string; table: string },
  ): Promise<DatabaseTableDetail> {
    return this.invoke<DatabaseTableDetail>(
      target,
      'studio-table-detail',
      { databaseName: target.databaseName, ...options },
      20_000,
    )
  }

  listTableRows(
    target: DatabaseExecTarget,
    options: { schema: string; table: string; limit: number; offset: number; orderBy?: string; orderDir: 'asc' | 'desc' },
  ): Promise<ListDatabaseTableRowsResponse> {
    return this.invoke<ListDatabaseTableRowsResponse>(
      target,
      'studio-rows',
      { databaseName: target.databaseName, ...options },
      25_000,
    )
  }

  insertRow(
    target: DatabaseExecTarget,
    options: { schema: string; table: string; values: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse> {
    return this.invoke<DatabaseTableMutationResponse>(
      target,
      'studio-insert',
      { databaseName: target.databaseName, username: target.username, password: target.password, ...options },
      20_000,
    )
  }

  updateRow(
    target: DatabaseExecTarget,
    options: { schema: string; table: string; primaryKey: Record<string, unknown>; values: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse> {
    return this.invoke<DatabaseTableMutationResponse>(
      target,
      'studio-update',
      { databaseName: target.databaseName, username: target.username, password: target.password, ...options },
      20_000,
    )
  }

  deleteRow(
    target: DatabaseExecTarget,
    options: { schema: string; table: string; primaryKey: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse> {
    return this.invoke<DatabaseTableMutationResponse>(
      target,
      'studio-delete',
      { databaseName: target.databaseName, username: target.username, password: target.password, ...options },
      20_000,
    )
  }

  runQuery(
    target: DatabaseExecTarget,
    options: { sql: string; readOnly: boolean; maxRows: number; timeoutMs: number },
  ): Promise<DatabaseQueryResult> {
    return this.invoke<DatabaseQueryResult>(
      target,
      'studio-query',
      { databaseName: target.databaseName, username: target.username, password: target.password, ...options },
      Math.min(60_000, options.timeoutMs + 10_000),
    )
  }

  async metrics(
    target: DatabaseExecTarget,
    storageLimitBytes: number,
  ): Promise<Omit<DatabaseMetrics, 'databaseId' | 'state'>> {
    const res = await this.invoke<Omit<DatabaseMetrics, 'databaseId' | 'state' | 'storageLimitBytes'>>(
      target,
      'metrics',
      { databaseName: target.databaseName },
      15_000,
    )
    return { ...res, storageLimitBytes }
  }

  async logs(target: DatabaseExecTarget, tail: number): Promise<string[]> {
    const res = await this.invoke<{ lines: string[] }>(target, 'logs', { tail }, 15_000)
    return res.lines
  }
}

function quoteIdent(ident: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(ident)) {
    throw badRequest(`Invalid SQL identifier: ${ident}`)
  }
  return `"${ident}"`
}

/**
 * Real PostgreSQL 17 direct executor (useful for integration tests and single-host
 * direct-connection verification without a live CubeSandbox hypervisor).
 */
export class DirectPgDatabaseExecutor implements DatabaseExecutor {
  private readonly pool: Pool
  private readonly defaultSchema: string
  private backupCounter = 0

  constructor(options: { pool: Pool; defaultSchema?: string }) {
    this.pool = options.pool
    this.defaultSchema = options.defaultSchema ?? 'public'
  }

  async init(_target: DatabaseExecTarget, payload: DatabaseInitPayload): Promise<DatabaseInitResult> {
    const lsnRes = await this.pool.query<{ lsn: string }>('SELECT pg_current_wal_lsn()::text AS lsn')
    const nowIso = new Date().toISOString()
    return {
      ready: true,
      lsn: lsnRes.rows[0]?.lsn ?? '0/1000000',
      diskUsedMib: 32,
      scramVerifier: null,
      pitrEnabled: Boolean(payload.backup),
      ...(payload.backup
        ? {
            initialBackup: {
              stanzaLabel: `${nowIso.slice(0, 10).replace(/-/g, '')}-000001F`,
              lsnStart: lsnRes.rows[0]?.lsn ?? '0/1000000',
              lsnStop: lsnRes.rows[0]?.lsn ?? '0/1000000',
              sizeBytes: 32 * 1024 * 1024,
              repoSizeBytes: 8 * 1024 * 1024,
              pitrEarliestAt: nowIso,
              pitrLatestAt: nowIso,
            },
          }
        : {}),
    }
  }

  async quiesce(
    _target: DatabaseExecTarget,
    options: { stanza?: string; takeBackup?: boolean },
  ): Promise<DatabaseQuiesceResult> {
    const lsnRes = await this.pool.query<{ lsn: string }>('SELECT pg_current_wal_lsn()::text AS lsn')
    const nowIso = new Date().toISOString()
    return {
      lsn: lsnRes.rows[0]?.lsn ?? '0/1000000',
      diskUsedMib: 32,
      ...(options.takeBackup
        ? {
            backup: {
              stanzaLabel: `${nowIso.slice(0, 10).replace(/-/g, '')}-${String(++this.backupCounter).padStart(6, '0')}I`,
              lsnStart: lsnRes.rows[0]?.lsn ?? '0/1000000',
              lsnStop: lsnRes.rows[0]?.lsn ?? '0/1000000',
              sizeBytes: 32 * 1024 * 1024,
              repoSizeBytes: 2 * 1024 * 1024,
              pitrEarliestAt: nowIso,
              pitrLatestAt: nowIso,
            },
          }
        : {}),
    }
  }

  async reinitBranch(
    target: DatabaseExecTarget,
    payload: Omit<DatabaseInitPayload, 'extensions'>,
  ): Promise<DatabaseInitResult> {
    return this.init(target, { ...payload, extensions: [] })
  }

  async backup(
    _target: DatabaseExecTarget,
    options: { stanza: string; type: ManagedDatabaseBackupType },
  ): Promise<DatabaseBackupExecResult> {
    const lsnRes = await this.pool.query<{ lsn: string }>('SELECT pg_current_wal_lsn()::text AS lsn')
    const nowIso = new Date().toISOString()
    const suffix = options.type === 'full' ? 'F' : options.type === 'diff' ? 'D' : 'I'
    return {
      stanzaLabel: `${nowIso.slice(0, 10).replace(/-/g, '')}-${String(++this.backupCounter).padStart(6, '0')}${suffix}`,
      lsnStart: lsnRes.rows[0]?.lsn ?? '0/1000000',
      lsnStop: lsnRes.rows[0]?.lsn ?? '0/1000000',
      sizeBytes: 34 * 1024 * 1024,
      repoSizeBytes: 6 * 1024 * 1024,
      pitrEarliestAt: nowIso,
      pitrLatestAt: nowIso,
    }
  }

  async restore(
    target: DatabaseExecTarget,
    options: {
      sourceStanza: string
      targetStanza: string
      sourceBackup: ManagedDatabaseBackupS3Config
      targetBackup?: ManagedDatabaseBackupS3Config
      stanzaLabel?: string
      pointInTime?: string
      cpuMilli: number
      memoryMib: number
    },
  ): Promise<DatabaseInitResult> {
    return this.init(target, {
      databaseName: target.databaseName,
      username: target.username,
      password: target.password,
      stanza: options.targetStanza,
      cpuMilli: options.cpuMilli,
      memoryMib: options.memoryMib,
      extensions: [],
      backup: options.targetBackup,
    })
  }

  async rotatePassword(): Promise<{ scramVerifier?: string | null }> {
    return { scramVerifier: null }
  }

  async resize(): Promise<void> {}

  async extensions(
    _target: DatabaseExecTarget,
    options: { action: 'list' | 'enable' | 'disable'; name?: string; schema?: string },
  ): Promise<RawExtensionStatus[]> {
    if (options.action === 'enable' && options.name) {
      const schemaClause = options.schema ? ` SCHEMA ${quoteIdent(options.schema)}` : ''
      await this.pool.query(`CREATE EXTENSION IF NOT EXISTS "${options.name}"${schemaClause} CASCADE`)
    } else if (options.action === 'disable' && options.name) {
      await this.pool.query(`DROP EXTENSION IF EXISTS "${options.name}"`)
    }
    const res = await this.pool.query<{
      name: string
      default_version: string | null
      installed_version: string | null
      schema_name: string | null
      comment: string | null
    }>(
      `SELECT ae.name, ae.default_version, ae.installed_version, n.nspname AS schema_name, ae.comment
       FROM pg_available_extensions ae
       LEFT JOIN pg_extension e ON e.extname = ae.name
       LEFT JOIN pg_namespace n ON n.oid = e.extnamespace
       ORDER BY ae.name`,
    )
    return res.rows.map((r) => ({
      name: r.name,
      defaultVersion: r.default_version,
      installedVersion: r.installed_version,
      installed: r.installed_version !== null,
      schema: r.schema_name,
      description: r.comment ?? '',
      curated: false,
    }))
  }

  async listTables(
    _target: DatabaseExecTarget,
    options: { schema?: string },
  ): Promise<{ schemas: string[]; tables: DatabaseTableSummary[] }> {
    const schemaFilter = options.schema ?? this.defaultSchema
    const schemasRes = await this.pool.query<{ nspname: string }>(
      `SELECT nspname FROM pg_namespace
       WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema'
       ORDER BY CASE WHEN nspname = $1 THEN 0 ELSE 1 END, nspname`,
      [this.defaultSchema],
    )
    const tablesRes = await this.pool.query<{
      schema_name: string
      table_name: string
      kind: 'table' | 'view' | 'materialized_view'
      estimated_rows: string
      total_bytes: string
      pk_columns: string[]
    }>(
      `SELECT n.nspname AS schema_name,
              c.relname AS table_name,
              CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized_view' ELSE 'table' END AS kind,
              GREATEST(COALESCE(c.reltuples::bigint, 0), 0)::text AS estimated_rows,
              COALESCE(pg_total_relation_size(c.oid), 0)::text AS total_bytes,
              COALESCE(
                (SELECT array_agg(a.attname::text ORDER BY array_position(i.indkey::int2[], a.attnum))
                 FROM pg_index i
                 JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey::int2[])
                 WHERE i.indrelid = c.oid AND i.indisprimary),
                ARRAY[]::text[]
              )::text[] AS pk_columns
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm')
         AND n.nspname = $1
       ORDER BY n.nspname, c.relname`,
      [schemaFilter],
    )
    return {
      schemas: schemasRes.rows.map((r) => r.nspname),
      tables: tablesRes.rows.map((r) => ({
        schema: r.schema_name,
        name: r.table_name,
        kind: r.kind,
        estimatedRows: Number(r.estimated_rows),
        totalBytes: Number(r.total_bytes),
        primaryKeyColumns: r.pk_columns ?? [],
      })),
    }
  }

  private async fetchColumns(schema: string, table: string) {
    const res = await this.pool.query<{
      attname: string
      data_type: string
      nullable: boolean
      default_value: string | null
      is_pk: boolean
      ordinal_position: number
    }>(
      `SELECT a.attname,
              pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
              NOT a.attnotnull AS nullable,
              pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS default_value,
              COALESCE(EXISTS (
                SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)
              ), false) AS is_pk,
              a.attnum AS ordinal_position
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
       WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`,
      [schema, table],
    )
    const columns = res.rows.map((r) => ({
      name: r.attname,
      dataType: r.data_type,
      nullable: r.nullable,
      defaultValue: r.default_value,
      isPrimaryKey: r.is_pk,
      ordinalPosition: r.ordinal_position,
    }))
    const primaryKeyColumns = columns.filter((c) => c.isPrimaryKey).map((c) => c.name)
    return { columns, primaryKeyColumns }
  }

  async getTableDetail(
    _target: DatabaseExecTarget,
    options: { schema: string; table: string },
  ): Promise<DatabaseTableDetail> {
    const meta = await this.pool.query<{
      kind: 'table' | 'view' | 'materialized_view'
      estimated_rows: string
      total_bytes: string
    }>(
      `SELECT CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized_view' ELSE 'table' END AS kind,
              GREATEST(COALESCE(c.reltuples::bigint, 0), 0)::text AS estimated_rows,
              COALESCE(pg_total_relation_size(c.oid), 0)::text AS total_bytes
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2`,
      [options.schema, options.table],
    )
    if (!meta.rows[0]) throw notFound(`Table ${options.schema}.${options.table} not found`)
    const { columns, primaryKeyColumns } = await this.fetchColumns(options.schema, options.table)
    const idxRes = await this.pool.query<{
      name: string
      definition: string
      is_unique: boolean
      is_primary: boolean
    }>(
      `SELECT ic.relname AS name, pg_get_indexdef(i.indexrelid) AS definition,
              i.indisunique AS is_unique, i.indisprimary AS is_primary
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class ic ON ic.oid = i.indexrelid
       WHERE n.nspname = $1 AND c.relname = $2
       ORDER BY ic.relname`,
      [options.schema, options.table],
    )
    return {
      schema: options.schema,
      name: options.table,
      kind: meta.rows[0].kind,
      estimatedRows: Number(meta.rows[0].estimated_rows),
      totalBytes: Number(meta.rows[0].total_bytes),
      primaryKeyColumns,
      columns,
      indexes: idxRes.rows.map((r) => ({
        name: r.name,
        definition: r.definition,
        isUnique: r.is_unique,
        isPrimary: r.is_primary,
      })),
    }
  }

  async listTableRows(
    _target: DatabaseExecTarget,
    options: { schema: string; table: string; limit: number; offset: number; orderBy?: string; orderDir: 'asc' | 'desc' },
  ): Promise<ListDatabaseTableRowsResponse> {
    const { columns, primaryKeyColumns } = await this.fetchColumns(options.schema, options.table)
    if (columns.length === 0) throw notFound(`Table ${options.schema}.${options.table} not found`)
    const colSet = new Set(columns.map((c) => c.name))
    const orderCol = options.orderBy ?? primaryKeyColumns[0]
    if (orderCol && !colSet.has(orderCol)) throw badRequest(`Unknown column: ${orderCol}`)
    const qTable = `${quoteIdent(options.schema)}.${quoteIdent(options.table)}`
    const countRes = await this.pool.query<{ total: string }>(`SELECT count(*)::text AS total FROM ${qTable}`)
    const orderClause = orderCol ? ` ORDER BY ${quoteIdent(orderCol)} ${options.orderDir === 'desc' ? 'DESC' : 'ASC'}` : ''
    const rowsRes = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM ${qTable}${orderClause} LIMIT $1 OFFSET $2`,
      [options.limit, options.offset],
    )
    return {
      schema: options.schema,
      table: options.table,
      columns,
      primaryKeyColumns,
      rows: rowsRes.rows,
      totalRows: Number(countRes.rows[0]?.total ?? 0),
      limit: options.limit,
      offset: options.offset,
    }
  }

  async insertRow(
    _target: DatabaseExecTarget,
    options: { schema: string; table: string; values: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse> {
    const keys = Object.keys(options.values)
    const cols = keys.map(quoteIdent).join(', ')
    const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ')
    const qTable = `${quoteIdent(options.schema)}.${quoteIdent(options.table)}`
    const res = await this.pool.query<Record<string, unknown>>(
      `INSERT INTO ${qTable} (${cols}) VALUES (${placeholders}) RETURNING *`,
      keys.map((k) => options.values[k]),
    )
    return { affectedRows: res.rowCount ?? 0, row: res.rows[0] ?? null }
  }

  async updateRow(
    _target: DatabaseExecTarget,
    options: { schema: string; table: string; primaryKey: Record<string, unknown>; values: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse> {
    const setKeys = Object.keys(options.values)
    const pkKeys = Object.keys(options.primaryKey)
    const setSql = setKeys.map((k, i) => `${quoteIdent(k)} = $${i + 1}`).join(', ')
    const whereSql = pkKeys.map((k, i) => `${quoteIdent(k)} = $${setKeys.length + i + 1}`).join(' AND ')
    const qTable = `${quoteIdent(options.schema)}.${quoteIdent(options.table)}`
    const res = await this.pool.query<Record<string, unknown>>(
      `UPDATE ${qTable} SET ${setSql} WHERE ${whereSql} RETURNING *`,
      [...setKeys.map((k) => options.values[k]), ...pkKeys.map((k) => options.primaryKey[k])],
    )
    return { affectedRows: res.rowCount ?? 0, row: res.rows[0] ?? null }
  }

  async deleteRow(
    _target: DatabaseExecTarget,
    options: { schema: string; table: string; primaryKey: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse> {
    const pkKeys = Object.keys(options.primaryKey)
    const whereSql = pkKeys.map((k, i) => `${quoteIdent(k)} = $${i + 1}`).join(' AND ')
    const qTable = `${quoteIdent(options.schema)}.${quoteIdent(options.table)}`
    const res = await this.pool.query<Record<string, unknown>>(
      `DELETE FROM ${qTable} WHERE ${whereSql} RETURNING *`,
      pkKeys.map((k) => options.primaryKey[k]),
    )
    return { affectedRows: res.rowCount ?? 0, row: res.rows[0] ?? null }
  }

  async runQuery(
    _target: DatabaseExecTarget,
    options: { sql: string; readOnly: boolean; maxRows: number; timeoutMs: number },
  ): Promise<DatabaseQueryResult> {
    const client = await this.pool.connect()
    const t0 = performance.now()
    try {
      await client.query(options.readOnly ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN')
      await client.query(`SET LOCAL statement_timeout = ${Math.max(500, Math.min(30_000, Math.floor(options.timeoutMs)))}`)
      const res = await client.query(options.sql)
      await client.query('COMMIT')
      const durationMs = Math.round((performance.now() - t0) * 100) / 100
      const allRows = (res.rows ?? []) as Record<string, unknown>[]
      const truncated = allRows.length > options.maxRows
      const rows = truncated ? allRows.slice(0, options.maxRows) : allRows
      return {
        command: res.command ?? 'OK',
        columns: (res.fields ?? []).map((f) => ({ name: f.name, dataTypeId: f.dataTypeID })),
        rows,
        rowCount: res.fields?.length ? rows.length : (res.rowCount ?? 0),
        truncated,
        durationMs,
        notice: null,
      }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      const pgErr = error as { message?: string; code?: string; detail?: string; hint?: string }
      throw badRequest(pgErr.message ?? 'SQL query failed', {
        ...(pgErr.code ? { pgCode: pgErr.code } : {}),
        ...(pgErr.detail ? { detail: pgErr.detail } : {}),
        ...(pgErr.hint ? { hint: pgErr.hint } : {}),
      })
    } finally {
      client.release()
    }
  }

  async metrics(
    _target: DatabaseExecTarget,
    storageLimitBytes: number,
  ): Promise<Omit<DatabaseMetrics, 'databaseId' | 'state'>> {
    const res = await this.pool.query<{
      active: number
      max_conns: number
      db_size: string
      xact_commit: string
      xact_rollback: string
      cache_hit: number | null
      uptime: string
    }>(
      `SELECT
        (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS active,
        current_setting('max_connections')::int AS max_conns,
        pg_database_size(current_database())::text AS db_size,
        COALESCE(xact_commit, 0)::text AS xact_commit,
        COALESCE(xact_rollback, 0)::text AS xact_rollback,
        CASE WHEN (COALESCE(blks_hit, 0) + COALESCE(blks_read, 0)) > 0
          THEN ROUND((blks_hit::numeric * 100.0) / (blks_hit + blks_read), 2)::float
          ELSE NULL
        END AS cache_hit,
        GREATEST(EXTRACT(EPOCH FROM (now() - pg_postmaster_start_time()))::bigint, 0)::text AS uptime
       FROM pg_stat_database
       WHERE datname = current_database()`,
    )
    const row = res.rows[0]
    return {
      activeConnections: row?.active ?? 0,
      maxConnections: row?.max_conns ?? 100,
      databaseSizeBytes: Number(row?.db_size ?? 0),
      storageLimitBytes,
      cacheHitRatio: row?.cache_hit ?? null,
      transactionsCommitted: Number(row?.xact_commit ?? 0),
      transactionsRolledBack: Number(row?.xact_rollback ?? 0),
      uptimeSeconds: Number(row?.uptime ?? 0),
      capturedAt: new Date().toISOString(),
    }
  }

  async logs(_target: DatabaseExecTarget, tail: number): Promise<string[]> {
    return [`[corevelos-pg] direct executor active (tail=${tail})`]
  }
}
