import { useMutation, useQuery } from '@tanstack/react-query'
import { Eye, EyeOff, ExternalLink, Globe, KeyRound, Lock } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import { coreApi as api } from '../../lib/api/core-endpoints'
import { describeError } from '../../lib/api/errors'
import { usePreviewUrls } from '../../lib/api/core-hooks'
import {
  buildPreviewUrl,
  normalizePreviewPath,
  parsePreviewPort,
  previewTokenHeaderName,
} from '../../lib/preview-url'

/**
 * Preview URLs: reach a port the guest is listening on, from anywhere.
 *
 * The proxy routes by *hostname* — `{port}-{sandboxId}.{domain}` — so any port is a
 * URL and there is nothing to "open" server-side; this panel builds the URL from the
 * one route that answers the domain, the exposure and (while restricted) the token.
 * It does not guess a port: an input the operator types into is the honest surface
 * for "the port my server listens on", and a port that has not been typed into
 * validly shows as not-a-URL rather than as a hostname the proxy would parse into
 * some other sandbox.
 *
 * Exposure is chosen at create and cannot change, so the panel states it rather than
 * offering a toggle that would look like one. The two exposures behave differently
 * in one way an operator must not discover by surprise: a *public* sandbox's preview
 * opens in a browser tab, while a *restricted* one answers 403 to any request that
 * does not carry the traffic token in a header — and a browser navigation cannot
 * carry headers. For restricted sandboxes the panel offers the curl command with the
 * real token embedded for the clipboard, and shows it masked on screen.
 */

/** What the port field opens on: the common dev-server port, not envd's own 49983. */
const DEFAULT_PORT_TEXT = '3000'

function ExposureBadge({ exposure }: { exposure: 'public' | 'restricted' }) {
  return exposure === 'public' ? (
    <Badge variant="running">
      <Globe aria-hidden />
      public
    </Badge>
  ) : (
    <Badge variant="info">
      <Lock aria-hidden />
      restricted · token-gated
    </Badge>
  )
}

function TcpPortMapping({ sandboxId, port }: { sandboxId: string; port: number }) {
  const mapping = useQuery({
    queryKey: ['sandboxes', sandboxId, 'tcp-port', port],
    queryFn: ({ signal }) => api.getExposedPort(sandboxId, port, signal),
    enabled: false,
    retry: false,
    gcTime: 0,
  })

  return (
    <div className="space-y-2 rounded-md border border-border-subtle p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-text-secondary">Direct TCP mapping</span>
        <Button variant="secondary" size="xs" disabled={mapping.isFetching} onClick={() => void mapping.refetch()}>
          {mapping.isFetching ? 'Looking up…' : mapping.data ? 'Refresh mapping' : 'Look up mapping'}
        </Button>
      </div>
      <p className="text-xs text-text-muted">
        The template must expose port {port}. TCP clients need application-level authentication. The address may change after resume.
      </p>
      {mapping.isError ? (
        <p className="text-xs text-tone-warning" role="status">{describeError(mapping.error).title}</p>
      ) : mapping.data && !mapping.isFetching ? (
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 break-all font-mono text-xs">{mapping.data.endpoint}</code>
          <CopyButton value={mapping.data.endpoint} label="TCP endpoint" />
        </div>
      ) : null}
    </div>
  )
}

