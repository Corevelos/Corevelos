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
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { DeployCatalogView } from '@corevelos/console-core/features/catalog/hosted-apps'
import {
  DeployApplicationView,
  defaultServiceName,
  type DeployApplicationViewProps,
} from '@corevelos/console-core/features/networking/deploy-application-dialog'
import { buildDeploySnippets } from '@corevelos/console-core/features/networking/deploy/deploy-code-panel'
import {
  envDraftError,
  mergeEnvDrafts,
  newEnvDraft,
  parseDotenv,
} from '@corevelos/console-core/features/networking/deploy/env-editor'
import { formatStartCommand, parseStartCommand } from '@corevelos/console-core/features/networking/deploy/shell-command'
import { parseGitHubUrl } from '@corevelos/console-core/features/networking/deploy/source-picker'
import { evaluateAppSizing, formatCompactCompute, matchVmSizeChoice } from '@corevelos/console-core/lib/vm-creation'

async function renderWithRouter(node: () => ReactNode): Promise<string> {
  const root = createRootRoute({ component: () => node() })
  const routes = ['/machines', '/templates', '/machines/$sandboxId'].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => null }),
  )
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryHistory({ initialEntries: ['/machines'] }),
    isServer: true,
  })
  await router.load()
  return renderToStaticMarkup(createElement(RouterProvider, { router }))
}

const PROJECT = `proj_${'b'.repeat(32)}`

function render(props: Partial<DeployApplicationViewProps>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderWithRouter(() =>
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(DeployApplicationView, {
        projectId: PROJECT,
        projectName: 'Core API',
        imageAvailable: true,
        githubAvailable: true,
        githubAppAvailable: false,
        releaseTargetPortsAvailable: true,
        buildRegistryManaged: true,
        backLabel: 'Machines',
        onClose: () => {},
        onDeployed: () => {},
        ...props,
      }),
    ),
  )
}

test('start commands are typed like a terminal and stored as exec-form argv', () => {
  assert.deepEqual(parseStartCommand(''), { ok: true, argv: undefined })
  assert.deepEqual(parseStartCommand('npm run start -- --port 8080'), { ok: true, argv: ['npm', 'run', 'start', '--', '--port', '8080'] })
  assert.deepEqual(parseStartCommand(`python -c "print('hi there')" 'a b'`), { ok: true, argv: ['python', '-c', "print('hi there')", 'a b'] })
  assert.deepEqual(parseStartCommand('["node", "server.js"]'), { ok: true, argv: ['node', 'server.js'] })
  assert.equal(parseStartCommand('echo "unterminated').ok, false)
  assert.equal(parseStartCommand('["", 1]').ok, false)
  assert.equal(parseStartCommand('a ""').ok, false)

  for (const argv of [['node', 'server.js'], ['sh', '-c', 'npm run migrate && npm start'], ['say', 'it\'s "quoted"', 'back\\slash']]) {
    const parsed = parseStartCommand(formatStartCommand(argv))
    assert.deepEqual(parsed, { ok: true, argv }, `round-trips ${JSON.stringify(argv)}`)
  }
})

test('GitHub URLs, dotenv paste, env validation, and default names behave for real-world input', () => {
  assert.deepEqual(parseGitHubUrl('https://github.com/Vercel/Commerce.git'), { repository: 'vercel/commerce' })
  assert.deepEqual(parseGitHubUrl('github.com/acme/api/tree/release/v2'), { repository: 'acme/api', branch: 'release/v2' })
  assert.deepEqual(parseGitHubUrl('acme/api'), { repository: 'acme/api' })
  assert.equal(parseGitHubUrl('https://gitlab.com/acme/api'), undefined)
  assert.equal(parseGitHubUrl('acme/..'), undefined)

  assert.deepEqual(parseDotenv('# c\nexport A=1\nB="two words"\nC=\'x\' \nD=plain # note\nnot valid'), [
    { name: 'A', value: '1' },
    { name: 'B', value: 'two words' },
    { name: 'C', value: 'x' },
    { name: 'D', value: 'plain' },
  ])
  assert.equal(parseDotenv('JUST_A_NAME'), undefined)

  const existing = [newEnvDraft({ name: 'A', value: 'old', secret: false }), newEnvDraft()]
  const merged = mergeEnvDrafts(existing, [{ name: 'A', value: 'new' }, { name: 'B', value: '2' }])
  assert.deepEqual(merged.map(({ name, value, secret }) => ({ name, value, secret })), [
    { name: 'A', value: 'new', secret: false },
    { name: 'B', value: '2', secret: true },
  ])

  const drafts = [newEnvDraft({ name: 'PORT' }), newEnvDraft({ name: '1BAD' }), newEnvDraft({ name: 'DUP' }), newEnvDraft({ name: 'DUP' }), newEnvDraft()]
  assert.match(envDraftError(drafts[0]!, drafts) ?? '', /reserved/)
  assert.match(envDraftError(drafts[1]!, drafts) ?? '', /letters, numbers/)
  assert.match(envDraftError(drafts[2]!, drafts) ?? '', /more than once/)
  assert.equal(envDraftError(drafts[4]!, drafts), undefined)

  assert.equal(defaultServiceName('acme/My_Cool.App'), 'my-cool-app')
  assert.equal(defaultServiceName('ghcr.io/acme/api@sha256:abc'), 'api')
})

