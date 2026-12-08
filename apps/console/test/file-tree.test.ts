import type { FileEntry } from '@corevelos/contract'
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildRows, reachableDirectories, type DirectoryLike } from '@corevelos/console-core/lib/file-tree'

/**
 * The tree, as data.
 *
 * Two behaviours matter enough to pin. A directory under a collapsed ancestor must not
 * be listed: it is off screen, so a request for it is spent on nothing and then
 * repeated on every invalidation for the rest of the session. And every directory must
 * produce exactly one row whatever state it is in — loading, failed, empty — because
 * the virtualiser measures rows, and a directory that produced none would silently
 * collapse into its parent.
 */

/** Only the fields the row builder reads. */
function entry(name: string, type: FileEntry['type']): FileEntry {
  return { name, type } as unknown as FileEntry
}

function listing(...entries: FileEntry[]): DirectoryLike {
  return { isPending: false, error: null, listing: { entries } }
}

test('a collapsed ancestor hides its children from the fetch list', () => {
  const expanded = new Set(['/home/user', '/home/user/src', '/home/user/src/deep', '/tmp/elsewhere'])
  const reachable = reachableDirectories('/home/user', expanded)
  assert.deepEqual([...reachable].sort(), ['/home/user', '/home/user/src', '/home/user/src/deep'])

  const collapsedMiddle = new Set(['/home/user', '/home/user/src/deep'])
  assert.deepEqual(reachableDirectories('/home/user', collapsedMiddle), ['/home/user'])
})

test('the root is always listed, even with nothing expanded', () => {
  assert.deepEqual(reachableDirectories('/home/user', new Set()), ['/home/user'])
})

test('rows are depth-first, and only expanded directories descend', () => {
  const listings = new Map<string, DirectoryLike>([
    ['/home/user', listing(entry('src', 'dir'), entry('notes.md', 'file'))],
    ['/home/user/src', listing(entry('main.py', 'file'))],
  ])
  const rows = buildRows('/home/user', new Set(['/home/user', '/home/user/src']), listings)
  assert.deepEqual(
    rows.map((row) => [row.path, row.depth]),
    [
      ['/home/user/src', 0],
      ['/home/user/src/main.py', 1],
      ['/home/user/notes.md', 0],
    ],
  )

  const collapsed = buildRows('/home/user', new Set(['/home/user']), listings)
  assert.deepEqual(collapsed.map((row) => row.path), ['/home/user/src', '/home/user/notes.md'])
})

test('a loading, failed or empty directory each occupy exactly one row', () => {
  const listings = new Map<string, DirectoryLike>([
    ['/root', listing(entry('a', 'dir'), entry('b', 'dir'), entry('c', 'dir'))],
    ['/root/a', { isPending: true }],
    ['/root/b', { isPending: false, error: new Error('permission denied') }],
    ['/root/c', listing()],
  ])
  const expanded = new Set(['/root', '/root/a', '/root/b', '/root/c'])
  const rows = buildRows('/root', expanded, listings)
  const kinds = rows.map((row) => `${row.path}:${row.kind}`)
  assert.deepEqual(kinds, [
    '/root/a:entry',
    '/root/a:pending',
    '/root/b:entry',
    '/root/b:error',
    '/root/c:entry',
    '/root/c:empty',
  ])
  const failure = rows.find((row) => row.kind === 'error')
  assert.ok(failure !== undefined && failure.kind === 'error')
  assert.ok(failure.title.length > 0, 'a failed listing must say something')
})

test('a directory nobody has asked for yet reads as pending, not as empty', () => {
  const rows = buildRows('/root', new Set(['/root']), new Map())
  assert.deepEqual(rows.map((row) => row.kind), ['pending'])
})

test('row ids are unique, which is what the virtualiser keys on', () => {
  const listings = new Map<string, DirectoryLike>([
    ['/root', listing(entry('a', 'dir'), entry('b', 'file'))],
    ['/root/a', listing(entry('b', 'file'))],
  ])
  const rows = buildRows('/root', new Set(['/root', '/root/a']), listings)
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length)
})

test('an entry envd could not classify is still a row, and never descends', () => {
  const listings = new Map<string, DirectoryLike>([
    ['/root', listing(entry('mystery', undefined))],
  ])
  const rows = buildRows('/root', new Set(['/root', '/root/mystery']), listings)
  assert.deepEqual(rows.map((row) => `${row.path}:${row.kind}`), ['/root/mystery:entry'])
})
