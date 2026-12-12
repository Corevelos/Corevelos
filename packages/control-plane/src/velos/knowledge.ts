/** Maintained skills are synced from canonical `skills/` beside src/dist, and refreshed on guest restart. */
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

/** OpenCode loads this generated pointer as project context. Keep it shared
 * with the workspace projection so edited user instructions remain visible. */
export const COREVELOS_AGENTS_MD = [
  '# Project',
  '',
  '- Ordinary coding in `/workspace` uses local shell/file tools directly.',
  '- For Corevelos platform operations, load the `corevelos` skill (`.opencode/skills/corevelos/`) and only the specific workflow skills required; load `corevelos-templates` before allocating any template build.',
  '- Use registered MCP tool schemas for exact parameter names and units.',
  '- Never commit or push Git changes without explicit user authorization. Verify via commands and APIs; never perform browser testing.',
  '',
].join('\n')

/** Remove previously shipped guidance when an existing guest refreshes. */
export const retiredVelosKnowledgePaths = [
  '/workspace/.opencode/skills/corevelos-templates/references/node.md',
] as const

const SKILLS_DIR = fileURLToPath(new URL('../../skills', import.meta.url))

function listRelativeFiles(dir: string, prefix = ''): string[] {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  const out: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listRelativeFiles(full, rel))
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
  return out
}

export function velosKnowledgeFiles(): { path: string; content: string }[] {
  return listRelativeFiles(SKILLS_DIR).map((relative) => ({
    path: `/workspace/.opencode/skills/${relative}`,
    content: readFileSync(join(SKILLS_DIR, relative), 'utf8'),
  }))
}
