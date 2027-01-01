/**
 * Small, linear-time string normalizers used on hot paths.
 *
 * These replace anchored/backtracking regular expressions that CodeQL flags as
 * polynomial ReDoS possibilities when applied to untrusted or environment input.
 */

function isAsciiAlphaNumeric(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122)
}

function isAsciiLowerAlphaNumericOrHyphen(code: number): boolean {
  return isAsciiAlphaNumeric(code) || code === 45
}

/** Removes trailing `/` characters without a regular expression. */
export function stripTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1
  return end === value.length ? value : value.slice(0, end)
}

/** Removes leading `/` characters without a regular expression. */
export function stripLeadingSlashes(value: string): string {
  let start = 0
  while (start < value.length && value.charCodeAt(start) === 47) start += 1
  return start === 0 ? value : value.slice(start)
}

/** Removes leading and trailing `/` characters without a regular expression. */
export function stripLeadingTrailingSlashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) === 47) start += 1
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1
  return start === 0 && end === value.length ? value : value.slice(start, end)
}

/** Removes trailing occurrences of a single character code without a regular expression. */
export function stripTrailingChar(value: string, code: number): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === code) end -= 1
  return end === value.length ? value : value.slice(0, end)
}

/** Removes leading and trailing occurrences of a single character code without a regular expression. */
export function stripLeadingTrailingChar(value: string, code: number): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) === code) start += 1
  while (end > start && value.charCodeAt(end - 1) === code) end -= 1
  return start === 0 && end === value.length ? value : value.slice(start, end)
}

/**
 * Lowercase ASCII slug preserving existing hyphens (invalid characters map to a
 * single `-` replacement, leading/trailing hyphens are trimmed). Linear time.
 */
export function slugifyPreservingHyphens(value: string, maxLength?: number): string {
  const input = value.toLowerCase()
  let out = ''
  let previousReplacement = false
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (isAsciiLowerAlphaNumericOrHyphen(code)) {
      out += input[i]
      previousReplacement = false
    } else if (!previousReplacement) {
      out += '-'
      previousReplacement = true
    }
  }
  let start = 0
  let end = out.length
  while (start < end && out.charCodeAt(start) === 45) start += 1
  while (end > start && out.charCodeAt(end - 1) === 45) end -= 1
  out = out.slice(start, end)
  if (maxLength !== undefined) {
    out = out.slice(0, maxLength)
    let trimmedEnd = out.length
    while (trimmedEnd > 0 && out.charCodeAt(trimmedEnd - 1) === 45) trimmedEnd -= 1
    out = out.slice(0, trimmedEnd)
  }
  return out
}

/**
 * Lowercase ASCII slug replacing any run of non-alphanumeric characters
 * (including hyphens) with a single `-`. Linear time.
 */
export function slugifyCollapsing(value: string, maxLength?: number): string {
  const input = value.toLowerCase()
  let out = ''
  let lastWasDash = false
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (isAsciiAlphaNumeric(code)) {
      out += input[i]
      lastWasDash = false
    } else if (!lastWasDash && out.length > 0) {
      out += '-'
      lastWasDash = true
    }
  }
  if (out.endsWith('-')) out = out.slice(0, -1)
  if (maxLength !== undefined) {
    out = out.slice(0, maxLength)
    while (out.endsWith('-')) out = out.slice(0, -1)
  }
  return out
}
