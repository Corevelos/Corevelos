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
  SSH_REVOKE_ALL_KEYS_DESCRIPTION,
  SSH_REVOKE_ALL_TOKENS_DESCRIPTION,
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

const COREVELOS_ACCESS = {
  ...SSH_ACCESS,
  username: 'corevelos',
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

const AUDIT_SNAPSHOT = {
  sandboxId,
  username: 'corevelos',
  activeSessions: 2,
  accepted: 1,
  failed: 3,
  logAvailable: true,
  recent: [
    {
      event: 'failed',
      user: 'mallory',
      fingerprint: 'SHA256:audit-failed',
      source: '10.0.0.9',
      reason: 'invalid-user-publickey',
    },
    {
      event: 'accepted',
      user: 'corevelos',
      fingerprint: 'SHA256:audit-accepted',
      source: '127.0.0.1',
      reason: 'publickey',
    },
  ],
  alert: { threshold: 2, triggered: true },
  checkedAt: now,
}

async function renderSshPanel(
  tokensData: unknown,
  keysData: unknown,
  options: {
    audit?: unknown
    sandboxState?: 'running' | 'paused'
    autoResume?: boolean
  } = {},
): Promise<string> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
  })
  queryClient.setQueryData(queryKeys.sandboxes.detail(sandboxId), {
    sandboxId,
    template: 'corevelos-docker',
    state: options.sandboxState ?? 'running',
    ...(options.autoResume === undefined ? {} : { autoResume: options.autoResume }),
    metadata: {},
    startedAt: now,
  } as never)
  queryClient.setQueryData(queryKeys.sandboxes.sshTokens(sandboxId), tokensData as never)
  queryClient.setQueryData(queryKeys.sandboxes.sshKeys(sandboxId), keysData as never)
  queryClient.setQueryData(
    queryKeys.sandboxes.sshAudit(sandboxId),
    (options.audit ?? AUDIT_SNAPSHOT) as never,
  )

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

test('SSH access & audit renders non-root account hardening and a triggered audit snapshot', async () => {
  const html = await renderSshPanel(
    { items: [TOKEN_ITEM], sshAccess: COREVELOS_ACCESS },
    { items: [KEY_ITEM], sshAccess: COREVELOS_ACCESS },
  )

  assert.match(html, /aria-label="SSH access and audit"/)
  assert.match(html, /SSH access (&amp;|&) audit/)
  assert.match(html, /Guest SSH account/)
  assert.match(html, /non-root · passwordless sudo/)
  assert.match(html, /\/home\/corevelos\/\.ssh\/authorized_keys/)
  assert.match(html, /provisions this Linux user on the first SSH grant with passwordless sudo/)
  assert.match(html, /Root login is disabled in the guest sshd/)
  assert.match(html, /PermitRootLogin no/)
  assert.match(html, /MaxAuthTries 3/)
  assert.match(html, /LoginGraceTime 20/)
  assert.match(html, /MaxStartups 10:30:60/)
  assert.match(html, /wss:\/\/8081-sbx_ssh_ui\.example\.test/)
  assert.match(html, /known_hosts/)
  assert.match(html, /&lt;sandboxId&gt; &lt;hostKey&gt;/)

  assert.match(html, /Active sessions<\/dt><dd[^>]*>2<\/dd>/)
  assert.match(html, /Accepted logins<\/dt><dd[^>]*>1<\/dd>/)
  assert.match(html, /Failed logins<\/dt><dd[^>]*>3<\/dd>/)
  assert.match(html, /Failed-login alert triggered/)
  assert.match(html, /3 failed logins reached the alert threshold of 2/)
  assert.match(html, /Checked /)
  assert.match(
    html,
    />Accepted<[\s\S]*?corevelos[\s\S]*?SHA256:audit-accepted[\s\S]*?Reason[\s\S]*?publickey/,
  )
  assert.match(
    html,
    />Failed<[\s\S]*?mallory[\s\S]*?10\.0\.0\.9[\s\S]*?SHA256:audit-failed[\s\S]*?invalid-user-publickey/,
  )
  assert.match(html, /Refresh/)

  // Revocation kills active sessions; expiry only blocks new logins. No legacy gateway wording.
  assert.match(html, /terminates active SSH sessions/)
  assert.match(html, /Expiry blocks new logins but leaves open sessions running/)
  assert.doesNotMatch(html, /not terminated|mid-stream/i)
  assert.doesNotMatch(html, /gateway/i)
})

test('SSH access & audit renders root key-only mode, log-unavailable notice, normal alert, and empty events', async () => {
  const html = await renderSshPanel(
    { items: [], sshAccess: SSH_ACCESS },
    { items: [], sshAccess: SSH_ACCESS },
    {
      audit: {
        ...AUDIT_SNAPSHOT,
        username: 'root',
        activeSessions: 0,
        accepted: 0,
        failed: 0,
        logAvailable: false,
        recent: [],
        alert: { threshold: 5, triggered: false },
      },
    },
  )

  assert.match(html, /root · key-only/)
  assert.match(html, /root key-only mode/)
  assert.match(html, /\/root\/\.ssh\/authorized_keys/)
  assert.match(html, /PermitRootLogin prohibit-password/)
  assert.match(html, /non-root <span class="font-mono text-text-primary">corevelos<\/span> account/)
  assert.match(html, /Failed-login alert normal/)
  assert.match(html, /Below the failed-login alert threshold of 5/)
  assert.match(html, /Guest sshd auth log unavailable/)
  assert.match(html, /Active sessions<\/dt><dd[^>]*>0<\/dd>/)
  assert.match(html, /No SSH authentication events recorded yet/)
  assert.doesNotMatch(html, /non-root · passwordless sudo/)
  assert.doesNotMatch(html, /PermitRootLogin no/)
})

