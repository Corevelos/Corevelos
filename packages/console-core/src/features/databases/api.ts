/**
 * Managed PostgreSQL REST hooks & mutation helpers for `@corevelos/console-core`.
 */
import {
  DatabaseBackupSchema,
  DatabaseConnectionInfoSchema,
  DatabaseLogsResponseSchema,
  DatabaseMetricsSchema,
  DatabaseQueryResultSchema,
  DatabaseTableDetailSchema,
  DatabaseTableMutationResponseSchema,
  DeleteDatabaseResponseSchema,
  ListDatabaseBackupsResponseSchema,
  ListDatabaseExtensionsResponseSchema,
  ListDatabaseTableRowsResponseSchema,
  ListDatabaseTablesResponseSchema,
  ListDatabasesResponseSchema,
  ManagedDatabaseDetailSchema,
  type BranchDatabaseBody,
  type CreateDatabaseBackupBody,
  type CreateDatabaseBodyInput,
  type DeleteTableRowBody,
  type EnableDatabaseExtensionBody,
  type InsertTableRowBody,
  type RestoreDatabaseBody,
  type RunDatabaseQueryBody,
  type UpdateDatabaseBody,
  type UpdateTableRowBody,
} from '@corevelos/contract'
import { useQuery } from '@tanstack/react-query'

import { apiRequest } from '../../lib/api/client'
import { useConsoleSessionStore } from '../../runtime/session-bridge'

export const databasesPath = '/databases'

export const databaseKeys = {
  all: ['managed-databases'] as const,
  list: (projectId?: string | null) => ['managed-databases', 'list', projectId ?? null] as const,
  detail: (id: string) => ['managed-databases', 'detail', id] as const,
  tables: (id: string, schema?: string) => ['managed-databases', 'tables', id, schema ?? null] as const,
  tableDetail: (id: string, schema: string, table: string) =>
    ['managed-databases', 'table-detail', id, schema, table] as const,
  rows: (id: string, schema: string, table: string, offset: number, limit: number, orderBy?: string, orderDir?: string) =>
    ['managed-databases', 'rows', id, schema, table, offset, limit, orderBy ?? null, orderDir ?? 'asc'] as const,
  backups: (id: string) => ['managed-databases', 'backups', id] as const,
  extensions: (id: string) => ['managed-databases', 'extensions', id] as const,
  metrics: (id: string) => ['managed-databases', 'metrics', id] as const,
  logs: (id: string, tail: number) => ['managed-databases', 'logs', id, tail] as const,
}

function useSessionScope() {
  const userId = useConsoleSessionStore((s) => s.userId)
  const organizationId = useConsoleSessionStore((s) => s.organizationId)
  return { userId, organizationId }
}

export function useDatabases(projectId?: string | null) {
  const { userId, organizationId } = useSessionScope()
  return useQuery({
    queryKey: [...databaseKeys.list(projectId), userId, organizationId],
    queryFn: ({ signal }) =>
      apiRequest(ListDatabasesResponseSchema, {
        path: databasesPath,
        query: projectId ? { projectId } : undefined,
        signal,
      }),
    staleTime: 5_000,
    refetchInterval: (query) => {
      const items = query.state.data?.databases ?? []
      return items.some((d) =>
        ['provisioning', 'pausing', 'resuming', 'archiving', 'restoring', 'deleting'].includes(d.state),
      )
        ? 2_500
        : 15_000
    },
  })
}

export function useDatabase(databaseId: string) {
  const { userId, organizationId } = useSessionScope()
  return useQuery({
    queryKey: [...databaseKeys.detail(databaseId), userId, organizationId],
    enabled: Boolean(databaseId),
    queryFn: ({ signal }) =>
      apiRequest(ManagedDatabaseDetailSchema, {
        path: `${databasesPath}/${encodeURIComponent(databaseId)}`,
        signal,
      }),
    staleTime: 4_000,
    refetchInterval: (query) => {
      const state = query.state.data?.state
      return state && ['provisioning', 'pausing', 'resuming', 'archiving', 'restoring'].includes(state)
        ? 2_500
        : 12_000
    },
  })
}

