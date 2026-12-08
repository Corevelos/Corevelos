import { z } from 'zod'

import type { FileEntry } from '@corevelos/contract'

import { api } from '../api/core-endpoints'

import { runJsonProbe } from './probe'

/**
 * Browsing the guest filesystem.
 *
 * Every operation here is a real route on the control plane, which is why the entries
 * carry mode bits, owner and group: they come from envd's `Stat`, not from anything
 * this transport inferred. The one exception is `roots()` — there is no route that
 * reports a guest's working and home directories, so that stays a probe, and it is
 * the only exec the file tree costs for the whole life of a sandbox.
 *
 * The interface remains the seam. It is what let this file move from an exec-per-
 * expansion probe to the native listing route without a component changing, and it
 * is what would let a future streaming or watch-based implementation do the same.
 */

/**
 * A directory as the console consumes it.
 *
 * `FileEntry` comes from the contract rather than being redeclared: the fields are
 * the API's, and a local copy would drift the first time envd reported one more.
 */
export interface DirectoryListing {
  readonly path: string
  readonly entries: readonly FileEntry[]
}

/**
 * Where the guest's filesystem starts, as far as the operator is concerned.
 *
 * `cwd` is the directory a command with no `cwd` runs in — the template's default —
 * so it is the correct place for a file tree to open. Hard-coding `/home/user` would
 * be a guess about an image this console does not own, and a guess that shows an
 * error instead of a tree on any template that differs.
 */
const GuestRootsSchema = z.object({ cwd: z.string(), home: z.string() })

export type GuestRoots = z.infer<typeof GuestRootsSchema>

export interface FileSystemTransport {
  readonly kind: 'probe' | 'native'
  /** One exec, cached for the life of the sandbox: neither path can change. */
  roots(sandboxId: string, signal?: AbortSignal): Promise<GuestRoots>
  listDirectory(sandboxId: string, path: string, signal?: AbortSignal): Promise<DirectoryListing>
  readFile(sandboxId: string, path: string, signal?: AbortSignal): Promise<string>
  writeFile(sandboxId: string, path: string, content: string, signal?: AbortSignal): Promise<number>
  /** 404s on a missing path — `exists` is the way to ask without catching. */
  info(sandboxId: string, path: string, signal?: AbortSignal): Promise<FileEntry>
  exists(sandboxId: string, path: string, signal?: AbortSignal): Promise<boolean>
  /** Resolves `false` when the directory was already there; the call still succeeded. */
  makeDirectory(sandboxId: string, path: string, signal?: AbortSignal): Promise<boolean>
  /** Answers with the entry at its new path, so a tree can update without re-listing. */
  move(sandboxId: string, from: string, to: string, signal?: AbortSignal): Promise<FileEntry>
  remove(sandboxId: string, path: string, signal?: AbortSignal): Promise<void>
}

const ROOTS_PROBE = `
import json, os
print(json.dumps({"cwd": os.getcwd(), "home": os.path.expanduser("~")}))
`.trim()

/**
 * Directories first, then case-insensitively by name.
 *
 * Sorted here rather than in a component because it is a property of a listing, not
 * of one view of it, and because envd returns entries in directory order — which is
 * to say, in no order a person would recognise.
 */
function sortEntries(entries: readonly FileEntry[]): readonly FileEntry[] {
  return [...entries].sort((left, right) => {
    const leftDir = left.type === 'dir' ? 0 : 1
    const rightDir = right.type === 'dir' ? 0 : 1
    if (leftDir !== rightDir) return leftDir - rightDir
    return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' })
  })
}

class NativeFileSystemTransport implements FileSystemTransport {
  readonly kind = 'native' as const

  async roots(sandboxId: string, signal?: AbortSignal): Promise<GuestRoots> {
    return runJsonProbe(GuestRootsSchema, { sandboxId, source: ROOTS_PROBE, signal })
  }

  /**
   * `depth: 1`. The route accepts up to 5, and the tree deliberately does not use it:
   * each expanded directory owns its own query, so a recursive listing would fetch
   * entries no row is mounted to show and hold them under a key nothing invalidates.
   */
  async listDirectory(
    sandboxId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<DirectoryListing> {
    const response = await api.listFiles(sandboxId, { path, depth: 1 }, signal)
    return { path: response.path, entries: sortEntries(response.entries) }
  }

  async readFile(sandboxId: string, path: string, signal?: AbortSignal): Promise<string> {
    const response = await api.readFile(sandboxId, path, signal)
    return response.content
  }

  /** Returns the byte count the guest actually wrote, not the string length. */
  async writeFile(
    sandboxId: string,
    path: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<number> {
    const response = await api.writeFile(sandboxId, { path, content }, signal)
    return response.bytesWritten
  }

  async info(sandboxId: string, path: string, signal?: AbortSignal): Promise<FileEntry> {
    return api.fileInfo(sandboxId, path, signal)
  }

  async exists(sandboxId: string, path: string, signal?: AbortSignal): Promise<boolean> {
    const response = await api.fileExists(sandboxId, path, signal)
    return response.exists
  }

  async makeDirectory(sandboxId: string, path: string, signal?: AbortSignal): Promise<boolean> {
    const response = await api.makeDirectory(sandboxId, { path }, signal)
    return response.created
  }

  async move(
    sandboxId: string,
    from: string,
    to: string,
    signal?: AbortSignal,
  ): Promise<FileEntry> {
    const response = await api.moveFile(sandboxId, { from, to }, signal)
    return response.entry
  }

  async remove(sandboxId: string, path: string, signal?: AbortSignal): Promise<void> {
    await api.removeFile(sandboxId, path, signal)
  }
}

/**
 * The single instance the app uses. Swapping the implementation is a one-line
 * change here; nothing else imports the class.
 */
export const fileSystemTransport: FileSystemTransport = new NativeFileSystemTransport()
