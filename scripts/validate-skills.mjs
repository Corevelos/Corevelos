#!/usr/bin/env node
/**
 * Corevelos Agent Skills Validator (`agentskills.io` + `SEP-2640` parity).
 *
 * Validates every skill directory under a skills root (default: `<repo>/skills`):
 *   - Required `SKILL.md` with YAML frontmatter
 *   - Strictly allowed frontmatter fields (`name`, `description`, `license`,
 *     `compatibility`, `metadata`, `allowed-tools`)
 *   - `name`: 1..64 chars, `^[a-z0-9]+(-[a-z0-9]+)*$`, exact match to parent dir
 *   - `description`: non-empty string, 1..1024 chars
 *   - `compatibility`: optional string, <= 500 chars
 *   - `metadata`: optional map of string keys to string values
 *   - `allowed-tools`: optional string
 *   - Progressive disclosure budget: SKILL.md body <= 500 lines and <= 20,000 chars
 *   - LF-only line endings across all text files (no CRLF)
 *   - Valid relative Markdown links (no broken targets, no escaping skill root)
 *   - Zero orphaned supporting files (every non-SKILL.md file referenced from SKILL.md or transitive ref)
 *   - Bundled `.sh` scripts pass `bash -n` and `--help` exits 0 without interactive prompts
 *   - SEP-2640 per-skill limits: <= 512 files, <= 16 MiB total raw bytes
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_SKILLS_DIR = join(ROOT, 'skills')

const ALLOWED_FIELDS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
])

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
const MAX_NAME_LEN = 64
const MAX_DESC_LEN = 1024
const MAX_COMPAT_LEN = 500
const MAX_BODY_LINES = 500
const MAX_BODY_CHARS = 20_000
const MAX_RESOURCES_PER_SKILL = 512
const MAX_BYTES_PER_SKILL = 16 * 1024 * 1024
const TEXT_EXTS = new Set(['.md', '.sh', '.txt', '.json', '.yaml', '.yml', '.py', '.ts', '.js', '.mjs'])

function parseYamlScalar(raw) {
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

export function parseSkillFrontmatter(content) {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(content)
  if (!match) {
    throw new Error('SKILL.md must begin with LF-delimited YAML frontmatter (`---\\n...\\n---`)')
  }
  const yamlBlock = match[1]
  const body = content.slice(match[0].length)
  const lines = yamlBlock.split('\n')
  const frontmatter = {}

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith('#')) {
      i++
      continue
    }
    const keyMatch = /^([A-Za-z0-9_-]+):(.*)$/.exec(line)
    if (!keyMatch) {
      throw new Error(`Invalid frontmatter line ${i + 2}: ${line}`)
    }
    const key = keyMatch[1]
    const rest = keyMatch[2].trim()
    if (rest === '|' || rest === '>') {
      const folded = rest === '>'
      i++
      const blockLines = []
      while (i < lines.length && (lines[i].startsWith('  ') || lines[i].trim() === '')) {
        blockLines.push(lines[i].startsWith('  ') ? lines[i].slice(2) : '')
        i++
      }
      frontmatter[key] = folded ? blockLines.join(' ').trim() : blockLines.join('\n').trimEnd()
      continue
    }
    if (rest === '') {
      // Nested map (e.g. `metadata:`)
      i++
      const map = {}
      while (i < lines.length) {
        const sub = lines[i]
        if (!sub.trim() || sub.trim().startsWith('#')) {
          i++
          continue
        }
        if (!sub.startsWith('  ')) break
        const subMatch = /^  ([A-Za-z0-9_.-]+):(.*)$/.exec(sub)
        if (!subMatch) {
          throw new Error(`Invalid nested frontmatter line ${i + 2}: ${sub}`)
        }
        map[subMatch[1]] = parseYamlScalar(subMatch[2])
        i++
      }
      frontmatter[key] = map
      continue
    }
    frontmatter[key] = parseYamlScalar(rest)
    i++
  }

  return { frontmatter, body }
}

function walkFiles(dir, prefix = '') {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  const out = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, rel))
    } else if (entry.isFile()) {
      out.push({ rel, full, size: statSync(full).size })
    }
  }
  return out
}

function extractRelativeMarkdownLinks(markdown) {
  // Strip fenced code blocks so sample snippets do not look like broken links.
  const stripped = markdown.replace(/```[\s\S]*?```/g, '')
  const links = []
  const re = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  let m
  while ((m = re.exec(stripped)) !== null) {
    const raw = m[1]
    if (/^(https?:|mailto:|#|skill:|corevelos:)/i.test(raw)) continue
    const noAnchor = raw.split('#')[0]
    if (!noAnchor) continue
    links.push(noAnchor)
  }
  return links
}

function validateSkillDir(skillDir, dirName) {
  const errors = []
  const skillMdPath = join(skillDir, 'SKILL.md')
  if (!existsSync(skillMdPath)) {
    return [`${dirName}: missing required SKILL.md`]
  }

  const files = walkFiles(skillDir)
  if (files.length > MAX_RESOURCES_PER_SKILL) {
    errors.push(`${dirName}: exceeds SEP-2640 512 resource limit (${files.length})`)
  }
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0)
  if (totalBytes > MAX_BYTES_PER_SKILL) {
    errors.push(`${dirName}: exceeds SEP-2640 16 MiB total size limit (${totalBytes} bytes)`)
  }

  for (const file of files) {
    if (TEXT_EXTS.has(extname(file.rel))) {
      const buf = readFileSync(file.full)
      if (buf.includes(0x0d)) {
        errors.push(`${dirName}/${file.rel}: contains CR (\\r) line endings; LF-only required`)
      }
    }
  }

  const rawSkillMd = readFileSync(skillMdPath, 'utf8')
  let parsed
  try {
    parsed = parseSkillFrontmatter(rawSkillMd)
  } catch (err) {
    errors.push(`${dirName}/SKILL.md: ${err.message}`)
    return errors
  }

  const { frontmatter, body } = parsed
  for (const key of Object.keys(frontmatter)) {
    if (!ALLOWED_FIELDS.has(key)) {
      errors.push(`${dirName}/SKILL.md: disallowed frontmatter field '${key}'`)
    }
  }

  if (typeof frontmatter.name !== 'string' || !frontmatter.name.trim()) {
    errors.push(`${dirName}/SKILL.md: missing required non-empty string 'name'`)
  } else {
    const name = frontmatter.name
    if (name.length > MAX_NAME_LEN) {
      errors.push(`${dirName}/SKILL.md: name '${name}' exceeds ${MAX_NAME_LEN} chars`)
    }
    if (!NAME_RE.test(name)) {
      errors.push(`${dirName}/SKILL.md: name '${name}' violates lowercase alphanumeric + single-hyphen rule`)
    }
    if (name !== dirName) {
      errors.push(`${dirName}/SKILL.md: name '${name}' must exactly match folder name '${dirName}'`)
    }
  }

  if (typeof frontmatter.description !== 'string' || !frontmatter.description.trim()) {
    errors.push(`${dirName}/SKILL.md: missing required non-empty string 'description'`)
  } else if (frontmatter.description.length > MAX_DESC_LEN) {
    errors.push(`${dirName}/SKILL.md: description exceeds ${MAX_DESC_LEN} chars (${frontmatter.description.length})`)
  }

  if ('license' in frontmatter && (typeof frontmatter.license !== 'string' || !frontmatter.license.trim())) {
    errors.push(`${dirName}/SKILL.md: optional 'license' must be a non-empty string`)
  }

  if ('compatibility' in frontmatter) {
    if (typeof frontmatter.compatibility !== 'string') {
      errors.push(`${dirName}/SKILL.md: optional 'compatibility' must be a string`)
    } else if (frontmatter.compatibility.length > MAX_COMPAT_LEN) {
      errors.push(`${dirName}/SKILL.md: 'compatibility' exceeds ${MAX_COMPAT_LEN} chars`)
    }
  }

  if ('metadata' in frontmatter) {
    if (typeof frontmatter.metadata !== 'object' || frontmatter.metadata === null || Array.isArray(frontmatter.metadata)) {
      errors.push(`${dirName}/SKILL.md: optional 'metadata' must be a string-to-string map`)
    } else {
      for (const [mk, mv] of Object.entries(frontmatter.metadata)) {
        if (typeof mv !== 'string') {
          errors.push(`${dirName}/SKILL.md: metadata.${mk} must be a string (got ${typeof mv})`)
        }
      }
    }
  }

  if ('allowed-tools' in frontmatter && typeof frontmatter['allowed-tools'] !== 'string') {
    errors.push(`${dirName}/SKILL.md: optional 'allowed-tools' must be a space-separated string`)
  }

  const bodyLines = body.split('\n').length
  if (bodyLines > MAX_BODY_LINES) {
    errors.push(`${dirName}/SKILL.md: body has ${bodyLines} lines (max ${MAX_BODY_LINES} for progressive disclosure)`)
  }
  if (body.length > MAX_BODY_CHARS) {
    errors.push(`${dirName}/SKILL.md: body has ${body.length} chars (max ${MAX_BODY_CHARS} ~5k tokens)`)
  }

  // Validate relative markdown links & track reachable supporting files (orphan check).
  const fileSet = new Set(files.map((f) => f.rel))
  const reachable = new Set(['SKILL.md'])
  const queue = ['SKILL.md']

  while (queue.length > 0) {
    const current = queue.shift()
    if (extname(current) !== '.md') continue
    const text = readFileSync(join(skillDir, current), 'utf8')
    const baseDir = posix.dirname(current)
    for (const target of extractRelativeMarkdownLinks(text)) {
      const normalized = posix.normalize(baseDir === '.' ? target : posix.join(baseDir, target))
      if (normalized.startsWith('..') || posix.isAbsolute(normalized)) {
        errors.push(`${dirName}/${current}: link '${target}' escapes skill directory`)
        continue
      }
      if (!fileSet.has(normalized)) {
        errors.push(`${dirName}/${current}: broken relative link '${target}' (resolved '${normalized}')`)
        continue
      }
      if (!reachable.has(normalized)) {
        reachable.add(normalized)
        queue.push(normalized)
      }
    }
  }

  for (const file of files) {
    if (!reachable.has(file.rel)) {
      errors.push(`${dirName}/${file.rel}: orphaned supporting file (not referenced from SKILL.md or references)`)
    }
  }

  // Verify bundled shell scripts syntax & --help contract.
  for (const file of files) {
    if (file.rel.startsWith('scripts/') && file.rel.endsWith('.sh')) {
      try {
        execFileSync('bash', ['-n', file.full], { stdio: 'pipe', timeout: 5000 })
      } catch (err) {
        errors.push(`${dirName}/${file.rel}: bash -n syntax check failed: ${err.stderr?.toString() || err.message}`)
      }
      try {
        const helpOut = execFileSync('bash', [file.full, '--help'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 5000,
          encoding: 'utf8',
        })
        if (!helpOut.trim()) {
          errors.push(`${dirName}/${file.rel}: --help produced empty stdout`)
        }
      } catch (err) {
        errors.push(`${dirName}/${file.rel}: --help failed (exit ${err.status}): ${err.stderr?.toString() || err.message}`)
      }
    }
  }

  return errors
}

function main() {
  const argDir = process.argv[2]
  const skillsDir = argDir ? resolve(argDir) : DEFAULT_SKILLS_DIR
  if (!existsSync(skillsDir)) {
    console.error(`Skills directory not found: ${skillsDir}`)
    process.exit(1)
  }

  const dirs = readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort()

  if (dirs.length === 0) {
    console.error(`No skill directories found in ${skillsDir}`)
    process.exit(1)
  }

  const allErrors = []
  let totalFiles = 0
  for (const dir of dirs) {
    const full = join(skillsDir, dir)
    totalFiles += walkFiles(full).length
    allErrors.push(...validateSkillDir(full, dir))
  }

  if (allErrors.length > 0) {
    console.error(`Skill validation FAILED with ${allErrors.length} error(s):\n`)
    for (const err of allErrors) console.error(`  - ${err}`)
    process.exit(1)
  }

  console.log(
    `Skill validation PASSED: ${dirs.length} skills (${totalFiles} files) in ${relative(ROOT, skillsDir) || '.'} conform to agentskills.io + SEP-2640.`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
