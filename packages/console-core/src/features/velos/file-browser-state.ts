import { createContentReadPool } from './content-reader'
import { queryOptions } from '@tanstack/react-query'
import { api } from '../../lib/api/core-endpoints'

export const FILE_BROWSER_MAX_FOLDERS = 12
export const FILE_BROWSER_MAX_DEPTH = 16
export const fileBrowserReads = createContentReadPool(2, 16)
export const fileBrowserKey = (conversationId: string, sandboxId: string) => ['velos', 'workspace', conversationId, sandboxId] as const

export const workspaceDirectoryQuery = (conversationId: string, sandboxId: string, path: string, offset: number) => queryOptions({
  queryKey: [...fileBrowserKey(conversationId, sandboxId), 'directory', path, offset],
  queryFn: ({ signal }) => fileBrowserReads.run(signal, () => api.browseVelosFiles(conversationId, path, offset, signal)),
  gcTime: 0, staleTime: Infinity, retry: false,
})
export const workspacePreviewQuery = (conversationId: string, sandboxId: string, path: string) => queryOptions({
  queryKey: [...fileBrowserKey(conversationId, sandboxId), 'preview', path],
  queryFn: ({ signal }) => fileBrowserReads.run(signal, () => api.previewVelosFile(conversationId, path, signal)),
  gcTime: 0, staleTime: Infinity, retry: false,
})

/** Only live folder disclosures hold leases; unmount/page changes release
 * descendants. No accumulated file contents, directory pages or editor tabs. */
export function createFolderBudget(limit = FILE_BROWSER_MAX_FOLDERS) {
  const open = new Set<string>()
  return {
    acquire(path: string): boolean {
      if (!open.has(path) && open.size >= limit) return false
      open.add(path)
      return true
    },
    release(path: string): void {
      for (const item of open) if (item === path || item.startsWith(path + '/')) open.delete(item)
    },
    size: () => open.size,
  }
}