export function useDatabaseTables(databaseId: string, schema?: string, enabled = true) {
  return useQuery({
    queryKey: databaseKeys.tables(databaseId, schema),
    enabled: enabled && Boolean(databaseId),
    queryFn: ({ signal }) =>
      apiRequest(ListDatabaseTablesResponseSchema, {
        path: `${databasesPath}/${encodeURIComponent(databaseId)}/studio/tables`,
        query: schema ? { schema } : undefined,
        signal,
      }),
    staleTime: 10_000,
  })
}

export function useDatabaseTableDetail(databaseId: string, schema: string, table: string | null, enabled = true) {
  return useQuery({
    queryKey: databaseKeys.tableDetail(databaseId, schema, table ?? ''),
    enabled: enabled && Boolean(databaseId) && Boolean(table),
    queryFn: ({ signal }) =>
      apiRequest(DatabaseTableDetailSchema, {
        path: `${databasesPath}/${encodeURIComponent(databaseId)}/studio/tables/${encodeURIComponent(table!)}`,
        query: { schema },
        signal,
      }),
    staleTime: 10_000,
  })
}

export function useDatabaseTableRows(
  databaseId: string,
  schema: string,
  table: string | null,
  options: { limit: number; offset: number; orderBy?: string; orderDir?: 'asc' | 'desc' },
  enabled = true,
) {
  return useQuery({
    queryKey: databaseKeys.rows(
      databaseId,
      schema,
      table ?? '',
      options.offset,
      options.limit,
      options.orderBy,
      options.orderDir,
    ),
    enabled: enabled && Boolean(databaseId) && Boolean(table),
    queryFn: ({ signal }) =>
      apiRequest(ListDatabaseTableRowsResponseSchema, {
        path: `${databasesPath}/${encodeURIComponent(databaseId)}/studio/tables/${encodeURIComponent(table!)}/rows`,
        query: {
          schema,
          limit: options.limit,
          offset: options.offset,
          ...(options.orderBy ? { orderBy: options.orderBy } : {}),
          orderDir: options.orderDir ?? 'asc',
        },
        signal,
      }),
    staleTime: 5_000,
  })
}

export function useDatabaseBackups(databaseId: string, enabled = true) {
  return useQuery({
    queryKey: databaseKeys.backups(databaseId),
    enabled: enabled && Boolean(databaseId),
    queryFn: ({ signal }) =>
      apiRequest(ListDatabaseBackupsResponseSchema, {
        path: `${databasesPath}/${encodeURIComponent(databaseId)}/backups`,
        signal,
      }),
    staleTime: 10_000,
  })
}

export function useDatabaseExtensions(databaseId: string, enabled = true) {
  return useQuery({
    queryKey: databaseKeys.extensions(databaseId),
    enabled: enabled && Boolean(databaseId),
    queryFn: ({ signal }) =>
      apiRequest(ListDatabaseExtensionsResponseSchema, {
        path: `${databasesPath}/${encodeURIComponent(databaseId)}/extensions`,
        signal,
      }),
    staleTime: 15_000,
  })
}

export function useDatabaseMetrics(databaseId: string, enabled = true) {
  return useQuery({
    queryKey: databaseKeys.metrics(databaseId),
    enabled: enabled && Boolean(databaseId),
    queryFn: ({ signal }) =>
      apiRequest(DatabaseMetricsSchema, {
        path: `${databasesPath}/${encodeURIComponent(databaseId)}/metrics`,
        signal,
      }),
    staleTime: 5_000,
    refetchInterval: 10_000,
  })
}

