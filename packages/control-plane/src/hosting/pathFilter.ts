/**
 * Monorepo build-path filters for GitHub-triggered deployments.
 *
 * A source can declare repository-relative globs:
 * - `buildPaths` — when non-empty, only changed files matching one of these
 *   patterns trigger a deployment.
 * - `ignoredPaths` — changed files matching one of these never trigger a
 *   deployment, even when they also match a `buildPaths` pattern.
 *
 * Supported wildcards follow the common PaaS filter syntax, evaluated with
 * linear-time dynamic programming (never a backtracking regex over
 * repository-controlled file paths):
 * - `?` one character within a segment
 * - `*` zero or more characters within one path segment
 * - `**` as a complete path segment: zero or more path segments
 * - `[abc]` / `[!abc]` / `[^abc]` / `[a-z]` character classes
 *
 * Paths and patterns are matched case-sensitively with `/` separators.
 */
import { hostedPathPatternError } from '@corevelos/contract'
import { badRequest } from '../errors.js'

export interface HostedPathFilters {
  readonly buildPaths: readonly string[]
  readonly ignoredPaths: readonly string[]
}

type SegmentToken =
  | { kind: 'star' }
  | { kind: 'any' }
  | { kind: 'literal'; code: number }
  | { kind: 'class'; negated: boolean; ranges: readonly [number, number][] }

type PathComponent =
  | { kind: 'globstar' }
  | { kind: 'segment'; tokens: readonly SegmentToken[] }

export interface CompiledHostedPathPattern {
  readonly pattern: string
  test(path: string): boolean
}

function tokenizeSegment(segment: string): SegmentToken[] {
  const tokens: SegmentToken[] = []
  for (let index = 0; index < segment.length; index += 1) {
    const character = segment[index]!
    if (character === '*') {
      tokens.push({ kind: 'star' })
      continue
    }
    if (character === '?') {
      tokens.push({ kind: 'any' })
      continue
    }
    if (character === '[') {
      const close = segment.indexOf(']', index + 1)
      let body = segment.slice(index + 1, close)
      let negated = false
      if (body[0] === '!' || body[0] === '^') {
        negated = true
        body = body.slice(1)
      }
      const ranges: Array<[number, number]> = []
      for (let at = 0; at < body.length; at += 1) {
        const start = body.charCodeAt(at)
        if (at + 2 < body.length && body[at + 1] === '-') {
          ranges.push([start, body.charCodeAt(at + 2)])
          at += 2
        } else {
          ranges.push([start, start])
        }
      }
      tokens.push({ kind: 'class', negated, ranges })
      index = close
      continue
    }
    tokens.push({ kind: 'literal', code: segment.charCodeAt(index) })
  }
  return tokens
}

function tokenMatches(token: SegmentToken, code: number): boolean {
  switch (token.kind) {
    case 'star':
      return true
    case 'any':
      return true
    case 'literal':
      return token.code === code
    case 'class': {
      let matched = false
      for (const [low, high] of token.ranges) {
        if (code >= low && code <= high) {
          matched = true
          break
        }
      }
      return token.negated ? !matched : matched
    }
  }
}

/** O(tokens × characters) wildcard match for one path segment. */
function matchSegment(tokens: readonly SegmentToken[], text: string): boolean {
  const length = text.length
  let previous = new Uint8Array(length + 1)
  previous[0] = 1
  for (const token of tokens) {
    const current = new Uint8Array(length + 1)
    if (token.kind === 'star') {
      current[0] = previous[0]!
      for (let index = 1; index <= length; index += 1) {
        current[index] = previous[index]! === 1 || current[index - 1]! === 1 ? 1 : 0
      }
    } else {
      for (let index = 1; index <= length; index += 1) {
        if (previous[index - 1]! === 1 && tokenMatches(token, text.charCodeAt(index - 1))) {
          current[index] = 1
        }
      }
    }
    previous = current
  }
  return previous[length] === 1
}

function compilePattern(pattern: string): { source: string; components: PathComponent[] } {
  const normalized = pattern.trim()
  const validationError = hostedPathPatternError(normalized)
  if (validationError) throw badRequest(`Invalid build path pattern "${pattern}": ${validationError}`)
  const components: PathComponent[] = normalized.split('/').map(component =>
    component === '**'
      ? { kind: 'globstar' as const }
      : { kind: 'segment' as const, tokens: tokenizeSegment(component) })
  return { source: normalized, components }
}

