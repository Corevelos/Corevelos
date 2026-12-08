/**
 * Persistent volumes and the mounts that attach them to a sandbox.
 *
 * A sandbox's writable layer dies with the MicroVM. A volume is the escape
 * hatch: CubeMaster hands the guest a virtiofs export that outlives any single
 * sandbox, so work written under the mount point is still there for the next
 * one. Verified against a live deployment — a file written by one sandbox was
 * read back by a second one created after the first was killed.
 *
 * Two shapes of validation live here, and they exist for different reasons:
 *
 *   - `VolumeNameSchema` reproduces a rule CubeAPI enforces itself. It saves a
 *     round trip and produces a better message; nothing more.
 *   - `VolumeMountPathSchema` is *stricter* than upstream, and deliberately. See
 *     its own comment for the sandbox-bricking behaviour it exists to prevent.
 */
import { z } from 'zod'

import { ProjectIdSchema } from './projects.js'

/** CubeAPI's own limit, read out of its 400: "at most 128 characters". */
export const VOLUME_NAME_MAX_LENGTH = 128

/**
 * A volume name, which upstream also uses as the volume id.
 *
 * `POST /volumes` with `{name: "x"}` returns `{volumeID: "x", name: "x"}`, so the
 * two are one namespace and a duplicate name is a 409 rather than a second
 * volume. Omitting the name gets a UUIDv4 used for both.
 */
export const VolumeNameSchema = z
  .string()
  .min(1)
  .max(VOLUME_NAME_MAX_LENGTH)
  .regex(
    /^[A-Za-z0-9_-]+$/,
    'volume name may only contain letters, digits, underscore and dash',
  )
  .describe('Volume name, also its id. 1–128 chars of [A-Za-z0-9_-].')

export const VolumeIdParamsSchema = z.object({
  volumeId: VolumeNameSchema.describe('Identifier returned by POST /api/v1/volumes'),
})

/**
 * Guest directories a volume must not be mounted over.
 *
 * Mounting a volume at one of these shadows the template's own copy of it. That
 * is not a degraded sandbox, it is a dead one: with a volume over `/etc` the
 * guest loses `/etc/passwd`, envd cannot resolve its default user, and *every*
 * subsequent call fails with `invalid default user: 'root'` — while CubeAPI
 * still answered the create with 201. Verified live, on a sandbox that had to be
 * killed because not one command could be run in it.
 *
 * Upstream accepts all of these. This is the one place the contract is
 * deliberately narrower than CubeAPI, on the grounds that no caller can want the
 * outcome and the failure is both silent and total.
 */
const SHADOWED_GUEST_DIRECTORIES = [
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
  '/var',
] as const

/** Pseudo-filesystems where a virtiofs export is meaningless at any depth. */
const KERNEL_FILESYSTEMS = ['/proc', '/sys', '/dev'] as const

/**
 * Where a volume is mounted inside the guest.
 *
 * Absolute and normalised, because CubeMaster silently roots a relative path:
 * `relative/x` was verified to arrive as a mount on `/relative/x`, which is a
 * mount the caller did not ask for at a location they cannot predict. Requiring
 * the leading slash costs nothing — the same mount is expressible — and removes
 * the guess.
 */
export const VolumeMountPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith('/'), {
    message: 'mount path must be absolute (start with "/")',
  })
  .refine((value) => !value.includes('\0'), { message: 'mount path must not contain NUL bytes' })
  // These cannot be represented faithfully by line-based mount/du inventories.
  .refine((value) => !/[\x01-\x1f\x7f]/.test(value), {
    message: 'mount path must not contain control characters',
  })
  .refine(
    (value) => {
      const segments = value.split('/').slice(1)
      return segments.every((segment, index) =>
        segment === '' ? index === segments.length - 1 : segment !== '.' && segment !== '..',
      )
    },
    { message: 'mount path must be normalised: no ".", ".." or empty segments' },
  )
  .transform((value) => (value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value))
  .refine((value) => value !== '/', {
    message: 'mount path must not be "/" — a volume over the root shadows the whole guest',
  })
  .refine((value) => !SHADOWED_GUEST_DIRECTORIES.includes(value as never), {
    message: `mount path must not shadow a guest system directory (${SHADOWED_GUEST_DIRECTORIES.join(', ')})`,
  })
  .refine(
    (value) => !KERNEL_FILESYSTEMS.some((root) => value === root || value.startsWith(`${root}/`)),
    { message: 'mount path must not be inside /proc, /sys or /dev' },
  )
  .describe('Absolute guest directory to mount the volume on, e.g. /mnt/data')

