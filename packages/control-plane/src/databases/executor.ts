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

  async listTables(
    target: DatabaseExecTarget,
    options: { schema?: string },
  ): Promise<{ schemas: string[]; tables: DatabaseTableSummary[] }> {
    if (options.schema) assertUserSchemaAllowed(options.schema)
    const schemaFilter = options.schema ? quoteSqlLiteral(options.schema) : null
    // Run via customer-role readOnly SQL query (non-superuser) — avoids both
    // superuser catalog execution and psycopg2's `%` formatting pitfall on LIKE 'pg_%'.
    const [schemasRes, tablesRes] = await Promise.all([
      this.runQuery(target, {
        sql: `SELECT nspname FROM pg_namespace WHERE left(nspname, 3) <> 'pg_' AND nspname <> 'information_schema' ORDER BY CASE WHEN nspname = 'public' THEN 0 ELSE 1 END, nspname`,
        readOnly: true,
        maxRows: 500,
        timeoutMs: 10_000,
      }),
      this.runQuery(target, {
        sql: `SELECT n.nspname AS schema_name,
                     c.relname AS table_name,
                     CASE c.relkind
                       WHEN 'r' THEN 'table'
                       WHEN 'p' THEN 'table'
                       WHEN 'v' THEN 'view'
                       WHEN 'm' THEN 'materialized_view'
                       ELSE 'table'
                     END AS kind,
                     GREATEST(COALESCE(c.reltuples::bigint, 0), 0)::bigint AS estimated_rows,
                     COALESCE(pg_total_relation_size(c.oid), 0)::bigint AS total_bytes,
                     COALESCE(
                       (SELECT json_agg(a.attname::text ORDER BY array_position(i.indkey::int2[], a.attnum))
                        FROM pg_index i
                        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey::int2[])
                        WHERE i.indrelid = c.oid AND i.indisprimary),
                       '[]'::json
                     ) AS pk_columns
              FROM pg_class c
              JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE c.relkind IN ('r', 'p', 'v', 'm')
                AND left(n.nspname, 3) <> 'pg_'
                AND n.nspname <> 'information_schema'
                ${schemaFilter ? `AND n.nspname = ${schemaFilter}` : ''}
              ORDER BY n.nspname, c.relname`,
        readOnly: true,
        maxRows: 1_000,
        timeoutMs: 15_000,
      }),
    ])
    return {
      schemas: schemasRes.rows.map((r) => String(r.nspname)),
      tables: tablesRes.rows.map((r) => ({
        schema: String(r.schema_name),
        name: String(r.table_name),
        kind: (r.kind === 'view' || r.kind === 'materialized_view' ? r.kind : 'table') as
          | 'table'
          | 'view'
          | 'materialized_view',
        estimatedRows: Number(r.estimated_rows ?? 0),
        totalBytes: Number(r.total_bytes ?? 0),
        primaryKeyColumns: Array.isArray(r.pk_columns) ? r.pk_columns.map(String) : [],
      })),
    }
  }

  async getTableDetail(
    target: DatabaseExecTarget,
    options: { schema: string; table: string },
  ): Promise<DatabaseTableDetail> {
    assertUserSchemaAllowed(options.schema)
    const qSchema = quoteSqlLiteral(options.schema)
    const qTable = quoteSqlLiteral(options.table)
    const [metaRes, colsRes, idxRes] = await Promise.all([
      this.runQuery(target, {
        sql: `SELECT CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized_view' ELSE 'table' END AS kind,
                     GREATEST(COALESCE(c.reltuples::bigint, 0), 0)::bigint AS estimated_rows,
                     COALESCE(pg_total_relation_size(c.oid), 0)::bigint AS total_bytes
              FROM pg_class c
              JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = ${qSchema} AND c.relname = ${qTable}`,
        readOnly: true,
        maxRows: 1,
        timeoutMs: 10_000,
      }),
      this.runQuery(target, {
        sql: `SELECT a.attname,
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
              WHERE n.nspname = ${qSchema} AND c.relname = ${qTable} AND a.attnum > 0 AND NOT a.attisdropped
              ORDER BY a.attnum`,
        readOnly: true,
        maxRows: 500,
        timeoutMs: 10_000,
      }),
      this.runQuery(target, {
        sql: `SELECT ic.relname AS name,
                     pg_get_indexdef(i.indexrelid) AS definition,
                     i.indisunique AS is_unique,
                     i.indisprimary AS is_primary
              FROM pg_index i
              JOIN pg_class c ON c.oid = i.indrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
              JOIN pg_class ic ON ic.oid = i.indexrelid
              WHERE n.nspname = ${qSchema} AND c.relname = ${qTable}
              ORDER BY ic.relname`,
        readOnly: true,
        maxRows: 200,
        timeoutMs: 10_000,
      }),
    ])
    const meta = metaRes.rows[0]
    if (!meta) throw notFound(`Table ${options.schema}.${options.table} not found`)
    const columns = colsRes.rows.map((r) => ({
      name: String(r.attname),
      dataType: String(r.data_type),
      nullable: Boolean(r.nullable),
      defaultValue: r.default_value === null || r.default_value === undefined ? null : String(r.default_value),
      isPrimaryKey: Boolean(r.is_pk),
      ordinalPosition: Number(r.ordinal_position),
    }))
    const primaryKeyColumns = columns.filter((c) => c.isPrimaryKey).map((c) => c.name)
    return {
      schema: options.schema,
      name: options.table,
      kind: (meta.kind === 'view' || meta.kind === 'materialized_view' ? meta.kind : 'table') as
        | 'table'
        | 'view'
        | 'materialized_view',
      estimatedRows: Number(meta.estimated_rows ?? 0),
      totalBytes: Number(meta.total_bytes ?? 0),
      primaryKeyColumns,
      columns,
      indexes: idxRes.rows.map((r) => ({
        name: String(r.name),
        definition: String(r.definition),
        isUnique: Boolean(r.is_unique),
        isPrimary: Boolean(r.is_primary),
      })),
    }
  }

  async listTableRows(
    target: DatabaseExecTarget,
    options: { schema: string; table: string; limit: number; offset: number; orderBy?: string; orderDir: 'asc' | 'desc' },
  ): Promise<ListDatabaseTableRowsResponse> {
    assertUserSchemaAllowed(options.schema)
    // SECURITY: Always execute Studio row reads as the non-superuser customer role
    // so SECURITY INVOKER views/functions can never escalate to `postgres` superuser.
    const detail = await this.getTableDetail(target, { schema: options.schema, table: options.table })
    const colSet = new Set(detail.columns.map((c) => c.name))
    const orderCol = options.orderBy ?? detail.primaryKeyColumns[0]
    if (orderCol && !colSet.has(orderCol)) throw badRequest(`Unknown column: ${orderCol}`)
    const safeLimit = Math.max(1, Math.min(200, Math.floor(options.limit)))
    const safeOffset = Math.max(0, Math.floor(options.offset))
    const qTable = `${quoteIdent(options.schema)}.${quoteIdent(options.table)}`
    const orderClause = orderCol
      ? ` ORDER BY ${quoteIdent(orderCol)} ${options.orderDir === 'desc' ? 'DESC' : 'ASC'}`
      : ''
    const [countRes, rowsRes] = await Promise.all([
      this.runQuery(target, {
        sql: `SELECT count(*)::bigint AS total FROM ${qTable}`,
        readOnly: true,
        maxRows: 1,
        timeoutMs: 15_000,
      }),
      this.runQuery(target, {
        sql: `SELECT * FROM ${qTable}${orderClause} LIMIT ${safeLimit} OFFSET ${safeOffset}`,
        readOnly: true,
        maxRows: safeLimit,
        timeoutMs: 15_000,
      }),
    ])
    return {
      schema: options.schema,
      table: options.table,
      columns: detail.columns,
      primaryKeyColumns: detail.primaryKeyColumns,
      rows: rowsRes.rows,
      totalRows: Number(countRes.rows[0]?.total ?? 0),
      limit: safeLimit,
      offset: safeOffset,
    }
  }

  insertRow(
    target: DatabaseExecTarget,
    options: { schema: string; table: string; values: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse> {
    assertUserSchemaAllowed(options.schema)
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
    assertUserSchemaAllowed(options.schema)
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
    assertUserSchemaAllowed(options.schema)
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
    const sql = options.readOnly ? assertReadOnlySqlSafe(options.sql) : options.sql
    return this.invoke<DatabaseQueryResult>(
      target,
      'studio-query',
      { databaseName: target.databaseName, username: target.username, password: target.password, ...options, sql },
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

function assertUserSchemaAllowed(schema: string): void {
  const lower = schema.toLowerCase()
  if (lower === 'pg_catalog' || lower === 'information_schema' || lower.startsWith('pg_')) {
    throw badRequest(`System schema '${schema}' is not accessible through Database Studio.`)
  }
}

function quoteSqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function quoteIdent(ident: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(ident)) {
    throw badRequest(`Invalid SQL identifier: ${ident}`)
  }
  return `"${ident}"`
}

function quoteExtIdent(name: string): string {
  if (!/^[a-z][a-z0-9_-]{0,62}$/.test(name)) {
    throw badRequest(`Invalid extension identifier: ${name}`)
  }
  return `"${name}"`
}

function mapPgError(error: unknown, fallbackMessage: string): never {
  if (error instanceof AppError) throw error
  const pgErr = error as { message?: string; code?: string; detail?: string; hint?: string }
  throw badRequest(pgErr.message ?? fallbackMessage, {
    ...(pgErr.code ? { pgCode: pgErr.code } : {}),
    ...(pgErr.detail ? { detail: pgErr.detail } : {}),
    ...(pgErr.hint ? { hint: pgErr.hint } : {}),
  })
}

const READ_ONLY_FORBIDDEN_LEADING_KEYWORDS = new Set([
  'COMMIT',
  'END',
  'ROLLBACK',
  'ABORT',
  'BEGIN',
  'START',
  'SAVEPOINT',
  'RELEASE',
  'PREPARE',
  'EXECUTE',
  'DEALLOCATE',
  'SET',
  'RESET',
  'DO',
  'CALL',
  'COPY',
  'LOCK',
  'DISCARD',
  'LISTEN',
  'UNLISTEN',
  'NOTIFY',
  'VACUUM',
  'ANALYZE',
  'CLUSTER',
  'REINDEX',
  'CHECKPOINT',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'COMMENT',
  'SECURITY',
  'IMPORT',
  'REFRESH',
])

/**
 * Splits PostgreSQL SQL into top-level statements while properly respecting
 * single-quoted strings (including `E'...'`), double-quoted identifiers,
 * `$tag$...$tag$` dollar-quoted blocks, `--` line comments, and nested
 * `/* ... *\/` block comments.
 */
export function splitPostgresStatements(sql: string): string[] {
  const statements: string[] = []
  let current = ''
  let i = 0
  const n = sql.length

  while (i < n) {
    const ch = sql[i]!
    const next = i + 1 < n ? sql[i + 1] : ''

    // Line comment `-- ...`
    if (ch === '-' && next === '-') {
      i += 2
      while (i < n && sql[i] !== '\n') i++
      current += ' '
      continue
    }

    // Nested block comment `/* ... */`
    if (ch === '/' && next === '*') {
      let depth = 1
      i += 2
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++
          i += 2
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--
          i += 2
        } else {
          i++
        }
      }
      if (depth > 0) throw badRequest('Unterminated block comment in SQL query.')
      current += ' '
      continue
    }

    // Single-quoted string (including E'...' backslash escapes)
    if (ch === '\'' || ((ch === 'e' || ch === 'E') && next === '\'' && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]!)))) {
      const isEscaped = ch === 'e' || ch === 'E'
      if (isEscaped) {
        current += ch
        i++
      }
      current += sql[i]!
      i++
      let closed = false
      while (i < n) {
        const c = sql[i]!
        current += c
        i++
        if (isEscaped && c === '\\' && i < n) {
          current += sql[i]!
          i++
          continue
        }
        if (c === '\'') {
          if (i < n && sql[i] === '\'') {
            current += '\''
            i++
            continue
          }
          closed = true
          break
        }
      }
      if (!closed) throw badRequest('Unterminated string literal in SQL query.')
      continue
    }

    // Double-quoted identifier
    if (ch === '"') {
      current += ch
      i++
      let closed = false
      while (i < n) {
        const c = sql[i]!
        current += c
        i++
        if (c === '"') {
          if (i < n && sql[i] === '"') {
            current += '"'
            i++
            continue
          }
          closed = true
          break
        }
      }
      if (!closed) throw badRequest('Unterminated quoted identifier in SQL query.')
      continue
    }

    // Unquoted SQL identifier (`[A-Za-z_\x80-\xff][A-Za-z0-9_$\x80-\xff]*`):
    // consume as one token so embedded `$` (e.g. `a$b$`) is never misparsed
    // as the start of a dollar-quoted string.
    if (/[A-Za-z_\x80-\xff]/.test(ch)) {
      const start = i
      i++
      while (i < n && /[A-Za-z0-9_$\x80-\xff]/.test(sql[i]!)) i++
      current += sql.slice(start, i)
      continue
    }

    // Dollar-quoted string `$tag$...$tag$`
    if (ch === '$') {
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (tagMatch) {
        const delim = tagMatch[0]
        const endIdx = sql.indexOf(delim, i + delim.length)
        if (endIdx === -1) throw badRequest('Unterminated dollar-quoted string in SQL query.')
        current += sql.slice(i, endIdx + delim.length)
        i = endIdx + delim.length
        continue
      }
    }

    if (ch === ';') {
      const trimmed = current.trim()
      if (trimmed.length > 0) statements.push(trimmed)
      current = ''
      i++
      continue
    }

    current += ch
    i++
  }

  const tail = current.trim()
  if (tail.length > 0) statements.push(tail)
  return statements
}

