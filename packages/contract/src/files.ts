/**
 * Filesystem inspection and manipulation inside a guest (stage S3 item 5).
 *
 * Read and write already exist on the sandbox routes; this module covers the rest
 * of envd's `filesystem.Filesystem` service — listing, stat, mkdir, move, remove
 * and existence. That service is known to be implemented on Cube: `readFile`'s
 * size pre-check has been calling `Stat` in production since Phase 4.
 *
 * Every path here reuses `GuestPathSchema`, so the absolute-path, no-NUL and
 * no-`..` rules are stated once and cannot drift between operations.
 */
import { z } from 'zod'

import { GuestPathSchema } from './primitives.js'

/** What envd's `Stat` reports. `dir` and `symlink` are as real as `file`. */
export const FileTypeSchema = z.enum(['file', 'dir', 'symlink'])

export const FileEntrySchema = z.object({
  name: z.string().describe('Basename, not the full path.'),
  path: z.string(),
  type: FileTypeSchema.optional().describe('Absent when envd could not classify the entry.'),
  size: z.number().int().nonnegative(),
  mode: z.number().int().describe('Raw mode bits, as `stat(2)` reports them.'),
  permissions: z.string().describe("Rendered form, e.g. 'rwxr-xr-x'."),
  owner: z.string(),
  group: z.string(),
  modifiedTime: z.string().optional().describe('ISO-8601. Absent when envd omits it.'),
  symlinkTarget: z
    .string()
    .optional()
    .describe('Only meaningful when `type` is `symlink`. Not resolved or followed.'),
})

export const ListFilesQuerySchema = z
  .object({
    path: GuestPathSchema,
    depth: z
      .union([z.number().int(), z.string().regex(/^\d+$/, 'depth must be a whole number')])
      .transform((value) => Number(value))
      .pipe(z.number().int().positive().max(5))
      .default(1)
      .describe(
        'How far to recurse. Capped low on purpose: a deep walk of a node_modules tree is a denial-of-service against this process, not a feature.',
      ),
  })
  .strict()

export const ListFilesResponseSchema = z.object({
  path: z.string(),
  entries: z.array(FileEntrySchema),
})

export const FileInfoQuerySchema = z.object({ path: GuestPathSchema }).strict()

/**
 * `exists` is a separate route from `info` because the answers differ in kind: a
 * missing path is a 404 from `info` and a `{ exists: false }` 200 here. Callers
 * probing for absence should not have to catch an error to learn it.
 */
export const FileExistsResponseSchema = z.object({
  path: z.string(),
  exists: z.boolean(),
})

export const MakeDirBodySchema = z.object({ path: GuestPathSchema }).strict()

export const MakeDirResponseSchema = z.object({
  path: z.string(),
  created: z
    .boolean()
    .describe('False when the directory already existed. The call still succeeded.'),
})

export const MoveFileBodySchema = z
  .object({
    from: GuestPathSchema,
    to: GuestPathSchema,
  })
  .strict()
  .refine((value) => value.from !== value.to, {
    message: 'from and to must differ',
  })

export const MoveFileResponseSchema = z.object({
  from: z.string(),
  entry: FileEntrySchema.describe('The entry at its new path.'),
})

export const RemoveFileQuerySchema = z.object({ path: GuestPathSchema }).strict()

/**
 * Where the binary transfer routes take their target path (stage S4 item 6).
 *
 * The path travels in the query string because the body is the file: `POST
 * /files/upload` sends `application/octet-stream` and nothing else, so there is
 * no JSON document left to carry a `path` field. Base64 inside a JSON body was
 * the alternative and is worse on every axis that matters here — a third more
 * bytes on the wire, a second full copy buffered on each end, and no way for a
 * browser to report real progress on a request it had to encode first.
 *
 * The same shape serves the download route, so `GuestPathSchema`'s
 * absolute-path, no-NUL, no-`..` rules are stated once for both directions.
 */
export const BinaryFileQuerySchema = z.object({ path: GuestPathSchema }).strict()

export const RemoveFileResponseSchema = z.object({
  path: z.string(),
  status: z.literal('removed'),
})
