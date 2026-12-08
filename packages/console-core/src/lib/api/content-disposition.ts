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
export function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined

  const extended = /;\s*filename\*\s*=\s*([^;]+)/i.exec(header)
  if (extended?.[1]) {
    const value = extended[1].trim()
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

  const quoted = /;\s*filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(header)
  if (quoted?.[1] !== undefined) {
    const unescaped = quoted[1].replace(/\\(.)/g, '$1')
    if (isPlainFilename(unescaped)) return unescaped
  }

  const bare = /;\s*filename\s*=\s*([^;"\s]+)/i.exec(header)
  if (bare?.[1] && isPlainFilename(bare[1])) return bare[1]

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
