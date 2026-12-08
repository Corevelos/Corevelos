import { MAX_VOLUME_MOUNTS_PER_SANDBOX } from '@corevelos/contract'
import { ConsoleLink } from '../../runtime/console-link'
import { Plus, X } from 'lucide-react'
import { useId } from 'react'

import { Button } from '../../components/ui/button'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select'
import { Switch } from '../../components/ui/switch'
import { useVolumes } from '../../lib/api/core-hooks'

export interface MountDraft {
  id: string
  name: string
  path: string
  readOnly: boolean
}

export function newMountDraft(): MountDraft {
  return { id: crypto.randomUUID(), name: '', path: '', readOnly: false }
}

export function VolumeMountsField({
  mounts,
  onChange,
  error,
}: {
  mounts: readonly MountDraft[]
  onChange: (next: readonly MountDraft[]) => void
  error?: string
}) {
  const volumes = useVolumes()
  const available = volumes.data ?? []
  const full = mounts.length >= MAX_VOLUME_MOUNTS_PER_SANDBOX
  const hintId = useId()
  const errorId = useId()

  const update = (id: string, patch: Partial<MountDraft>) => {
    onChange(mounts.map((mount) => (mount.id === id ? { ...mount, ...patch } : mount)))
  }

  return (
    <div className="flex flex-col gap-3">
      <p id={hintId} className="text-xs text-text-muted">
        Attach existing storage at creation. Use a path like <span className="font-mono">/mnt/data</span>; its contents replace that directory.
      </p>

      {volumes.isPending ? (
        <p role="status" className="text-xs text-text-faint">Loading volumes…</p>
      ) : volumes.isError ? (
        <div className="flex items-center justify-between gap-2">
          <p role="alert" className="text-xs text-text-muted">Volumes could not load.</p>
          <Button variant="outline" size="xs" loading={volumes.isFetching} onClick={() => void volumes.refetch()}>Retry</Button>
        </div>
      ) : available.length === 0 ? (
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-text-muted">
            No volumes yet.{' '}
            <ConsoleLink to="/volumes" target="_blank" rel="noreferrer" className="text-text-link hover:underline">
              Create a volume ↗
            </ConsoleLink>
          </p>
          <Button variant="ghost" size="xs" loading={volumes.isFetching} onClick={() => void volumes.refetch()}>Refresh</Button>
        </div>
      ) : null}

      {mounts.map((mount, index) => (
        <div key={mount.id} className="flex flex-col gap-2 rounded-md border border-border-subtle p-2.5">
          <Field label="Volume">
            {(control) => (
              <Select value={mount.name} onValueChange={(value) => update(mount.id, { name: value })}>
                <SelectTrigger {...control} className="h-8 text-xs" aria-describedby={error ? `${hintId} ${errorId}` : hintId} aria-invalid={error ? true : undefined}>
                  <SelectValue placeholder="Select volume" className="truncate" />
                </SelectTrigger>
                <SelectContent className="max-h-56">
                  {available.map((volume) => (
                    <SelectItem
                      key={volume.volumeId}
                      value={volume.name}
                      disabled={mounts.some((other) => other.id !== mount.id && other.name === volume.name)}
                      className="text-xs"
                    >
                      {volume.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field label="Mount path">
            {(control) => (
              <Input
                {...control}
                value={mount.path}
                placeholder="/mnt/data"
                spellCheck={false}
                autoComplete="off"
                className="h-8 font-mono text-xs"
                aria-describedby={error ? `${hintId} ${errorId}` : hintId}
                aria-invalid={error ? true : undefined}
                onChange={(event) => update(mount.id, { path: event.target.value })}
              />
            )}
          </Field>
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-xs text-text-secondary">
              <Switch checked={mount.readOnly} onCheckedChange={(checked) => update(mount.id, { readOnly: checked })} />
              Read-only
            </label>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Remove volume mount ${index + 1}`}
              onClick={() => onChange(mounts.filter((candidate) => candidate.id !== mount.id))}
            >
              <X className="size-3.5" aria-hidden />
            </Button>
          </div>
        </div>
      ))}

      {available.length > 0 || mounts.length > 0 ? (
        <div className="flex items-center justify-between gap-2">
          <Button
            variant="outline"
            size="xs"
            disabled={full || volumes.isPending || volumes.isError || available.every((volume) => mounts.some((mount) => mount.name === volume.name))}
            onClick={() => onChange([...mounts, newMountDraft()])}
          >
            <Plus className="size-3.5" aria-hidden />
            Add volume
          </Button>
          <span className="text-xs text-text-faint">
            {mounts.length}/{MAX_VOLUME_MOUNTS_PER_SANDBOX} mounts{full ? ' · Limit reached' : ''}
          </span>
        </div>
      ) : null}

      {error === undefined ? null : <p id={errorId} role="alert" className="text-xs text-state-error">{error}</p>}
    </div>
  )
}
