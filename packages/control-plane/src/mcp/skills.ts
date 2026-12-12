/**
 * SEP-2640 (`io.modelcontextprotocol/skills`) Agent Skills loader and MCP registration.
 *
 * Loads canonical Agent Skills directories (`<skill-name>/SKILL.md` + supporting files),
 * parses YAML frontmatter verbatim, computes exact raw UTF-8 byte lengths and lowercase
 * `sha256:{hex}` digests, registers every skill file under `skill://<name>/<path>` for
 * `resources/read`, and implements `skills/list` and `skills/get` with exact manifest parity.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProtocolError, ProtocolErrorCode, type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

export const MCP_SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills'
export const DEFAULT_SKILLS_TTL_MS = 300_000
export const MAX_RESOURCES_PER_SKILL = 512
export const MAX_BYTES_PER_SKILL = 16 * 1024 * 1024

const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/

export interface SkillResourceManifest {
  readonly uri: string
  readonly digest: string
  readonly size: number
}

export interface SkillFrontmatter {
  readonly name: string
  readonly description: string
  readonly [key: string]: unknown
}

export interface SkillManifest {
  readonly uri: string
  readonly frontmatter: SkillFrontmatter
  readonly resources: readonly SkillResourceManifest[]
}

export interface SkillFileEntry {
  readonly skillName: string
  readonly relativePath: string
  readonly uri: string
  readonly mimeType: string
  readonly bytes: Buffer
  readonly text: string
  readonly size: number
  readonly digest: string
}

export interface LoadedSkill {
  readonly name: string
  readonly manifest: SkillManifest
  readonly files: readonly SkillFileEntry[]
}

export interface SkillCatalog {
  readonly rootDir: string
  readonly skills: readonly LoadedSkill[]
  readonly byUri: ReadonlyMap<string, LoadedSkill>
  readonly byName: ReadonlyMap<string, LoadedSkill>
  readonly filesByUri: ReadonlyMap<string, SkillFileEntry>
}

export interface RegisterMcpSkillsOptions {
  readonly ttlMs?: number
  readonly cacheScope?: 'public' | 'private'
  readonly pageSize?: number
}

const MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.sh': 'text/x-shellscript',
  '.bash': 'text/x-shellscript',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.py': 'text/x-python',
  '.ts': 'text/typescript',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
}

function inferMimeType(relativePath: string): string {
  return MIME_BY_EXT[extname(relativePath).toLowerCase()] ?? 'text/plain'
}

function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return JSON.parse(trimmed)
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null') return null
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed)
  return trimmed
}

/**
 * Parses YAML frontmatter at the start of a `SKILL.md` file verbatim into a JSON object.
 * Supports scalar strings, quoted strings, folded/literal blocks (`>` / `|`), and nested
 * 2-space-indented string maps (`metadata:`).
 */
export function parseSkillFrontmatter(content: string): { frontmatter: SkillFrontmatter; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
  if (!match) {
    throw new Error('SKILL.md must start with YAML frontmatter delimited by ---')
  }
  const lines = match[1]!.split(/\r?\n/)
  const rawObj: Record<string, unknown> = {}

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim() || line.trim().startsWith('#')) {
      i++
      continue
    }
    const keyMatch = /^([A-Za-z0-9_-]+):(.*)$/.exec(line)
    if (!keyMatch) {
      throw new Error(`Invalid YAML frontmatter line ${i + 2}: ${line}`)
    }
    const key = keyMatch[1]!
    const rest = keyMatch[2]!.trim()

    if (rest === '|' || rest === '>') {
      const folded = rest === '>'
      i++
      const blockLines: string[] = []
      while (i < lines.length && (lines[i]!.startsWith('  ') || lines[i]!.trim() === '')) {
        blockLines.push(lines[i]!.startsWith('  ') ? lines[i]!.slice(2) : '')
        i++
      }
      rawObj[key] = folded ? blockLines.join(' ').trim() : blockLines.join('\n').trimEnd()
      continue
    }

    if (rest === '') {
      i++
      const nested: Record<string, unknown> = {}
      while (i < lines.length) {
        const sub = lines[i]!
        if (!sub.trim() || sub.trim().startsWith('#')) {
          i++
          continue
        }
        if (!sub.startsWith('  ')) break
        const subMatch = /^  ([A-Za-z0-9_.-]+):(.*)$/.exec(sub)
        if (!subMatch) {
          throw new Error(`Invalid nested YAML frontmatter line ${i + 2}: ${sub}`)
        }
        nested[subMatch[1]!] = parseYamlScalar(subMatch[2]!)
        i++
      }
      rawObj[key] = nested
      continue
    }

    rawObj[key] = parseYamlScalar(rest)
    i++
  }

  if (typeof rawObj.name !== 'string' || !rawObj.name.trim()) {
    throw new Error("SKILL.md frontmatter missing required string 'name'")
  }
  if (typeof rawObj.description !== 'string' || !rawObj.description.trim()) {
    throw new Error("SKILL.md frontmatter missing required string 'description'")
  }

  return {
    frontmatter: rawObj as SkillFrontmatter,
    body: content.slice(match[0].length),
  }
}

