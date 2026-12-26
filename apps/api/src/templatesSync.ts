/**
 * Single-tenant self-hosted OSS host-template discovery and synchronization.
 *
 * Multi-tenant deployments curate `template_registry` through a separate admin
 * workflow so tenants never see or boot another tenant's private image. In a
 * standalone single-tenant self-hosted deployment, the operator owns the Cube
 * runtime host directly — so every `READY` non-snapshot template already on the
 * host is idempotently registered into `template_registry` as a published
 * platform template on startup (without overwriting any existing user-owned or
 * operator-customized rows), and the default template resolves cleanly to a
 * real `READY` host template when `CUBE_TEMPLATE_ID` was left at its `'base'`
 * placeholder.
 */
import { AppError } from '@corevelos/control-plane/errors.js'
import type { CubeApiClient, CubeTemplateSummary } from '@corevelos/control-plane/services/cubeApiClient.js'
import type { TemplateRecord, TemplateStore } from '@corevelos/control-plane/templates/store.js'

interface KnownTemplateSpec {
  readonly slug: string
  readonly name: string
  readonly alias: string
  readonly isBase?: boolean
}

const KNOWN_TEMPLATES: readonly KnownTemplateSpec[] = [
  { slug: 'base', name: 'Base', alias: 'corevelos-base', isBase: true },
  { slug: 'docker', name: 'Docker', alias: 'corevelos-docker' },
  { slug: 'chromium', name: 'Chromium', alias: 'corevelos-chromium' },
  { slug: 'data-science', name: 'Python Data Science', alias: 'corevelos-data-science' },
  { slug: 'swe-bench', name: 'SWE-bench / mini-swe-agent', alias: 'corevelos-swe-bench' },
  { slug: 'ssh', name: 'SSH', alias: 'corevelos-ssh' },
  { slug: 'rlvr-code', name: 'RLVR Verifiable Code Judge', alias: 'corevelos-rlvr-code' },
  { slug: 'langchain', name: 'LangChain', alias: 'corevelos-langchain' },
  { slug: 'openai-agents', name: 'OpenAI Agents SDK', alias: 'corevelos-openai-agents' },
  { slug: 'openai', name: 'OpenAI Agents SDK', alias: 'corevelos-openai-agents' },
  { slug: 'pi-agent', name: 'Pi Agent', alias: 'corevelos-pi-agent' },
  { slug: 'codex-cli', name: 'OpenAI Codex CLI', alias: 'corevelos-codex-cli' },
  { slug: 'desktop-cua', name: 'Linux Desktop (Computer-Use)', alias: 'corevelos-desktop-cua' },
  { slug: 'claude-code', name: 'Claude Code', alias: 'corevelos-claude-code' },
  { slug: 'openhands', name: 'OpenHands', alias: 'corevelos-openhands' },
  { slug: 'hermes-agent', name: 'Hermes Agent', alias: 'corevelos-hermes-agent' },
  { slug: 'opencode', name: 'OpenCode', alias: 'corevelos-opencode' },
]

const PLATFORM_ALIAS_PATTERN = /^corevelos-[a-z0-9][a-z0-9-]{0,53}$/

