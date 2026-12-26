import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Fingerprint,
  KeyRound,
  Plus,
  ShieldCheck,
  Terminal,
  Trash2,
} from 'lucide-react'
import { useId, useState } from 'react'
import { toast } from 'sonner'

import type {
  CreateSshKeyBodyInput,
  CreateSshKeyResponse,
  CreateSshTokenBodyInput,
  CreateSshTokenResponse,
  SshKeySummary,
  SshTokenSummary,
} from '@corevelos/contract'

import { ConfirmDialog } from '../../components/confirm-dialog'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { EmptyState } from '../../components/ui/empty-state'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Field, Label } from '../../components/ui/field'
import { Input, Textarea } from '../../components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select'
import { Skeleton } from '../../components/ui/skeleton'
import { coreApi as api } from '../../lib/api/core-endpoints'
import { describeError, type ErrorDescription } from '../../lib/api/errors'
import { coreQueryKeys as queryKeys } from '../../lib/api/core-keys'

const TOKEN_TTLS = [
  { value: '900', label: '15 minutes' },
  { value: '3600', label: '1 hour' },
  { value: '28800', label: '8 hours' },
  { value: '86400', label: '24 hours' },
] as const

const KEY_TTLS = [
  { value: 'never', label: 'No expiry' },
  { value: '3600', label: '1 hour' },
  { value: '28800', label: '8 hours' },
  { value: '86400', label: '24 hours' },
] as const