function matchComponents(components: readonly PathComponent[], path: string): boolean {
  const segments = path.split('/')
  let matches = new Uint8Array(segments.length + 1)
  matches[0] = 1
  for (const component of components) {
    const next = new Uint8Array(segments.length + 1)
    if (component.kind === 'globstar') {
      // `**` matches zero segments (copy current), then one or more by
      // extending an already-matched prefix left to right.
      for (let count = 0; count <= segments.length; count += 1) {
        if (matches[count]! === 1) next[count] = 1
        else if (count > 0 && next[count - 1]! === 1) next[count] = 1
      }
    } else {
      for (let count = 1; count <= segments.length; count += 1) {
        if (matches[count - 1]! === 1 && matchSegment(component.tokens, segments[count - 1]!)) {
          next[count] = 1
        }
      }
    }
    matches = next
  }
  return matches[segments.length] === 1
}

/**
 * Compiles one repository-relative glob to a reusable matcher. Throws a 400
 * `bad_request` AppError for an invalid pattern so both the API schema and
 * direct service callers reject the same inputs.
 */
export function compileHostedPathPattern(pattern: string): CompiledHostedPathPattern {
  const { source, components } = compilePattern(pattern)
  return {
    pattern: source,
    test: (path: string) => matchComponents(components, path),
  }
}

/** Validates and compiles a filter set once, so a push evaluates every file cheaply. */
export function compileHostedPathFilters(filters: HostedPathFilters): {
  includes: CompiledHostedPathPattern[]
  ignores: CompiledHostedPathPattern[]
} {
  return {
    includes: filters.buildPaths.map(compileHostedPathPattern),
    ignores: filters.ignoredPaths.map(compileHostedPathPattern),
  }
}

/** True when the source narrows which file changes trigger a deployment. */
export function hasHostedPathFilters(filters: HostedPathFilters): boolean {
  return filters.buildPaths.length > 0 || filters.ignoredPaths.length > 0
}

/**
 * Decides whether a set of changed repository paths should trigger a
 * deployment for a source with these filters.
 *
 * - No filters configured: every push (even an empty one) triggers.
 * - With filters configured: at least one changed file must match an included
 *   pattern (when includes exist) and must not match any ignored pattern.
 *   Ignored paths always win over included paths.
 */
export function matchesHostedPathFilters(
  files: readonly string[],
  filters: HostedPathFilters,
  compiled?: ReturnType<typeof compileHostedPathFilters>,
): boolean {
  if (!hasHostedPathFilters(filters)) return true
  const { includes, ignores } = compiled ?? compileHostedPathFilters(filters)
  return files.some(file => {
    if (ignores.some(pattern => pattern.test(file))) return false
    if (includes.length > 0) return includes.some(pattern => pattern.test(file))
    return true
  })
}

/**
 * Changed file paths from a GitHub push payload's `commits[]` entries.
 *
 * Returns `undefined` when the payload does not carry a complete file list
 * (the push has no commit list or GitHub truncated it), so callers can
 * fail open and deploy rather than silently skipping work. An explicitly
 * empty list means the push changed no files.
 */
export function changedPathsFromPushPayload(payload: {
  commits?: readonly {
    added?: readonly string[]
    modified?: readonly string[]
    removed?: readonly string[]
  }[]
  size?: number
  distinct_size?: number
}): string[] | undefined {
  if (!Array.isArray(payload.commits)) return undefined
  if (typeof payload.size === 'number' && payload.size > payload.commits.length) return undefined
  const files = new Set<string>()
  for (const commit of payload.commits) {
    for (const path of commit.added ?? []) files.add(path)
    for (const path of commit.modified ?? []) files.add(path)
    for (const path of commit.removed ?? []) files.add(path)
  }
  return [...files]
}

/**
 * Changed file paths from GitHub's pull-request files API. Renames include
 * both the new and previous path so a filter that names either path matches.
 */
export function changedPathsFromPullRequestFiles(files: readonly {
  filename: string
  previous_filename?: string | null
}[]): string[] {
  const paths = new Set<string>()
  for (const file of files) {
    if (file.filename) paths.add(file.filename)
    if (file.previous_filename) paths.add(file.previous_filename)
  }
  return [...paths]
}
