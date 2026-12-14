import { DockerContextPathSchema, DOCKER_TEMPLATE_CHUNK_BYTES, DOCKER_TEMPLATE_MAX_BYTES, PrepareDockerTemplateBodySchema, type PrepareDockerTemplateBody } from '@corevelos/contract'

export interface DockerInputFile { path: string; file: Blob; executable?: boolean }

function isExcludedDockerPath(path: string): boolean {
  return path.split('/').some(
    (part) =>
      ['.git', '.hg', '.svn', 'node_modules', '.aws', '.ssh', '.gnupg'].includes(part) ||
      (/^\.env(?:\.|$)/.test(part) && !['.env.example', '.env.sample', '.env.template'].includes(part)),
  )
}

/** Folder pickers include the selected directory's name; Docker needs its contents. */
export function dockerContextFiles(files: readonly { name: string; webkitRelativePath?: string; size: number }[], folder: boolean): { paths: string[]; excluded: string[] } {
  const paths: string[] = [], excluded: string[] = []
  for (const file of files) {
    const original = folder ? (file.webkitRelativePath || file.name) : file.name
    const path = folder && original.includes('/') ? original.slice(original.indexOf('/') + 1) : original
    if (isExcludedDockerPath(path)) {
      excluded.push(path)
      continue
    }
    DockerContextPathSchema.parse(path)
    paths.push(path)
  }
  if (new Set(paths).size !== paths.length) throw new Error('Selected files have duplicate paths.')
  if (paths.length > 2000) throw new Error('Select at most 2000 context files.')
  return { paths, excluded }
}

export async function dockerInputManifest(source: PrepareDockerTemplateBody['source'], files: readonly DockerInputFile[], options: { dockerfile: string; image: string; chunkBytes: number; signal?: AbortSignal; progress?: (bytes: number, total: number) => void }): Promise<PrepareDockerTemplateBody> {
  const total = files.reduce((size, entry) => size + entry.file.size, 0)
  if (total > DOCKER_TEMPLATE_MAX_BYTES) throw new Error('Selected inputs exceed the 2 GiB limit. The machine also needs space for extracted image layers and build cache.')
  const chunkBytes = Math.min(DOCKER_TEMPLATE_CHUNK_BYTES, options.chunkBytes)
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1) throw new Error('This deployment reported an invalid upload limit.')
  if (files.length > 2000 || files.reduce((sum, input) => sum + Math.ceil(input.file.size / chunkBytes), 0) > 4096) throw new Error('Selected inputs exceed the 2000-file or 4096-chunk limit for this deployment.')
  const entries: PrepareDockerTemplateBody['files'] = []
  let hashed = 0
  for (const input of files) {
    const chunks: PrepareDockerTemplateBody['files'][number]['chunks'] = []
    for (let offset = 0; offset < input.file.size; offset += chunkBytes) {
      options.signal?.throwIfAborted()
      const bytes = await input.file.slice(offset, offset + chunkBytes).arrayBuffer()
      const digest = await crypto.subtle.digest('SHA-256', bytes)
      chunks.push({ bytes: bytes.byteLength, sha256: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') })
      hashed += bytes.byteLength; options.progress?.(hashed, total)
    }
    entries.push({ path: input.path, chunks, executable: input.executable ?? false })
  }
  return PrepareDockerTemplateBodySchema.parse({ source, files: entries, reviewed: true, dockerfile: options.dockerfile, ...(options.image.trim() ? { image: options.image.trim() } : {}) })
}