/**
 * Defense-in-depth guard preventing Simple Query Protocol read-only escapes
 * (such as `COMMIT; SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE; ...`).
 */
export function assertReadOnlySqlSafe(sql: string): string {
  const statements = splitPostgresStatements(sql)
  if (statements.length === 0) {
    throw badRequest('SQL query must contain at least one statement.')
  }
  if (statements.length > 1) {
    throw badRequest('Read-only SQL mode only permits a single SQL statement per request.')
  }
  const stmt = statements[0]!
  const normalized = stmt.replace(/^\(+/, '').trim()
  const lead = /^[A-Za-z_]+/.exec(normalized)?.[0]?.toUpperCase()
  if (!lead || READ_ONLY_FORBIDDEN_LEADING_KEYWORDS.has(lead)) {
    throw badRequest(`Statement '${lead ?? 'UNKNOWN'}' is not permitted in read-only SQL mode.`)
  }
  return stmt
}

function normalizePgValue(value: unknown): unknown {
  if (Buffer.isBuffer(value)) return `\\x${value.toString('hex')}`
  if (value instanceof Uint8Array) return `\\x${Buffer.from(value).toString('hex')}`
  return value
}

function normalizePgRow(row: Record<string, unknown> | undefined | null): Record<string, unknown> | null {
  if (!row) return null
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    out[k] = normalizePgValue(v)
  }
  return out
}

