import type { ListSandboxesQueryInput, SandboxDto } from '@corevelos/contract'

import type { FleetSearch } from './core-url-state'

/**
 * Turning the fleet's URL into a request, and filtering what comes back.
 *
 * Kept out of the route module because these are the two decisions worth testing:
 * which filters reach the service, and what `q` does to the page that returns.
 */

/** Id, template and metadata — the three things an operator has to go on. */
export function matchesSandbox(sandbox: SandboxDto, needle: string): boolean {
  if (sandbox.sandboxId.toLowerCase().includes(needle)) return true
  if (sandbox.template.toLowerCase().includes(needle)) return true
  return Object.entries(sandbox.metadata).some(
    ([key, value]) => key.toLowerCase().includes(needle) || value.toLowerCase().includes(needle),
  )
}

/**
 * The API answers a malformed pair with a 400 naming the part that broke. Checking
 * the same rule here means a typo in the URL is explained next to the field instead
 * of arriving as a failed request over a table that then looks empty.
 */
export function describeLabelFilter(value: string): string | undefined {
  if (value.length > 2048) return 'Label filters must be 2,048 characters or fewer.'
  for (const part of value.split(',')) {
    if (part === '') continue
    if (part.indexOf('=') <= 0) return `“${part}” is not a key=value pair.`
  }
  return undefined
}

/** Read valid URL labels using the API's last-value-wins rule for duplicate keys. */
export function parseLabelFilters(value: string | undefined): [string, string][] {
  const labels = new Map<string, string>()
  for (const part of (value ?? '').split(',')) {
    const separator = part.indexOf('=')
    if (separator <= 0) continue
    labels.set(part.slice(0, separator), part.slice(separator + 1))
  }
  return [...labels]
}

/** Structured fields must not introduce separators into the wire format. */
export function describeLabelEntry(key: string, value: string): string | undefined {
  if (key.trim() === '') return 'Enter a label key.'
  if (key.includes(',') || key.includes('=')) return 'Label keys cannot contain commas or equals signs.'
  if (value.includes(',')) return 'Label values cannot contain commas.'
  return undefined
}

export function serializeLabelFilters(labels: readonly (readonly [string, string])[]): string | undefined {
  const value = labels.map(([key, value]) => `${key}=${value}`).join(',')
  return value === '' ? undefined : value
}

/**
 * The list query, built from the URL.
 *
 * `q` is deliberately absent: it has no server-side equivalent, so sending it would
 * be inventing a parameter. A label filter that failed `describeLabelFilter` is
 * dropped rather than sent — the view says it was not applied. No `limit` is sent
 * either, so the page size is whatever the service serves.
 */
export function buildFleetQuery(
  search: FleetSearch,
  labelError?: string | undefined,
  limit?: number | undefined,
): ListSandboxesQueryInput {
  return {
    ...(search.state === undefined ? {} : { state: search.state }),
    ...(search.label === undefined || labelError !== undefined ? {} : { metadata: search.label }),
    ...(search.cursor === undefined ? {} : { nextToken: search.cursor }),
    ...(search.project === undefined ? {} : { projectId: search.project }),
    ...(limit === undefined ? {} : { limit }),
  }
}
