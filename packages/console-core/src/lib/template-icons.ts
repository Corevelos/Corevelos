import type { TemplateSummary } from '@corevelos/contract'

import { templateGuide } from './template-guides'
import { isTemplateBuilding } from './templates'
import type { HostedCatalogApp } from './unified-templates'

/**
 * Canonical icon identifiers for every curated catalog app, platform machine
 * image, common OCI runtime, and semantic fallback shown on `/templates`.
 */
export type TemplateIconId =
  // Hosted catalog apps
  | 'grafana'
  | 'openclaw'
  | '9router'
  | 'n8n'
  // Published platform machine images
  | 'base'
  | 'docker'
  | 'hosted-builder'
  | 'chromium'
  | 'pi-agent'
  | 'python'
  | 'swe-bench'
  | 'rlvr'
  | 'langchain'
  | 'openai'
  | 'openhands'
  | 'hermes'
  | 'claude'
  | 'codex'
  | 'linux'
  | 'opencode'
  | 't3code'
  // Common custom / future OCI runtimes
  | 'cursor'
  | 'k3s'
  | 'nodejs'
  | 'ubuntu'
  // Semantic fallbacks
  | 'velos'
  | 'snapshot'
  | 'image'
  | 'app'

const APP_ID_TO_ICON: Readonly<Record<string, TemplateIconId>> = {
  grafana: 'grafana',
  openclaw: 'openclaw',
  '9router': '9router',
  n8n: 'n8n',
}

const PLATFORM_ALIAS_TO_ICON: Readonly<Record<string, TemplateIconId>> = {
  'corevelos-base': 'base',
  'corevelos-docker': 'docker',
  'corevelos-hosted-builder': 'hosted-builder',
  'corevelos-chromium': 'chromium',
  'corevelos-pi-agent': 'pi-agent',
  'corevelos-data-science': 'python',
  'corevelos-code-interpreter': 'python',
  'corevelos-swe-bench': 'swe-bench',
  'corevelos-rlvr-code': 'rlvr',
  'corevelos-langchain': 'langchain',
  'corevelos-openai-agents': 'openai',
  'corevelos-openhands': 'openhands',
  'corevelos-hermes-agent': 'hermes',
  'corevelos-claude-code': 'claude',
  'corevelos-codex-cli': 'codex',
  'corevelos-desktop-cua': 'linux',
  'corevelos-opencode': 'opencode',
  'corevelos-t3code': 't3code',
  'corevelos-openclaw': 'openclaw',
  'corevelos-cursor': 'cursor',
  'corevelos-k3s': 'k3s',
}

/**
 * Ordered pattern matchers for template names, aliases, and OCI image refs.
 * Specific sub-brands (e.g. Codex, OpenClaw, OpenCode, OpenHands, Hosted Builder)
 * must appear before broader names (OpenAI, Docker) so matches stay deterministic.
 */
const KEYWORD_ICON_RULES: readonly { readonly pattern: RegExp; readonly icon: TemplateIconId }[] = [
  { pattern: /\bgrafana\b/i, icon: 'grafana' },
  { pattern: /\bopenclaw\b/i, icon: 'openclaw' },
  { pattern: /\b9router\b/i, icon: '9router' },
  { pattern: /\bn8n\b/i, icon: 'n8n' },
  { pattern: /\bclaude\b/i, icon: 'claude' },
  { pattern: /\bcodex\b/i, icon: 'codex' },
  { pattern: /\bopenai\b/i, icon: 'openai' },
  { pattern: /\bopencode\b/i, icon: 'opencode' },
  { pattern: /\bt3[-\s]?code\b/i, icon: 't3code' },
  { pattern: /\bopenhands\b/i, icon: 'openhands' },
  { pattern: /\bhermes\b/i, icon: 'hermes' },
  { pattern: /\bpi[-_\s]?agent\b|\bpi-coding-agent\b/i, icon: 'pi-agent' },
  { pattern: /\blangchain\b/i, icon: 'langchain' },
  { pattern: /\bswe[-_\s]?(?:bench|agent)\b|\bmini-swe-agent\b/i, icon: 'swe-bench' },
  { pattern: /\brlvr\b|\bsandboxfusion\b|\bcode\s+judge\b/i, icon: 'rlvr' },
  { pattern: /\bdesktop[-_\s]?cua\b|\blinux\s+desktop\b|\bcomputer[-_\s]?use\b|\bxfce\b/i, icon: 'linux' },
  { pattern: /\bchromium\b|\bchrome\b/i, icon: 'chromium' },
  { pattern: /\bhosted[-_\s]?builder\b|\bbuildkit\b|\brailpack\b/i, icon: 'hosted-builder' },
  { pattern: /\bdocker\b/i, icon: 'docker' },
  { pattern: /\bdata[-_\s]?science\b|\bcode[-_\s]?interpreter\b|\bpython\b/i, icon: 'python' },
  { pattern: /\bcursor\b/i, icon: 'cursor' },
  { pattern: /\bk3s\b/i, icon: 'k3s' },
  { pattern: /\bnode(?:js)?\b/i, icon: 'nodejs' },
  { pattern: /\bubuntu\b/i, icon: 'ubuntu' },
]

