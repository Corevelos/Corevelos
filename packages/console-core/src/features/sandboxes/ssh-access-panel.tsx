import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Download,
  Fingerprint,
  KeyRound,
  Plus,
  RefreshCw,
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
  SshAccessAudit,
  SshAccessEndpoint,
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
import { cn } from '../../lib/utils'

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

const SHOWN_SSH_AUDIT_EVENTS = 10

/** Confirmation copy for revoking every SSH token on a sandbox. */
export const SSH_REVOKE_ALL_TOKENS_DESCRIPTION =
  "Every token grant on this sandbox is revoked, its injected public key is removed from the guest's authorized_keys, and active SSH sessions are terminated. If the machine is paused, resume it first; expiry alone only blocks new logins without closing open sessions."

/** Confirmation copy for revoking every authorized SSH public key on a sandbox. */
export const SSH_REVOKE_ALL_KEYS_DESCRIPTION =
  "Every authorized public key on this sandbox is revoked and removed from the guest's authorized_keys, and active SSH sessions are terminated. If the machine is paused, resume it first; expiry alone only blocks new logins without closing open sessions."

/** Where the control plane stores authorized keys for a guest account. */
function sshAuthorizedKeysPath(username: string): string {
  return username === 'root' ? '/root/.ssh/authorized_keys' : `/home/${username}/.ssh/authorized_keys`
}

/** `known_hosts` line pinning a sandbox host key; SSH's logical destination is the sandbox id. */
function sshKnownHostsLine(sandboxId: string, hostKey: string): string {
  return `${sandboxId} ${hostKey}`
}

/** Newest-first view of recent guest sshd auth events, capped for display. */
function shownSshAuditEvents(audit: SshAccessAudit): SshAccessAudit['recent'] {
  return audit.recent.slice(-SHOWN_SSH_AUDIT_EVENTS).reverse()
}

function SshAuditSkeleton() {
  return (
    <div className="space-y-2" role="status" aria-label="Loading SSH audit">
      <div className="grid gap-2 sm:grid-cols-3">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-12 w-full" />
    </div>
  )
}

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

function sshWebSocketUrl(access: SshAccessEndpoint, sandboxId: string): string {
  return `wss://${access.wsPort}-${sandboxId}.${access.domain}`
}

/**
 * Host-key pinning guidance for a grant response. Newer APIs return the
 * sandbox's rotated host key so clients can pin `known_hosts` and demand
 * `StrictHostKeyChecking=yes`; without it, TOFU with a persistent file keeps
 * later key changes rejected.
 */
function SshHostKeyGuidance({
  sandboxId,
  hostKey,
  className,
}: {
  sandboxId: string
  hostKey: string | undefined
  className?: string
}) {
  if (hostKey === undefined || hostKey.length === 0) {
    return (
      <p className={cn('text-xs leading-relaxed text-text-muted', className)}>
        This response did not include a host key. Use{' '}
        <code className="font-mono text-text-secondary">StrictHostKeyChecking=accept-new</code> with a
        persistent <code className="font-mono text-text-secondary">known_hosts</code> file so later
        host-key changes are still rejected.
      </p>
    )
  }
  const line = sshKnownHostsLine(sandboxId, hostKey)
  return (
    <div className={cn('space-y-1.5', className)}>
      <p className="text-xs leading-relaxed text-text-muted">
        Pin this sandbox&apos;s host key in{' '}
        <code className="font-mono text-text-secondary">known_hosts</code> before connecting (for example
        with <code className="font-mono text-text-secondary">StrictHostKeyChecking=yes</code>). The guest
        host key is rotated from the template snapshot to a unique per-sandbox key on the first SSH grant.
      </p>
      <div className="flex items-center gap-2 rounded-md bg-surface-base px-3 py-2 ring-1 ring-border-subtle">
        <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-text-primary">
          {line}
        </code>
        <CopyButton value={line} label="known_hosts line" />
      </div>
    </div>
  )
}

