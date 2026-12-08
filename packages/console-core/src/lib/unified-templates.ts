import type { HostedCatalogAppSchema, TemplateSummary } from '@corevelos/contract'
import type { z } from 'zod'

import { templateName } from './templates'

export type HostedCatalogApp = z.infer<typeof HostedCatalogAppSchema>

export type TemplateTypeFilter = 'all' | 'apps' | 'images'
export type TemplateSourceFilter = 'all' | 'platform' | 'user' | 'velos'
export type TemplateKindFilter = 'template' | 'snapshot' | 'all'

export type UnifiedTemplateItem =
  | { kind: 'app'; id: string; app: HostedCatalogApp }
  | { kind: 'image'; id: string; template: TemplateSummary }

export interface UnifiedTemplatesFilter {
  type: TemplateTypeFilter
  source: TemplateSourceFilter
  kind: TemplateKindFilter
  search?: string
}

export interface UnifiedTemplatesResult {
  items: UnifiedTemplateItem[]
  apps: HostedCatalogApp[]
  images: TemplateSummary[]
  counts: {
    all: number
    apps: number
    images: number
  }
  effectiveSource: TemplateSourceFilter
  effectiveKind: TemplateKindFilter
  activeImageFilters: number
  includesApps: boolean
  includesImages: boolean
}

export function matchesAppSearch(app: HostedCatalogApp, term: string): boolean {
  if (!term) return true
  return [app.name, app.id, app.description, app.version, app.access, 'app'].some((value) =>
    value.toLowerCase().includes(term),
  )
}

export function matchesImageSearch(template: TemplateSummary, term: string): boolean {
  if (!term) return true
  return [templateName(template), template.templateId, ...template.aliases, template.image ?? ''].some(
    (value) => value.toLowerCase().includes(term),
  )
}

export function filterCatalogApps(
  apps: readonly HostedCatalogApp[],
  search = '',
): HostedCatalogApp[] {
  const term = search.trim().toLowerCase()
  if (!term) return [...apps]
  return apps.filter((app) => matchesAppSearch(app, term))
}

export function filterTemplateImages(
  images: readonly TemplateSummary[],
  options: { source: TemplateSourceFilter; kind: TemplateKindFilter; search?: string },
): TemplateSummary[] {
  const effectiveSource = options.kind === 'snapshot' ? 'all' : options.source
  const term = (options.search ?? '').trim().toLowerCase()
  return images.filter((item) => {
    if (options.kind !== 'all' && item.kind !== options.kind) return false
    if (effectiveSource === 'platform' && item.source !== 'platform') return false
    if (effectiveSource === 'velos' && (item.source !== 'user' || item.createdBy !== 'velos')) return false
    if (effectiveSource === 'user' && (item.source !== 'user' || item.createdBy === 'velos')) return false
    return matchesImageSearch(item, term)
  })
}

/**
 * Combines deployable apps and bootable images into one Templates list.
 *
 * Image-only filters (`source` and `kind`) do not narrow the Apps view when
 * `type === 'apps'`, and under `type === 'all'` platform apps stay hidden when
 * the caller explicitly filters to user-created images or snapshots.
 */
export function buildUnifiedTemplates({
  apps,
  images,
  type,
  source,
  kind,
  search = '',
}: UnifiedTemplatesFilter & {
  apps: readonly HostedCatalogApp[]
  images: readonly TemplateSummary[]
}): UnifiedTemplatesResult {
  const effectiveKind = kind
  const effectiveSource: TemplateSourceFilter = effectiveKind === 'snapshot' ? 'all' : source

  const matchingApps = filterCatalogApps(apps, search)
  const matchingImages = filterTemplateImages(images, {
    source: effectiveSource,
    kind: effectiveKind,
    search,
  })

  const appsCompatibleWithImageFilters =
    effectiveKind !== 'snapshot' && (effectiveSource === 'all' || effectiveSource === 'platform')

  const includesApps = type === 'apps' || (type === 'all' && appsCompatibleWithImageFilters)
  const includesImages = type === 'images' || type === 'all'

  const visibleApps = includesApps ? matchingApps : []
  const visibleImages = includesImages ? matchingImages : []

  const items: UnifiedTemplateItem[] = [
    ...visibleApps.map((app) => ({ kind: 'app' as const, id: `app:${app.id}`, app })),
    ...visibleImages.map((template) => ({
      kind: 'image' as const,
      id: `image:${template.templateId}`,
      template,
    })),
  ]

  const allCount = (appsCompatibleWithImageFilters ? matchingApps.length : 0) + matchingImages.length
  const activeImageFilters =
    type === 'apps' ? 0 : Number(effectiveSource !== 'all') + Number(effectiveKind !== 'template')

  return {
    items,
    apps: visibleApps,
    images: visibleImages,
    counts: {
      all: allCount,
      apps: matchingApps.length,
      images: matchingImages.length,
    },
    effectiveSource,
    effectiveKind,
    activeImageFilters,
    includesApps,
    includesImages,
  }
}

export function formatAppResources(app: Pick<HostedCatalogApp, 'requiredVcpu' | 'requiredMemoryMib'>): string | undefined {
  if (!app.requiredVcpu || !app.requiredMemoryMib) return undefined
  const memory =
    app.requiredMemoryMib >= 1024
      ? `${Number((app.requiredMemoryMib / 1024).toFixed(1))} GiB`
      : `${app.requiredMemoryMib} MiB`
  return `${app.requiredVcpu} vCPU · ${memory}`
}
