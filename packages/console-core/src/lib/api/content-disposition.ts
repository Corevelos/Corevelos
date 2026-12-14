/**
 * Reading a filename back out of `Content-Disposition`.
 *
 * Its own module because it is the one part of a download that is pure, and the
 * part most worth testing: the API sends the guest basename twice, once folded to
 * ASCII and once percent-encoded per RFC 8187, and a browser that saves the wrong
 * one writes `r_sum_.txt` where the guest called the file `résumé.txt`.
 */

/**
 * The best filename the header offers, or `undefined` when it offers none.
 *
 * `filename*` wins whenever it parses, because it is the form that can carry a
 * non-ASCII name; the plain `filename` beside it is the deliberate lossy fallback.
 * A separator or a `..` in either form is dropped rather than sanitised — a header
 * that names a path is not naming a file, and the caller's own fallback is a better
 * answer than a mangled version of an attempt at traversal.
 */
/**
 * Quote-aware parameter tokenizer for RFC 6266 `Content-Disposition` headers.
 * Prevents `; filename*=...` embedded inside a quoted `filename="..."` string
 * from being parsed as a top-level extended filename parameter.
 */
function parseDispositionParams(header: string): ReadonlyMap<string, { value: string; quoted: boolean }> {
  const params = new Map<string, { value: string; quoted: boolean }>()
  let i = 0
  const n = header.length

  // Skip disposition type (everything up to the first unquoted semicolon).
  while (i < n && header[i] !== ';') i += 1

  while (i < n) {
    while (i < n && (header[i] === ';' || header[i] === ' ' || header[i] === '\t')) i += 1
    if (i >= n) break

    const nameStart = i
    while (i < n && header[i] !== '=' && header[i] !== ';') i += 1
    const name = header.slice(nameStart, i).trim().toLowerCase()
    if (i >= n || header[i] !== '=') {
      while (i < n && header[i] !== ';') i += 1
      continue
    }
    i += 1 // skip '='
    while (i < n && (header[i] === ' ' || header[i] === '\t')) i += 1

    let value = ''
    let quoted = false
    if (i < n && header[i] === '"') {
      quoted = true
      i += 1 // skip opening quote
      while (i < n) {
        const ch = header[i]!
        if (ch === '\\' && i + 1 < n) {
          value += header[i + 1]!
          i += 2
          continue
        }
        if (ch === '"') {
          i += 1
          break
        }
        value += ch
        i += 1
      }
      // Advance to next semicolon after closing quote.
      while (i < n && header[i] !== ';') i += 1
    } else {
      const valueStart = i
      while (i < n && header[i] !== ';') i += 1
      value = header.slice(valueStart, i).trim()
    }

    if (name.length > 0 && !params.has(name)) {
      params.set(name, { value, quoted })
    }
  }

  return params
}

export function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined
  const params = parseDispositionParams(header)

  const extended = params.get('filename*')
  if (extended && extended.value.length > 0) {
    const value = extended.value.trim()
    // `charset'language'percent-encoded-value`; the language part is optional and
    // routinely empty, and only UTF-8 and ISO-8859-1 are registered charsets.
    const parts = /^([\w-]*)'([\w-]*)'(.*)$/.exec(value)
    const encoded = parts?.[3] ?? value
    try {
      const decoded = decodeURIComponent(encoded)
      if (isPlainFilename(decoded)) return decoded
    } catch {
      // A malformed percent sequence: fall through to the ASCII form rather than
      // failing a download over a header.
    }
  }

  const plain = params.get('filename')
  if (plain && isPlainFilename(plain.value)) return plain.value

  return undefined
}

/** A name, not a path: no separators, no traversal, no control characters. */
function isPlainFilename(value: string): boolean {
  if (value.length === 0 || value === '.' || value === '..') return false
  if (value.includes('/') || value.includes('\\')) return false
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    // A name a filesystem cannot hold, or one crafted to hide what it is.
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}