/** Extra concise summaries for published platform images without a `templateGuides` entry. */
const EXTRA_PLATFORM_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'corevelos-hosted-builder': 'Container build environment with BuildKit, Railpack, and Skopeo for source builds.',
  'corevelos-opencode': 'Isolated coding-agent workspace running OpenCode with Node.js, Python, and CLI tools.',
  'hosted docker runtime': 'Managed container runtime image for running OCI applications inside a MicroVM.',
  'openclaw runtime': 'Dedicated MicroVM runtime preconfigured for hosting private OpenClaw instances.',
  'opencode runtime': 'Dedicated MicroVM runtime preconfigured with OpenCode and coding toolchain.',
}

function matchKeywordIcon(candidates: readonly string[]): TemplateIconId | undefined {
  for (const raw of candidates) {
    const value = raw.trim()
    if (!value) continue
    for (const rule of KEYWORD_ICON_RULES) {
      if (rule.pattern.test(value)) return rule.icon
    }
  }
  return undefined
}

export function resolveAppIconId(app: Pick<HostedCatalogApp, 'id' | 'name'>): TemplateIconId {
  const exact = APP_ID_TO_ICON[app.id.trim().toLowerCase()]
  if (exact) return exact
  return matchKeywordIcon([app.id, app.name]) ?? 'app'
}

export function resolveTemplateIconId(
  template: Pick<TemplateSummary, 'aliases' | 'name' | 'image' | 'kind' | 'source' | 'createdBy' | 'isDefault'>,
): TemplateIconId {
  if (template.kind === 'snapshot' || template.source === 'snapshot') return 'snapshot'

  for (const rawAlias of template.aliases) {
    const alias = rawAlias.trim().toLowerCase()
    const mapped = PLATFORM_ALIAS_TO_ICON[alias]
    if (mapped) return mapped
  }

  const normalizedName = template.name?.trim().toLowerCase() ?? ''
  if (normalizedName === 'base' && template.source === 'platform') return 'base'

  const byKeyword = matchKeywordIcon([
    ...template.aliases,
    template.name ?? '',
    template.image ?? '',
  ])
  if (byKeyword) return byKeyword

  if (template.isDefault && template.source === 'platform') return 'base'
  if (template.source === 'user' && template.createdBy === 'velos') return 'velos'
  return 'image'
}

function compactImageRef(image: string): string {
  return image.trim().replace(/@sha256:[a-f0-9]+$/i, '')
}

/** Concise 1–2 word domain label displayed beside the Image badge on `/templates` cards. */
const ICON_CATEGORY_HINT: Readonly<Partial<Record<TemplateIconId, string>>> = {
  base: 'General',
  docker: 'Containers',
  'hosted-builder': 'OCI builder',
  chromium: 'Browser',
  'pi-agent': 'Coding agent',
  python: 'Data science',
  'swe-bench': 'Benchmark',
  rlvr: 'Code judge',
  langchain: 'Agent SDK',
  openai: 'Agent SDK',
  openhands: 'Coding agent',
  hermes: 'AI agent',
  claude: 'Coding agent',
  codex: 'Coding agent',
  linux: 'Desktop',
  opencode: 'Coding agent',
  t3code: 'Agent control plane',
  openclaw: 'AI runtime',
  cursor: 'Coding agent',
  k3s: 'Kubernetes',
  nodejs: 'Node.js',
  ubuntu: 'Linux',
}

export function templateCategoryHint(
  template: Pick<TemplateSummary, 'aliases' | 'name' | 'image' | 'kind' | 'source' | 'createdBy' | 'isDefault'>,
): string | undefined {
  if (template.kind === 'snapshot' || template.source === 'snapshot') return undefined
  if (template.isDefault) return 'Default'
  const iconId = resolveTemplateIconId(template)
  return ICON_CATEGORY_HINT[iconId]
}

/**
 * Concise, truthful card summary for machine images and snapshots, shown inside
 * the card's hover/click info popover.
 */
export function templateCardDescription(
  template: Pick<TemplateSummary, 'aliases' | 'name' | 'image' | 'kind' | 'source' | 'status'>,
): string {
  const upperStatus = template.status.toUpperCase()
  if (upperStatus === 'FAILED' || upperStatus === 'ERROR') {
    return 'Last build failed. Open failure details or rebuild from the actions menu.'
  }
  if (isTemplateBuilding(template.status)) {
    return 'Build in progress. Launching a VM unlocks once the image is ready.'
  }
  if (template.kind === 'snapshot' || template.source === 'snapshot') {
    return 'Saved machine state ready to restore into a new MicroVM.'
  }

  const guide = templateGuide(template)
  if (guide?.description) return guide.description

  if (template.source === 'platform') {
    for (const rawAlias of template.aliases) {
      const desc = EXTRA_PLATFORM_DESCRIPTIONS[rawAlias.trim().toLowerCase()]
      if (desc) return desc
    }
    const byName = template.name ? EXTRA_PLATFORM_DESCRIPTIONS[template.name.trim().toLowerCase()] : undefined
    if (byName) return byName
  }

  if (template.image?.trim()) {
    return `Built from ${compactImageRef(template.image)}.`
  }
  if (template.source === 'user') {
    return 'Private workspace image ready to launch as an isolated MicroVM.'
  }
  return 'Bootable machine image ready to launch as an isolated MicroVM.'
}
