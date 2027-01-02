import { stripTrailingSlashes } from './text-normalize'
import { truncateId } from './format'

/**
 * The browser tab's name for a path.
 *
 * Derived from the pathname in one place rather than set by each route, for the reason
 * that matters when there are many tabs open: it cannot be forgotten on a new route,
 * and it cannot disagree with the rail. Ids are truncated the same way the tables
 * truncate them, so a tab strip full of sandboxes is still readable.
 *
 * Pure, and exported, so the mapping is asserted in tests rather than eyeballed.
 */

const SUFFIX = 'Corevelos'

const EXACT: Record<string, string> = {
  '/': 'Machines',
  '/machines': 'Machines',
  '/sandboxes': 'Machines',
  '/databases': 'Databases',
  '/templates': 'Templates',
  '/volumes': 'Volumes',
  '/snapshots': 'Snapshots',
  '/keys': 'API keys',
  '/webhooks': 'Webhooks',
  '/schedules': 'Schedules',
  '/agents': 'Agents',
  '/swarms': 'Agent swarms',
  '/credentials': 'Credentials',
  '/organization': 'Organization',
  '/billing': 'Billing',
  '/usage': 'Usage',
  '/billing/usage': 'Usage',
  '/billing/operations': 'Billing operations',
  '/velos-ai': 'Velos Agent',
  '/settings': 'Settings',
  '/auth/callback': 'Signing in',
  '/sign-in': 'Sign in',
  '/sign-up': 'Create account',
  '/forgot-password': 'Reset password',
  '/reset-password': 'Choose a new password',
  '/verify-email': 'Verify email',
  '/login': 'Signing in',
}

export function pageTitle(pathname: string): string {
  const path = pathname.length > 1 ? stripTrailingSlashes(pathname) : pathname
  const exact = EXACT[path]
  if (exact !== undefined) return exact

  const segments = path.split('/').filter((segment) => segment.length > 0)
  if ((segments[0] === 'machines' || segments[0] === 'sandboxes' || segments[0] === 'databases') && segments[1] !== undefined) {
    return truncateId(decodeURIComponent(segments[1]), 12, 4)
  }
  return 'Not found'
}

export function documentTitle(pathname: string): string {
  return `${pageTitle(pathname)} · ${SUFFIX}`
}
