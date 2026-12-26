import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { DEFAULT_OSS_FEATURES, ConsoleProvider } from '@corevelos/console-core/runtime/console-context'
import { TooltipProvider } from '@corevelos/console-core/components/ui/tooltip'
import { queryKeys } from '@corevelos/console-core/lib/api/core-keys'
import { WorkspaceSearchSchema } from '@corevelos/console-core/lib/core-url-state'
import { SandboxDetailPage } from '@corevelos/console-core/pages/sandbox-detail-page'
import {
  SshKeyCreatedAlert,
  SshTokenCreatedAlert,
} from '../../../packages/console-core/src/features/sandboxes/ssh-access-panel'

const sandboxId = 'sbx_ssh_ui'
const now = '2026-12-26T00:00:00.000Z'

const SSH_ACCESS = {
  domain: 'example.test',
  wsPort: 8081,
  publicPort: 443,
  username: 'root',
  proxyCommand: `corevelos sandbox ssh-proxy ${sandboxId}`,
}

const TOKEN_ITEM = {
  id: 'sshtok_ui',
  sandboxId,
  label: 'laptop',
  createdAt: now,
  expiresAt: now,
  revokedAt: null,
  lastUsedAt: null,
  active: true,
}

const KEY_ITEM = {
  id: 'sshkey_ui',
  sandboxId,
  label: 'workstation',
  createdAt: now,
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: null,
  active: true,
  fingerprint: 'SHA256:test-ui-fingerprint',
}

async function renderSshPanel(tokensData: unknown, keysData: unknown): Promise<string> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
  })
  queryClient.setQueryData(queryKeys.sandboxes.detail(sandboxId), {
    sandboxId,
    template: 'corevelos-docker',
    state: 'running',
    metadata: {},
    startedAt: now,
  } as never)
  queryClient.setQueryData(queryKeys.sandboxes.sshTokens(sandboxId), tokensData as never)
  queryClient.setQueryData(queryKeys.sandboxes.sshKeys(sandboxId), keysData as never)

  const root = createRootRoute()
  const routes = ['/machines', '/billing'].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => null }),
  )
  const detail = createRoute({
    getParentRoute: () => root,
    path: '/machines/$sandboxId',
    component: () =>
      createElement(SandboxDetailPage, {
        sandboxId,
        search: { tab: 'ssh' } as never,
      }),
  })
  const router = createRouter({
    routeTree: root.addChildren([...routes, detail]),
    history: createMemoryHistory({ initialEntries: [`/machines/${sandboxId}?tab=ssh`] }),
    isServer: true,
  })
  await router.load()

  const html = renderToStaticMarkup(
    createElement(
      ConsoleProvider,
      { value: { edition: 'oss', features: DEFAULT_OSS_FEATURES } },
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TooltipProvider, null, createElement(RouterProvider, { router })),
      ),
    ),
  )
  queryClient.clear()
  return html
}

test('sandbox SSH tab is addressable and renders direct WebSocket SSH when a list advertises sshAccess', async () => {
  assert.equal(WorkspaceSearchSchema.parse({ tab: 'ssh' }).tab, 'ssh')

  const html = await renderSshPanel(
    { items: [TOKEN_ITEM], sshAccess: SSH_ACCESS },
    { items: [KEY_ITEM] },
  )

  assert.match(html, /SSH<\/button>/)
  assert.match(html, /SSH over WebSocket to the guest sshd/)
  assert.match(html, /wss:\/\/8081-sbx_ssh_ui\.example\.test/)
  assert.match(html, /public port 443/)
  assert.match(html, /corevelos sandbox ssh sbx_ssh_ui/)
  assert.match(html, /corevelos sandbox ssh-proxy sbx_ssh_ui/)
  assert.match(html, /SSH tokens/)
  assert.match(html, /SSH public keys/)
  assert.match(html, /laptop/)
  assert.match(html, /workstation/)
  assert.match(html, /SHA256:test-ui-fingerprint/)
  assert.match(html, /Mint token/)
  assert.match(html, /Authorize key/)
  assert.doesNotMatch(html, /SSH access is not enabled/)
  assert.doesNotMatch(html, /SSH_GATEWAY_ENABLED|SSH_GATEWAY_PUBLIC_HOST/)
  assert.doesNotMatch(html, /SSH through the Corevelos gateway|use it as the SSH username/)
  assert.doesNotMatch(html, /SSH username is the sandbox ID/)
})