function deduplicateColumnNames(fields: ReadonlyArray<{ name: string; dataTypeID: number }>): {
  columns: Array<{ name: string; dataTypeId: number }>
  keys: string[]
} {
  const seen = new Map<string, number>()
  const columns: Array<{ name: string; dataTypeId: number }> = []
  const keys: string[] = []
  for (const field of fields) {
    const base = field.name || 'column'
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    const uniqueName = count === 1 ? base : `${base}_${count}`
    columns.push({ name: uniqueName, dataTypeId: field.dataTypeID })
    keys.push(uniqueName)
  }
  return { columns, keys }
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
    try {
      if (options.action === 'enable' && options.name) {
        const schemaClause = options.schema ? ` SCHEMA ${quoteIdent(options.schema)}` : ' SCHEMA public'
        await this.pool.query(`CREATE EXTENSION IF NOT EXISTS ${quoteExtIdent(options.name)}${schemaClause} CASCADE`)
      } else if (options.action === 'disable' && options.name) {
        await this.pool.query(`DROP EXTENSION IF EXISTS ${quoteExtIdent(options.name)}`)
      }
    } catch (error) {
      mapPgError(error, `Failed to ${options.action} extension '${options.name ?? ''}'`)
    }
    const res = await this.pool.query<{
      name: string
      default_version: string | null
      installed_version: string | null
      schema_name: string | null
      comment: string | null
    }>(
      `SELECT ae.name, ae.default_version, ae.installed_version, n.nspname AS schema_name, ae.comment
       FROM pg_catalog.pg_available_extensions ae
       LEFT JOIN pg_catalog.pg_extension e ON e.extname OPERATOR(pg_catalog.=) ae.name
       LEFT JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) e.extnamespace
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
    assertUserSchemaAllowed(options.schema)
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
    assertUserSchemaAllowed(options.schema)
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
      rows: rowsRes.rows.map((r) => normalizePgRow(r)!),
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
    if (keys.length === 0) throw badRequest('values must include at least one column.')
    const cols = keys.map(quoteIdent).join(', ')
    const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ')
    const qTable = `${quoteIdent(options.schema)}.${quoteIdent(options.table)}`
    try {
      const res = await this.pool.query<Record<string, unknown>>(
        `INSERT INTO ${qTable} (${cols}) VALUES (${placeholders}) RETURNING *`,
        keys.map((k) => options.values[k]),
      )
      return { affectedRows: res.rowCount ?? 0, row: normalizePgRow(res.rows[0]) }
    } catch (error) {
      mapPgError(error, 'Failed to insert row')
    }
  }

  async updateRow(
    _target: DatabaseExecTarget,
    options: { schema: string; table: string; primaryKey: Record<string, unknown>; values: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse> {
    assertUserSchemaAllowed(options.schema)
    const setKeys = Object.keys(options.values)
    const pkKeys = Object.keys(options.primaryKey)
    if (setKeys.length === 0) throw badRequest('values must include at least one column to update.')
    if (pkKeys.length === 0) throw badRequest('primaryKey must identify the row to update.')
    const { primaryKeyColumns } = await this.fetchColumns(options.schema, options.table)
    if (primaryKeyColumns.length === 0) {
      throw badRequest(`Table ${options.schema}.${options.table} has no primary key and cannot be updated via Studio row editor.`)
    }
    const expectedPk = new Set(primaryKeyColumns)
    if (pkKeys.length !== expectedPk.size || !pkKeys.every((k) => expectedPk.has(k))) {
      throw badRequest(`primaryKey must match the table's exact primary key columns (${primaryKeyColumns.join(', ')}).`)
    }
    for (const k of pkKeys) {
      if (options.primaryKey[k] === null || options.primaryKey[k] === undefined) {
        throw badRequest(`Primary key column '${k}' cannot be null or undefined.`)
      }
    }
    const setSql = setKeys.map((k, i) => `${quoteIdent(k)} = $${i + 1}`).join(', ')
    const whereSql = pkKeys.map((k, i) => `${quoteIdent(k)} = $${setKeys.length + i + 1}`).join(' AND ')
    const qTable = `${quoteIdent(options.schema)}.${quoteIdent(options.table)}`
    try {
      const res = await this.pool.query<Record<string, unknown>>(
        `UPDATE ${qTable} SET ${setSql} WHERE ${whereSql} RETURNING *`,
        [...setKeys.map((k) => options.values[k]), ...pkKeys.map((k) => options.primaryKey[k])],
      )
      return { affectedRows: res.rowCount ?? 0, row: normalizePgRow(res.rows[0]) }
    } catch (error) {
      mapPgError(error, 'Failed to update row')
    }
  }

  async deleteRow(
    _target: DatabaseExecTarget,
    options: { schema: string; table: string; primaryKey: Record<string, unknown> },
  ): Promise<DatabaseTableMutationResponse> {
    assertUserSchemaAllowed(options.schema)
    const pkKeys = Object.keys(options.primaryKey)
    if (pkKeys.length === 0) throw badRequest('primaryKey must identify the row to delete.')
    const { primaryKeyColumns } = await this.fetchColumns(options.schema, options.table)
    if (primaryKeyColumns.length === 0) {
      throw badRequest(`Table ${options.schema}.${options.table} has no primary key and cannot be deleted via Studio row editor.`)
    }
    const expectedPk = new Set(primaryKeyColumns)
    if (pkKeys.length !== expectedPk.size || !pkKeys.every((k) => expectedPk.has(k))) {
      throw badRequest(`primaryKey must match the table's exact primary key columns (${primaryKeyColumns.join(', ')}).`)
    }
    for (const k of pkKeys) {
      if (options.primaryKey[k] === null || options.primaryKey[k] === undefined) {
        throw badRequest(`Primary key column '${k}' cannot be null or undefined.`)
      }
    }
    const whereSql = pkKeys.map((k, i) => `${quoteIdent(k)} = $${i + 1}`).join(' AND ')
    const qTable = `${quoteIdent(options.schema)}.${quoteIdent(options.table)}`
    try {
      const res = await this.pool.query<Record<string, unknown>>(
        `DELETE FROM ${qTable} WHERE ${whereSql} RETURNING *`,
        pkKeys.map((k) => options.primaryKey[k]),
      )
      return { affectedRows: res.rowCount ?? 0, row: normalizePgRow(res.rows[0]) }
    } catch (error) {
      mapPgError(error, 'Failed to delete row')
    }
  }

  async runQuery(
    _target: DatabaseExecTarget,
    options: { sql: string; readOnly: boolean; maxRows: number; timeoutMs: number },
  ): Promise<DatabaseQueryResult> {
    const sqlToRun = options.readOnly ? assertReadOnlySqlSafe(options.sql) : options.sql
    const client = await this.pool.connect()
    const t0 = performance.now()
    try {
      await client.query(options.readOnly ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN')
      if (options.readOnly) {
        await client.query('SET LOCAL default_transaction_read_only = on')
      }
      if (this.defaultSchema && this.defaultSchema !== 'public') {
        await client.query(`SET LOCAL search_path TO ${quoteIdent(this.defaultSchema)}, public`)
      }
      await client.query(`SET LOCAL statement_timeout = ${Math.max(500, Math.min(30_000, Math.floor(options.timeoutMs)))}`)
      // Use Extended Query Protocol (`values: []`) for readOnly queries so PostgreSQL
      // itself enforces single-statement execution at the wire protocol level.
      const rawRes = await client.query(
        options.readOnly
          ? { text: sqlToRun, values: [], rowMode: 'array' }
          : { text: sqlToRun, rowMode: 'array' },
      )
      // Never commit a readOnly query (rollback guarantees zero side effects even from volatile funcs).
      await client.query(options.readOnly ? 'ROLLBACK' : 'COMMIT')
      const durationMs = Math.round((performance.now() - t0) * 100) / 100

      // node-postgres returns an array of QueryResult objects for multi-statement SQL
      const resultsList = (Array.isArray(rawRes) ? rawRes : [rawRes]) as Array<{
        command?: string
        fields?: Array<{ name: string; dataTypeID: number }>
        rows?: unknown[][]
        rowCount?: number | null
      }>
      const res =
        [...resultsList].reverse().find((r) => (r.fields?.length ?? 0) > 0) ??
        resultsList.at(-1) ??
        { command: 'OK', fields: [], rows: [], rowCount: 0 }

      const fields = res.fields ?? []
      const { columns, keys } = deduplicateColumnNames(fields)
      const allRawRows = res.rows ?? []
      const truncated = allRawRows.length > options.maxRows
      const sliced = truncated ? allRawRows.slice(0, options.maxRows) : allRawRows
      const rows: Record<string, unknown>[] = sliced.map((arr) => {
        const obj: Record<string, unknown> = {}
        for (let i = 0; i < keys.length; i++) {
          obj[keys[i]!] = normalizePgValue(arr[i])
        }
        return obj
      })
      return {
        command: res.command ?? 'OK',
        columns,
        rows,
        rowCount: fields.length > 0 ? rows.length : (res.rowCount ?? 0),
        truncated,
        durationMs,
        notice: null,
      }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      mapPgError(error, 'SQL query failed')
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
