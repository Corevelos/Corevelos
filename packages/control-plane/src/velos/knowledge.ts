/** Maintained skills are packaged beside src/dist, and refreshed on guest restart. */
import { readFileSync } from 'node:fs'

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

const knowledge = [
  'corevelos/SKILL.md',
  'corevelos-runtime/SKILL.md',
  'corevelos-state/SKILL.md',
  'corevelos-networking/SKILL.md',
  'corevelos-automation/SKILL.md',
  'corevelos-account/SKILL.md',
  'corevelos-templates/SKILL.md',
  'corevelos-templates/references/design.md',
  'corevelos-templates/references/advanced.md',
  'corevelos-templates/references/execution.md',
  'corevelos-templates/scripts/run-step.sh',
] as const

/** Remove previously shipped guidance when an existing guest refreshes. */
export const retiredVelosKnowledgePaths = [
  '/workspace/.opencode/skills/corevelos-templates/references/node.md',
] as const

export function velosKnowledgeFiles(): { path: string; content: string }[] {
  return knowledge.map((relative) => ({
    path: `/workspace/.opencode/skills/${relative}`,
    content: readFileSync(new URL(`../../skills/${relative}`, import.meta.url), 'utf8'),
  }))
}
