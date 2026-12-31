import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { cn } from '../../lib/utils'

export type SnapshotContentsMode = 'full' | 'fs-only'

export const SNAPSHOT_CONTENTS_OPTIONS: readonly {
  value: SnapshotContentsMode
  label: string
}[] = [
  { value: 'full', label: 'Memory and filesystem' },
  { value: 'fs-only', label: 'Filesystem only' },
]

export function snapshotContentsLabel(mode: SnapshotContentsMode | undefined): string {
  return mode === 'fs-only' ? 'Filesystem only' : 'Memory and filesystem'
}

/**
 * The snapshot contents menu, shared by the Snapshot tab toolbar and the capture
 * dialog so both use the console's standard select rather than a native control.
 */
export function SnapshotContentsSelect({
  value,
  onValueChange,
  disabled = false,
  className,
  id,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
}: {
  value: SnapshotContentsMode
  onValueChange: (mode: SnapshotContentsMode) => void
  disabled?: boolean
  className?: string
  id?: string
  'aria-label'?: string
  'aria-describedby'?: string
  'aria-invalid'?: boolean
}) {
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => onValueChange(next as SnapshotContentsMode)}
    >
      <SelectTrigger
        id={id}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        className={cn('h-8 text-xs', className)}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="bg-secondary-bg">
        {SNAPSHOT_CONTENTS_OPTIONS.map((option) => (
          <SelectItem
            key={option.value}
            value={option.value}
            className="data-highlighted:bg-secondary-bg-hover"
          >
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
