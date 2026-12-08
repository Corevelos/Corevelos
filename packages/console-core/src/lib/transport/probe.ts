import { z } from 'zod'

import { api } from '../api/core-endpoints'
import { ApiError } from '../api/errors'

/**
 * Running a structured probe inside the guest.
 *
 * Several things the console needs — a directory listing, a resource sample — have
 * no route on the control plane. The honest way to get them is to ask the guest
 * directly through the one execution route that does exist, and to parse a
 * machine-readable answer rather than scrape human output.
 *
 * The probes are written in Python rather than shell because the guest image is
 * verified to ship `python3` while `find`, `stat` and their GNU-only flags are not
 * guaranteed, and because `json.dumps` cannot be confused by a filename containing
 * a tab, a newline or a quote. Shell parsing of `ls` output would break on all
 * three.
 */

/** POSIX single-quoting: the only sequence a single-quoted string cannot contain. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * Runs a Python probe in the guest and parses its stdout against `schema`.
 *
 * Both the program and its arguments go through `shellQuote`, so a path can never
 * be spliced into the program text and a filename can never terminate the command.
 * Probes therefore always read their inputs from `argv`, never by interpolation.
 */
export async function runJsonProbe<S extends z.ZodType>(
  schema: S,
  options: {
    sandboxId: string
    source: string
    args?: readonly string[]
    timeoutMs?: number
    signal?: AbortSignal
  },
): Promise<z.output<S>> {
  const argv = (options.args ?? []).map(shellQuote).join(' ')
  const command = `python3 -c ${shellQuote(options.source)}${argv.length > 0 ? ` ${argv}` : ''}`

  const result = await api.runCommand(
    options.sandboxId,
    {
      command,
      // Guide §5: a command always carries an explicit positive timeout. A probe
      // is small, so it gets a short one — a wedged probe must not hold a lane
      // for the two-minute default.
      timeoutMs: options.timeoutMs ?? 20_000,
    },
    options.signal,
  )

  if (result.exitCode !== 0) {
    throw new ApiError({
      status: 0,
      code: 'upstream_error',
      message:
        result.stderr.trim().split('\n').at(-1) ??
        `The guest probe exited with code ${result.exitCode}.`,
      details: { exitCode: result.exitCode, stderr: result.stderr },
    })
  }

  let payload: unknown
  try {
    payload = JSON.parse(result.stdout) as unknown
  } catch (cause) {
    throw new ApiError({
      status: 0,
      code: 'response_malformed',
      message: 'The guest probe did not return JSON.',
      details: { stdout: result.stdout.slice(0, 2_000) },
      cause,
    })
  }

  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    throw new ApiError({
      status: 0,
      code: 'response_malformed',
      message: 'The guest probe returned JSON in an unexpected shape.',
      details: parsed.error.issues,
    })
  }
  return parsed.data as z.output<S>
}