function walkRelativeFiles(dir: string, prefix = ''): string[] {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  const out: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkRelativeFiles(full, rel))
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
  return out
}

export function loadSkillCatalog(skillsRootDir: string): SkillCatalog {
  if (!existsSync(skillsRootDir)) {
    throw new Error(`Skills directory not found: ${skillsRootDir}`)
  }

  const skillDirs = readdirSync(skillsRootDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))

  const skills: LoadedSkill[] = []
  const byUri = new Map<string, LoadedSkill>()
  const byName = new Map<string, LoadedSkill>()
  const filesByUri = new Map<string, SkillFileEntry>()

  for (const dirName of skillDirs) {
    if (dirName.length > 64 || !SKILL_NAME_RE.test(dirName)) {
      throw new Error(`Invalid skill directory name '${dirName}'`)
    }
    const skillDir = join(skillsRootDir, dirName)
    const relPaths = walkRelativeFiles(skillDir)
    if (!relPaths.includes('SKILL.md')) {
      throw new Error(`Skill directory '${dirName}' is missing SKILL.md`)
    }

    // Place SKILL.md first, then all supporting files in sorted POSIX order.
    const orderedPaths = ['SKILL.md', ...relPaths.filter((p) => p !== 'SKILL.md')]
    if (orderedPaths.length > MAX_RESOURCES_PER_SKILL) {
      throw new Error(`Skill '${dirName}' exceeds SEP-2640 resource limit (${MAX_RESOURCES_PER_SKILL})`)
    }

    let totalBytes = 0
    const files: SkillFileEntry[] = []
    for (const relPath of orderedPaths) {
      const fullPath = join(skillDir, relPath)
      const bytes = readFileSync(fullPath)
      const size = bytes.byteLength
      totalBytes += size
      if (totalBytes > MAX_BYTES_PER_SKILL) {
        throw new Error(`Skill '${dirName}' exceeds SEP-2640 size limit (${MAX_BYTES_PER_SKILL} bytes)`)
      }
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
      const uri = `skill://${dirName}/${relPath}`
      const text = bytes.toString('utf8')
      const entry: SkillFileEntry = {
        skillName: dirName,
        relativePath: relPath,
        uri,
        mimeType: inferMimeType(relPath),
        bytes,
        text,
        size,
        digest,
      }
      files.push(entry)
      filesByUri.set(uri, entry)
    }

    const skillMdFile = files[0]!
    const { frontmatter } = parseSkillFrontmatter(skillMdFile.text)
    if (frontmatter.name !== dirName) {
      throw new Error(`Skill '${dirName}' frontmatter name '${frontmatter.name}' does not match directory name`)
    }

    const manifest: SkillManifest = {
      uri: skillMdFile.uri,
      frontmatter,
      resources: files.map((file) => ({
        uri: file.uri,
        digest: file.digest,
        size: file.size,
      })),
    }

    const loaded: LoadedSkill = { name: dirName, manifest, files }
    skills.push(loaded)
    byUri.set(manifest.uri, loaded)
    byName.set(dirName, loaded)
  }

  return { rootDir: skillsRootDir, skills, byUri, byName, filesByUri }
}

let defaultCatalogCache: SkillCatalog | undefined

export function getDefaultControlPlaneSkillCatalog(): SkillCatalog {
  if (!defaultCatalogCache) {
    const dir = fileURLToPath(new URL('../../skills', import.meta.url))
    defaultCatalogCache = loadSkillCatalog(dir)
  }
  return defaultCatalogCache
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url')
}

function decodeCursor(cursor: string): number {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { offset?: unknown }
    if (typeof parsed.offset !== 'number' || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
      throw new Error('bad offset')
    }
    return parsed.offset
  } catch {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid skills/list pagination cursor.')
  }
}

const ListSkillsParamsSchema = z.looseObject({
  cursor: z.string().min(1).optional(),
})

const GetSkillParamsSchema = z.looseObject({
  uri: z.string().min(1),
})

/**
 * Registers the official SEP-2640 (`io.modelcontextprotocol/skills`) capability,
 * `skills/list` and `skills/get` JSON-RPC methods, and all `skill://` resources
 * on a `@modelcontextprotocol/server` `McpServer` instance.
 */