function formatTime(value: string | null): string {
  if (value === null) return 'never'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

function GrantStatus({ record }: { record: SshTokenSummary | SshKeySummary }) {
  if (record.revokedAt !== null) return <Badge variant="neutral">revoked</Badge>
  if (record.active) return <Badge variant="running">active</Badge>
  return <Badge variant="paused">expired</Badge>
}

function tokenLifetime(token: CreateSshTokenResponse): string {
  return token.record.expiresAt === null ? 'never' : formatTime(token.record.expiresAt)
}

/**
 * Per-sandbox SSH access management.
 *
 * Everything here goes through the same public SSH gateway as the CLI/SDK: it
 * mints token usernames, registers customer OpenSSH public keys, and revokes
 * either kind of grant. Plaintext tokens exist only in the response rendered
 * immediately after minting (or in the copyable command); the list endpoints
 * never return them again.
 */
export function SshAccessPanel({
  sandboxId,
  paused,
  autoResume,
}: {
  sandboxId: string
  paused: boolean
  autoResume?: boolean
}) {
  const queryClient = useQueryClient()
  const baseId = useId()
  const tokenTtlId = `${baseId}-token-ttl`
  const keyTtlId = `${baseId}-key-ttl`

  const tokens = useQuery({
    queryKey: queryKeys.sandboxes.sshTokens(sandboxId),
    queryFn: ({ signal }) => api.listSshTokens(sandboxId, signal),
    staleTime: 5_000,
    retry: 1,
  })
  const keys = useQuery({
    queryKey: queryKeys.sandboxes.sshKeys(sandboxId),
    queryFn: ({ signal }) => api.listSshKeys(sandboxId, signal),
    staleTime: 5_000,
    retry: 1,
  })

  const [tokenLabel, setTokenLabel] = useState('')
  const [tokenTtl, setTokenTtl] = useState('3600')
  const [tokenError, setTokenError] = useState<ErrorDescription | null>(null)
  const [mintedToken, setMintedToken] = useState<CreateSshTokenResponse | null>(null)

  const [keyLabel, setKeyLabel] = useState('')
  const [publicKey, setPublicKey] = useState('')
  const [keyTtl, setKeyTtl] = useState('never')
  const [keyError, setKeyError] = useState<ErrorDescription | null>(null)
  const [createdKey, setCreatedKey] = useState<CreateSshKeyResponse | null>(null)

  const [confirmTokensOpen, setConfirmTokensOpen] = useState(false)
  const [confirmKeysOpen, setConfirmKeysOpen] = useState(false)

  const gateway = tokens.data?.gateway ?? keys.data?.gateway
  const gatewayUnavailable = tokens.isSuccess && keys.isSuccess && gateway === undefined

  const mintToken = useMutation({
    mutationFn: (body: CreateSshTokenBodyInput) => api.createSshToken(sandboxId, body),
    onSuccess: (token) => {
      setTokenError(null)
      setMintedToken(token)
      setTokenLabel('')
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.sshTokens(sandboxId) })
    },
    onError: (error) => setTokenError(describeError(error)),
  })

  const revokeToken = useMutation({
    mutationFn: (tokenId: string) => api.revokeSshToken(sandboxId, tokenId),
    onSuccess: (_result, tokenId) => {
      setTokenError(null)
      if (mintedToken?.record.id === tokenId) setMintedToken(null)
      toast.success('SSH token revoked')
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.sshTokens(sandboxId) })
    },
    onError: (error) => setTokenError(describeError(error)),
  })

  const revokeAllTokens = useMutation({
    mutationFn: () => api.revokeAllSshTokens(sandboxId),
    onSuccess: (result) => {
      setTokenError(null)
      setConfirmTokensOpen(false)
      setMintedToken(null)
      toast.success(`Revoked ${result.revoked} SSH token${result.revoked === 1 ? '' : 's'}`)
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.sshTokens(sandboxId) })
    },
    onError: (error) => {
      setConfirmTokensOpen(false)
      setTokenError(describeError(error))
    },
  })

  const authorizeKey = useMutation({
    mutationFn: (body: CreateSshKeyBodyInput) => api.createSshKey(sandboxId, body),
    onSuccess: (created) => {
      setKeyError(null)
      setCreatedKey(created)
      setPublicKey('')
      setKeyLabel('')
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.sshKeys(sandboxId) })
    },
    onError: (error) => setKeyError(describeError(error)),
  })

  const revokeKey = useMutation({
    mutationFn: (keyId: string) => api.revokeSshKey(sandboxId, keyId),
    onSuccess: (_result, keyId) => {
      setKeyError(null)
      if (createdKey?.record.id === keyId) setCreatedKey(null)
      toast.success('SSH public key revoked')
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.sshKeys(sandboxId) })
    },
    onError: (error) => setKeyError(describeError(error)),
  })

  const revokeAllKeys = useMutation({
    mutationFn: () => api.revokeAllSshKeys(sandboxId),
    onSuccess: (result) => {
      setKeyError(null)
      setConfirmKeysOpen(false)
      setCreatedKey(null)
      toast.success(`Revoked ${result.revoked} SSH public key${result.revoked === 1 ? '' : 's'}`)
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.sshKeys(sandboxId) })
    },
    onError: (error) => {
      setConfirmKeysOpen(false)
      setKeyError(describeError(error))
    },
  })

  const tokenItems = tokens.data?.items ?? []
  const keyItems = keys.data?.items ?? []
  const hasRevocableTokens = tokenItems.some((item) => item.revokedAt === null)
  const hasRevocableKeys = keyItems.some((item) => item.revokedAt === null)

  const submitToken = () => {
    const label = tokenLabel.trim()
    mintToken.mutate({
      ttlSeconds: Number(tokenTtl),
      ...(label.length > 0 ? { label } : {}),
    })
  }

  const submitKey = () => {
    const label = keyLabel.trim()
    authorizeKey.mutate({
      publicKey: publicKey.trim(),
      ...(label.length > 0 ? { label } : {}),
      ...(keyTtl === 'never' ? {} : { ttlSeconds: Number(keyTtl) }),
    })
  }

  const keyCommand =
    createdKey === null
      ? null
      : `ssh -i <your-private-key> -p ${createdKey.port} ${createdKey.username}@${createdKey.host}`

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
      <Alert variant="info" title="SSH through the Corevelos gateway" icon={<ShieldCheck className="size-4" />}>
        <p>
          Connect with standard SSH, SCP, SFTP, and local port forwarding. Authenticate with a per-sandbox
          token as the SSH username or with an OpenSSH public key you authorize below. The guest itself has
          no Linux password login. The sandbox must use an SSH-ready template (for example
          <code className="mx-1 font-mono">corevelos-ssh</code>) that exposes port 22.
        </p>
        {gateway !== undefined ? (
          <p className="pt-1">
            Gateway <span className="font-mono text-text-primary">{gateway.host}:{gateway.port}</span>
          </p>
        ) : null}
      </Alert>

      {gatewayUnavailable ? (
        <Alert variant="warn" title="SSH gateway is not enabled">
          This deployment has no public SSH gateway configured. An operator must enable
          <code className="mx-1 font-mono">SSH_GATEWAY_ENABLED</code>
          and set
          <code className="mx-1 font-mono">SSH_GATEWAY_PUBLIC_HOST</code>
          before tokens or keys can be used.
        </Alert>
      ) : null}

      {paused ? (
        <Alert variant="warn" title="Machine is paused">
          {autoResume === true
            ? 'The next SSH attempt will wake this machine automatically.'
            : 'Resume this machine before connecting over SSH.'}
        </Alert>
      ) : null}

      <section
        aria-label="SSH access tokens"
        className="rounded-lg border border-border-default bg-surface-base"
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border-subtle px-4 py-3.5">
          <div className="min-w-0 space-y-1">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-text-primary">
              <Terminal className="size-4 text-text-muted" aria-hidden />
              SSH tokens
            </h2>
            <p className="text-xs leading-relaxed text-text-muted">
              Short-lived bearer credentials used as the SSH username. Only a hash is stored, so the token
              is shown once at mint time.
            </p>
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={!hasRevocableTokens || revokeAllTokens.isPending}
            onClick={() => setConfirmTokensOpen(true)}
          >
            <Trash2 />
            Revoke all
          </Button>
        </div>

        <div className="space-y-4 p-4">
          {tokenError !== null ? <ErrorAlert failure={tokenError} /> : null}

          {mintedToken !== null ? (
            <Alert variant="warn" title="Copy this token now">
              <p>
                This is the only time the token is shown. It is the SSH username and expires{' '}
                {tokenLifetime(mintedToken)}.
              </p>
              <div className="mt-2 flex items-center gap-2 rounded-md bg-surface-base px-3 py-2 ring-1 ring-border-subtle">
                <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-text-primary">
                  {mintedToken.command}
                </code>
                <CopyButton value={mintedToken.command} label="SSH command" />
              </div>
              <div className="mt-2">
                <Button size="xs" variant="ghost" onClick={() => setMintedToken(null)}>
                  Dismiss
                </Button>
              </div>
            </Alert>
          ) : null}

          <form
            className="flex flex-col gap-3 rounded-md border border-border-subtle p-3 sm:flex-row sm:items-end"
            onSubmit={(event) => {
              event.preventDefault()
              if (!mintToken.isPending) submitToken()
            }}
          >
            <Field className="min-w-0 flex-1" label="Label (optional)" hint="Only shown in this console.">
              {(control) => (
                <Input
                  {...control}
                  value={tokenLabel}
                  maxLength={80}
                  placeholder="laptop-ci"
                  disabled={gatewayUnavailable}
                  onChange={(event) => setTokenLabel(event.target.value)}
                />
              )}
            </Field>
            <div className="flex w-full flex-col gap-1.5 sm:w-40">
              <Label htmlFor={tokenTtlId}>Lifetime</Label>
              <Select value={tokenTtl} onValueChange={setTokenTtl} disabled={gatewayUnavailable}>
                <SelectTrigger id={tokenTtlId} aria-label="SSH token lifetime">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TOKEN_TTLS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              type="submit"
              variant="primary"
              loading={mintToken.isPending}
              disabled={gatewayUnavailable}
            >
              <Plus />
              Mint token
            </Button>
          </form>

          {tokens.isPending ? (
            <div className="space-y-2">
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
            </div>
          ) : tokens.isError ? (
            <ErrorAlert error={tokens.error} title="Could not load SSH tokens" />
          ) : tokenItems.length === 0 ? (
            <EmptyState
              icon={Terminal}
              title="No SSH tokens yet"
              description="Mint a short-lived token and use it as the SSH username."
              className="py-8"
            />
          ) : (
            <ul className="divide-y divide-border-subtle">
              {tokenItems.map((item) => (
                <li
                  key={item.id}
                  className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-text-primary">
                        {item.label ?? 'Untitled SSH token'}
                      </span>
                      <GrantStatus record={item} />
                    </div>
                    <p className="text-xs leading-relaxed text-text-muted">
                      Created {formatTime(item.createdAt)} · Expires {formatTime(item.expiresAt)} · Last used{' '}
                      {formatTime(item.lastUsedAt)}
                    </p>
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={revokeToken.isPending && revokeToken.variables === item.id}
                    loading={revokeToken.isPending && revokeToken.variables === item.id}
                    onClick={() => revokeToken.mutate(item.id)}
                  >
                    <Trash2 />
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <section
        aria-label="SSH public keys"
        className="rounded-lg border border-border-default bg-surface-base"
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border-subtle px-4 py-3.5">
          <div className="min-w-0 space-y-1">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-text-primary">
              <KeyRound className="size-4 text-text-muted" aria-hidden />
              SSH public keys
            </h2>
            <p className="text-xs leading-relaxed text-text-muted">
              Authorize your own OpenSSH public keys for this sandbox. Their SSH username is the sandbox ID;
              private keys never leave your machine.
            </p>
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={!hasRevocableKeys || revokeAllKeys.isPending}
            onClick={() => setConfirmKeysOpen(true)}
          >
            <Trash2 />
            Revoke all
          </Button>
        </div>

        <div className="space-y-4 p-4">
          {keyError !== null ? <ErrorAlert failure={keyError} /> : null}

          {createdKey !== null && keyCommand !== null ? (
            <Alert variant="info" title="Public key authorized">
              <p>Use your matching private key to connect. The SSH username is the sandbox ID.</p>
              <div className="mt-2 flex items-center gap-2 rounded-md bg-surface-base px-3 py-2 ring-1 ring-border-subtle">
                <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-text-primary">
                  {keyCommand}
                </code>
                <CopyButton value={keyCommand} label="SSH command" />
              </div>
              <div className="mt-2">
                <Button size="xs" variant="ghost" onClick={() => setCreatedKey(null)}>
                  Dismiss
                </Button>
              </div>
            </Alert>
          ) : null}

          <form
            className="space-y-3 rounded-md border border-border-subtle p-3"
            onSubmit={(event) => {
              event.preventDefault()
              if (!authorizeKey.isPending) submitKey()
            }}
          >
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
              <Field label="Label (optional)" hint="Only shown in this console.">
                {(control) => (
                  <Input
                    {...control}
                    value={keyLabel}
                    maxLength={80}
                    placeholder="work-laptop"
                    disabled={gatewayUnavailable}
                    onChange={(event) => setKeyLabel(event.target.value)}
                  />
                )}
              </Field>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={keyTtlId}>Expiry</Label>
                <Select value={keyTtl} onValueChange={setKeyTtl} disabled={gatewayUnavailable}>
                  <SelectTrigger id={keyTtlId} aria-label="SSH public key expiry">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {KEY_TTLS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <Field
              required
              label="OpenSSH public key"
              hint="Paste a public key line such as ssh-ed25519 AAAA… Do not paste a private key."
            >
              {(control) => (
                <Textarea
                  {...control}
                  value={publicKey}
                  maxLength={16_384}
                  placeholder="ssh-ed25519 AAAA… you@example"
                  disabled={gatewayUnavailable}
                  onChange={(event) => setPublicKey(event.target.value)}
                />
              )}
            </Field>
            <Button
              type="submit"
              variant="primary"
              loading={authorizeKey.isPending}
              disabled={gatewayUnavailable}
            >
              <Plus />
              Authorize key
            </Button>
          </form>

          {keys.isPending ? (
            <div className="space-y-2">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : keys.isError ? (
            <ErrorAlert error={keys.error} title="Could not load SSH public keys" />
          ) : keyItems.length === 0 ? (
            <EmptyState
              icon={Fingerprint}
              title="No SSH public keys authorized"
              description="Add an OpenSSH public key above to sign in with your own private key."
              className="py-8"
            />
          ) : (
            <ul className="divide-y divide-border-subtle">
              {keyItems.map((item) => (
                <li
                  key={item.id}
                  className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-text-primary">
                        {item.label ?? 'SSH public key'}
                      </span>
                      <GrantStatus record={item} />
                    </div>
                    <p className="break-all font-mono text-xs text-text-secondary">{item.fingerprint}</p>
                    <p className="text-xs leading-relaxed text-text-muted">
                      Added {formatTime(item.createdAt)} · Expires {formatTime(item.expiresAt)} · Last used{' '}
                      {formatTime(item.lastUsedAt)}
                    </p>
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={revokeKey.isPending && revokeKey.variables === item.id}
                    loading={revokeKey.isPending && revokeKey.variables === item.id}
                    onClick={() => revokeKey.mutate(item.id)}
                  >
                    <Trash2 />
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <ConfirmDialog
        open={confirmTokensOpen}
        onOpenChange={setConfirmTokensOpen}
        title="Revoke all SSH tokens?"
        description="Every active or expired token on this sandbox stops authenticating immediately. Existing SSH connections close when their clients disconnect."
        confirmLabel="Revoke tokens"
        busy={revokeAllTokens.isPending}
        onConfirm={() => revokeAllTokens.mutate()}
      />
      <ConfirmDialog
        open={confirmKeysOpen}
        onOpenChange={setConfirmKeysOpen}
        title="Revoke all SSH public keys?"
        description="Every authorized public key on this sandbox stops authenticating immediately. Existing SSH connections close when their clients disconnect."
        confirmLabel="Revoke keys"
        busy={revokeAllKeys.isPending}
        onConfirm={() => revokeAllKeys.mutate()}
      />
    </div>
  )
}
