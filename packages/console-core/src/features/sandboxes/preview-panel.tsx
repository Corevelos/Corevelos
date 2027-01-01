import { stripLeadingSlashes } from '../../lib/text-normalize'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ChevronDown, ExternalLink, Eye, EyeOff, Globe, KeyRound, Lock } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import { Tooltip } from '../../components/ui/tooltip'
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
 * The layout stays deliberately quiet: one card for port/path and the resulting URL,
 * one card for the token when the sandbox is restricted, and a collapsed disclosure
 * for the optional direct TCP endpoint. Explanations live next to the control they
 * describe and stay to one line wherever possible.
 *
 * Exposure is chosen at create and cannot change, so the panel states it rather than
 * offering a toggle that would look like one. The two exposures behave differently
 * in one way an operator must not discover by surprise: a *public* sandbox's preview
 * opens in a browser tab, while a *restricted* one answers 403 to any request that
 * does not carry the traffic token in a header — and a browser navigation cannot
 * carry headers. For restricted sandboxes the panel offers a signed browser link
 * and the curl command with the real token embedded for the clipboard, showing the
 * token masked on screen.
 */

/** What the port field opens on: the common dev-server port, not envd's own 49983. */
const DEFAULT_PORT_TEXT = '3000'

function ExposureBadge({ exposure }: { exposure: 'public' | 'restricted' }) {
  return exposure === 'public' ? (
    <Badge variant="running" size="md">
      <Globe aria-hidden />
      Public
    </Badge>
  ) : (
    <Badge variant="info" size="md">
      <Lock aria-hidden />
      Restricted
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
    <details className="group rounded-xl border border-border-subtle">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-4 py-3 text-sm font-medium text-text-secondary transition-colors select-none hover:bg-surface-hover hover:text-text-primary [&::-webkit-details-marker]:hidden">
        <span>Direct TCP endpoint</span>
        <span className="text-xs font-normal text-text-faint">For non-HTTP clients</span>
        <ChevronDown
          className="ml-auto size-4 shrink-0 text-text-faint transition-transform group-open:rotate-180"
          aria-hidden
        />
      </summary>

      <div className="flex flex-col gap-3 border-t border-border-subtle p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 flex-1 text-xs text-text-muted">
            Requires port {port} exposed by the template. The address can change after a resume.
          </p>
          <Button
            variant="secondary"
            size="xs"
            disabled={mapping.isFetching}
            onClick={() => void mapping.refetch()}
          >
            {mapping.isFetching
              ? 'Looking up…'
              : mapping.data
                ? 'Refresh endpoint'
                : 'Look up endpoint'}
          </Button>
        </div>

        {mapping.isError ? (
          <p className="text-xs text-tone-warning" role="status">
            {describeError(mapping.error).title}
          </p>
        ) : mapping.data && !mapping.isFetching ? (
          <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border-subtle bg-surface-base px-2.5 py-1.5">
            <code className="min-w-0 flex-1 font-mono text-xs break-all text-text-primary">
              {mapping.data.endpoint}
            </code>
            <CopyButton value={mapping.data.endpoint} label="TCP endpoint" />
          </div>
        ) : null}
      </div>
    </details>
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

function safePreviewHref(value: string | null): string | undefined {
  if (value === null) return undefined
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined
  } catch {
    return undefined
  }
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
      const suffix = pathText.trim() ? stripLeadingSlashes(normalizePreviewPath(pathText)) : ''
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
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4 sm:p-5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex flex-col gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-4 w-56" />
            </div>
            <Skeleton className="h-6 w-20 rounded-full" />
          </div>
          <Skeleton className="h-44 w-full rounded-xl" />
        </div>
      </div>
    )
  }

  if (query.isError) {
    const { title, hint } = describeError(query.error)
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl p-4 sm:p-5">
          <Alert variant="danger" title={title}>
            {hint}
          </Alert>
        </div>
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
  const previewHref = safePreviewHref(url)
  const curl =
    url === null
      ? null
      : token === undefined
        ? `curl ${shellSingleQuote(url)}`
        : `curl -H ${shellSingleQuote(`${previewTokenHeaderName()}: ${token}`)} ${shellSingleQuote(url)}`

  return (
    <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4 sm:p-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-text-primary">Preview</h2>
            <p className="mt-0.5 text-sm text-text-muted">Open any port your app is listening on.</p>
          </div>
          <Tooltip content="Exposure is fixed when the machine is created.">
            <span className="inline-flex">
              <ExposureBadge exposure={info.exposure} />
            </span>
          </Tooltip>
        </header>

        {paused ? (
          <Alert variant="warn" title="Machine is paused">
            Preview won&rsquo;t respond until it resumes &mdash; unless wake-on-traffic is on.
          </Alert>
        ) : null}

        {restricted && token === undefined ? (
          <Alert variant="warn" title="No access token found">
            This machine requires a token, but none is stored here. Requests without one get 403.
          </Alert>
        ) : null}

        <section className="rounded-xl border border-border-default bg-secondary-bg">
          <div className="flex flex-col gap-4 p-4 sm:p-5">
            <div className="grid gap-3 sm:grid-cols-[9rem_minmax(0,1fr)]">
              <Field
                label="Port"
                error={portText.trim() !== '' && port === undefined ? 'Use 1–65535.' : undefined}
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
                    className="font-mono"
                  />
                )}
              </Field>

              <Field label="Path (optional)">
                {(control) => (
                  <Input
                    {...control}
                    value={pathText}
                    onChange={(event) => setPathText(event.target.value)}
                    placeholder="/index.html"
                    spellCheck={false}
                    autoComplete="off"
                    className="font-mono"
                  />
                )}
              </Field>
            </div>

            {url === null ? (
              <div className="rounded-lg border border-dashed border-border-subtle px-3 py-3 text-xs text-text-faint">
                Enter a valid port to build the preview URL.
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <div className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-surface-base p-2 sm:flex-row sm:items-center">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1">
                    {scheme === 'https' ? (
                      <Lock className="size-3.5 shrink-0 text-text-faint" aria-hidden />
                    ) : (
                      <Globe className="size-3.5 shrink-0 text-text-faint" aria-hidden />
                    )}
                    <code className="min-w-0 flex-1 font-mono text-xs break-all text-text-primary sm:text-sm" title={url}>
                      {url}
                    </code>
                    <CopyButton value={url} label="preview URL" />
                  </div>

                  {restricted ? (
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      className="w-full sm:w-auto"
                      disabled={port === undefined || openSigned.isPending}
                      loading={openSigned.isPending}
                      onClick={() => port !== undefined && openSigned.mutate(port)}
                    >
                      {openSigned.isPending ? null : <ExternalLink aria-hidden />}
                      {openSigned.isPending ? 'Opening…' : 'Open signed'}
                    </Button>
                  ) : (
                    <Button variant="primary" size="sm" className="w-full sm:w-auto" asChild>
                      <a href={previewHref ?? '#'} target="_blank" rel="noreferrer">
                        <ExternalLink aria-hidden />
                        Open
                      </a>
                    </Button>
                  )}
                </div>

                {restricted ? (
                  <p className="px-1 text-xs text-text-faint">
                    Opens a 30-minute signed link in a new tab.
                  </p>
                ) : null}

                {signedError ? (
                  <p className="px-1 text-xs text-state-error" role="alert">
                    {signedError}
                  </p>
                ) : null}
              </div>
            )}
          </div>
        </section>

        {restricted && token !== undefined ? (
          <section className="flex flex-col gap-3 rounded-xl border border-border-default bg-secondary-bg p-4 sm:p-5">
            <div className="flex items-start gap-2.5">
              <span
                className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-base text-text-muted"
                aria-hidden
              >
                <KeyRound className="size-3.5" />
              </span>
              <div className="min-w-0">
                <h3 className="text-sm font-medium text-text-primary">Access token</h3>
                <p className="mt-0.5 text-xs text-text-muted">
                  Send it as the{' '}
                  <code className="font-mono break-all text-text-secondary">
                    {previewTokenHeaderName()}
                  </code>{' '}
                  header.
                </p>
              </div>
            </div>

            <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface-base">
              <div className="grid grid-cols-[3.25rem_minmax(0,1fr)] items-center gap-2 px-3 py-2">
                <span className="text-xs text-text-faint">Token</span>
                <div className="flex min-w-0 items-center gap-1">
                  <code className="min-w-0 flex-1 font-mono text-xs break-all text-text-primary">
                    {tokenRevealed ? token : '•'.repeat(24)}
                  </code>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={tokenRevealed ? 'Hide the traffic token' : 'Reveal the traffic token'}
                    title={tokenRevealed ? 'Hide token' : 'Reveal token'}
                    onClick={() => setTokenRevealed((previous) => !previous)}
                  >
                    {tokenRevealed ? <EyeOff /> : <Eye />}
                  </Button>
                  <CopyButton value={token} label="traffic token" />
                </div>
              </div>

              {curl === null ? null : (
                <div className="grid grid-cols-[3.25rem_minmax(0,1fr)] items-center gap-2 border-t border-border-subtle px-3 py-2">
                  <span className="text-xs text-text-faint">cURL</span>
                  <div className="flex min-w-0 items-center gap-1">
                    <code className="min-w-0 flex-1 font-mono text-xs break-all text-text-secondary">
                      curl -H &apos;{previewTokenHeaderName()}: …&apos; {shellSingleQuote(url!)}
                    </code>
                    <CopyButton value={curl} label="curl command with the token" />
                  </div>
                </div>
              )}
            </div>

            <p className="text-xs text-text-faint">
              Copied text includes the real token. It grants access to every port on this machine.
            </p>
          </section>
        ) : null}

        {!restricted && !paused && port !== undefined ? (
          <TcpPortMapping sandboxId={sandboxId} port={port} />
        ) : null}
      </div>
    </div>
  )
}
