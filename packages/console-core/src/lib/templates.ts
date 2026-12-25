import type { SandboxDto, TemplateSummary } from '@corevelos/contract'

/** The platform Linux Desktop (Computer-Use) template; only it serves Desktop Studio on port 6080. */
export const DESKTOP_CUA_TEMPLATE_ALIAS = 'corevelos-desktop-cua'

/**
 * Whether a sandbox was booted from the CUA desktop template.
 *
 * The sandbox's `alias` is the template annotation CubeAPI echoes from the
 * template's alias; `template` covers a canonical alias used directly as the
 * template reference. Every other template, including custom desktop images,
 * stays without the Desktop tab.
 */
export function isDesktopCuaSandbox(sandbox: Pick<SandboxDto, 'template' | 'alias'>): boolean {
  return [sandbox.alias, sandbox.template].some(
    (reference) => reference?.trim().toLowerCase() === DESKTOP_CUA_TEMPLATE_ALIAS,
  )
}

// Poll only known active states. Failed, partially ready, and unfamiliar statuses
// must not keep the whole catalog refreshing forever.
const ACTIVE_STATUSES = new Set([
  'PENDING', 'QUEUED', 'ACCEPTED', 'BUILDING', 'RUNNING', 'PULLING',
  'UNPACKING', 'BUILDING_EXT4', 'GENERATING_JSON', 'DISTRIBUTING',
  'CREATING_TEMPLATE', 'SNAPSHOTTING', 'REGISTERING',
])
export function isTemplateBuilding(status: string): boolean {
  return ACTIVE_STATUSES.has(status.toUpperCase())
}
export function templatePollInterval(templates: readonly Pick<TemplateSummary, 'status'>[], failed = false): number | false {
  return !failed && templates.some(template => isTemplateBuilding(template.status)) ? 15_000 : false
}
export function templateName(template: Pick<TemplateSummary, 'name' | 'aliases' | 'kind'>): string {
  return template.name?.trim() || template.aliases.find(alias => alias.trim()) ||
    (template.kind === 'snapshot' ? 'Untitled snapshot' : 'Untitled template')
}

/** The API marks the one template sandbox creation uses when `template` is omitted. */
export function sandboxDefaultTemplate(templates: readonly TemplateSummary[]): TemplateSummary | undefined {
  return templates.find((template) => template.isDefault)
}

/** Creation picker: reverse the catalogue without mutating the shared query cache. */
export function sandboxTemplateChoices(templates: readonly TemplateSummary[], query = ''): TemplateSummary[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return templates.filter((template) => {
    if (template.status !== 'READY') return false
    const searchable = [
      templateName(template), template.templateId, ...template.aliases,
      ...(template.isDefault ? ['default template'] : []),
    ].join(' ').toLowerCase()
    return terms.every((term) => searchable.includes(term))
  }).reverse()
}
export function templateSourceLabel(template: Pick<TemplateSummary, 'source' | 'createdBy' | 'kind'>): string {
  if (template.source === 'platform') return 'Platform'
  if (template.kind === 'snapshot') return 'Workspace snapshot'
  if (template.source === 'user') return template.createdBy === 'velos' ? 'Created by Velos · Private' : 'User-created · Private'
  return 'Source unavailable'
}

/** Prefer a recorded modification; legacy entries can fall back to creation. */
export function templateUpdateTime(template: Pick<TemplateSummary, 'updatedAt' | 'createdAt'>): string | undefined {
  return [template.updatedAt, template.createdAt].find(value => value !== undefined && Number.isFinite(Date.parse(value)))
}
