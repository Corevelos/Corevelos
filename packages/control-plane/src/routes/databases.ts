/**
 * Managed PostgreSQL REST API, mounted at `/api/v1/databases`.
 *
 * Exposes provisioning, lifecycle (pause/resume/cold-archive/delete),
 * password reveal/rotation, instant CoW & PITR branching, physical pgBackRest
 * backups & restore, curated extensions, live metrics/logs, and the Database
 * Studio SQL / Table / Row CRUD surface.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import {
  BranchDatabaseBodySchema,
  CreateDatabaseBackupBodySchema,
  CreateDatabaseBodySchema,
  DatabaseBackupSchema,
  DatabaseConnectionInfoSchema,
  DatabaseExtensionParamsSchema,
  DatabaseIdParamsSchema,
  DatabaseLogsQuerySchema,
  DatabaseLogsResponseSchema,
  DatabaseMetricsSchema,
  DatabaseQueryResultSchema,
  DatabaseTableDetailSchema,
  DatabaseTableMutationResponseSchema,
  DatabaseTableParamsSchema,
  DeleteDatabaseResponseSchema,
  DeleteTableRowBodySchema,
  EnableDatabaseExtensionBodySchema,
  ErrorResponseSchema,
  InsertTableRowBodySchema,
  ListDatabaseBackupsResponseSchema,
  ListDatabaseExtensionsResponseSchema,
  ListDatabaseTableRowsQuerySchema,
  ListDatabaseTableRowsResponseSchema,
  ListDatabaseTablesQuerySchema,
  ListDatabaseTablesResponseSchema,
  ListDatabasesQuerySchema,
  ListDatabasesResponseSchema,
  ManagedDatabaseDetailSchema,
  RestoreDatabaseBodySchema,
  RunDatabaseQueryBodySchema,
  SqlIdentifierSchema,
  UpdateDatabaseBodySchema,
  UpdateTableRowBodySchema,
} from '@corevelos/contract'
import { z } from 'zod'

import { AppError } from '../errors.js'
import { requireUser } from '../ports/auth.js'

const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  403: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  502: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const

const TableDetailQuerySchema = z.object({
  schema: SqlIdentifierSchema.default('public'),
})

const databaseRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.addHook('preHandler', fastify.authenticate)

  const svc = () => {
    if (!fastify.databases) {
      throw new AppError(503, 'upstream_unavailable', 'Managed PostgreSQL service is not enabled on this server.')
    }
    return fastify.databases
  }

  // ── Core CRUD & Lifecycle ─────────────────────────────────────────────────

  fastify.get(
    '/',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'List managed PostgreSQL databases',
        querystring: ListDatabasesQuerySchema,
        response: { 200: ListDatabasesResponseSchema, ...ERRORS },
      },
    },
    async (request) => svc().list(requireUser(request), request.query),
  )

  fastify.post(
    '/',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Provision a new managed PostgreSQL 17 database',
        body: CreateDatabaseBodySchema,
        response: { 201: ManagedDatabaseDetailSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const db = await svc().create(requireUser(request), request.body)
      return reply.code(201).send(db)
    },
  )

  fastify.get(
    '/:databaseId',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Get details for one managed PostgreSQL database',
        params: DatabaseIdParamsSchema,
        response: { 200: ManagedDatabaseDetailSchema, ...ERRORS },
      },
    },
    async (request) => svc().get(requireUser(request), request.params.databaseId),
  )

  fastify.patch(
    '/:databaseId',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Update auto-pause, networking, pooling, or compute/storage sizing',
        params: DatabaseIdParamsSchema,
        body: UpdateDatabaseBodySchema,
        response: { 200: ManagedDatabaseDetailSchema, ...ERRORS },
      },
    },
    async (request) => svc().update(requireUser(request), request.params.databaseId, request.body),
  )

  fastify.delete(
    '/:databaseId',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Permanently delete a managed PostgreSQL database',
        params: DatabaseIdParamsSchema,
        response: { 200: DeleteDatabaseResponseSchema, ...ERRORS },
      },
    },
    async (request) => svc().delete(requireUser(request), request.params.databaseId),
  )

  // ── Credentials ───────────────────────────────────────────────────────────

  fastify.post(
    '/:databaseId/connection-string',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Reveal direct and pooled connection URIs for a managed database',
        params: DatabaseIdParamsSchema,
        response: { 200: DatabaseConnectionInfoSchema, ...ERRORS },
      },
    },
    async (request) => svc().revealConnection(requireUser(request), request.params.databaseId),
  )

  fastify.post(
    '/:databaseId/rotate-password',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Rotate the managed admin password and reload PgBouncer',
        params: DatabaseIdParamsSchema,
        response: { 200: DatabaseConnectionInfoSchema, ...ERRORS },
      },
    },
    async (request) => svc().rotatePassword(requireUser(request), request.params.databaseId),
  )

  // ── Pause / Resume / Cold Archive ─────────────────────────────────────────

  fastify.post(
    '/:databaseId/pause',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Flush WAL and pause the database MicroVM (stops compute billing)',
        params: DatabaseIdParamsSchema,
        response: { 200: ManagedDatabaseDetailSchema, ...ERRORS },
      },
    },
    async (request) => svc().pause(requireUser(request), request.params.databaseId, { reason: 'manual' }),
  )

  fastify.post(
    '/:databaseId/resume',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Wake a paused database (~300ms) or rehydrate a cold-archived database from R2/S3',
        params: DatabaseIdParamsSchema,
        response: { 200: ManagedDatabaseDetailSchema, ...ERRORS },
      },
    },
    async (request) => svc().resume(requireUser(request), request.params.databaseId),
  )

  fastify.post(
    '/:databaseId/archive',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Cold-archive the database to S3/Cloudflare R2 and reclaim host NVMe disk',
        params: DatabaseIdParamsSchema,
        response: { 200: ManagedDatabaseDetailSchema, ...ERRORS },
      },
    },
    async (request) => svc().archive(requireUser(request), request.params.databaseId),
  )

  // ── Instant CoW & PITR Branching ──────────────────────────────────────────

  fastify.post(
    '/:databaseId/branches',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Create an instant CoW branch or point-in-time branch from this database',
        params: DatabaseIdParamsSchema,
        body: BranchDatabaseBodySchema,
        response: { 201: ManagedDatabaseDetailSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const branch = await svc().branch(requireUser(request), request.params.databaseId, request.body)
      return reply.code(201).send(branch)
    },
  )

  // ── Backups & PITR Restore ────────────────────────────────────────────────

  fastify.get(
    '/:databaseId/backups',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'List physical backups and PITR recovery window',
        params: DatabaseIdParamsSchema,
        response: { 200: ListDatabaseBackupsResponseSchema, ...ERRORS },
      },
    },
    async (request) => svc().listBackups(requireUser(request), request.params.databaseId),
  )

  fastify.post(
    '/:databaseId/backups',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Trigger an on-demand physical backup (full/diff/incr) to R2/S3',
        params: DatabaseIdParamsSchema,
        body: CreateDatabaseBackupBodySchema,
        response: { 201: DatabaseBackupSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const backup = await svc().createBackup(requireUser(request), request.params.databaseId, request.body)
      return reply.code(201).send(backup)
    },
  )

  fastify.post(
    '/:databaseId/restore',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Restore from a backup or PITR timestamp into a new database instance',
        params: DatabaseIdParamsSchema,
        body: RestoreDatabaseBodySchema,
        response: { 201: ManagedDatabaseDetailSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const restored = await svc().restore(requireUser(request), request.params.databaseId, request.body)
      return reply.code(201).send(restored)
    },
  )

  // ── Extensions ────────────────────────────────────────────────────────────

  fastify.get(
    '/:databaseId/extensions',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'List curated and installed PostgreSQL extensions',
        params: DatabaseIdParamsSchema,
        response: { 200: ListDatabaseExtensionsResponseSchema, ...ERRORS },
      },
    },
    async (request) => svc().listExtensions(requireUser(request), request.params.databaseId),
  )

  fastify.post(
    '/:databaseId/extensions',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Enable a curated PostgreSQL extension',
        params: DatabaseIdParamsSchema,
        body: EnableDatabaseExtensionBodySchema,
        response: { 200: ListDatabaseExtensionsResponseSchema, ...ERRORS },
      },
    },
    async (request) => svc().enableExtension(requireUser(request), request.params.databaseId, request.body),
  )

  fastify.delete(
    '/:databaseId/extensions/:extensionName',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Disable a PostgreSQL extension',
        params: DatabaseExtensionParamsSchema,
        response: { 200: ListDatabaseExtensionsResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      svc().disableExtension(requireUser(request), request.params.databaseId, request.params.extensionName),
  )

  // ── Database Studio (Tables, Rows, SQL Editor, Metrics, Logs) ─────────────

  fastify.get(
    '/:databaseId/studio/tables',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'List schemas and tables for Database Studio',
        params: DatabaseIdParamsSchema,
        querystring: ListDatabaseTablesQuerySchema,
        response: { 200: ListDatabaseTablesResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      svc().listTables(requireUser(request), request.params.databaseId, request.query.schema),
  )

  fastify.get(
    '/:databaseId/studio/tables/:tableName',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Inspect columns and indexes of a table',
        params: DatabaseTableParamsSchema,
        querystring: TableDetailQuerySchema,
        response: { 200: DatabaseTableDetailSchema, ...ERRORS },
      },
    },
    async (request) =>
      svc().getTableDetail(
        requireUser(request),
        request.params.databaseId,
        request.query.schema,
        request.params.tableName,
      ),
  )

  fastify.get(
    '/:databaseId/studio/tables/:tableName/rows',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'List paginated rows in a table',
        params: DatabaseTableParamsSchema,
        querystring: ListDatabaseTableRowsQuerySchema,
        response: { 200: ListDatabaseTableRowsResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      svc().listTableRows(
        requireUser(request),
        request.params.databaseId,
        request.params.tableName,
        request.query,
      ),
  )

  fastify.post(
    '/:databaseId/studio/tables/:tableName/rows',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Insert a row into a table via parameterized query',
        params: DatabaseTableParamsSchema,
        body: InsertTableRowBodySchema,
        response: { 201: DatabaseTableMutationResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const res = await svc().insertTableRow(
        requireUser(request),
        request.params.databaseId,
        request.params.tableName,
        request.body,
      )
      return reply.code(201).send(res)
    },
  )

  fastify.patch(
    '/:databaseId/studio/tables/:tableName/rows',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Update a row by primary key via parameterized query',
        params: DatabaseTableParamsSchema,
        body: UpdateTableRowBodySchema,
        response: { 200: DatabaseTableMutationResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      svc().updateTableRow(
        requireUser(request),
        request.params.databaseId,
        request.params.tableName,
        request.body,
      ),
  )

  fastify.delete(
    '/:databaseId/studio/tables/:tableName/rows',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Delete a row by primary key via parameterized query',
        params: DatabaseTableParamsSchema,
        body: DeleteTableRowBodySchema,
        response: { 200: DatabaseTableMutationResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      svc().deleteTableRow(
        requireUser(request),
        request.params.databaseId,
        request.params.tableName,
        request.body,
      ),
  )

  fastify.post(
    '/:databaseId/studio/query',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Execute a SQL statement in Database Studio',
        params: DatabaseIdParamsSchema,
        body: RunDatabaseQueryBodySchema,
        response: { 200: DatabaseQueryResultSchema, ...ERRORS },
      },
    },
    async (request) => svc().runQuery(requireUser(request), request.params.databaseId, request.body),
  )

  fastify.get(
    '/:databaseId/metrics',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Read live PostgreSQL metrics (connections, disk, cache hit ratio, uptime)',
        params: DatabaseIdParamsSchema,
        response: { 200: DatabaseMetricsSchema, ...ERRORS },
      },
    },
    async (request) => svc().getMetrics(requireUser(request), request.params.databaseId),
  )

  fastify.get(
    '/:databaseId/logs',
    {
      schema: {
        tags: ['databases'],
        security: [{ bearerAuth: [] }],
        summary: 'Read recent PostgreSQL server logs',
        params: DatabaseIdParamsSchema,
        querystring: DatabaseLogsQuerySchema,
        response: { 200: DatabaseLogsResponseSchema, ...ERRORS },
      },
    },
    async (request) => svc().getLogs(requireUser(request), request.params.databaseId, request.query.tail),
  )
}

export default databaseRoutes
