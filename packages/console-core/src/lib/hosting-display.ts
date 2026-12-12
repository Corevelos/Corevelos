import type { HostedRelease, HostedService } from '@corevelos/contract'

import type { CatalogApp } from '../features/catalog/hosted-apps'

export type QuietStatusTone = 'running' | 'error' | 'info' | 'pausing' | 'paused' | 'neutral' | 'outline' | 'unknown' | 'brand'

export interface ParsedContainerImage {
  /** Human-readable image name without redundant `docker.io/` or `library/` prefixes. */
  displayName: string
  /** Version tag (`v1.2`) or compact digest prefix (`sha256:8155640`) for quiet display. */
  shortRef: string | undefined
  /** Friendly registry name when available (`Docker Hub`, `GitHub Container Registry`, or host). */
  registry: string | undefined
  tag: string | undefined
  digest: string | undefined
  full: string
}

const KNOWN_CATALOG_NAMES: Record<string, string> = {
  grafana: 'Grafana',
  '9router': '9Router',
  n8n: 'n8n',
}

/** Fallback friendly name for a catalog identifier before catalog metadata loads. */
export function catalogNameFallback(appId: string): string {
  const known = KNOWN_CATALOG_NAMES[appId.toLowerCase()]
  if (known) return known
  return appId
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/**
 * Parses an OCI container reference into a non-intimidating display name alongside
 * full enterprise audit details (`registry`, `digest`, `full`).
 */
export function formatContainerImage(rawImage: string): ParsedContainerImage {
  const trimmed = rawImage.trim()
  const atIndex = trimmed.indexOf('@')
  const digest = atIndex >= 0 ? trimmed.slice(atIndex + 1) : undefined
  const withoutDigest = atIndex >= 0 ? trimmed.slice(0, atIndex) : trimmed

  // Separate optional `:tag` from repository path while preserving registry port (`host:5000/repo`).
  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')
  const hasTag = lastColon > lastSlash
  const tag = hasTag ? withoutDigest.slice(lastColon + 1) : undefined
  const repoPath = hasTag ? withoutDigest.slice(0, lastColon) : withoutDigest

  const segments = repoPath.split('/')
  const firstSegment = segments[0] ?? ''
  const hasExplicitRegistry = segments.length > 1 && (firstSegment.includes('.') || firstSegment.includes(':') || firstSegment === 'localhost')
  const registryHost = hasExplicitRegistry ? firstSegment : undefined
  const repoSegments = hasExplicitRegistry ? segments.slice(1) : segments

  const normalizedSegments =
    repoSegments.length === 2 && repoSegments[0] === 'library' && (!registryHost || registryHost === 'docker.io' || registryHost === 'index.docker.io')
      ? [repoSegments[1] ?? '']
      : repoSegments
  const displayName = normalizedSegments.join('/') || trimmed

  const registry =
    registryHost === 'docker.io' || registryHost === 'index.docker.io' || !registryHost
      ? 'Docker Hub'
      : registryHost === 'ghcr.io'
        ? 'GitHub Container Registry'
        : registryHost

  const shortDigest = digest?.startsWith('sha256:') ? `sha256:${digest.slice(7, 14)}` : digest?.slice(0, 14)
  const shortRef = tag || shortDigest

  return {
    displayName,
    shortRef,
    registry,
    tag,
    digest,
    full: trimmed,
  }
}

export interface FormattedReleaseHeading {
  /** Plain primary release title suitable for both non-technical users and engineers. */
  title: string
  /** Subtle secondary detail without long SHA hashes or internal URIs. */
  subtitle: string
  /** Optional raw image details surfaced inside progressive Technical details. */
  imageDetails: ParsedContainerImage | undefined
}

/** Formats a release row title in human-first order while preserving container metadata for inspection. */
export function formatReleaseHeading(
  release: Pick<HostedRelease, 'spec' | 'builtImage' | 'commitMessage' | 'trigger'>,
  options?: { catalogApp?: CatalogApp | null; catalogAppId?: string | null },
): FormattedReleaseHeading {
  const { source } = release.spec
  if (source.kind === 'github') {
    const commitHeadline = release.commitMessage?.split('\n')[0]?.trim()
    const shortCommit = release.builtImage?.commit.slice(0, 7)
    const refPart = shortCommit ? `${source.ref} · ${shortCommit}` : source.ref
    return {
      title: commitHeadline || source.repository,
      subtitle: commitHeadline ? `${source.repository} · ${refPart}` : refPart,
      imageDetails: release.builtImage ? formatContainerImage(release.builtImage.image) : undefined,
    }
  }

  if (source.kind === 'image') {
    const parsed = formatContainerImage(source.image)
    const appId = options?.catalogAppId ?? options?.catalogApp?.id
    if (options?.catalogApp) {
      return {
        title: `${options.catalogApp.name}${options.catalogApp.version ? ` v${options.catalogApp.version}` : ''}`,
        subtitle: 'Managed app release',
        imageDetails: parsed,
      }
    }
    if (appId) {
      return {
        title: catalogNameFallback(appId),
        subtitle: parsed.shortRef ? `Managed app · ${parsed.shortRef}` : 'Managed app',
        imageDetails: parsed,
      }
    }
    return {
      title: parsed.displayName,
      subtitle: parsed.shortRef ? `${parsed.shortRef} · Container image` : 'Container image',
      imageDetails: parsed,
    }
  }

  return {
    title: 'Machine runtime',
    subtitle: 'Managed runtime release',
    imageDetails: undefined,
  }
}

/** Human-readable release trigger phrasing without shouting internal enum names. */
export function formatReleaseTrigger(trigger: HostedRelease['trigger']): string {
  switch (trigger) {
    case 'push':
      return 'Triggered by push'
    case 'pull_request':
      return 'Pull request preview'
    case 'rollback':
      return 'Rolled back'
    case 'recovery':
      return 'Automatic recovery'
    case 'resize':
      return 'Resized machine'
    case 'manual':
    default:
      return 'Manual deployment'
  }
}

export interface ReleaseFailureSummary {
  headline: string
  guidance?: string
  raw: string
  tone?: 'warn' | 'danger'
  showBillingCta?: boolean
  badgeLabel?: string
}

/** Translates low-level release errors into plain guidance while keeping exact technical detail accessible. */
export function summarizeReleaseFailure(failure: string): ReleaseFailureSummary {
  const trimmed = failure.trim()
  const lower = trimmed.toLowerCase()
  if (lower.includes('free app reached its runtime deadline')) {
    return {
      headline: 'Free Trial runtime window ended',
      guidance:
        'Free Trial apps automatically stop and clean up after 1 hour. Redeploy to start a fresh session, or add credits in Billing for uninterrupted uptime.',
      raw: trimmed,
      tone: 'warn',
      showBillingCta: true,
      badgeLabel: 'Expired',
    }
  }
  if (lower.includes('free trial expired')) {
    return {
      headline: 'Free Trial has ended',
      guidance:
        'Your 14-day Free Trial ended and temporary trial workloads were cleaned up. Add credits in Billing to redeploy and keep apps running.',
      raw: trimmed,
      tone: 'warn',
      showBillingCta: true,
      badgeLabel: 'Trial ended',
    }
  }
  if (lower.includes('release image has expired')) {
    return {
      headline: 'Saved build image was cleaned up',
      guidance:
        'Inactive release images are automatically removed to free registry storage. Deploy again from your source repository to rebuild and launch.',
      raw: trimmed,
      tone: 'warn',
      showBillingCta: false,
      badgeLabel: 'Image expired',
    }
  }
  if (
    lower.includes('pause-locked') ||
    lower.includes('workspace was suspended') ||
    lower.includes('credit balance is exhausted') ||
    lower.includes('billing enforcement') ||
    lower.includes('spend cap')
  ) {
    return {
      headline: 'Stopped due to workspace billing status',
      guidance:
        'Add credits or adjust your spend cap in Billing, then redeploy to bring this application back online.',
      raw: trimmed,
      tone: 'warn',
      showBillingCta: true,
      badgeLabel: 'Stopped',
    }
  }
  if (lower.includes('could not reach the hosting gateway') || lower.includes('sandbox egress')) {
    return {
      headline: 'The app started, but its secure network connector could not reach the hosting gateway.',
      guidance: 'Check outbound network reachability from this environment, then retry deployment.',
      raw: trimmed,
      tone: 'danger',
    }
  }
  if (lower.includes('timed out') || lower.includes('readiness')) {
    return {
      headline: 'The app did not respond in time on its health check port.',
      guidance: 'Review the runtime logs below to confirm the app is listening on the configured port.',
      raw: trimmed,
      tone: 'danger',
    }
  }
  if (lower.includes('image') && (lower.includes('pull') || lower.includes('denied') || lower.includes('unauthorized'))) {
    return {
      headline: 'Could not download the application container image.',
      guidance: 'Verify image access or add registry credentials in Settings.',
      raw: trimmed,
      tone: 'danger',
    }
  }
  return {
    headline: trimmed,
    raw: trimmed,
    tone: 'danger',
  }
}

/** Plain description for storage mode so raw UUID volume IDs don't lead user-facing prose. */
export function formatStorageSummary(service: Pick<HostedService, 'catalog'>): {
  label: string
  description: string
  volumeId?: string
} {
  if (!service.catalog?.volumeId) {
    return {
      label: 'Temporary storage',
      description: 'Files written inside the container reset on each deployment.',
    }
  }
  return {
    label: 'Persistent storage attached',
    description: 'App data stays preserved across updates and redeployments.',
    volumeId: service.catalog.volumeId,
  }
}
