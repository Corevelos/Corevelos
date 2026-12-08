import { useState } from 'react'

import {
  CreateApiKeyBodySchema,
  type CreateApiKeyResponse,
} from '@corevelos/contract'

import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { CodeBlock } from '../../components/ui/code-block'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { useActiveProject } from '../workspace/workspace-state'
import { useConsoleFeatures } from '../../runtime/console-context'

const EXPIRY_OPTIONS = [
  { value: 'never', label: 'Never expires', days: null },
  { value: '7d', label: '7 days', days: 7 },
  { value: '30d', label: '30 days', days: 30 },
  { value: '90d', label: '90 days', days: 90 },
] as const

type ExpiryOption = (typeof EXPIRY_OPTIONS)[number]['value']

/**
 * Mint an API key.
 *
 * The whole dialog is organised around one upstream fact: the complete token
 * exists in exactly one response and can never be fetched again. So the dialog
 * has two stages that cannot be mistaken for each other — a small form, then the
 * secret filling the same space — and while the secret is on screen the dialog
 * refuses to close except through the button that acknowledges it. An Escape or
 * an overlay click at that moment would destroy the credential the operator just
 * paid a round trip for, and "you can always mint another" is true but is not a
 * reason to lose this one by accident.
 *
 * The token is copied, never re-typed by hand: 53 characters of base62 with no
 * checksum, so a hand-copied key fails only at the far end, as a 401 in a build
 * log, which is the most expensive possible place to discover a typo.
 */
export function CreateKeyDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (key: CreateApiKeyResponse) => void
}) {
  const features = useConsoleFeatures()
  const [name, setName] = useState('')
  const [aiAccess, setAiAccess] = useState(false)
  const [expiry, setExpiry] = useState<ExpiryOption>('never')
  // The project the key will be bound to. A key is scoped to exactly one project:
  // it creates in — and sees only — this project. Defaults to the active project,
  // and the picker lets the operator bind the key elsewhere in the same workspace.
  const [projectId, setProjectId] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [failure, setFailure] = useState<ReturnType<typeof describeError> | undefined>(undefined)
  /** Set from mint until acknowledged — the marker that the secret is on screen. */
  const [minted, setMinted] = useState<CreateApiKeyResponse | null>(null)

  const active = useActiveProject()
  const projects = active.projects.filter((project) => project.archivedAt === null)
  // The current selection: the operator's explicit pick, else the active project.
  const chosen = projectId ?? active.activeProjectId ?? ''

  const create = useAction('key.create', {
    notifyErrors: false,
    onSuccess: (created) => setMinted(created),
    onError: (error) => setFailure(describeError(error)),
  })

  const reset = () => {
    setName('')
    setAiAccess(false)
    setExpiry('never')
    setProjectId(null)
    setErrors({})
    setFailure(undefined)
    setMinted(null)
  }

  /** While the secret is shown, only the acknowledging button closes the dialog. */
  const requestClose = (next: boolean) => {
    if (create.isPending) return
    if (!next && minted !== null) return
    if (!next) reset()
    onOpenChange(next)
  }

  const acknowledge = () => {
    const created = minted
    reset()
    onOpenChange(false)
    if (created !== null) onCreated(created)
  }

  const submit = () => {
    const expiryDef = EXPIRY_OPTIONS.find((item) => item.value === expiry)
    const expiresAt =
      expiryDef?.days != null
        ? new Date(Date.now() + expiryDef.days * 86_400_000).toISOString()
        : undefined
    const parsed = CreateApiKeyBodySchema.safeParse({
      name: name.trim(),
      ...(chosen === '' ? {} : { projectId: chosen }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    })
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {}
      for (const issue of parsed.error.issues) {
        const key = issue.path[0]
        if (typeof key === 'string' && !(key in fieldErrors)) fieldErrors[key] = issue.message
      }
      setErrors(fieldErrors)
      return
    }
    setErrors({})
    setFailure(undefined)
    create.mutate({
      ...parsed.data,
      ...(features.managedAiKeys ? { aiAccess } : {}),
    } as never)
  }

  return (
    <Dialog open={open} onOpenChange={requestClose}>
      <DialogContent className="max-w-lg">
        {minted === null ? (
          <>
            <DialogHeader>
              <DialogTitle>New API key</DialogTitle>
              <DialogDescription>
                {features.billing
                  ? "A machine credential for the platform's REST surface. It is bound to one project — it creates resources in, and sees only, that project — and its usage is billed to this account and attributed to the key."
                  : "A machine credential for the platform's REST surface. It is bound to one project and creates resources in, and sees only, that project."}
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-4">
              {features.managedAiKeys ? (
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={aiAccess}
                    onChange={(e) => setAiAccess(e.currentTarget.checked)}
                  />
                  Enable platform AI model access on this workspace account
                </label>
              ) : null}
              <Field
                label="Name"
                hint={
                  features.billing
                    ? 'A label for listings and usage views, such as the pipeline or service that will hold it.'
                    : 'A label for listings, such as the pipeline or service that will hold it.'
                }
                error={errors.name}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={name}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="ci-pipeline"
                    onChange={(event) => setName(event.target.value)}
                  />
                )}
              </Field>

              <Field
                label="Expiration"
                hint="Optional automatic expiration timestamp. You can also revoke keys at any time."
                error={errors.expiresAt}
              >
                {(control) => (
                  <Select value={expiry} onValueChange={(next) => setExpiry(next as ExpiryOption)}>
                    <SelectTrigger {...control}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {EXPIRY_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>

              {projects.length > 0 ? (
                <Field
                  label="Project"
                  hint="The key is scoped to this one project. For another project, mint a separate key."
                  error={errors.projectId}
                >
                  {(control) => (
                    <Select value={chosen} onValueChange={(next) => setProjectId(next)}>
                      <SelectTrigger {...control} disabled={active.isLoading}>
                        <SelectValue placeholder={active.isLoading ? 'Loading projects…' : 'Select a project'} />
                      </SelectTrigger>
                      <SelectContent>
                        {projects.map((project) => (
                          <SelectItem key={project.id} value={project.id}>
                            {project.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </Field>
              ) : null}

              {failure === undefined ? null : (
                <Alert variant="danger" title={failure.title}>
                  {failure.hint}
                </Alert>
              )}
            </div>

            <DialogFooter>
              <Button
                variant="ghost"
                size="sm"
                disabled={create.isPending}
                onClick={() => requestClose(false)}
              >
                Cancel
              </Button>
              <Button variant="primary" size="sm" loading={create.isPending} onClick={submit}>
                Mint key
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>API key “{minted.name}” created</DialogTitle>
              <DialogDescription>
                This is the only time the complete key is shown. Copy it now and store it where the
                program that uses it can read it — the service keeps only a one-way digest, so
                nothing and no one can retrieve it afterwards.
              </DialogDescription>
            </DialogHeader>

            <Alert variant="warn" title="Copy it now">
              Once this dialog closes, the secret is gone for good. If it is lost, revoke this key
              and mint another.
            </Alert>

            <CodeBlock copyValue={minted.key} label="Bearer token" wrap className="p-3 text-xs">
              {minted.key}
            </CodeBlock>

            <DialogFooter>
              <Button variant="primary" size="sm" onClick={acknowledge}>
                I've saved it
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
