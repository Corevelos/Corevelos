import {
  EGRESS_AUDIT_LEVELS,
  SandboxNetworkPolicySchema,
  type SandboxNetworkState,
} from '@corevelos/contract'
import { Plus, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { Field, Label } from '../../components/ui/field'
import { Input, Textarea } from '../../components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { Separator } from '../../components/ui/separator'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'

/**
 * Replace a sandbox's egress policy.
 *
 * The route is a `PUT` of the whole policy, so this form is a replacement and says so:
 * a rule left out is a rule removed. Two consequences are surfaced rather than
 * discovered.
 *
 * First, the form seeds from what this control plane last applied, which is all
 * anybody can read — see `EgressPolicy` for why that is not the same as the policy in
 * force. Applying from an unseeded form therefore overwrites, it does not merge.
 *
 * Second, an injected credential's value never comes back from the API. A seeded rule
 * carries its header and format but not its secret, so the value has to be typed again
 * or the injection dropped deliberately. Submitting with it blank is refused here
 * instead of quietly applying a policy that no longer adds the header — which would
 * look identical in this UI and would break the guest's outbound calls with a 401 that
 * has nothing to do with the guest.
 */

type Tri = 'inherit' | 'allow' | 'deny'

interface InjectDraft {
  id: string
  header: string
  format: string
  secret: string
  seeded: boolean
}

interface RuleDraft {
  id: string
  name: string
  host: string
  sni: string
  path: string
  scheme: '' | 'http' | 'https'
  port: string
  methods: string
  action: 'allow' | 'deny'
  audit: '' | (typeof EGRESS_AUDIT_LEVELS)[number]
  injects: InjectDraft[]
}

interface PolicyDraft {
  internet: Tri
  publicTraffic: Tri
  mask: string
  allowOut: string
  denyOut: string
  rules: RuleDraft[]
}

const EMPTY: PolicyDraft = {
  internet: 'inherit',
  publicTraffic: 'inherit',
  mask: '',
  allowOut: '',
  denyOut: '',
  rules: [],
}

function newRule(): RuleDraft {
  return {
    id: crypto.randomUUID(),
    name: '',
    host: '',
    sni: '',
    path: '',
    scheme: '',
    port: '',
    methods: '',
    action: 'allow',
    audit: '',
    injects: [],
  }
}

function seedFrom(state: SandboxNetworkState | undefined): PolicyDraft {
  if (state === undefined || !state.known || state.policy === undefined) return EMPTY
  const policy = state.policy
  const tri = (value: boolean | undefined): Tri =>
    value === undefined ? 'inherit' : value ? 'allow' : 'deny'

  return {
    internet: tri(policy.allowInternetAccess),
    publicTraffic: tri(policy.allowPublicTraffic),
    mask: policy.maskRequestHost ?? '',
    allowOut: (policy.allowOut ?? []).join('\n'),
    denyOut: (policy.denyOut ?? []).join('\n'),
    rules: (policy.rules ?? []).map((rule) => ({
      id: crypto.randomUUID(),
      name: rule.name,
      host: rule.match.host ?? '',
      sni: rule.match.sni ?? '',
      path: rule.match.path ?? '',
      scheme: rule.match.scheme ?? '',
      port: rule.match.port === undefined ? '' : String(rule.match.port),
      methods: (rule.match.method ?? []).join(', '),
      action: rule.action.allow ? 'allow' : 'deny',
      audit: rule.action.audit ?? '',
      injects: (rule.action.inject ?? []).map((inject) => ({
        id: crypto.randomUUID(),
        header: inject.header,
        format: inject.format ?? '',
        secret: '',
        seeded: true,
      })),
    })),
  }
}

const lines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')

function buildPolicy(draft: PolicyDraft): unknown {
  const flag = (value: Tri) => (value === 'inherit' ? undefined : value === 'allow')
  const allowOut = lines(draft.allowOut)
  const denyOut = lines(draft.denyOut)

  return {
    allowInternetAccess: flag(draft.internet),
    allowPublicTraffic: flag(draft.publicTraffic),
    maskRequestHost: draft.mask.trim() === '' ? undefined : draft.mask.trim(),
    allowOut: allowOut.length === 0 ? undefined : allowOut,
    denyOut: denyOut.length === 0 ? undefined : denyOut,
    rules:
      draft.rules.length === 0
        ? undefined
        : draft.rules.map((rule) => {
            const methods = rule.methods
              .split(/[,\s]+/)
              .map((method) => method.trim().toUpperCase())
              .filter((method) => method !== '')

            return {
              name: rule.name.trim(),
              match: {
                host: rule.host.trim() === '' ? undefined : rule.host.trim(),
                sni: rule.sni.trim() === '' ? undefined : rule.sni.trim(),
                path: rule.path.trim() === '' ? undefined : rule.path.trim(),
                scheme: rule.scheme === '' ? undefined : rule.scheme,
                port: rule.port.trim() === '' ? undefined : Number(rule.port.trim()),
                method: methods.length === 0 ? undefined : methods,
              },
              action: {
                allow: rule.action === 'allow',
                audit: rule.audit === '' ? undefined : rule.audit,
                inject:
                  rule.injects.length === 0
                    ? undefined
                    : rule.injects.map((inject) => ({
                        header: inject.header.trim(),
                        secret: inject.secret,
                        format: inject.format.trim() === '' ? undefined : inject.format.trim(),
                      })),
              },
            }
          }),
  }
}

function TriSelect({
  label,
  hint,
  value,
  onChange,
  allowLabel = 'Allow',
  denyLabel = 'Restrict',
  disabled = false,
}: {
  label: string
  hint: string
  value: Tri
  onChange: (next: Tri) => void
  allowLabel?: string
  denyLabel?: string
  disabled?: boolean
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label>{label}</Label>
      <Select value={value} disabled={disabled} onValueChange={(next) => onChange(next as Tri)}>
        <SelectTrigger aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="inherit">Template default</SelectItem>
          <SelectItem value="allow">{allowLabel}</SelectItem>
          <SelectItem value="deny">{denyLabel}</SelectItem>
        </SelectContent>
      </Select>
      <p className="text-xs text-text-faint">{hint}</p>
    </div>
  )
}

export function EgressPolicyDialog({
  sandboxId,
  open,
  onOpenChange,
  current,
}: {
  sandboxId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  current: SandboxNetworkState | undefined
}) {
  const [draft, setDraft] = useState<PolicyDraft>(EMPTY)
  const [topErrors, setTopErrors] = useState<Record<string, string>>({})
  const [ruleErrors, setRuleErrors] = useState<Record<string, string[]>>({})
  const [failure, setFailure] = useState<ReturnType<typeof describeError> | undefined>(undefined)
  const seeded = useRef(false)

  useEffect(() => {
    if (!open) {
      seeded.current = false
      return
    }
    if (seeded.current) return
    seeded.current = true
    setDraft(seedFrom(current))
    setTopErrors({})
    setRuleErrors({})
    setFailure(undefined)
  }, [open, current])

  const apply = useAction('network.setPolicy', {
    notifyErrors: false,
    successMessage: () => 'Network settings updated.',
    onSuccess: () => onOpenChange(false),
    onError: (error) => setFailure(describeError(error)),
  })

  const patchRule = (id: string, patch: Partial<RuleDraft>) => {
    setDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)),
    }))
    setRuleErrors((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  const patchInject = (ruleId: string, injectId: string, patch: Partial<InjectDraft>) =>
    setDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((rule) =>
        rule.id === ruleId
          ? {
              ...rule,
              injects: rule.injects.map((inject) =>
                inject.id === injectId ? { ...inject, ...patch } : inject,
              ),
            }
          : rule,
      ),
    }))

  const submit = () => {
    const parsed = SandboxNetworkPolicySchema.safeParse(buildPolicy(draft))
    if (!parsed.success) {
      const top: Record<string, string> = {}
      const perRule: Record<string, string[]> = {}
      for (const issue of parsed.error.issues) {
        const [first, second, ...rest] = issue.path
        if (first === 'rules' && typeof second === 'number') {
          const ruleId = draft.rules[second]?.id
          if (ruleId !== undefined) {
            const where = rest.length === 0 ? 'rule' : rest.join('.')
            perRule[ruleId] = [...(perRule[ruleId] ?? []), `${where}: ${issue.message}`]
          }
        } else if (typeof first === 'string') {
          top[first] = top[first] ?? issue.message
        } else {
          top.policy = top.policy ?? issue.message
        }
      }
      setTopErrors(top)
      setRuleErrors(perRule)
      return
    }
    setTopErrors({})
    setRuleErrors({})
    setFailure(undefined)
    apply.mutate({ sandboxId, ...parsed.data })
  }

  const hasSeededSecret = draft.rules.some((rule) =>
    rule.injects.some((inject) => inject.seeded && inject.secret.trim() === ''),
  )

  return (
    <Dialog open={open} onOpenChange={apply.isPending ? undefined : onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Network settings</DialogTitle>
          <DialogDescription>
            Update internet access and request rules. Saving replaces the current policy, including any rules you remove.
          </DialogDescription>
        </DialogHeader>

        <div className="flex max-h-[65vh] flex-col gap-4 overflow-y-auto pr-1">
          {current?.known === false ? (
            <Alert variant="warn" title="Current settings are unavailable">
              Saving replaces any existing network policy. Review all settings before applying.
            </Alert>
          ) : null}
          {hasSeededSecret ? (
            <Alert variant="warn" title="A credential has to be typed again">
              Re-enter saved credentials or remove their headers before saving.
            </Alert>
          ) : null}
          {draft.rules.some(rule => rule.injects.length > 0) ? (
            <Alert variant="warn" title="Use HTTPS for injected credentials">
              Plain HTTP exposes headers in transit. Select HTTPS and use a trusted destination that doesn’t echo request headers.
            </Alert>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <TriSelect
              label="Internet access"
              hint="Allow internet access or restrict it to the destinations and rules below."
              value={draft.internet}
              onChange={(internet) => setDraft((prev) => ({ ...prev, internet }))}
            />
            <TriSelect
              label="Public access"
              allowLabel="Public"
              denyLabel="Require access token"
              hint="Preview link exposure is fixed when a machine is created."
              value={draft.publicTraffic}
              disabled
              onChange={(publicTraffic) => setDraft((prev) => ({ ...prev, publicTraffic }))}
            />
          </div>

          <Field
            label="Request hostname override"
            hint="Optional hostname for outgoing requests."
            error={topErrors.maskRequestHost}
          >
            {(control) => (
              <Input
                {...control}
                value={draft.mask}
                spellCheck={false}
                className="font-mono text-xs"
                placeholder="api.internal"
                onChange={(event) => setDraft((prev) => ({ ...prev, mask: event.target.value }))}
              />
            )}
          </Field>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Allowed destinations"
              hint="Hostname, IP or CIDR, one per line. Blank means inherit, not an empty list."
              error={topErrors.allowOut}
            >
              {(control) => (
                <Textarea
                  {...control}
                  value={draft.allowOut}
                  rows={3}
                  spellCheck={false}
                  className="font-mono text-xs"
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, allowOut: event.target.value }))
                  }
                />
              )}
            </Field>
            <Field
              label="Blocked destinations"
              hint="Same syntax. 0.0.0.0/0 here is a catch-all deny."
              error={topErrors.denyOut}
            >
              {(control) => (
                <Textarea
                  {...control}
                  value={draft.denyOut}
                  rows={3}
                  spellCheck={false}
                  className="font-mono text-xs"
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, denyOut: event.target.value }))
                  }
                />
              )}
            </Field>
          </div>

          <Separator />

          <div className="flex items-center gap-2">
            <Label>Request rules</Label>
            <span className="text-xs text-text-faint">{draft.rules.length}/64</span>
            <div className="ml-auto">
              <Button
                variant="outline"
                size="xs"
                disabled={draft.rules.length >= 64}
                onClick={() => setDraft((prev) => ({ ...prev, rules: [...prev.rules, newRule()] }))}
              >
                <Plus className="size-3.5" aria-hidden />
                Add rule
              </Button>
            </div>
          </div>

          {topErrors.rules === undefined ? null : (
            <p className="text-xs text-tone-danger">{topErrors.rules}</p>
          )}
          {topErrors.policy === undefined ? null : (
            <p className="text-xs text-tone-danger">{topErrors.policy}</p>
          )}

          {draft.rules.length === 0 ? (
            <p className="text-xs text-text-faint">
              No request rules added. Rules without match fields apply to all requests.
            </p>
          ) : null}

          {draft.rules.map((rule, index) => (
            <div key={rule.id} className="flex flex-col gap-2 rounded-md border border-border-subtle p-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  value={rule.name}
                  aria-label="Rule name"
                  placeholder="rule name"
                  spellCheck={false}
                  className="w-40 font-mono text-xs"
                  onChange={(event) => patchRule(rule.id, { name: event.target.value })}
                />
                <Select
                  value={rule.action}
                  onValueChange={(value) =>
                    patchRule(rule.id, { action: value === 'deny' ? 'deny' : 'allow' })
                  }
                >
                  <SelectTrigger className="w-28" aria-label="Allow or deny">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="allow">Allow</SelectItem>
                    <SelectItem value="deny">Block</SelectItem>
                  </SelectContent>
                </Select>
                <Select
                  value={rule.audit === '' ? 'default' : rule.audit}
                  onValueChange={(value) =>
                    patchRule(rule.id, {
                      audit: value === 'default' ? '' : (value as RuleDraft['audit']),
                    })
                  }
                >
                  <SelectTrigger className="w-40" aria-label="Request logging">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="default">Logging: default</SelectItem>
                    {EGRESS_AUDIT_LEVELS.map((level) => (
                      <SelectItem key={level} value={level}>
                        {level === 'none' ? 'Logging off' : level === 'full' ? 'Full requests' : 'Request metadata'}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Remove rule ${index + 1}`}
                  className="ml-auto"
                  onClick={() => {
                    setDraft((prev) => ({
                      ...prev,
                      rules: prev.rules.filter((candidate) => candidate.id !== rule.id),
                    }))
                    setRuleErrors((prev) => {
                      if (!(rule.id in prev)) return prev
                      const next = { ...prev }
                      delete next[rule.id]
                      return next
                    })
                  }}
                >
                  <X className="size-3.5" aria-hidden />
                </Button>
              </div>

              <div className="grid gap-2 sm:grid-cols-3">
                <Input
                  value={rule.host}
                  aria-label="Host to match"
                  placeholder="host api.example.com"
                  spellCheck={false}
                  className="font-mono text-xs"
                  onChange={(event) => patchRule(rule.id, { host: event.target.value })}
                />
                <Input
                  value={rule.sni}
                  aria-label="TLS server name to match"
                  placeholder="TLS hostname"
                  spellCheck={false}
                  className="font-mono text-xs"
                  onChange={(event) => patchRule(rule.id, { sni: event.target.value })}
                />
                <Input
                  value={rule.path}
                  aria-label="Path to match"
                  placeholder="/v1/chat"
                  spellCheck={false}
                  className="font-mono text-xs"
                  onChange={(event) => patchRule(rule.id, { path: event.target.value })}
                />
                <Select
                  value={rule.scheme === '' ? 'any' : rule.scheme}
                  onValueChange={(value) =>
                    patchRule(rule.id, { scheme: value === 'any' ? '' : (value as 'http' | 'https') })
                  }
                >
                  <SelectTrigger aria-label="Scheme">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="any">scheme: any</SelectItem>
                    <SelectItem value="http">http</SelectItem>
                    <SelectItem value="https">https</SelectItem>
                  </SelectContent>
                </Select>
                <Input
                  value={rule.port}
                  aria-label="Port to match"
                  placeholder="port (needs a scheme)"
                  inputMode="numeric"
                  className="text-xs"
                  onChange={(event) => patchRule(rule.id, { port: event.target.value })}
                />
                <Input
                  value={rule.methods}
                  aria-label="Methods to match"
                  placeholder="GET, POST"
                  spellCheck={false}
                  className="font-mono text-xs"
                  onChange={(event) => patchRule(rule.id, { methods: event.target.value })}
                />
              </div>

              {rule.injects.map((inject) => (
                <div key={inject.id} className="flex flex-wrap items-center gap-2 rounded-md bg-surface-sunken p-2">
                  <Input
                    value={inject.header}
                    aria-label="Header to inject"
                    placeholder="Authorization"
                    spellCheck={false}
                    className="w-40 font-mono text-xs"
                    onChange={(event) =>
                      patchInject(rule.id, inject.id, { header: event.target.value })
                    }
                  />
                  <Input
                    value={inject.format}
                    aria-label="Header format"
                    placeholder="Bearer ${SECRET}"
                    spellCheck={false}
                    className="w-44 font-mono text-xs"
                    onChange={(event) =>
                      patchInject(rule.id, inject.id, { format: event.target.value })
                    }
                  />
                  <Input
                    value={inject.secret}
                    type="password"
                    aria-label="Credential value"
                    autoComplete="off"
                    placeholder={inject.seeded ? 'retype the value' : 'credential value'}
                    className="w-44 text-xs"
                    onChange={(event) =>
                      patchInject(rule.id, inject.id, { secret: event.target.value })
                    }
                  />
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Remove this injection"
                    onClick={() =>
                      patchRule(rule.id, {
                        injects: rule.injects.filter((candidate) => candidate.id !== inject.id),
                      })
                    }
                  >
                    <X className="size-3.5" aria-hidden />
                  </Button>
                </div>
              ))}

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    patchRule(rule.id, {
                      injects: [
                        ...rule.injects,
                        {
                          id: crypto.randomUUID(),
                          header: '',
                          format: 'Bearer ${SECRET}',
                          secret: '',
                          seeded: false,
                        },
                      ],
                    })
                  }
                >
                  <Plus className="size-3.5" aria-hidden />
                  Inject a credential
                </Button>
                <span className="text-xs text-text-faint">
                  Use trusted, allowed HTTPS destinations. Include <span className="font-mono">{'${SECRET}'}</span> in the format.
                </span>
              </div>

              {(ruleErrors[rule.id] ?? []).map((message) => (
                <p key={message} className="text-xs text-tone-danger">
                  {message}
                </p>
              ))}
            </div>
          ))}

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
            disabled={apply.isPending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button variant="primary" size="sm" loading={apply.isPending} onClick={submit}>
            Save network settings
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
