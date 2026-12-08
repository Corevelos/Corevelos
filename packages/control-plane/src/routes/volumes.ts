/**
 * Persistent volumes API, mounted at `/api/v1/volumes`.
 *
 * Not sandbox-scoped: a volume is the thing that outlives sandboxes, and its
 * lifecycle is managed on its own. Attaching one is still a create-time decision
 * on the sandbox — CubeAPI has no attach-volume call — so there is no
 * `POST /volumes/{id}/mount` here and there cannot be.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'

import { requireUser } from '../ports/auth.js'
import {
  CreateVolumeBodySchema,
  DeleteVolumeResponseSchema,
  ErrorResponseSchema,
  ListVolumesResponseSchema,
  VolumeDetailSchema,
  VolumeIdParamsSchema,
} from '../schemas.js'

/** Every volume route can hit these. Listed once rather than per route. */
const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  404: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  502: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const

const volumeRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.get(
    '/',
    {
      schema: {
        tags: ['volumes'],
        security: [{ bearerAuth: [] }],
        summary: "List the caller's volumes",
        description:
          "CubeAPI's `/volumes` is global and carries no owner, so the result is intersected with this tenant's durable ownership registry. Ownership survives API restarts. Out-of-band resources require verified operator attribution before they become visible.",
        response: { 200: ListVolumesResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.listVolumes(requireUser(request)),
  )

  fastify.post(
    '/',
    {
      schema: {
        tags: ['volumes'],
        security: [{ bearerAuth: [] }],
        summary: 'Provision a volume',
        description:
          'Creates storage that outlives any sandbox. The name is also the id, so names share one namespace across the whole deployment and a name already taken is a 409 — including when another tenant took it. Omit `name` to be given a UUIDv4 for both. `driver` picks the storage plugin; an unknown one is a 400.\n\nThe storage driver may issue an auth token for the volume. It is never returned: it is a credential for reaching the backend directly, and forwarding it would hand the caller a path around this control plane. `hasToken` reports whether one exists.',
        body: CreateVolumeBodySchema,
        response: { 201: VolumeDetailSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const volume = await fastify.sandboxes.createVolume(requireUser(request), request.body)
      return reply.code(201).send(volume)
    },
  )

  fastify.get(
    '/:volumeId',
    {
      schema: {
        tags: ['volumes'],
        security: [{ bearerAuth: [] }],
        summary: 'Read one volume',
        description:
          'Adds `mountedBy` — accessible sandboxes holding this volume, including paused sandboxes and project collaborators. Holders outside the caller\'s workspace/project access are omitted. Attribution is recovered from the durable registry after restart.',
        params: VolumeIdParamsSchema,
        response: { 200: VolumeDetailSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.getVolume(requireUser(request), request.params.volumeId),
  )

  fastify.delete(
    '/:volumeId',
    {
      schema: {
        tags: ['volumes'],
        security: [{ bearerAuth: [] }],
        summary: 'Delete a volume and its contents',
        description:
          'Irreversible: the storage extents are released, not detached. A volume referenced by any running, pausing or paused sandbox is a 409 — delete the holders first. If sandbox inventory is unavailable, deletion fails without releasing storage. This does not kill holders for you.',
        params: VolumeIdParamsSchema,
        response: { 200: DeleteVolumeResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.deleteVolume(requireUser(request), request.params.volumeId),
  )
}

export default volumeRoutes