test('Import step leads with the source choice and a step indicator', async () => {
  const html = await render({ initialPreset: { id: 'github', title: 'Deploy app from GitHub', defaultSource: 'github' } })
  assert.doesNotMatch(html, /role="dialog"/)
  assert.match(html, />Deploy app from GitHub</)
  assert.match(html, /aria-label="Deploy steps"/)
  assert.match(html, /aria-current="step"[^>]*>.*?Import</s)
  // Without the GitHub App only public URLs, images and templates are offered.
  assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*>.*?Public Git URL</s)
  assert.match(html, />Container image</)
  assert.match(html, />Machine template</)
  assert.doesNotMatch(html, />Connect GitHub</)
  assert.match(html, /placeholder="https:\/\/github.com\/owner\/repo"/)
})

test('Configure step shows source, plain-language access, env editor, collapsed settings and a deploy rail', async () => {
  const html = await render({ initialSource: { kind: 'github', repository: 'acme/storefront', branch: 'main' } })
  assert.match(html, /aria-current="step"[^>]*>.*?Configure</s)
  assert.match(html, />acme\/storefront</)
  assert.match(html, />Public repository</)
  assert.match(html, /aria-label="Inspecting repository"/)
  assert.match(html, /aria-label="Branch or commit SHA"[^>]*value="main"/)

  const order = [
    '>Name and access<',
    '>How much power does it need?<',
    '>Environment variables<',
    '>Build and runtime settings<',
    '>What happens next<',
  ]
    .map((marker) => html.indexOf(marker))
  assert.ok(order.every((index) => index >= 0), JSON.stringify(order))
  assert.deepEqual([...order].sort((a, b) => a - b), order)
  // Five-tier VM size picker is present and defaults to Small (1 vCPU · 2 GB).
  assert.match(html, /aria-label="Machine size"/)
  assert.match(html, />Small</)
  assert.match(html, />2X-Large</)
  assert.match(html, /Small · 1 vCPU · 2 GB/)

  // Name is pre-filled from the repository; public web access is the default.
  assert.match(html, /value="storefront"/)
  assert.match(html, />Public web URL</)
  assert.match(html, />Most apps</)
  // Env editor empty state with paste tip, secrets explained.
  assert.match(html, /paste a whole/)
  assert.match(html, /Secrets are encrypted and write-only after saving\./)
  // Advanced settings are collapsed with a readable summary.
  assert.match(html, /aria-expanded="false"/)
  assert.match(html, /Port auto-detected · Health check \//)
  // The rail explains the pipeline before anything is created.
  for (const step of ['Clone', 'Build', 'Start &amp; check', 'Go live']) assert.match(html, new RegExp(`>${step}<`))
  assert.match(html, />acme\/storefront@main</)
  assert.match(html, />Ready to deploy</)
  assert.match(html, />Deploy</)
  assert.match(html, />Deploy with the API</)
  assert.match(html, />Paste \.env</)
})

test('DeployCodePanel builds runnable cURL and JSON snippets while redacting secrets', () => {
  const snippets = buildDeploySnippets('https://api.corevelos.example/', {
    app: { projectId: PROJECT, name: 'storefront', mode: 'https', port: 3000 },
    environment: [
      { op: 'set', name: 'NODE_ENV', kind: 'variable', value: 'production' },
      { op: 'set', name: 'API_SECRET', kind: 'secret', value: 'sk_live_never_show' },
    ],
    release: {
      spec: {
        source: { kind: 'github', repository: 'acme/storefront', ref: 'main', builder: 'auto' },
        readinessPath: '/health',
        targetPort: 'auto',
      },
      autoDeploy: true,
      prPreviews: false,
    },
  })
  assert.equal(snippets.curl.includes('sk_live_never_show'), false)
  assert.equal(snippets.json.includes('sk_live_never_show'), false)
  assert.match(snippets.curl, /https:\/\/api\.corevelos\.example\/api\/v1\/hosting\/services/)
  assert.match(snippets.curl, /COREVELOS_API_KEY/)
  assert.match(snippets.curl, /"NODE_ENV"/)
  assert.match(snippets.curl, /"production"/)
  assert.match(snippets.curl, /<redacted>/)
  const parsed = JSON.parse(snippets.json) as { environment: Array<{ name: string; value: string }> }
  assert.deepEqual(parsed.environment.map((e) => [e.name, e.value]), [
    ['NODE_ENV', 'production'],
    ['API_SECRET', '<redacted>'],
  ])
})

test('Configure step degrades cleanly when encrypted environment storage is disabled', async () => {
  const html = await render({
    environmentAvailable: false,
    initialSource: { kind: 'github', repository: 'acme/storefront', branch: 'main' },
  })
  assert.match(html, /Encrypted environment storage is not enabled/)
  assert.doesNotMatch(html, />Add variable</)
})

test('Configure step for a container image skips build steps and asks for registry sign-in only when relevant', async () => {
  const image = `ghcr.io/acme/api@sha256:${'c'.repeat(64)}`
  const html = await render({ initialSource: { kind: 'image', image } })
  assert.match(html, />Container image</)
  assert.match(html, />Pull image</)
  assert.doesNotMatch(html, />Clone</)
  assert.match(html, />Private registry credentials</)
  assert.match(html, /Only needed if ghcr.io requires sign-in/)
  assert.match(html, /value="api"/)
})

test('Deploy App respects runtimeTemplateBounds and Catalog Apps enforce minimum required compute', async () => {
  const html = await render({
    initialSource: { kind: 'github', repository: 'acme/api', branch: 'main' },
    runtimeTemplateBounds: { cpu: 1000, memory: 2048, maxCpu: 4000, maxMemory: 8192 },
  })
  // S, M, L are supported; XL and XXL exceed maxCpu/maxMemory and render unavailable.
  assert.equal((html.match(/data-unavailable="true"/g) ?? []).length, 2)

  assert.equal(matchVmSizeChoice(2000, 4096), 'M')
  assert.equal(matchVmSizeChoice(null, null), 'template')
  assert.equal(formatCompactCompute(4000, 8192), '4 vCPU · 8 GB')

  const openclawSizing = evaluateAppSizing(
    { cpu: 1000, memory: 2048, maxCpu: 16000, maxMemory: 32768 },
    { minCpuMilli: 2000, minMemoryMib: 4096, appName: 'OpenClaw' },
  )
  assert.equal(openclawSizing.tiers.S.supported, false)
  assert.match(openclawSizing.tiers.S.reason ?? '', /OpenClaw/)
  assert.equal(openclawSizing.tiers.M.supported, true)
  assert.equal(openclawSizing.defaultChoice, 'M')

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const catalogHtml = await renderWithRouter(() =>
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(DeployCatalogView, {
        project: { id: PROJECT, name: 'Core API' },
        app: {
          id: 'openclaw',
          name: 'OpenClaw',
          description: 'Personal AI assistant.',
          version: '2026.11.3',
          access: 'private',
          port: 8080,
          enabled: true,
          requiredVcpu: 2,
          requiredMemoryMib: 4096,
          templateBounds: { cpu: 2000, memory: 4096, maxCpu: 16000, maxMemory: 32768 },
          defaultAdminUsername: 'admin',
          usernameVariable: 'AUTH_USERNAME',
        },
        onClose: () => {},
      }),
    ),
  )
  assert.match(catalogHtml, /aria-label="Machine size"/)
  assert.match(catalogHtml, /Medium · 2 vCPU · 4 GB/)
  assert.equal((catalogHtml.match(/data-unavailable="true"/g) ?? []).length, 1)
})
