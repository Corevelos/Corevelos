import {
  CreateAgentCredentialProfileBodySchema,
  UpdateAgentCredentialProfileBodySchema,
  type AgentCredentialProfile,
} from '@corevelos/contract'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { Button } from '../../components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { useCreateAgentCredentialProfile, useRenameAgentCredentialProfile } from './api'

const NO_COPY = '__none__'

export function CreateAgentCredentialProfileDialog({
  open,
  onOpenChange,
  profiles,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  profiles: readonly AgentCredentialProfile[]
}) {
  const [name, setName] = useState('')
  const [copyFrom, setCopyFrom] = useState(NO_COPY)
  const [fieldError, setFieldError] = useState<string | undefined>(undefined)
  const mutation = useCreateAgentCredentialProfile()

  useEffect(() => {
    if (!open) return
    setName('')
    setCopyFrom(NO_COPY)
    setFieldError(undefined)
    mutation.reset()
    // Reset only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const submit = () => {
    const parsed = CreateAgentCredentialProfileBodySchema.safeParse({
      name: name.trim(),
      ...(copyFrom === NO_COPY ? {} : { copyFrom }),
    })
    if (!parsed.success) {
      setFieldError(parsed.error.issues[0]?.message ?? 'Enter a profile name.')
      return
    }
    setFieldError(undefined)
    mutation.mutate(parsed.data, {
      onSuccess: (profile) => {
        toast.success(`Created credential profile “${profile.name}”.`)
        onOpenChange(false)
      },
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (mutation.isPending) return
        onOpenChange(next)
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>New credential profile</DialogTitle>
          <DialogDescription>
            Profiles let you keep separate accounts per project or team. Agents use the default
            profile unless a prompt or swarm task names another one.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <Field label="Profile name" required error={fieldError} hint="Up to 100 characters.">
            {(control) => (
              <Input
                {...control}
                value={name}
                onChange={(event) => {
                  setName(event.target.value)
                  setFieldError(undefined)
                }}
                placeholder="Work"
                autoComplete="off"
                autoFocus
              />
            )}
          </Field>

          <Field
            label="Copy API-key accounts from"
            hint="Copies API-key and token accounts only. Subscription sign-ins are never copied."
          >
            {(control) => (
              <Select value={copyFrom} onValueChange={setCopyFrom}>
                <SelectTrigger id={control.id} aria-label="Copy API-key accounts from">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_COPY}>Start empty</SelectItem>
                  {profiles.map((profile) => (
                    <SelectItem key={profile.id} value={profile.id}>
                      {profile.name}
                      {profile.isDefault ? ' (default)' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>

          {mutation.isError ? (
            <ErrorAlert error={mutation.error} title="Could not create the profile" />
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={mutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={mutation.isPending}>
              Create profile
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function RenameAgentCredentialProfileDialog({
  profile,
  onOpenChange,
}: {
  profile: AgentCredentialProfile | null
  onOpenChange: (open: boolean) => void
}) {
  const [name, setName] = useState('')
  const [fieldError, setFieldError] = useState<string | undefined>(undefined)
  const mutation = useRenameAgentCredentialProfile()
  const open = profile !== null

  useEffect(() => {
    if (!open || profile === null) return
    setName(profile.name)
    setFieldError(undefined)
    mutation.reset()
    // Reset only when the target profile changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, profile?.id])

  const submit = () => {
    if (profile === null) return
    const parsed = UpdateAgentCredentialProfileBodySchema.safeParse({ name: name.trim() })
    if (!parsed.success) {
      setFieldError(parsed.error.issues[0]?.message ?? 'Enter a profile name.')
      return
    }
    setFieldError(undefined)
    mutation.mutate(
      { profileId: profile.id, name: parsed.data.name },
      {
        onSuccess: (updated) => {
          toast.success(`Renamed profile to “${updated.name}”.`)
          onOpenChange(false)
        },
      },
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (mutation.isPending) return
        onOpenChange(next)
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Rename credential profile</DialogTitle>
          <DialogDescription>
            Account references by profile name resolve to this profile. Existing sandboxes and
            running agents are unaffected until their next turn.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <Field label="Profile name" required error={fieldError}>
            {(control) => (
              <Input
                {...control}
                value={name}
                onChange={(event) => {
                  setName(event.target.value)
                  setFieldError(undefined)
                }}
                autoComplete="off"
                autoFocus
              />
            )}
          </Field>

          {mutation.isError ? (
            <ErrorAlert error={mutation.error} title="Could not rename the profile" />
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={mutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={mutation.isPending}>
              Save name
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