test('SSH access & audit reports the paused state instead of the audit snapshot', async () => {
  const html = await renderSshPanel(
    { items: [TOKEN_ITEM], sshAccess: COREVELOS_ACCESS },
    { items: [KEY_ITEM], sshAccess: COREVELOS_ACCESS },
    { sandboxState: 'paused', autoResume: true },
  )

  assert.match(html, /Machine is paused/)
  assert.match(html, /Audit unavailable while paused/)
  assert.match(html, /Resume this machine to read active SSH sessions and recent authentication events/)
  assert.doesNotMatch(html, /Active sessions<\/dt>/)
  assert.doesNotMatch(html, /Failed-login alert triggered/)
})

test('grant alerts pin hostKey in known_hosts and fall back to accept-new when absent', () => {
  const hostKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKey'
  const privateKey =
    '-----BEGIN OPENSSH PRIVATE KEY-----\nTESTKEYMATERIAL\n-----END OPENSSH PRIVATE KEY-----\n'

  const tokenPinned = renderToStaticMarkup(
    createElement(SshTokenCreatedAlert, {
      token: {
        record: TOKEN_ITEM,
        privateKey,
        host: `8081-${sandboxId}.example.test`,
        port: 443,
        username: 'corevelos',
        hostKey,
        proxyCommand: `corevelos sandbox ssh-proxy ${sandboxId}`,
        command: `corevelos sandbox ssh ${sandboxId}`,
      },
      sandboxId,
      onDismiss: () => {},
    }),
  )

  assert.match(tokenPinned, /known_hosts/)
  assert.match(tokenPinned, /sbx_ssh_ui ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKey/)
  assert.match(tokenPinned, /Copy known_hosts line/)
  assert.match(tokenPinned, /StrictHostKeyChecking=yes/)
  assert.match(
    tokenPinned,
    /rotated from the template snapshot to a unique per-sandbox key on the first SSH grant/,
  )
  assert.match(tokenPinned, /revoking the token removes that key and terminates active SSH sessions/i)
  assert.doesNotMatch(tokenPinned, /StrictHostKeyChecking=accept-new/)
  assert.doesNotMatch(tokenPinned, /TESTKEYMATERIAL|BEGIN OPENSSH PRIVATE KEY/)

  const keyPinned = renderToStaticMarkup(
    createElement(SshKeyCreatedAlert, {
      created: {
        record: KEY_ITEM,
        host: `8081-${sandboxId}.example.test`,
        port: 443,
        username: 'corevelos',
        hostKey,
        proxyCommand: `corevelos sandbox ssh-proxy ${sandboxId}`,
        command: `ssh -i ~/.ssh/id_ed25519 -o ProxyCommand='corevelos sandbox ssh-proxy ${sandboxId}' corevelos@${sandboxId}`,
      },
      onDismiss: () => {},
    }),
  )

  assert.match(keyPinned, /sbx_ssh_ui ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKey/)
  assert.match(keyPinned, /Copy known_hosts line/)
  assert.match(keyPinned, /\/home\/corevelos\/\.ssh\/authorized_keys/)
  assert.match(keyPinned, /revoking the key removes it and terminates active SSH sessions/)
  assert.doesNotMatch(keyPinned, /StrictHostKeyChecking=accept-new/)

  const tokenWithoutHostKey = renderToStaticMarkup(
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
    }),
  )

  assert.match(tokenWithoutHostKey, /StrictHostKeyChecking=accept-new/)
  assert.match(tokenWithoutHostKey, /persistent <code[^>]*>known_hosts<\/code> file/)
  assert.doesNotMatch(tokenWithoutHostKey, /Copy known_hosts line/)
})

test('revoke-all confirmations state that revocation terminates active SSH sessions and expiry does not', async () => {
  assert.match(SSH_REVOKE_ALL_TOKENS_DESCRIPTION, /Every token grant on this sandbox is revoked/)
  assert.match(SSH_REVOKE_ALL_TOKENS_DESCRIPTION, /active SSH sessions are terminated/)
  assert.match(
    SSH_REVOKE_ALL_TOKENS_DESCRIPTION,
    /expiry alone only blocks new logins without closing open sessions/,
  )
  assert.doesNotMatch(SSH_REVOKE_ALL_TOKENS_DESCRIPTION, /not terminated|mid-stream/i)

  assert.match(SSH_REVOKE_ALL_KEYS_DESCRIPTION, /Every authorized public key on this sandbox is revoked/)
  assert.match(SSH_REVOKE_ALL_KEYS_DESCRIPTION, /active SSH sessions are terminated/)
  assert.match(
    SSH_REVOKE_ALL_KEYS_DESCRIPTION,
    /expiry alone only blocks new logins without closing open sessions/,
  )
  assert.doesNotMatch(SSH_REVOKE_ALL_KEYS_DESCRIPTION, /not terminated|mid-stream/i)

  const html = await renderSshPanel(
    { items: [TOKEN_ITEM], sshAccess: SSH_ACCESS },
    { items: [KEY_ITEM], sshAccess: SSH_ACCESS },
  )
  assert.match(html, /revoking a grant removes its key and terminates active SSH sessions/)
  assert.match(html, /revoking a key removes it and terminates active SSH sessions/)
  assert.doesNotMatch(html, /not terminated|mid-stream/i)
  assert.doesNotMatch(html, /SSH through the Corevelos gateway|legacy shared gateway/i)
})