test('sandbox SSH tab is enabled when only the keys list advertises sshAccess', async () => {
  const html = await renderSshPanel({ items: [] }, { items: [KEY_ITEM], sshAccess: SSH_ACCESS })

  assert.match(html, /SSH over WebSocket to the guest sshd/)
  assert.match(html, /wss:\/\/8081-sbx_ssh_ui\.example\.test/)
  assert.match(html, /public port 443/)
  assert.match(html, /corevelos sandbox ssh sbx_ssh_ui/)
  assert.match(html, /SHA256:test-ui-fingerprint/)
  assert.doesNotMatch(html, /SSH access is not enabled/)
})

test('sandbox SSH tab reports direct SSH access disabled when neither list advertises sshAccess', async () => {
  const html = await renderSshPanel({ items: [] }, { items: [] })

  assert.match(html, /SSH access is not enabled/)
  assert.doesNotMatch(html, /wss:\/\//)
  assert.doesNotMatch(html, /SSH_GATEWAY_ENABLED|SSH_GATEWAY_PUBLIC_HOST/)
  assert.doesNotMatch(html, /SSH through the Corevelos gateway/)
  assert.match(html, /Mint token/)
  assert.match(html, /Authorize key/)
  assert.match(html, /disabled/)
})

test('one-time token response renders the private-key warning, CLI command, and download action without exposing the key', () => {
  const privateKey =
    '-----BEGIN OPENSSH PRIVATE KEY-----\nTESTKEYMATERIAL\n-----END OPENSSH PRIVATE KEY-----\n'
  const html = renderToStaticMarkup(
    createElement(SshTokenCreatedAlert, {
      token: {
        record: TOKEN_ITEM,
        privateKey,
        host: `8081-${sandboxId}.example.test`,
        port: 443,
        username: 'root',
        proxyCommand: `corevelos sandbox ssh-proxy ${sandboxId}`,
        command: `corevelos sandbox ssh ${sandboxId}`,
      },
      sandboxId,
      onDismiss: () => {},
    }),
  )

  assert.match(html, /Save the one-time private key now/)
  assert.match(html, /This is the only time the one-time private key is shown/)
  assert.match(html, /corevelos sandbox ssh sbx_ssh_ui/)
  assert.match(html, /corevelos sandbox ssh-proxy sbx_ssh_ui/)
  assert.match(html, /8081-sbx_ssh_ui\.example\.test/)
  assert.match(html, /Download private key/)
  assert.match(html, /Dismiss/)
  // The PEM is offered as a download, never rendered into the page by default.
  assert.doesNotMatch(html, /TESTKEYMATERIAL|BEGIN OPENSSH PRIVATE KEY/)
  assert.doesNotMatch(html, /SSH username|use it as the SSH username/)
})

test('authorized public-key response renders the API command and ProxyCommand', () => {
  const command = `ssh -i <your-private-key> -o ProxyCommand='corevelos sandbox ssh-proxy ${sandboxId}' root@${sandboxId}`
  const html = renderToStaticMarkup(
    createElement(SshKeyCreatedAlert, {
      created: {
        record: KEY_ITEM,
        host: `8081-${sandboxId}.example.test`,
        port: 443,
        username: 'root',
        proxyCommand: `corevelos sandbox ssh-proxy ${sandboxId}`,
        command,
      },
      onDismiss: () => {},
    }),
  )

  assert.match(html, /Public key authorized/)
  assert.match(html, /root/)
  assert.match(html, /ssh -i &lt;your-private-key&gt;/)
  assert.match(html, /ProxyCommand=&#x27;corevelos sandbox ssh-proxy sbx_ssh_ui&#x27;/)
  assert.match(html, /root@sbx_ssh_ui/)
  assert.match(html, /corevelos sandbox ssh-proxy sbx_ssh_ui/)
  assert.match(html, /Copy SSH command/)
  assert.match(html, /Copy ProxyCommand/)
  assert.doesNotMatch(html, /PRIVATE KEY/)
})
