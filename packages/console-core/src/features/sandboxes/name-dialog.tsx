import { useEffect, useRef, useState, type FormEvent } from 'react'

import { Button } from '../../components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { joinPath } from '../../lib/format'
import { validateName } from '../../lib/names'

/**
 * The one dialog behind "new file", "new folder" and "rename".
 *
 * All three ask for a single name inside a known directory, differ only in wording,
 * and share every rule about what a name may be. Three dialogs would be three places
 * for those rules to drift apart.
 */

export interface NameRequest {
  readonly kind: 'file' | 'directory' | 'rename'
  /** The directory the name lands in. Never part of the name itself. */
  readonly parent: string
  /** Pre-filled for a rename, empty for a create. */
  readonly initial: string
  /** Names already taken in `parent`, so a collision is caught before the request. */
  readonly siblings: readonly string[]
  /** Rename only: what is being renamed, for the description. */
  readonly subject?: string
}

/**
 * Why a name cannot be used, or `undefined` when it can.
 *
 * Deliberately client-side *and* not authoritative: the guest's filesystem is the
 * only thing that can truly refuse a name. This exists so the common mistakes —
 * blank, a stray slash, a name already in the directory — are answered instantly
 * instead of as a round-trip and a toast.
 */

const WORDING = {
  file: { title: 'New file', label: 'File name', confirm: 'Create file' },
  directory: { title: 'New folder', label: 'Folder name', confirm: 'Create folder' },
  rename: { title: 'Rename', label: 'New name', confirm: 'Rename' },
} as const

export function NameDialog({
  request,
  busy = false,
  onOpenChange,
  onSubmit,
}: {
  request: NameRequest | null
  busy?: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (name: string) => void
}) {
  const [name, setName] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const kind = request?.kind ?? 'file'
  const wording = WORDING[kind]

  /**
   * Reset when a *different* request opens, not on every render: the operator's
   * typing has to survive the re-render a keystroke causes.
   */
  const requestId = request === null ? null : `${request.kind}:${joinPath(request.parent, request.initial)}`
  const lastRequestId = useRef<string | null>(null)
  useEffect(() => {
    if (requestId === lastRequestId.current) return
    lastRequestId.current = requestId
    setName(request?.initial ?? '')
  }, [requestId, request?.initial])

  const error = request === null ? undefined : validateName(name, request)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (request === null || error !== undefined || busy) return
    onSubmit(name.trim())
  }

  /**
   * A rename selects the stem and leaves the extension alone. Renaming
   * `server.test.ts` almost never means changing `.ts`, and having to arrow past it
   * every time is the kind of friction that makes people rename in the terminal.
   */
  const selectStem = () => {
    const input = inputRef.current
    if (input === null || kind !== 'rename') return
    const dot = input.value.lastIndexOf('.')
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
  }

  return (
    <Dialog open={request !== null} onOpenChange={busy ? undefined : onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>{wording.title}</DialogTitle>
            <DialogDescription>
              {kind === 'rename'
                ? `Moves ${request?.subject ?? 'this entry'} within ${request?.parent ?? ''}.`
                : `In ${request?.parent ?? ''}.`}
            </DialogDescription>
          </DialogHeader>

          <div className="px-5 py-4">
            <Field
              label={wording.label}
              error={name.length === 0 ? undefined : error}
              hint={
                kind === 'directory'
                  ? 'Parents are created as needed.'
                  : kind === 'file'
                    ? 'Created empty and opened in the editor.'
                    : undefined
              }
              required
            >
              {(control) => (
                <Input
                  {...control}
                  ref={inputRef}
                  value={name}
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  onFocus={selectStem}
                  onChange={(event) => setName(event.target.value)}
                />
              )}
            </Field>
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" loading={busy} disabled={error !== undefined}>
              {wording.confirm}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
