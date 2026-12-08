/** Maintained skills are packaged beside src/dist, and refreshed on guest restart. */
import { readFileSync } from 'node:fs'

/** OpenCode loads this generated pointer as project context. Keep it shared
 * with the workspace projection so edited user instructions remain visible. */
export const COREVELOS_AGENTS_MD = [
  '# Project',
  '',
  'For Corevelos platform operations, load the `corevelos` skill in',
  '`.opencode/skills/corevelos/`, then the relevant workflow skills it lists.',
  'Load only the skills needed for the task; use registered tool schemas for',
  'exact fields. Load `corevelos-templates` before allocating a template build.',
  'Never commit or push Git changes unless the user explicitly authorizes it.',
  'Use API/command checks for verification; never perform browser testing.',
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
