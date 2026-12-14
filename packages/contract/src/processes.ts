/**
 * Background commands and process control inside a guest (stage S3 item 6).
 *
 * A foreground `POST …/commands` blocks until the command exits and returns its
 * streams. That is wrong for anything long-lived — a dev server, a build, a
 * training run — so the same route can start a command in the background and hand
 * back a pid instead, and these schemas cover what you can then do with that pid:
 * list, inspect output, write to stdin, kill.
 *
 * The output resource deserves a note, because it is the one place this surface is
 * *not* a thin pass-through. envd streams a background command's stdout and stderr
 * to whoever started it; nothing in the guest retains them. So the control plane
 * keeps a bounded tail per process it started, and says so on the wire:
 * `captured` distinguishes "this process is holding your output" from "the
 * process is real but its output went nowhere we can reach" — which is the honest
 * answer after a service restart, or for a process the guest started itself.
 */
import { z } from 'zod'
import { SandboxIdParamsSchema } from './primitives.js'

/** One entry from envd's process list. Includes PTY sessions and template start commands. */
export const ProcessInfoSchema = z.object({
  pid: z.number().int().positive(),
  cmd: z.string().describe('The executable, as envd recorded it.'),
  args: z.array(z.string()),
  envs: z.record(z.string(), z.string()),
  cwd: z.string().optional(),
  tag: z
    .string()
    .optional()
    .describe("envd's own label, set for special processes such as a template's start command."),
  captured: z
    .boolean()
    .describe(
      'True when this control-plane process started the command and is retaining a bounded tail of its output.',
    ),
})

export const ListProcessesResponseSchema = z.object({
  processes: z.array(ProcessInfoSchema),
})

/** 202 body of a backgrounded `POST …/commands`. */
export const StartCommandResponseSchema = z.object({
  pid: z.number().int().positive(),
  command: z.string(),
  startedAt: z.string().describe('ISO-8601, recorded by the control plane when envd accepted the start.'),
  stdinOpen: z.boolean().describe('True when the command was started with an open stdin.'),
  captured: z
    .boolean()
    .describe('True when output is being retained for `GET …/processes/{pid}/output`.'),
})

export const ProcessOutputResponseSchema = z.object({
  pid: z.number().int().positive(),
  running: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
  exitCode: z.number().int().optional().describe('Absent while the process is still running.'),
  error: z.string().optional().describe('envd-reported failure message, not a non-zero exit.'),
  truncated: z
    .boolean()
    .describe('True when output exceeded the retained tail. The oldest characters are dropped, never the newest.'),
  droppedChars: z
    .number()
    .int()
    .nonnegative()
    .describe(
      'How much was dropped, summed across both streams. Counted in characters rather than bytes because envd hands the SDK decoded text, and a byte-exact count would be a guess.',
    ),
})

export const SendStdinBodySchema = z
  .object({
    data: z
      .string()
      .max(65_536)
      .describe('Written verbatim. Include a trailing newline if the process reads by line.'),
    eof: z
      .boolean()
      .default(false)
      .describe('Close stdin after writing, signalling EOF. The command must have been started with `stdin: true`.'),
  })
  .strict()

export const SendStdinResponseSchema = z.object({
  pid: z.number().int().positive(),
  bytesSent: z.number().int().nonnegative(),
  stdinClosed: z.boolean(),
})

export const KillProcessResponseSchema = z.object({
  pid: z.number().int().positive(),
  /** `false` means the process was already gone — the request still succeeded. */
  killed: z.boolean(),
})

/**
 * `{sandboxId, pid}` for the process routes.
 *
 * A path segment is always a string, so `pid` is parsed rather than coerced —
 * `z.coerce.number()` would type its input as `unknown` and would read `''` as 0.
 * Declared here rather than in `requests.ts` because it is bound to this surface,
 * and its bounds are structural: a pid is a positive integer, whatever the
 * operator's budgets say.
 */
export const ProcessIdParamsSchema = z
  .object({
    sandboxId: SandboxIdParamsSchema.shape.sandboxId,
    pid: z
      .union([z.number().int(), z.string().regex(/^\d+$/, 'pid must be a whole number')])
      .transform((value) => Number(value))
      .pipe(z.number().int().positive().max(4_194_304)),
  })
  .strict()
