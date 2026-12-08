import { parseContentDispositionFilename } from './api/content-disposition'
import { basename, formatBytes, joinPath } from './format'

/**
 * The decisions a transfer needs made before any byte moves (stage S4 item 6).
 *
 * Pure on purpose. Whether a file is too large for this deployment, what path it
 * will land on, and what name a download is saved under are the three things about
 * an upload or a download that can be wrong in a way the user only discovers
 * afterwards — so they are decided here, where a test can pin them down, rather
 * than inside a component that also owns a drop target and a progress bar.
 */

/** The little a plan needs to know about a file — `File` satisfies it. */
export interface UploadCandidate {
  name: string
  size: number
}

export interface PlannedUpload<T extends UploadCandidate> {
  candidate: T
  /** Absolute guest path this file will be written to. */
  path: string
}

export interface RefusedUpload {
  name: string
  size: number
  /** Why it was not sent, in words a user can act on. */
  reason: string
}

export interface UploadPlan<T extends UploadCandidate> {
  accepted: readonly PlannedUpload<T>[]
  refused: readonly RefusedUpload[]
}

/**
 * Splits a dropped or picked batch into what will be sent and what will not.
 *
 * Refusals happen here rather than at the API because a 413 arrives *after* the
 * bytes have been pushed: on a slow uplink a user can wait minutes to be told the
 * file was never going to be accepted. `maxBytes` is the ceiling this deployment
 * serves, so the message states the real limit rather than a compiled-in guess.
 *
 * A name carrying a separator is refused rather than trimmed to its basename. The
 * only way to get one is a folder drop, and quietly flattening `src/index.ts` into
 * `index.ts` next to another `index.ts` loses a file without saying so.
 */
export function planUpload<T extends UploadCandidate>(
  candidates: readonly T[],
  directory: string,
  maxBytes: number,
): UploadPlan<T> {
  const accepted: PlannedUpload<T>[] = []
  const refused: RefusedUpload[] = []
  const taken = new Set<string>()

  for (const candidate of candidates) {
    const name = candidate.name.trim()
    if (name.length === 0 || name === '.' || name === '..') {
      refused.push({ name: candidate.name, size: candidate.size, reason: 'It has no usable name.' })
      continue
    }
    if (name.includes('/') || name.includes('\\')) {
      refused.push({
        name,
        size: candidate.size,
        reason: 'Folders are not uploaded — pick the files inside it.',
      })
      continue
    }
    if (candidate.size > maxBytes) {
      refused.push({
        name,
        size: candidate.size,
        reason: `${formatBytes(candidate.size)} is over the ${formatBytes(maxBytes)} this deployment accepts per file.`,
      })
      continue
    }
    if (taken.has(name)) {
      refused.push({ name, size: candidate.size, reason: 'Named twice in one batch.' })
      continue
    }
    taken.add(name)
    accepted.push({ candidate, path: joinPath(directory, name) })
  }

  return { accepted, refused }
}

/**
 * What a downloaded file is saved as.
 *
 * The header wins, because it carries the guest's own basename and the API sends it
 * in the RFC 8187 form that survives a non-ASCII name. The path is the fallback for
 * the case that costs nothing to handle and is easy to hit: a proxy that drops the
 * header, or a cross-origin response that does not expose it.
 */
export function downloadName(headerFilename: string | undefined, guestPath: string): string {
  if (headerFilename !== undefined && headerFilename.length > 0) return headerFilename
  const fallback = basename(guestPath)
  return fallback.length > 0 ? fallback : 'download'
}

/** `downloadName` straight from the header value, for a caller holding the raw header. */
export function downloadNameFromHeader(header: string | null, guestPath: string): string {
  return downloadName(parseContentDispositionFilename(header), guestPath)
}

/**
 * Whole-percent progress, or `undefined` when the total is not known yet.
 *
 * `undefined` rather than 0 so a bar can render as indeterminate instead of
 * claiming a transfer has not started when what is unknown is its size.
 */
export function progressPercent(loaded: number, total: number | undefined): number | undefined {
  if (total === undefined || total <= 0) return loaded > 0 ? undefined : 0
  return Math.min(100, Math.round((loaded / total) * 100))
}

/** `1.2 MiB of 4.0 MiB`, or just the moved figure when the total is unknown. */
export function transferSizeLabel(loaded: number, total: number | undefined): string {
  if (total === undefined) return formatBytes(loaded)
  return `${formatBytes(loaded)} of ${formatBytes(total)}`
}
