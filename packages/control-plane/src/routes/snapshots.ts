/**
 * Snapshot catalog API, mounted at `/api/v1/snapshots`.
 *
 * Kept out of `sandboxes.ts` because the resource is not sandbox-scoped: a
 * snapshot outlives the MicroVM it was taken from, and the catalog can be paged
 * across all of the caller's snapshots at once.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'

import { requireUser } from '../ports/auth.js'
import {
  DeleteSnapshotResponseSchema,
  ErrorResponseSchema,
  ListSnapshotsQuerySchema,
  ListSnapshotsResponseSchema,
  SnapshotIdParamsSchema,
} from '../schemas.js'

const snapshotRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.get(
    '/',
    {
      schema: {
        tags: ['snapshots'],
        security: [{ bearerAuth: [] }],
        summary: "List the caller's snapshots",
        description:
          "CubeAPI's catalog is global, so the page is intersected with the snapshots this service issued to this tenant. Snapshots taken out-of-band are intentionally invisible. Pass `nextToken` back to page.",
        querystring: ListSnapshotsQuerySchema,
        response: {
          200: ListSnapshotsResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request) => fastify.sandboxes.listSnapshots(requireUser(request), request.query),
  )

  fastify.delete(
    '/:snapshotId',
    {
      schema: {
        tags: ['snapshots'],
        security: [{ bearerAuth: [] }],
        summary: 'Reclaim a snapshot',
        description:
          "CubeAPI exposes no `DELETE /snapshots/{id}`: a snapshot is a registry entry whose id carries a `snap-` prefix, so reclaim goes through `DELETE /templates/{id}` with `sync=true`. Returning 200 means the copy-on-write extents are released. Authorization uses the durable tenant/project ownership registry, which survives API restarts.\n\nAnswers **409** while a running sandbox still boots from the snapshot (kill the child first), while another snapshot operation for it is still deleting or creating (wait and retry), or when a name resolves ambiguously to multiple snapshots or to both a template alias and a snapshot name (delete by snapshot ID instead). A **400** is an invalid deletion request; a **503** carries `Retry-After` when the control plane is temporarily unable to reclaim storage. Ownership remains after a conflict, an invalid request or a transient native failure so reclamation can be retried.",
        params: SnapshotIdParamsSchema,
        response: {
          200: DeleteSnapshotResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request) =>
      fastify.sandboxes.deleteSnapshot(requireUser(request), request.params.snapshotId),
  )
}

export default snapshotRoutes
