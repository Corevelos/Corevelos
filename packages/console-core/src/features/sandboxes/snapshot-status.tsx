import { Badge } from '../../components/ui/badge'

/**
 * Cube reports its own snapshot status strings, so they are shown verbatim rather
 * than mapped onto a fixed set. Only the unambiguous ones get a colour; anything
 * unrecognised stays neutral instead of being guessed into "ready".
 *
 * Shared by the catalogue page and the workspace panel so the same status cannot
 * read as healthy in one place and unknown in the other.
 */
export function SnapshotStatusBadge({ status }: { status: string }) {
  const normalized = status.toLowerCase()
  const variant =
    normalized === 'ready' || normalized === 'available' || normalized === 'completed'
      ? 'running'
      : normalized.includes('fail') || normalized.includes('error')
        ? 'error'
        : 'neutral'
  return <Badge variant={variant}>{status}</Badge>
}
