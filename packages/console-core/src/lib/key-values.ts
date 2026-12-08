/**
 * `KEY=value` text, as the API's `Record<string, string>` fields want it.
 *
 * A textarea rather than a repeating pair of inputs because these lists are pasted far
 * more often than they are typed, and a paste has to survive the trip. Shared between
 * every form that takes one so a rule learned in one place holds in all of them.
 */

export interface KeyValueResult {
  values?: Record<string, string>
  /** Set on the first unusable line, named verbatim so it can be found and fixed. */
  error?: string
}

/** `KEY=value` per line, `#` comments allowed, blank lines ignored. */
export function parseKeyValues(text: string): KeyValueResult {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))

  if (lines.length === 0) return {}

  const values: Record<string, string> = {}
  for (const line of lines) {
    const separator = line.indexOf('=')
    if (separator <= 0) return { error: `“${line}” is not KEY=value.` }
    const key = line.slice(0, separator).trim()
    if (key.length === 0) return { error: 'A key cannot be empty.' }
    values[key] = line.slice(separator + 1).trim()
  }
  return { values }
}

/**
 * One item per line, blanks dropped.
 *
 * Used for `command` and `args`, which are argv arrays: splitting on spaces instead
 * would quietly break the first argument that contains one.
 */
export function parseLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

/** Comma- or space-separated port numbers. Returns the first unparseable token. */
export function parsePorts(text: string): { ports?: number[]; error?: string } {
  const tokens = text
    .split(/[,\s]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
  if (tokens.length === 0) return {}

  const ports: number[] = []
  for (const token of tokens) {
    const port = Number(token)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { error: `“${token}” is not a port between 1 and 65535.` }
    }
    ports.push(port)
  }
  return { ports }
}
