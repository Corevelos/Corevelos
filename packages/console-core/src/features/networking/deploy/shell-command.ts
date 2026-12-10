/**
 * Start commands are stored as an argv array (exec form) but people type them
 * the way they would in a terminal. These helpers convert between the two
 * without invoking a shell: quotes group words, and nothing is expanded.
 */

export type ParsedCommand =
  | { ok: true; argv: string[] | undefined }
  | { ok: false; error: string }

/** Parses `npm run start -- --port "8080"` or a JSON array into argv. Empty input means "no override". */
export function parseStartCommand(input: string): ParsedCommand {
  const text = input.trim()
  if (!text) return { ok: true, argv: undefined }
  if (text.startsWith('[')) {
    try {
      const value: unknown = JSON.parse(text)
      if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.length > 0)) {
        return { ok: true, argv: value }
      }
    } catch { /* fall through to the shared error */ }
    return { ok: false, error: 'Use a JSON array of non-empty strings, like ["node", "server.js"].' }
  }
  const argv: string[] = []
  let current: string | undefined
  let quote: '"' | "'" | undefined
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!
    if (quote) {
      if (char === quote) quote = undefined
      else if (char === '\\' && quote === '"' && (text[index + 1] === '"' || text[index + 1] === '\\')) current = (current ?? '') + text[++index]
      else current = (current ?? '') + char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current = current ?? ''
    } else if (/\s/.test(char)) {
      if (current !== undefined) argv.push(current)
      current = undefined
    } else if (char === '\\' && index + 1 < text.length) {
      current = (current ?? '') + text[++index]
    } else {
      current = (current ?? '') + char
    }
  }
  if (quote) return { ok: false, error: `Close the ${quote === '"' ? 'double' : 'single'} quote in the start command.` }
  if (current !== undefined) argv.push(current)
  if (argv.length > 32) return { ok: false, error: 'Use 32 arguments or fewer in the start command.' }
  if (argv.some((part) => part.length === 0)) return { ok: false, error: 'Remove empty quoted arguments from the start command.' }
  return { ok: true, argv }
}

/** Renders argv back into a terminal-style string that `parseStartCommand` reads identically. */
export function formatStartCommand(argv: readonly string[] | undefined): string {
  if (!argv?.length) return ''
  return argv
    .map((part) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `"${part.replace(/(["\\])/g, '\\$1')}"`))
    .join(' ')
}
