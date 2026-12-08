/**
 * Field-level building blocks shared by requests and responses.
 *
 * Nothing here depends on service configuration, so both the control plane and
 * the console import these directly. The validation is not cosmetic — the path
 * and id rules below close concrete traversal holes described inline.
 */
import { z } from 'zod'

/** Sandbox ids are opaque upstream identifiers; validate shape, not semantics. */
export const SandboxIdParamsSchema = z.object({
  sandboxId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/, 'sandboxId may only contain letters, digits, dot, dash, underscore')
    /**
     * The id is interpolated into the CubeAPI path. `encodeURIComponent` leaves
     * dots alone (they are unreserved), so `..` would survive into `new URL()`
     * and be normalized away — turning `/sandboxes/../pause` into `/pause`. The
     * ownership registry already makes that unreachable; rejecting it here means
     * no future call site can reintroduce the hole.
     */
    .refine((value) => !value.includes('..'), {
      message: 'sandboxId must not contain ".."',
    })
    .describe('Identifier returned by POST /api/v1/sandboxes'),
})

/**
 * A whole number that may arrive as a string, for path and query fields.
 *
 * Deliberately not `z.coerce.number()`: coercion types its input as `unknown` and
 * quietly reads `null` and `[]` as zero, so a malformed query would validate and
 * reach a handler as a plausible-looking number. Naming the two shapes a number can
 * legitimately arrive in keeps the rejection at the edge.
 *
 * The result is un-defaulted on purpose — the caller decides between `.default(n)`
 * and `.optional()`, and those produce different inferred types.
 */
export function boundedIntegerParam(bounds: { label: string; min?: number; max: number }) {
  return z
    .union([
      z.number().int(),
      z.string().regex(/^\d+$/, `${bounds.label} must be a whole number`),
    ])
    .transform((value) => Number(value))
    .pipe(z.number().int().min(bounds.min ?? 1).max(bounds.max))
}

/**
 * Absolute guest path. Relative paths are rejected rather than silently
 * resolved against envd's home directory, and `..` is rejected so a caller
 * cannot describe one file and hit another.
 */
export const GuestPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith('/'), { message: 'path must be absolute (start with "/")' })
  .refine((value) => !value.includes('\0'), { message: 'path must not contain NUL bytes' })
  .refine((value) => !value.split('/').includes('..'), {
    message: 'path must not contain ".." segments',
  })
  .describe('Absolute path inside the sandbox, e.g. /home/user/app.py')

const boundedStringMap = (maxKeys: number, maxValueLength: number) =>
  z
    .record(z.string().min(1).max(256), z.string().max(maxValueLength))
    .refine((value) => Object.keys(value).length <= maxKeys, {
      message: `at most ${maxKeys} entries are allowed`,
    })

/** Free-form tenant labels stored on the sandbox by CubeAPI. */
export const MetadataSchema = boundedStringMap(32, 1024).describe('Arbitrary string labels')

/** Environment variables injected into a single execution. */
export const EnvsSchema = boundedStringMap(64, 32_768).describe('Environment variables')

/**
 * Languages the API will forward to the kernel. Acceptance here is not a promise
 * of availability: a template only serves a language it registered a Jupyter
 * kernelspec for, and anything else comes back 400 `bad_request` from envd. The
 * stock Cube template registers `python3` alone.
 */
export const RunCodeLanguageSchema = z
  .enum(['python', 'javascript', 'typescript', 'r', 'java', 'bash'])
  .default('python')

/** CubeAPI reports a third, transient state the E2B SDK's own union omits. */
export const SandboxStateSchema = z.enum(['running', 'paused', 'pausing', 'unknown'])

/**
 * Who can reach a sandbox's network ports from outside.
 *
 * `restricted` is the default: every port — previews included — answers 403 to
 * anyone not carrying the sandbox's traffic token. `public` means anyone with
 * the URL can connect, on any port the guest happens to be listening on.
 *
 * Exposure is chosen at create time and cannot be changed afterwards: the
 * upstream proxy writes its routing-and-access metadata once, at sandbox
 * creation, and its update endpoint accepts an `allowPublicTraffic` change
 * without ever propagating it to that metadata. A toggle here would be a lie.
 */
export const SandboxExposureSchema = z.enum(['public', 'restricted'])

/** RFC 3339 timestamp with an explicit offset, so boundaries are never ambiguous. */
export const IsoTimestampSchema = z.iso
  .datetime({ offset: true })
  .describe('RFC 3339 timestamp with offset, e.g. 2026-09-04T10:00:00.000Z')

/**
 * Neutral resource/workspace owner identifier (in single-tenant OSS this is the
 * local workspace id; in multi-tenant Cloud it is the active organization id or
 * personal user subject).
 */
export const SubjectIdSchema = z
  .string()
  .min(1)
  .max(255)
  .describe('Workspace/owner subject identifier')
