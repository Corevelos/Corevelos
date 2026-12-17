import { useMutation } from '@tanstack/react-query'
import { ExternalLink, Mic, Monitor, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Spinner } from '../../components/ui/spinner'
import { coreApi as api } from '../../lib/api/core-endpoints'
import { describeError } from '../../lib/api/errors'
import { useConsoleSlots } from '../../runtime/console-context'

const DESKTOP_PORT = 6080
const PREVIEW_TTL_SECONDS = 3600

/**
 * Embedded live Linux Desktop Studio viewer (port 6080).
 *
 * Mints a port-scoped HMAC preview token (`POST /sandboxes/:id/preview-token`)
 * so private/restricted sandboxes open directly in the browser without exposing
 * permanent traffic access tokens, and delegates microphone + clipboard +
 * fullscreen permissions to the Desktop Studio frame so Opensky voice works
 * end-to-end.
 */
export function DesktopPanel({
  sandboxId,
  paused,
  autoResume,
}: {
  sandboxId: string
  paused: boolean
  autoResume?: boolean
}) {
  const slots = useConsoleSlots()
  const [sessionUrl, setSessionUrl] = useState<string | null>(null)
  const [expiresAt, setExpiresAt] = useState<string | null>(null)
  const [frameKey, setFrameKey] = useState(0)

  const mint = useMutation({
    mutationFn: () =>
      api.createPreviewToken(sandboxId, {
        port: DESKTOP_PORT,
        ttlSeconds: PREVIEW_TTL_SECONDS,
      }),
    onSuccess: (data) => {
      setSessionUrl(data.url)
      setExpiresAt(data.expiresAt)
      setFrameKey((k) => k + 1)
    },
  })

  useEffect(() => {
    setSessionUrl(null)
    setExpiresAt(null)
    if (!paused) {
      mint.mutate()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sandboxId, paused])

  if (paused && !sessionUrl) {
    return (
      <div className="flex flex-col gap-3 p-6 max-w-xl">
        <Alert variant="warn" title="Desktop machine is paused">
          {autoResume
            ? 'Resume this machine or click Wake & Connect below to open the live Linux desktop.'
            : 'Resume this machine first using the actions menu to connect to the live desktop.'}
        </Alert>
        {autoResume ? (
          <div>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={mint.isPending}
              onClick={() => mint.mutate()}
            >
              <Monitor aria-hidden />
              {mint.isPending ? 'Waking desktop…' : 'Wake & Connect'}
            </Button>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-surface-base px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="info">
            <Monitor aria-hidden />
            Port {DESKTOP_PORT} · Desktop Studio
          </Badge>
          <span className="inline-flex items-center gap-1 text-xs text-text-muted">
            <Mic className="size-3.5" aria-hidden />
            Mic, clipboard &amp; Opensky controls active inside viewer
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {slots.desktopHeaderExtra?.({
            sandboxId,
            paused,
            onConfigured: () => setFrameKey((k) => k + 1),
          })}
          {expiresAt ? (
            <span className="hidden text-xs text-text-faint sm:inline">
              Session valid until {new Date(expiresAt).toLocaleTimeString()}
            </span>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="xs"
            disabled={mint.isPending}
            onClick={() => mint.mutate()}
          >
            <RefreshCw aria-hidden />
            {mint.isPending ? 'Connecting…' : 'Reconnect'}
          </Button>
          {sessionUrl ? (
            <Button variant="secondary" size="xs" asChild>
              <a href={sessionUrl} target="_blank" rel="noreferrer">
                <ExternalLink aria-hidden />
                Full tab
              </a>
            </Button>
          ) : null}
        </div>
      </div>

      {mint.isError ? (
        <div className="p-4">
          <Alert variant="danger" title={describeError(mint.error).title}>
            {describeError(mint.error).hint}
          </Alert>
        </div>
      ) : null}

      {sessionUrl === null ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <Spinner label="Minting signed desktop session…" />
        </div>
      ) : (
        <iframe
          key={frameKey}
          src={sessionUrl}
          title="Corevelos Live Linux Desktop"
          allow="microphone; clipboard-read; clipboard-write; fullscreen"
          allowFullScreen
          className="min-h-0 w-full flex-1 border-0 bg-black"
        />
      )}
    </div>
  )
}