function previewSchemeForDomain(domain: string): 'http' | 'https' {
  const host = domain.trim().toLowerCase().split(':')[0] ?? ''
  if (host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]') {
    return 'http'
  }
  return 'https'
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function PreviewPanel({ sandboxId, paused }: { sandboxId: string; paused: boolean }) {
  const query = usePreviewUrls(sandboxId)
  const [portText, setPortText] = useState(DEFAULT_PORT_TEXT)
  const [pathText, setPathText] = useState('')
  const [tokenRevealed, setTokenRevealed] = useState(false)
  const [signedError, setSignedError] = useState<string | null>(null)

  const openSigned = useMutation({
    mutationFn: (targetPort: number) =>
      api.createPreviewToken(sandboxId, { port: targetPort, ttlSeconds: 1800 }),
    onSuccess: (minted) => {
      setSignedError(null)
      const suffix = pathText.trim() ? normalizePreviewPath(pathText).replace(/^\/+/, '') : ''
      const finalUrl = suffix ? minted.url.replace('/?cv_token=', `/${suffix}?cv_token=`) : minted.url
      window.open(finalUrl, '_blank', 'noopener,noreferrer')
    },
    onError: (error) => {
      setSignedError(describeError(error).title)
    },
  })

  useEffect(() => {
    setTokenRevealed(false)
    setSignedError(null)
  }, [sandboxId])

  if (query.isPending) {
    return (
      <div className="flex flex-col gap-3 p-4">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    )
  }

  if (query.isError) {
    const { title, hint } = describeError(query.error)
    return (
      <div className="p-4">
        <Alert variant="danger" title={title}>
          {hint}
        </Alert>
      </div>
    )
  }

  const info = query.data
  const port = parsePreviewPort(portText)
  const restricted = info.exposure === 'restricted'
  const token = info.trafficAccessToken
  const scheme = previewSchemeForDomain(info.domain)
  const url =
    port === undefined
      ? null
      : buildPreviewUrl({ domain: info.domain, sandboxId: info.sandboxId, port, path: pathText, scheme })
  const curl =
    url === null
      ? null
      : token === undefined
        ? `curl ${shellSingleQuote(url)}`
        : `curl -H ${shellSingleQuote(`${previewTokenHeaderName()}: ${token}`)} ${shellSingleQuote(url)}`

  return (
    <div className="flex max-w-2xl flex-col gap-4 overflow-y-auto p-4">
      <div className="flex flex-wrap items-center gap-2">
        <ExposureBadge exposure={info.exposure} />
        <span className="text-xs text-text-muted">
          chosen at create — no route changes a machine&rsquo;s exposure afterwards
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Field
          label="Port"
          hint="Any port the guest listens on is reachable — the proxy routes by hostname."
          error={portText.trim() !== '' && port === undefined ? 'A port is 1–65535.' : undefined}
          required
        >
          {(control) => (
            <Input
              {...control}
              value={portText}
              onChange={(event) => setPortText(event.target.value)}
              inputMode="numeric"
              placeholder="3000"
              spellCheck={false}
              autoComplete="off"
              className="w-24"
            />
          )}
        </Field>

        <Field
          label="Path (optional)"
          hint="Appended as typed. Leave empty for the root."
          className="min-w-48 flex-1"
        >
          {(control) => (
            <Input
              {...control}
              value={pathText}
              onChange={(event) => setPathText(event.target.value)}
              placeholder="/index.html"
              spellCheck={false}
              autoComplete="off"
            />
          )}
        </Field>
      </div>

      {url === null ? null : (
        <div className="flex flex-col gap-1.5 rounded-md border border-border-subtle p-2.5">
          <span className="text-xs text-text-faint">Preview URL</span>
          <div className="flex min-w-0 items-center gap-1.5">
            <code className="min-w-0 flex-1 truncate font-mono text-xs text-text-primary">
              {url}
            </code>
            <CopyButton value={url} label="preview URL" />
            {restricted ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={port === undefined || openSigned.isPending}
                onClick={() => port !== undefined && openSigned.mutate(port)}
                title="Mint a short-lived signed preview URL scoped to this port and open it in a new tab."
              >
                <ExternalLink aria-hidden />
                {openSigned.isPending ? 'Opening…' : 'Open signed'}
              </Button>
            ) : (
              <Button variant="secondary" size="sm" asChild>
                <a href={url} target="_blank" rel="noreferrer">
                  <ExternalLink aria-hidden />
                  Open
                </a>
              </Button>
            )}
          </div>
          {signedError ? <p className="text-xs text-state-error" role="alert">{signedError}</p> : null}
        </div>
      )}

      {!restricted && !paused && port !== undefined ? <TcpPortMapping sandboxId={sandboxId} port={port} /> : null}

      {restricted && token !== undefined ? (
        <div className="flex flex-col gap-2 rounded-md border border-border-subtle p-2.5">
          <div className="flex items-center gap-1.5">
            <KeyRound className="size-3.5 text-text-faint" aria-hidden />
            <span className="text-xs font-medium text-text-secondary">Traffic token</span>
            <span className="text-xs text-text-faint">
              every request must carry it as the{' '}
              <span className="font-mono">{previewTokenHeaderName()}</span> header
            </span>
          </div>

          <div className="flex min-w-0 items-center gap-1.5">
            <code className="min-w-0 flex-1 truncate font-mono text-xs text-text-primary">
              {tokenRevealed ? token : '•'.repeat(24)}
            </code>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={tokenRevealed ? 'Hide the traffic token' : 'Reveal the traffic token'}
              onClick={() => setTokenRevealed((previous) => !previous)}
            >
              {tokenRevealed ? <EyeOff /> : <Eye />}
            </Button>
            <CopyButton value={token} label="traffic token" />
          </div>

          {curl === null ? null : (
            <div className="flex min-w-0 items-center gap-1.5">
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-text-secondary">
                curl -H &apos;{previewTokenHeaderName()}: …&apos; {shellSingleQuote(url!)}
              </code>
              <CopyButton value={curl} label="curl command with the token" />
            </div>
          )}

          <p className="text-xs text-text-faint">
            The clipboard copy carries the real token; the line above masks it. Anyone holding
            this token can reach every port of this machine until it is reclaimed.
          </p>
        </div>
      ) : null}

      {restricted && token === undefined ? (
        <Alert variant="warn" title="No token is held for this machine">
          It was created restricted, but this control plane has no exposure record of it —
          pre-dating the feature or created elsewhere. Its ports answer 403 to requests
          carrying no token, and there is no token here to copy.
        </Alert>
      ) : null}

      {paused ? (
        <Alert variant="warn" title="This machine is paused">
          A paused machine answers nothing on any port. Inbound traffic wakes it only if it was
          created with wake-on-traffic — otherwise resume it first.
        </Alert>
      ) : null}

      <p className="text-xs text-text-faint">
        Every field above comes from{' '}
        <span className="font-mono">GET /api/v1/sandboxes/{'{id}'}/preview-urls</span> and the
        builder rule{' '}
        <span className="font-mono">{`${scheme}://{port}-{sandboxId}.{domain}{path}`}</span> — here{' '}
        <span className="font-mono">domain</span> is{' '}
        <span className="font-mono">{info.domain}</span>
        {pathText.trim() === '' ? '' : ` and the path is ${normalizePreviewPath(pathText)}`}.
      </p>
    </div>
  )
}
