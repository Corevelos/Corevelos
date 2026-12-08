/**
 * Presentation formatters.
 *
 * All of these are pure and locale-aware through `Intl`. Kept out of components
 * so a table cell and a tooltip cannot disagree about how the same value reads.
 */

const NBSP = ' '

const listFormatter = new Intl.ListFormat(undefined, { style: 'short', type: 'conjunction' })

/** `1.4 GiB`. Binary units, because every source of these numbers is binary. */
export function formatBytes(bytes: number, fractionDigits = 1): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes}${NBSP}B`

  const units = ['KiB', 'MiB', 'GiB', 'TiB'] as const
  let value = bytes / 1024
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  const unit = units[unitIndex] ?? 'KiB'
  return `${value.toFixed(value >= 100 ? 0 : fractionDigits)}${NBSP}${unit}`
}

/**
 * `412 MiB` from a MiB figure.
 *
 * The metrics route reports whole MiB, so this exists to keep that unit from being
 * multiplied out at half a dozen call sites — and to keep `formatBytes` the only
 * place that decides where the unit boundaries are.
 */
export function formatMiB(mib: number | undefined, fractionDigits = 1): string {
  if (mib === undefined) return '—'
  return formatBytes(mib * 1024 * 1024, fractionDigits)
}

/**
 * `842 ms` · `4.2 s` · `3 m 07 s` · `2 h 14 m`.
 *
 * Precision drops as magnitude rises, which is what a reader actually wants: a
 * millisecond matters on an exec, a second does not matter on a two-hour lifetime.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1_000) return `${Math.round(ms)}${NBSP}ms`

  const totalSeconds = ms / 1_000
  if (totalSeconds < 60) return `${totalSeconds.toFixed(totalSeconds < 10 ? 1 : 0)}${NBSP}s`

  const minutes = Math.floor(totalSeconds / 60)
  const seconds = Math.floor(totalSeconds % 60)
  if (minutes < 60) return `${minutes}${NBSP}m ${String(seconds).padStart(2, '0')}${NBSP}s`

  const hours = Math.floor(minutes / 60)
  return `${hours}${NBSP}h ${String(minutes % 60).padStart(2, '0')}${NBSP}m`
}

const relativeFormatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })

const RELATIVE_STEPS = [
  { unit: 'second', ms: 1_000 },
  { unit: 'minute', ms: 60_000 },
  { unit: 'hour', ms: 3_600_000 },
  { unit: 'day', ms: 86_400_000 },
] as const satisfies readonly { unit: Intl.RelativeTimeFormatUnit; ms: number }[]

/** `in 4 minutes` · `2 hours ago`. Returns `null` for an unparseable timestamp. */
export function formatRelative(iso: string | undefined, now = Date.now()): string | null {
  if (!iso) return null
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return null

  const deltaMs = at - now
  const magnitude = Math.abs(deltaMs)

  // Walk up until the next unit would round to less than one whole step.
  let chosen: (typeof RELATIVE_STEPS)[number] = RELATIVE_STEPS[0]
  for (const step of RELATIVE_STEPS) {
    if (magnitude >= step.ms) chosen = step
  }
  return relativeFormatter.format(Math.round(deltaMs / chosen.ms), chosen.unit)
}

const absoluteFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'medium',
})

/** Full local timestamp, for tooltips beside a relative one. */
export function formatAbsolute(iso: string | undefined): string {
  if (!iso) return '—'
  const at = Date.parse(iso)
  return Number.isNaN(at) ? iso : absoluteFormatter.format(at)
}

/** Milliseconds until `iso`, clamped at zero. `null` when there is no deadline. */
export function msUntil(iso: string | undefined, now = Date.now()): number | null {
  if (!iso) return null
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return null
  return Math.max(0, at - now)
}

/** `a, b and c`, for enumerating capability reasons or missing tools in prose. */
export function formatList(items: readonly string[]): string {
  return listFormatter.format(items)
}

/**
 * Shortens an identifier for a dense table: `sb-1a2b…9f8e`.
 *
 * Keeps both ends because Cube ids share a prefix within a template, so a
 * head-only truncation makes distinct sandboxes look identical.
 */
export function truncateId(id: string, head = 10, tail = 4): string {
  if (id.length <= head + tail + 1) return id
  return `${id.slice(0, head)}…${id.slice(-tail)}`
}

/** `/home/user/project/main.py` → `main.py`. */
export function basename(path: string): string {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path
  const index = trimmed.lastIndexOf('/')
  return index === -1 ? trimmed : trimmed.slice(index + 1)
}

/** `/home/user/project/main.py` → `/home/user/project`. Root stays `/`. */
export function dirname(path: string): string {
  const trimmed = path.endsWith('/') && path.length > 1 ? path.slice(0, -1) : path
  const index = trimmed.lastIndexOf('/')
  if (index <= 0) return '/'
  return trimmed.slice(0, index)
}

/** Joins guest path segments into one absolute path, collapsing duplicate slashes. */
export function joinPath(...segments: string[]): string {
  const joined = segments
    .filter((segment) => segment.length > 0)
    .join('/')
    .replace(/\/{2,}/g, '/')
  return joined.startsWith('/') ? joined : `/${joined}`
}