export function registerMcpSkills(
  server: McpServer,
  catalog: SkillCatalog,
  options: RegisterMcpSkillsOptions = {},
): void {
  const ttlMs = options.ttlMs ?? DEFAULT_SKILLS_TTL_MS
  const cacheScope = options.cacheScope ?? 'public'
  const pageSize = options.pageSize ?? 50

  // Advertise `resources` + `extensions["io.modelcontextprotocol/skills"]` (static manifests; no `directoryRead`).
  server.server.registerCapabilities({
    resources: {},
    extensions: {
      [MCP_SKILLS_EXTENSION_ID]: {},
    },
  })

  for (const skill of catalog.skills) {
    for (const file of skill.files) {
      const isRoot = file.relativePath === 'SKILL.md'
      server.registerResource(
        isRoot ? skill.name : `${skill.name}/${file.relativePath}`,
        file.uri,
        {
          mimeType: file.mimeType,
          description: isRoot
            ? skill.manifest.frontmatter.description
            : `Supporting file '${file.relativePath}' for the '${skill.name}' skill.`,
        },
        async () => ({
          contents: [
            {
              uri: file.uri,
              mimeType: file.mimeType,
              text: file.text,
            },
          ],
        }),
      )
    }
  }

  server.server.setRequestHandler(
    'skills/list',
    { params: ListSkillsParamsSchema },
    async (params) => {
      const offset = params.cursor ? decodeCursor(params.cursor) : 0
      const page = catalog.skills.slice(offset, offset + pageSize).map((s) => s.manifest)
      const nextOffset = offset + page.length
      return {
        resultType: 'complete' as const,
        skills: page,
        ...(nextOffset < catalog.skills.length ? { nextCursor: encodeCursor(nextOffset) } : {}),
        ttlMs,
        cacheScope,
      }
    },
  )

  server.server.setRequestHandler(
    'skills/get',
    { params: GetSkillParamsSchema },
    async (params) => {
      const found = catalog.byUri.get(params.uri)
      if (!found) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No skill is served at ${params.uri}`)
      }
      return {
        resultType: 'complete' as const,
        skill: found.manifest,
        ttlMs,
        cacheScope,
      }
    },
  )
}

/** Lightweight progressive-disclosure summary for fallback `list_skills` tool. */
export function listSkillSummaries(catalog: SkillCatalog) {
  return {
    skills: catalog.skills.map((skill) => ({
      name: skill.name,
      description: skill.manifest.frontmatter.description,
      uri: skill.manifest.uri,
      files: skill.files.map((f) => ({
        path: f.relativePath,
        uri: f.uri,
        mimeType: f.mimeType,
        size: f.size,
        digest: f.digest,
      })),
    })),
  }
}

/** Safe lookup for fallback `get_skill` tool by skill name (or `skill://` URI) and optional relative file path. */
export function readSkillForFallbackTool(
  catalog: SkillCatalog,
  input: { name: string; path?: string },
): {
  name: string
  uri: string
  path: string
  mimeType: string
  size: number
  digest: string
  content: string
} {
  const rawName = input.name.trim()
  let skill: LoadedSkill | undefined
  let requestedPath = input.path?.trim()

  if (rawName.startsWith('skill://')) {
    const directFile = catalog.filesByUri.get(rawName)
    if (directFile && !requestedPath) {
      return {
        name: directFile.skillName,
        uri: directFile.uri,
        path: directFile.relativePath,
        mimeType: directFile.mimeType,
        size: directFile.size,
        digest: directFile.digest,
        content: directFile.text,
      }
    }
    skill = catalog.byUri.get(rawName)
  } else {
    skill = catalog.byName.get(rawName)
  }

  if (!skill) {
    throw new Error(`Unknown skill '${rawName}'. Call list_skills to discover available Corevelos skills.`)
  }

  const normalizedPath = requestedPath ? posix.normalize(requestedPath.replaceAll('\\', '/')) : 'SKILL.md'
  if (
    !normalizedPath ||
    normalizedPath.startsWith('..') ||
    posix.isAbsolute(normalizedPath) ||
    normalizedPath.includes('\0')
  ) {
    throw new Error(`Invalid skill file path '${requestedPath}'. Use a relative path inside the skill directory.`)
  }

  const targetUri = `skill://${skill.name}/${normalizedPath}`
  const file = catalog.filesByUri.get(targetUri)
  if (!file) {
    throw new Error(`File '${normalizedPath}' not found in skill '${skill.name}'.`)
  }

  return {
    name: skill.name,
    uri: file.uri,
    path: file.relativePath,
    mimeType: file.mimeType,
    size: file.size,
    digest: file.digest,
    content: file.text,
  }
}
