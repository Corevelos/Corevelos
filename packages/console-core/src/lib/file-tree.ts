import type { FileEntry } from '@corevelos/contract'

import { describeError } from './api/errors'
import { dirname, joinPath } from './format'

/**
 * The file explorer's tree, as data.
 *
 * Flattening an expanded tree into rows and deciding which directories are worth
 * listing are both pure functions of (root, expanded set, listings), which is why
 * they live here rather than inside the component that draws them: they carry the
 * two behaviours worth testing — a collapsed ancestor hides its children from the
 * fetch list, and a directory that failed or is still loading occupies exactly one
 * row so the virtualiser never sees a gap.
 */

export type Row =
  | { id: string; kind: 'entry'; path: string; parent: string; entry: FileEntry; depth: number }
  | { id: string; kind: 'pending'; path: string; depth: number }
  | { id: string; kind: 'empty'; path: string; depth: number }
  | { id: string; kind: 'error'; path: string; depth: number; title: string; hint?: string }

/**
 * What `buildRows` needs from a directory's query state, structurally.
 *
 * Deliberately not `DirectoryState` from the hooks module: importing that would drag
 * TanStack Query and the API client in behind it, and none of this logic needs them.
 */
export interface DirectoryLike {
  isPending: boolean
  error?: unknown
  listing?: { entries: readonly FileEntry[] } | undefined
}

/**
 * Which directories to list: the ones expanded *and* reachable from the root.
 *
 * A path under a collapsed ancestor is deliberately dropped. Its rows are not on
 * screen, so listing it would spend a request on nothing and — worse — refetch on
 * every invalidation for the rest of the session.
 *
 * Sorting by length puts every parent before its children, because a child path is
 * always the longer string.
 */
export function reachableDirectories(root: string, expanded: ReadonlySet<string>): string[] {
  const reachable = new Set<string>([root])
  const candidates = [...expanded]
    .filter((path) => path !== root)
    .sort((left, right) => left.length - right.length)
  for (const path of candidates) {
    if (reachable.has(dirname(path))) reachable.add(path)
  }
  return [...reachable]
}

/** Depth-first flatten of the expanded tree into the rows the virtualiser draws. */
export function buildRows(
  root: string,
  expanded: ReadonlySet<string>,
  listings: ReadonlyMap<string, DirectoryLike>,
): Row[] {
  const rows: Row[] = []

  const walk = (path: string, depth: number): void => {
    const state = listings.get(path)
    if (state === undefined || state.isPending) {
      rows.push({ id: `${path}#pending`, kind: 'pending', path, depth })
      return
    }
    if (state.error !== null && state.error !== undefined) {
      const { title, hint } = describeError(state.error)
      rows.push({ id: `${path}#error`, kind: 'error', path, depth, title, hint })
      return
    }

    const entries = state.listing?.entries ?? []
    if (entries.length === 0) {
      rows.push({ id: `${path}#empty`, kind: 'empty', path, depth })
      return
    }

    for (const entry of entries) {
      const childPath = joinPath(path, entry.name)
      rows.push({ id: childPath, kind: 'entry', path: childPath, parent: path, entry, depth })
      if (entry.type === 'dir' && expanded.has(childPath)) walk(childPath, depth + 1)
    }
  }

  walk(root, 0)
  return rows
}

/**
 * Encodes a guest path into a safe Monaco model URI so `#`, `?`, `%`, or spaces in
 * filenames never truncate or collide model identities.
 */
export function buildGuestEditorModelUri(sandboxId: string, path: string): string {
  const encodedPath = path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  const normalizedPath = encodedPath.startsWith('/') ? encodedPath : `/${encodedPath}`
  return `guest://${encodeURIComponent(sandboxId)}${normalizedPath}`
}