/** Save the one-time OpenSSH private key the API will never return again. */
function downloadPrivateKey(sandboxId: string, privateKey: string): void {
  const blob = new Blob([privateKey], { type: 'application/octet-stream' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `corevelos-${sandboxId}.key`
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

/**
 * One-time disclosure shown right after minting a token grant. The API returns
 * the OpenSSH private key only in this creation response; it is not stored in
 * the console state beyond dismissal and is offered as a download rather than
 * rendered into the page.
 */
export function SshTokenCreatedAlert({
  token,
  sandboxId,
  onDismiss,
}: {
  token: CreateSshTokenResponse
  sandboxId: string
  onDismiss?: () => void
}) {
  return (
    <Alert variant="warn" title="Save the one-time private key now">
      <p>
        This is the only time the one-time private key is shown. It authorizes the{' '}
        <span className="font-mono text-text-primary">{token.username}</span> account on the guest until{' '}
        {tokenLifetime(token)}; its injected public key lives in{' '}
        <code className="font-mono">{sshAuthorizedKeysPath(token.username)}</code>. Revoking the token
        removes that key and terminates active SSH sessions. The recommended one-shot path is the CLI
        command below, which mints a key, connects through CubeProxy, and revokes it when the session ends.
      </p>
      <div className="mt-2 flex items-center gap-2 rounded-md bg-surface-base px-3 py-2 ring-1 ring-border-subtle">
        <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-text-primary">
          {token.command}
        </code>
        <CopyButton value={token.command} label="SSH command" />
      </div>
      <p className="mt-2 text-xs leading-relaxed text-text-muted">
        Endpoint <span className="font-mono">{token.host}</span> · port {token.port} · ProxyCommand{' '}
        <code className="font-mono">{token.proxyCommand}</code>
      </p>
      <SshHostKeyGuidance sandboxId={sandboxId} hostKey={token.hostKey} className="mt-2" />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          size="xs"
          variant="outline"
          onClick={() => downloadPrivateKey(sandboxId, token.privateKey)}
        >
          <Download />
          Download private key
        </Button>
        {onDismiss === undefined ? null : (
          <Button size="xs" variant="ghost" onClick={onDismiss}>
            Dismiss
          </Button>
        )}
      </div>
    </Alert>
  )
}

/** Confirmation shown after authorizing a customer public key. */
export function SshKeyCreatedAlert({
  created,
  onDismiss,
}: {
  created: CreateSshKeyResponse
  onDismiss?: () => void
}) {
  return (
    <Alert variant="info" title="Public key authorized">
      <p>
        Use your matching private key with the command below. The guest account is{' '}
        <span className="font-mono text-text-primary">{created.username}</span> and the key is stored in{' '}
        <code className="font-mono">{sshAuthorizedKeysPath(created.username)}</code>; revoking the key
        removes it and terminates active SSH sessions. The ProxyCommand tunnels to the guest sshd over
        WebSocket at <span className="font-mono">{created.host}</span> (port {created.port}).
      </p>
      <div className="mt-2 flex items-center gap-2 rounded-md bg-surface-base px-3 py-2 ring-1 ring-border-subtle">
        <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-text-primary">
          {created.command}
        </code>
        <CopyButton value={created.command} label="SSH command" />
      </div>
      <div className="mt-2 flex items-center gap-2 rounded-md bg-surface-base px-3 py-2 ring-1 ring-border-subtle">
        <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-text-primary">
          {created.proxyCommand}
        </code>
        <CopyButton value={created.proxyCommand} label="ProxyCommand" />
      </div>
      <SshHostKeyGuidance
        sandboxId={created.record.sandboxId}
        hostKey={created.hostKey}
        className="mt-2"
      />
      {onDismiss === undefined ? null : (
        <div className="mt-2">
          <Button size="xs" variant="ghost" onClick={onDismiss}>
            Dismiss
          </Button>
        </div>
      )}
    </Alert>
  )
}

/**
 * Per-sandbox SSH access management for direct SSH over WebSocket.
 *
 * Everything here goes through the same public API as the CLI/SDK: it mints
 * short-lived token grants (each returning a one-time OpenSSH private key that
 * the control plane injects into the guest's authorized_keys), registers
 * customer OpenSSH public keys, and revokes either kind of grant. The CLI
 * tunnels the SSH stream to the guest sshd over a WebSocket through CubeProxy
 * (`corevelos sandbox ssh <sandboxId>`). The one-time private key exists only
 * in the response rendered immediately after minting; the list endpoints never
 * return it again.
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

  const sshAccess = tokens.data?.sshAccess ?? keys.data?.sshAccess
  const sshAccessUrl = sshAccess === undefined ? null : sshWebSocketUrl(sshAccess, sandboxId)
  const sshUnavailable = tokens.isSuccess && keys.isSuccess && sshAccess === undefined
  const auditEnabled = !paused && sshAccess !== undefined

  const audit = useQuery({
    queryKey: queryKeys.sandboxes.sshAudit(sandboxId),
    queryFn: ({ signal }) => api.getSshAudit(sandboxId, signal),
    enabled: auditEnabled,
    staleTime: 5_000,
    retry: 1,
    refetchInterval: auditEnabled ? 12_000 : false,
  })

  const invalidateAudit = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.sshAudit(sandboxId) })
  }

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
      invalidateAudit()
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
      invalidateAudit()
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
      invalidateAudit()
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
      invalidateAudit()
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
  const accountName = sshUnavailable ? undefined : (sshAccess?.username ?? audit.data?.username)
  const accountIsRoot = accountName === 'root'
  const authorizedKeysPath = accountName === undefined ? null : sshAuthorizedKeysPath(accountName)
  const shownAuditEvents = audit.data === undefined ? [] : shownSshAuditEvents(audit.data)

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

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
      <Alert variant="info" title="SSH over WebSocket to the guest sshd" icon={<ShieldCheck className="size-4" />}>
        <p>
          Connect with standard SSH, SCP, SFTP, and local port forwarding. The Corevelos CLI tunnels SSH over
          a WebSocket to the sandbox's sshd through CubeProxy, authenticating with a short-lived one-time
          key or an OpenSSH public key you authorize below. The guest itself has no Linux password login.
          The sandbox must use an SSH-ready template (for example
          <code className="mx-1 font-mono">corevelos-base</code>,{' '}
          <code className="mx-1 font-mono">corevelos-docker</code>, or{' '}
          <code className="mx-1 font-mono">corevelos-rlvr-code</code>) that exposes the WebSocket sshd
          bridge.
        </p>
        {sshAccess !== undefined && sshAccessUrl !== null ? (
          <div className="space-y-2 pt-1">
            <p>
              Endpoint <span className="font-mono text-text-primary">{sshAccessUrl}</span> · public port{' '}
              {sshAccess.publicPort} · username{' '}
              <span className="font-mono text-text-primary">{sshAccess.username}</span>
            </p>
            <div className="flex items-center gap-2 rounded-md bg-surface-base px-3 py-2 ring-1 ring-border-subtle">
              <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-text-primary">
                corevelos sandbox ssh {sandboxId}
              </code>
              <CopyButton value={`corevelos sandbox ssh ${sandboxId}`} label="SSH command" />
            </div>
            <p className="text-xs leading-relaxed text-text-muted">
              ProxyCommand helper:{' '}
              <code className="font-mono text-text-secondary">{sshAccess.proxyCommand}</code>
            </p>
          </div>
        ) : null}
      </Alert>

      {sshUnavailable ? (
        <Alert variant="warn" title="SSH access is not enabled">
          This deployment does not advertise direct SSH-over-WebSocket access (
          <code className="font-mono">sshAccess</code>). An operator must enable SSH access on the control
          plane and configure an SSH-ready template before tokens or keys can be used.
        </Alert>
      ) : null}

      {paused ? (
        <Alert variant="warn" title="Machine is paused">
          {autoResume === true
            ? 'The next SSH attempt through CubeProxy will wake this machine automatically.'
            : 'Resume this machine before connecting over SSH.'}
        </Alert>
      ) : null}

      <section
        aria-label="SSH access and audit"
        className="rounded-lg border border-border-default bg-surface-base"
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border-subtle px-4 py-3.5">
          <div className="min-w-0 space-y-1">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-text-primary">
              <ShieldCheck className="size-4 text-text-muted" aria-hidden />
              SSH access &amp; audit
            </h2>
            <p className="text-xs leading-relaxed text-text-muted">
              Guest account and sshd hardening, plus a read-only snapshot of active sessions and recent
              authentication events from the guest auth log.
            </p>
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={!auditEnabled}
            loading={auditEnabled && audit.isFetching}
            onClick={invalidateAudit}
          >
            <RefreshCw />
            Refresh
          </Button>
        </div>

        <div className="space-y-4 p-4">
          {accountName !== undefined && authorizedKeysPath !== null ? (
            <div className="space-y-3 rounded-md border border-border-subtle p-3">
              <h3 className="text-sm font-medium text-text-primary">Account &amp; endpoint</h3>
              <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
                <div className="min-w-0 space-y-0.5">
                  <dt className="text-text-muted">Guest SSH account</dt>
                  <dd className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-text-primary">{accountName}</span>
                    <Badge variant={accountIsRoot ? 'neutral' : 'info'}>
                      {accountIsRoot ? 'root · key-only' : 'non-root · passwordless sudo'}
                    </Badge>
                  </dd>
                </div>
                <div className="min-w-0 space-y-0.5">
                  <dt className="text-text-muted">Authorized keys path</dt>
                  <dd className="break-all font-mono text-text-secondary">{authorizedKeysPath}</dd>
                </div>
                {sshAccessUrl === null ? null : (
                  <div className="min-w-0 space-y-0.5 sm:col-span-2">
                    <dt className="text-text-muted">WebSocket SSH endpoint</dt>
                    <dd className="break-all font-mono text-text-secondary">{sshAccessUrl}</dd>
                  </div>
                )}
              </dl>
              <p className="text-xs leading-relaxed text-text-muted">
                {accountIsRoot ? (
                  <>
                    You sign in to the guest as{' '}
                    <span className="font-mono text-text-primary">root</span> in root key-only mode. The
                    managed cloud instead provisions the non-root{' '}
                    <span className="font-mono text-text-primary">corevelos</span> account with
                    passwordless sudo and root key login disabled.
                  </>
                ) : (
                  <>
                    You sign in to the guest as the non-root{' '}
                    <span className="font-mono text-text-primary">{accountName}</span> account. The control
                    plane provisions this Linux user on the first SSH grant with passwordless sudo and
                    disables root SSH login in the guest.
                  </>
                )}
              </p>
              <div className="space-y-1">
                <h4 className="text-xs font-medium text-text-primary">Hardening</h4>
                <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-text-muted marker:text-text-faint">
                  <li>
                    Key-only authentication: no guest Linux password login and no PAM authentication.
                  </li>
                  {accountIsRoot ? (
                    <>
                      <li>
                        Root key-only mode:{' '}
                        <code className="font-mono">PermitRootLogin prohibit-password</code> accepts
                        authorized keys only.
                      </li>
                      <li>
                        sshd rate limits (<code className="font-mono">MaxAuthTries 3</code>,{' '}
                        <code className="font-mono">LoginGraceTime 20</code>, and{' '}
                        <code className="font-mono">MaxStartups 10:30:60</code>) apply in non-root mode.
                      </li>
                    </>
                  ) : (
                    <>
                      <li>
                        Root login is disabled in the guest sshd (
                        <code className="font-mono">PermitRootLogin no</code>).
                      </li>
                      <li>
                        sshd applies <code className="font-mono">MaxAuthTries 3</code>,{' '}
                        <code className="font-mono">LoginGraceTime 20</code>, and{' '}
                        <code className="font-mono">MaxStartups 10:30:60</code> where the image leaves them
                        unset.
                      </li>
                    </>
                  )}
                  <li>
                    Host identity: the first SSH grant rotates the guest to a unique per-sandbox host key.
                    Pin a grant&apos;s <code className="font-mono">hostKey</code> in{' '}
                    <code className="font-mono">known_hosts</code> as{' '}
                    <code className="font-mono">{'<sandboxId> <hostKey>'}</code>.
                  </li>
                </ul>
              </div>
            </div>
          ) : null}

          <div className="space-y-3 rounded-md border border-border-subtle p-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-text-primary">Authentication audit</h3>
              <p className="text-xs leading-relaxed text-text-muted">
                Read-only snapshot of active guest sshd sessions and authentication events from the guest
                sshd auth log tail.
              </p>
            </div>

            {sshUnavailable ? (
              <Alert variant="neutral" title="SSH audit unavailable" icon={null}>
                Direct SSH-over-WebSocket access is not enabled on this deployment, so there is no guest
                SSH account or audit snapshot to show.
              </Alert>
            ) : paused ? (
              <Alert variant="warn" title="Audit unavailable while paused" icon={null}>
                Resume this machine to read active SSH sessions and recent authentication events.
              </Alert>
            ) : sshAccess === undefined ? (
              tokens.isPending || keys.isPending ? (
                <SshAuditSkeleton />
              ) : (
                <Alert variant="neutral" title="SSH audit unavailable" icon={null}>
                  The guest SSH access metadata could not be read for this sandbox, so the audit snapshot
                  is unavailable.
                </Alert>
              )
            ) : audit.isPending ? (
              <SshAuditSkeleton />
            ) : audit.isError ? (
              <ErrorAlert error={audit.error} title="Could not load SSH audit" />
            ) : (
              <>
                <dl className="grid gap-2 sm:grid-cols-3">
                  <div className="rounded-md border border-border-subtle bg-surface-base p-3">
                    <dt className="text-xs text-text-muted">Active sessions</dt>
                    <dd className="mt-0.5 text-lg font-semibold tabular-nums text-text-primary">
                      {audit.data.activeSessions}
                    </dd>
                  </div>
                  <div className="rounded-md border border-border-subtle bg-surface-base p-3">
                    <dt className="text-xs text-text-muted">Accepted logins</dt>
                    <dd className="mt-0.5 text-lg font-semibold tabular-nums text-text-primary">
                      {audit.data.accepted}
                    </dd>
                  </div>
                  <div className="rounded-md border border-border-subtle bg-surface-base p-3">
                    <dt className="text-xs text-text-muted">Failed logins</dt>
                    <dd className="mt-0.5 text-lg font-semibold tabular-nums text-text-primary">
                      {audit.data.failed}
                    </dd>
                  </div>
                </dl>

                <div className="flex flex-wrap items-center gap-2 text-xs leading-relaxed text-text-muted">
                  <Badge variant={audit.data.alert.triggered ? 'error' : 'running'}>
                    {audit.data.alert.triggered
                      ? 'Failed-login alert triggered'
                      : 'Failed-login alert normal'}
                  </Badge>
                  <span>
                    {audit.data.alert.triggered
                      ? `${audit.data.failed} failed login${audit.data.failed === 1 ? '' : 's'} reached the alert threshold of ${audit.data.alert.threshold}.`
                      : `Below the failed-login alert threshold of ${audit.data.alert.threshold}.`}
                  </span>
                </div>

                <p className="text-xs leading-relaxed text-text-muted">
                  Checked {formatTime(audit.data.checkedAt)}. Audit reads are recorded in the control-plane
                  audit log.
                </p>

                {audit.data.logAvailable ? null : (
                  <Alert variant="warn" title="Guest sshd auth log unavailable" icon={null}>
                    Accepted, failed, and recent events could not be read from the guest auth log; the
                    active session count is still reported. Verify{' '}
                    <code className="font-mono">sshd</code> auth logging in the guest image.
                  </Alert>
                )}

                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-xs font-medium text-text-primary">Recent authentication events</h4>
                    {audit.data.recent.length > 0 ? (
                      <span className="text-xs text-text-muted">
                        {audit.data.recent.length > SHOWN_SSH_AUDIT_EVENTS
                          ? `Latest ${SHOWN_SSH_AUDIT_EVENTS} of ${audit.data.recent.length} events`
                          : `${audit.data.recent.length} event${audit.data.recent.length === 1 ? '' : 's'} in the log tail`}
                      </span>
                    ) : null}
                  </div>
                  {audit.data.recent.length === 0 ? (
                    <EmptyState
                      icon={ShieldCheck}
                      title="No SSH authentication events recorded yet"
                      description="Accepted and failed guest sshd logins appear here after the next SSH attempt."
                      className="py-6"
                    />
                  ) : (
                    <ul
                      aria-label="Recent SSH authentication events"
                      className="divide-y divide-border-subtle"
                    >
                      {shownAuditEvents.map((event, index) => (
                        <li
                          key={`${event.event}-${event.user ?? 'unknown'}-${event.source ?? 'unknown'}-${index}`}
                          className="flex flex-col gap-1 py-2 first:pt-0 last:pb-0"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant={event.event === 'accepted' ? 'running' : 'error'}>
                              {event.event === 'accepted' ? 'Accepted' : 'Failed'}
                            </Badge>
                            <span className="font-mono text-xs text-text-primary">
                              {event.user ?? 'unknown user'}
                            </span>
                            {event.source === null ? null : (
                              <span className="text-xs text-text-muted">
                                from <span className="font-mono">{event.source}</span>
                              </span>
                            )}
                          </div>
                          {event.fingerprint === null && event.reason === null ? null : (
                            <p className="break-all text-xs leading-relaxed text-text-muted">
                              {event.fingerprint === null ? null : (
                                <>
                                  Key{' '}
                                  <span className="font-mono text-text-secondary">{event.fingerprint}</span>
                                </>
                              )}
                              {event.fingerprint !== null && event.reason !== null ? ' · ' : null}
                              {event.reason === null ? null : (
                                <>
                                  Reason{' '}
                                  <span className="font-mono text-text-secondary">{event.reason}</span>
                                </>
                              )}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </section>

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
              Short-lived access grants. Minting a token returns a one-time OpenSSH private key that the
              control plane adds to the guest's authorized_keys for the grant's lifetime; the private key is
              shown only once. Prefer{' '}
              <code className="font-mono">corevelos sandbox ssh {sandboxId}</code>, which mints, uses, and
              revokes its own key. Expiry blocks new logins but leaves open sessions running; revoking a
              grant removes its key and terminates active SSH sessions.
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
            <SshTokenCreatedAlert
              token={mintedToken}
              sandboxId={sandboxId}
              onDismiss={() => setMintedToken(null)}
            />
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
                  disabled={sshUnavailable}
                  onChange={(event) => setTokenLabel(event.target.value)}
                />
              )}
            </Field>
            <div className="flex w-full flex-col gap-1.5 sm:w-40">
              <Label htmlFor={tokenTtlId}>Lifetime</Label>
              <Select value={tokenTtl} onValueChange={setTokenTtl} disabled={sshUnavailable}>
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
              disabled={sshUnavailable}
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
              description="Mint a short-lived token to issue a one-time private key grant for SSH access."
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
              Authorize your own OpenSSH public keys for this sandbox. The control plane adds them to the
              guest's authorized_keys; connect with your matching private key using the ProxyCommand below.
              Private keys never leave your machine. Expiry blocks new logins but leaves open sessions
              running; revoking a key removes it and terminates active SSH sessions.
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

          {createdKey !== null ? (
            <SshKeyCreatedAlert created={createdKey} onDismiss={() => setCreatedKey(null)} />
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
                    disabled={sshUnavailable}
                    onChange={(event) => setKeyLabel(event.target.value)}
                  />
                )}
              </Field>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={keyTtlId}>Expiry</Label>
                <Select value={keyTtl} onValueChange={setKeyTtl} disabled={sshUnavailable}>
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
                  disabled={sshUnavailable}
                  onChange={(event) => setPublicKey(event.target.value)}
                />
              )}
            </Field>
            <Button
              type="submit"
              variant="primary"
              loading={authorizeKey.isPending}
              disabled={sshUnavailable}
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
              description="Add an OpenSSH public key above to sign in over WebSocket with your own private key."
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
        description={SSH_REVOKE_ALL_TOKENS_DESCRIPTION}
        confirmLabel="Revoke tokens"
        busy={revokeAllTokens.isPending}
        onConfirm={() => revokeAllTokens.mutate()}
      />
      <ConfirmDialog
        open={confirmKeysOpen}
        onOpenChange={setConfirmKeysOpen}
        title="Revoke all SSH public keys?"
        description={SSH_REVOKE_ALL_KEYS_DESCRIPTION}
        confirmLabel="Revoke keys"
        busy={revokeAllKeys.isPending}
        onConfirm={() => revokeAllKeys.mutate()}
      />
    </div>
  )
}