export function useDatabaseLogs(databaseId: string, tail = 100, enabled = true) {
  return useQuery({
    queryKey: databaseKeys.logs(databaseId, tail),
    enabled: enabled && Boolean(databaseId),
    queryFn: ({ signal }) =>
      apiRequest(DatabaseLogsResponseSchema, {
        path: `${databasesPath}/${encodeURIComponent(databaseId)}/logs`,
        query: { tail },
        signal,
      }),
    staleTime: 5_000,
  })
}

// ── Mutations ────────────────────────────────────────────────────────────────

export const createDatabase = (body: CreateDatabaseBodyInput) =>
  apiRequest(ManagedDatabaseDetailSchema, { method: 'POST', path: databasesPath, body })

export const updateDatabase = (databaseId: string, body: UpdateDatabaseBody) =>
  apiRequest(ManagedDatabaseDetailSchema, {
    method: 'PATCH',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}`,
    body,
  })

export const deleteDatabase = (databaseId: string) =>
  apiRequest(DeleteDatabaseResponseSchema, {
    method: 'DELETE',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}`,
  })

export const pauseDatabase = (databaseId: string) =>
  apiRequest(ManagedDatabaseDetailSchema, {
    method: 'POST',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/pause`,
  })

export const resumeDatabase = (databaseId: string) =>
  apiRequest(ManagedDatabaseDetailSchema, {
    method: 'POST',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/resume`,
  })

export const archiveDatabase = (databaseId: string) =>
  apiRequest(ManagedDatabaseDetailSchema, {
    method: 'POST',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/archive`,
  })

export const revealDatabaseConnection = (databaseId: string) =>
  apiRequest(DatabaseConnectionInfoSchema, {
    method: 'POST',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/connection-string`,
  })

export const rotateDatabasePassword = (databaseId: string) =>
  apiRequest(DatabaseConnectionInfoSchema, {
    method: 'POST',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/rotate-password`,
  })

export const branchDatabase = (databaseId: string, body: BranchDatabaseBody) =>
  apiRequest(ManagedDatabaseDetailSchema, {
    method: 'POST',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/branches`,
    body,
  })

export const createDatabaseBackup = (databaseId: string, body: CreateDatabaseBackupBody) =>
  apiRequest(DatabaseBackupSchema, {
    method: 'POST',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/backups`,
    body,
  })

export const restoreDatabase = (databaseId: string, body: RestoreDatabaseBody) =>
  apiRequest(ManagedDatabaseDetailSchema, {
    method: 'POST',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/restore`,
    body,
  })

export const enableDatabaseExtension = (databaseId: string, body: EnableDatabaseExtensionBody) =>
  apiRequest(ListDatabaseExtensionsResponseSchema, {
    method: 'POST',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/extensions`,
    body,
  })

export const disableDatabaseExtension = (databaseId: string, extensionName: string) =>
  apiRequest(ListDatabaseExtensionsResponseSchema, {
    method: 'DELETE',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/extensions/${encodeURIComponent(extensionName)}`,
  })

export const runDatabaseQuery = (databaseId: string, body: Partial<RunDatabaseQueryBody> & { sql: string }) =>
  apiRequest(DatabaseQueryResultSchema, {
    method: 'POST',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/studio/query`,
    body,
  })

export const insertTableRow = (databaseId: string, tableName: string, body: InsertTableRowBody) =>
  apiRequest(DatabaseTableMutationResponseSchema, {
    method: 'POST',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/studio/tables/${encodeURIComponent(tableName)}/rows`,
    body,
  })

export const updateTableRow = (databaseId: string, tableName: string, body: UpdateTableRowBody) =>
  apiRequest(DatabaseTableMutationResponseSchema, {
    method: 'PATCH',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/studio/tables/${encodeURIComponent(tableName)}/rows`,
    body,
  })

export const deleteTableRow = (databaseId: string, tableName: string, body: DeleteTableRowBody) =>
  apiRequest(DatabaseTableMutationResponseSchema, {
    method: 'DELETE',
    path: `${databasesPath}/${encodeURIComponent(databaseId)}/studio/tables/${encodeURIComponent(tableName)}/rows`,
    body,
  })