function normalizeSlugCandidate(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^corevelos-(?:local-)?/, '')
    .replace(/-(?:clean|latest|dev|local|prod|v\d+)$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function extractImageRepoName(imageInfo: string | null | undefined): string | null {
  if (!imageInfo) return null
  const withoutDigest = imageInfo.split('@')[0] ?? imageInfo
  const lastSlash = withoutDigest.lastIndexOf('/')
  const tail = lastSlash >= 0 ? withoutDigest.slice(lastSlash + 1) : withoutDigest
  const repo = tail.split(':')[0]?.trim() ?? ''
  return repo.length > 0 ? repo : null
}

function toTitleCase(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export interface DerivedTemplateMetadata {
  name: string
  alias: string | null
  isBase: boolean
}

export function deriveOssTemplateMetadata(item: CubeTemplateSummary): DerivedTemplateMetadata {
  const candidates: string[] = []
  for (const rawAlias of item.aliases ?? []) {
    const normalized = normalizeSlugCandidate(rawAlias)
    if (normalized) candidates.push(normalized)
  }
  const imageRepo = extractImageRepoName(item.imageInfo)
  if (imageRepo) {
    const normalized = normalizeSlugCandidate(imageRepo)
    if (normalized) candidates.push(normalized)
  }

  for (const candidate of candidates) {
    const known = KNOWN_TEMPLATES.find((spec) => spec.slug === candidate)
    if (known) {
      return {
        name: known.name,
        alias: known.alias,
        isBase: known.isBase === true,
      }
    }
  }

  const primarySlug = candidates[0] ?? ''
  if (primarySlug) {
    const candidateAlias = `corevelos-${primarySlug.slice(0, 54).replace(/-+$/, '')}`
    return {
      name: toTitleCase(primarySlug),
      alias: PLATFORM_ALIAS_PATTERN.test(candidateAlias) ? candidateAlias : null,
      isBase: primarySlug === 'base' || primarySlug.endsWith('-base'),
    }
  }

  return {
    name: item.templateID,
    alias: null,
    isBase: false,
  }
}

export interface OssTemplateSyncResult {
  syncedCount: number
  totalReady: number
  defaultTemplateId: string
  defaultTemplateName?: string
  defaultResolvedFromHost: boolean
  reachable: boolean
  authFailed: boolean
}

interface SyncLogger {
  info: (obj: Record<string, unknown>, msg: string) => void
  warn: (obj: Record<string, unknown>, msg: string) => void
}

function isSnapshotId(templateId: string): boolean {
  return templateId.startsWith('snap-')
}

export async function syncOssHostTemplates(opts: {
  cubeApi: CubeApiClient
  templateStore: TemplateStore
  configuredDefault: string
  internalTemplate?: string
  logger?: SyncLogger
}): Promise<OssTemplateSyncResult> {
  const { cubeApi, templateStore, configuredDefault, internalTemplate, logger } = opts

  let items: CubeTemplateSummary[]
  try {
    items = await cubeApi.listTemplates()
  } catch (err) {
    if (err instanceof AppError && err.code === 'upstream_unauthorized') {
      logger?.warn(
        { err, configuredDefault },
        'Cube runtime rejected E2B_API_KEY (HTTP 401/403) during template sync; update E2B_API_KEY in .env to match your runtime',
      )
      return {
        syncedCount: 0,
        totalReady: 0,
        defaultTemplateId: configuredDefault,
        defaultResolvedFromHost: false,
        reachable: true,
        authFailed: true,
      }
    }
    logger?.warn(
      { err, configuredDefault },
      'Could not reach Cube runtime during startup template sync; skipping host template import',
    )
    return {
      syncedCount: 0,
      totalReady: 0,
      defaultTemplateId: configuredDefault,
      defaultResolvedFromHost: false,
      reachable: false,
      authFailed: false,
    }
  }

  const readyTemplates = items
    .filter((item) => {
      if (isSnapshotId(item.templateID)) return false
      if (item.status.toUpperCase() !== 'READY') return false
      if (internalTemplate && item.templateID === internalTemplate && internalTemplate !== configuredDefault) {
        return false
      }
      return true
    })
    .sort((left, right) => {
      if (left.templateID === configuredDefault && right.templateID !== configuredDefault) return -1
      if (right.templateID === configuredDefault && left.templateID !== configuredDefault) return 1
      const leftTime = left.createdAt ? Date.parse(left.createdAt) : 0
      const rightTime = right.createdAt ? Date.parse(right.createdAt) : 0
      if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && rightTime !== leftTime) {
        return rightTime - leftTime
      }
      return left.templateID.localeCompare(right.templateID)
    })

  const readyById = new Map(readyTemplates.map((item) => [item.templateID, item]))

  const existingRecords = await templateStore.all()
  const recordsById = new Map<string, TemplateRecord>(
    existingRecords.map((record) => [record.templateId, record]),
  )
  const platformByAlias = new Map<string, TemplateRecord>()
  for (const record of existingRecords) {
    if (record.source === 'platform' && record.alias !== null) {
      platformByAlias.set(record.alias, record)
    }
  }

  let syncedCount = 0
  for (const item of readyTemplates) {
    const meta = deriveOssTemplateMetadata(item)
    const existing = recordsById.get(item.templateID)

    if (existing) {
      // Reconcile older unaliased duplicate platform builds left published by earlier sync runs.
      if (
        existing.source === 'platform' &&
        existing.published &&
        existing.alias === null &&
        existing.templateId !== configuredDefault &&
        meta.alias !== null
      ) {
        const canonical = platformByAlias.get(meta.alias)
        if (
          canonical &&
          canonical.published &&
          canonical.templateId !== existing.templateId &&
          readyById.has(canonical.templateId)
        ) {
          const existingTime = Date.parse(item.createdAt ?? existing.createdAt)
          const canonicalTime = Date.parse(
            readyById.get(canonical.templateId)?.createdAt ?? canonical.createdAt,
          )
          const existingIsNewer =
            canonical.templateId !== configuredDefault &&
            Number.isFinite(existingTime) &&
            Number.isFinite(canonicalTime) &&
            existingTime > canonicalTime
          try {
            if (existingIsNewer) {
              const promoted: TemplateRecord = {
                ...existing,
                name: meta.name,
                alias: meta.alias,
                published: true,
              }
              await templateStore.publishPlatform(promoted, configuredDefault)
              recordsById.set(canonical.templateId, { ...canonical, alias: null, published: false })
              recordsById.set(promoted.templateId, promoted)
              platformByAlias.set(meta.alias, promoted)
            } else {
              await templateStore.update(existing.templateId, { published: false })
              recordsById.set(existing.templateId, { ...existing, published: false })
            }
          } catch (err) {
            logger?.warn(
              { err, templateId: existing.templateId, canonicalTemplateId: canonical.templateId },
              'Could not reconcile duplicate host template visibility',
            )
          }
        }
      }
      continue
    }

    const holder = meta.alias ? platformByAlias.get(meta.alias) : undefined
    const itemTime = item.createdAt ? Date.parse(item.createdAt) : Number.NaN
    const holderTime = holder
      ? Date.parse(readyById.get(holder.templateId)?.createdAt ?? holder.createdAt)
      : Number.NaN
    const holderStillReady = holder ? readyById.has(holder.templateId) : false
    const supersedesHolder = Boolean(
      meta.alias &&
      holder &&
      holder.published &&
      holder.templateId !== configuredDefault &&
      (!holderStillReady ||
        (Number.isFinite(itemTime) && Number.isFinite(holderTime) && itemTime > holderTime)),
    )

    if (supersedesHolder && holder && meta.alias) {
      const promoted: TemplateRecord = {
        templateId: item.templateID,
        source: 'platform',
        ownerSub: '',
        organizationId: null,
        projectId: null,
        createdAt: item.createdAt ?? new Date().toISOString(),
        image: item.imageInfo ?? '',
        buildId: item.jobID ?? '',
        name: meta.name,
        alias: meta.alias,
        published: true,
      }
      try {
        await templateStore.publishPlatform(promoted, configuredDefault)
        recordsById.set(holder.templateId, { ...holder, alias: null, published: false })
        recordsById.set(promoted.templateId, promoted)
        platformByAlias.set(meta.alias, promoted)
        syncedCount += 1
        continue
      } catch (err) {
        logger?.warn(
          { err, templateId: item.templateID, alias: meta.alias },
          'Could not promote newer host template; keeping existing alias holder',
        )
      }
    }

    const aliasTaken = Boolean(meta.alias && platformByAlias.has(meta.alias))
    const alias = meta.alias && !aliasTaken ? meta.alias : null
    // When another canonical platform build already holds this alias, keep the
    // superseded build registered in the DB but unpublished so the catalog does
    // not show duplicate entries (e.g. two "Base" templates).
    const published = !aliasTaken || item.templateID === configuredDefault
    const record: TemplateRecord = {
      templateId: item.templateID,
      source: 'platform',
      ownerSub: '',
      organizationId: null,
      projectId: null,
      createdAt: item.createdAt ?? new Date().toISOString(),
      image: item.imageInfo ?? '',
      buildId: item.jobID ?? '',
      name: meta.name,
      alias,
      published,
    }
    try {
      await templateStore.insert(record)
      recordsById.set(record.templateId, record)
      if (alias) platformByAlias.set(alias, record)
      syncedCount += 1
    } catch (err) {
      // Another replica or concurrent sync may have inserted the same template or alias.
      const existingAfterConflict = await templateStore.get(item.templateID)
      if (existingAfterConflict) {
        recordsById.set(existingAfterConflict.templateId, existingAfterConflict)
      } else if (alias !== null) {
        try {
          const withoutAlias: TemplateRecord = {
            ...record,
            alias: null,
            published: item.templateID === configuredDefault,
          }
          await templateStore.insert(withoutAlias)
          recordsById.set(withoutAlias.templateId, withoutAlias)
          syncedCount += 1
        } catch (retryErr) {
          logger?.warn(
            { err: retryErr, templateId: item.templateID },
            'Skipping host template registration after conflict',
          )
        }
      } else {
        logger?.warn(
          { err, templateId: item.templateID },
          'Skipping host template registration after error',
        )
      }
    }
  }

  // Resolve the effective default template against actual READY host templates.

  let defaultTemplateId = configuredDefault
  let defaultResolvedFromHost = false

  const directMatch = readyById.get(configuredDefault)
  const nativeAliasMatch = readyTemplates.find((item) => (item.aliases ?? []).includes(configuredDefault))
  const registeredAliasMatch = [...recordsById.values()].find(
    (record) =>
      record.source === 'platform' &&
      record.published &&
      record.alias === configuredDefault &&
      readyById.has(record.templateId),
  )

  if (directMatch) {
    defaultTemplateId = directMatch.templateID
  } else if (nativeAliasMatch) {
    defaultTemplateId = nativeAliasMatch.templateID
    defaultResolvedFromHost = true
  } else if (registeredAliasMatch) {
    defaultTemplateId = registeredAliasMatch.templateId
    defaultResolvedFromHost = true
  } else if (readyTemplates.length > 0) {
    const publishedBase = [...recordsById.values()].find(
      (record) =>
        record.source === 'platform' &&
        record.published &&
        record.alias === 'corevelos-base' &&
        readyById.has(record.templateId),
    )
    const derivedBase = readyTemplates.find((item) => deriveOssTemplateMetadata(item).isBase)
    const fallback = publishedBase?.templateId ?? derivedBase?.templateID ?? readyTemplates[0]!.templateID
    defaultTemplateId = fallback
    defaultResolvedFromHost = true
  }

  const defaultRecord = recordsById.get(defaultTemplateId)
  const defaultTemplateName =
    defaultRecord?.name ??
    (readyById.has(defaultTemplateId)
      ? deriveOssTemplateMetadata(readyById.get(defaultTemplateId)!).name
      : undefined)

  if (syncedCount > 0 || defaultResolvedFromHost) {
    logger?.info(
      {
        syncedCount,
        totalReady: readyTemplates.length,
        configuredDefault,
        defaultTemplateId,
        defaultTemplateName,
      },
      'Synchronized self-hosted Cube templates',
    )
  } else if (readyTemplates.length === 0) {
    logger?.warn(
      { configuredDefault },
      'No READY templates found on Cube runtime; build a template from /templates before creating VMs',
    )
  }

  return {
    syncedCount,
    totalReady: readyTemplates.length,
    defaultTemplateId,
    ...(defaultTemplateName ? { defaultTemplateName } : {}),
    defaultResolvedFromHost,
    reachable: true,
    authFailed: false,
  }
}