/**
 * One volume attached to a sandbox.
 *
 * `readOnly` is a CubeSandbox extension with no E2B equivalent, and it is really
 * enforced: the guest gets the export under a different virtiofs tag
 * (`virtio_ro` rather than `virtio_rw`) and a write fails with `Read-only file
 * system`. Worth knowing when debugging — `mount` inside the guest still prints
 * `rw` for it, because the enforcement is on the host side of virtiofs, not in
 * the guest's mount flags.
 */
export const VolumeMountInputSchema = z
  .object({
    name: VolumeNameSchema.describe('Volume to attach. Must be one the caller owns.'),
    path: VolumeMountPathSchema,
    readOnly: z
      .boolean()
      .optional()
      .describe('Mount the volume read-only for this sandbox. Defaults to false.'),
  })
  .strict()

/** How many volumes one sandbox may carry. Each is a virtiofs device. */
export const MAX_VOLUME_MOUNTS_PER_SANDBOX = 8

/**
 * The `volumeMounts` array as it arrives on a create.
 *
 * Both uniqueness rules are upstream's, stated here so the round trip is not
 * needed to learn them: CubeAPI answers a repeated name with `duplicate
 * volumeMounts name … each volume may be mounted at most once per sandbox`, and
 * two volumes on one path would mean the second silently wins.
 */
export const VolumeMountListSchema = z
  .array(VolumeMountInputSchema)
  .max(MAX_VOLUME_MOUNTS_PER_SANDBOX)
  .refine((mounts) => new Set(mounts.map((mount) => mount.name)).size === mounts.length, {
    message: 'each volume may be mounted at most once per sandbox',
  })
  .refine((mounts) => new Set(mounts.map((mount) => mount.path)).size === mounts.length, {
    message: 'two volumes cannot share one mount path',
  })

export const CreateVolumeBodySchema = z
  .object({
    name: VolumeNameSchema.optional().describe(
      'Name and id for the volume. Omit to have a UUIDv4 generated for both.',
    ),
    driver: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9-]*$/, 'driver may only contain lowercase letters, digits and dash')
      .optional()
      .describe(
        'Controller Hook Plugin backing the volume, e.g. "nfs" or "cos". Omit for the deployment default. An unknown driver is a 400.',
      ),
    privateData: z.string()
      .refine(value => /^[\u0001-\uD7FF\uE000-\uFFFF]*$/u.test(value), { message: 'privateData must contain only non-NUL BMP characters' })
      .refine(value => [...value].reduce((bytes, char) => bytes + (char.charCodeAt(0) < 128 ? 1 : char.charCodeAt(0) < 2048 ? 2 : 3), 0) <= 1024,
        { message: 'privateData must be at most 1024 UTF-8 bytes' })
      .optional().describe('Write-only opaque input to the configured volume plugin; never returned in volume responses.'),
    projectId: ProjectIdSchema.optional().describe(
      'Project to attribute the volume to. Must be one the caller can access in their active workspace; omit for the workspace Default project.',
    ),
  })
  .strict()

/**
 * A volume as this API reports it.
 *
 * `createdAt` and `driver` come from this control plane's registry, not from
 * CubeAPI — upstream's list rows carry `volumeID` and `name` alone — so they are
 * absent only for legacy/imported records where that metadata was not recorded.
 */
export const VolumeSchema = z.object({
  volumeId: z.string(),
  name: z.string(),
  createdAt: z.string().optional().describe('ISO-8601, from this control plane at create time.'),
  driver: z.string().optional().describe('Driver this service asked for, when one was named.'),
})

/**
 * A single volume read.
 *
 * Upstream's get-single differs from a list row by returning the volume plugin's
 * auth token, and that token is not forwarded. It is a credential for talking to
 * the storage backend directly, so passing it on would hand every reader a
 * channel that bypasses this control plane — the same reason `envdAccessToken` is
 * dropped from `SandboxDetail`. `hasToken` is the one bit a caller can act on
 * (whether the driver issued a token at all) and reveals nothing about its value.
 */
export const VolumeDetailSchema = VolumeSchema.extend({
  hasToken: z
    .boolean()
    .describe('Whether the driver issued an auth token. The token itself is never returned.'),
  mountedBy: z
    .array(z.string())
    .describe(
      'Accessible sandboxes that reference this volume, including paused sandboxes. Inaccessible holders are omitted. Delete all holders before deleting the volume.',
    ),
})

export const ListVolumesResponseSchema = z.object({
  volumes: z.array(VolumeSchema),
})

export const DeleteVolumeResponseSchema = z.object({
  status: z.literal('deleted'),
  volumeId: z.string(),
})
