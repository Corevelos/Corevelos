import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import type { PreviewUrlsResponse } from '@corevelos/contract'
import { TooltipProvider } from '@corevelos/console-core/components/ui/tooltip'
import { PreviewPanel } from '@corevelos/console-core/features/sandboxes/preview-panel'
import { queryKeys } from '@corevelos/console-core/lib/api/core-keys'

const sandboxId = 'sbx_demo'

function renderPreview(
  data: PreviewUrlsResponse,
  { paused = false }: { paused?: boolean } = {},
): string {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(queryKeys.sandboxes.previewUrls(sandboxId), data)
  try {
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          TooltipProvider,
          null,
          createElement(PreviewPanel, { sandboxId, paused }),
        ),
      ),
    )
  } finally {
    queryClient.clear()
  }
}

test('public preview keeps copy short while showing port, URL, open action and TCP disclosure', () => {
  const html = renderPreview({
    sandboxId,
    domain: 'preview.example.test',
    exposure: 'public',
  })

  assert.match(html, />Preview</)
  assert.match(html, /Open any port your app is listening on\./)
  assert.match(html, />Public</)
  assert.match(html, />Port</)
  assert.match(html, />Path \(optional\)</)
  assert.match(html, /https:\/\/3000-sbx_demo\.preview\.example\.test/)
  assert.match(html, /href="https:\/\/3000-sbx_demo\.preview\.example\.test\/?"/)
  assert.match(html, />Open</)
  assert.match(html, /Copy preview URL/)
  assert.match(html, />Direct TCP endpoint</)
  assert.match(html, />For non-HTTP clients</)

  // Verbose implementation notes are gone.
  assert.doesNotMatch(html, /chosen at create/)
  assert.doesNotMatch(html, /Every field above comes from/)
  assert.doesNotMatch(html, /GET \/api\/v1\/sandboxes/)
})

test('restricted preview masks the token, offers a signed link and curl copy', () => {
  const html = renderPreview({
    sandboxId,
    domain: 'preview.example.test',
    exposure: 'restricted',
    trafficAccessToken: 'tok_secret_123',
  })

  assert.match(html, />Restricted</)
  assert.match(html, />Access token</)
  assert.match(html, /e2b-traffic-access-token/)
  assert.match(html, /Open signed/)
  assert.match(html, /30-minute signed link/)
  assert.match(html, /•{24}/)
  assert.match(html, /Reveal the traffic token/)
  assert.match(html, /Copy curl command with the token/)
  // The raw token never reaches the rendered markup until the operator reveals it.
  assert.doesNotMatch(html, /tok_secret_123/)
})

test('paused machines warn in one line and hide the direct TCP lookup', () => {
  const html = renderPreview(
    { sandboxId, domain: 'preview.example.test', exposure: 'public' },
    { paused: true },
  )

  assert.match(html, /Machine is paused/)
  assert.match(html, /Preview won’t respond until it resumes/)
  assert.doesNotMatch(html, /Direct TCP endpoint/)
})
