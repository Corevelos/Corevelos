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

import {
  DeployCatalogView,
  hostedCatalogQueryKey,
  type CatalogApp,
} from '@corevelos/console-core/features/catalog/hosted-apps'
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
import {
  getAvailableSourceTabs,
  parseContainerImageInput,
  parseGitHubUrl,
  resolveInitialSourceTab,
  sourceTabForPick,
} from '@corevelos/console-core/features/networking/deploy/source-picker'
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

function render(props: Partial<DeployApplicationViewProps>, seed?: (queryClient: QueryClient) => void) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seed?.(queryClient)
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

  // Container image input parser handles tags, Docker Hub short names, docker pull, and pinned digests.
  const ghcrTag = parseContainerImageInput('docker pull --platform linux/amd64 ghcr.io/Acme/API:v1.2')
  assert.deepEqual(ghcrTag, {
    ok: true,
    normalized: 'ghcr.io/acme/api:v1.2',
    registry: 'ghcr.io',
    repository: 'acme/api',
    tag: 'v1.2',
    pinned: false,
  })
  const dockerShort = parseContainerImageInput('nginx:1.27')
  assert.deepEqual(dockerShort, {
    ok: true,
    normalized: 'docker.io/library/nginx:1.27',
    registry: 'docker.io',
    repository: 'library/nginx',
    tag: '1.27',
    pinned: false,
  })
  const untagged = parseContainerImageInput('ghcr.io/acme/web')
  assert.equal(untagged?.ok && untagged.tag, 'latest')
  const pinnedDigest = `sha256:${'d'.repeat(64)}`
  const pinned = parseContainerImageInput(`ghcr.io/acme/api:1.0@${pinnedDigest}`)
  assert.deepEqual(pinned, {
    ok: true,
    normalized: `ghcr.io/acme/api@${pinnedDigest}`,
    registry: 'ghcr.io',
    repository: 'acme/api',
    tag: '1.0',
    digest: pinnedDigest,
    pinned: true,
  })
  assert.equal(parseContainerImageInput('localhost:5000/app:v1')?.ok, false)
  assert.equal(parseContainerImageInput('http://ghcr.io/acme/api:v1')?.ok, false)
  assert.equal(parseContainerImageInput('   '), undefined)
})

test('Import step places 3 source tabs (GitHub, Container image, Apps) above the deploy steps UI', async () => {
  const html = await render({ initialPreset: { id: 'github', title: 'Deploy app from GitHub', defaultSource: 'github' } })
  assert.doesNotMatch(html, /role="dialog"/)
  assert.match(html, />Deploy app from GitHub</)
  assert.doesNotMatch(html, /Import a repository and we/)
  assert.doesNotMatch(html, /Connect a GitHub repository or enter a public repository URL/)
  assert.match(html, />Deploy from</)
  assert.match(html, /aria-label="Deployment source"/)
  assert.match(html, /aria-label="Deploy steps"/)
  assert.match(html, /aria-current="step"[^>]*>.*?Import</s)
  // Without the GitHub App, the GitHub tab renders Public Git URL directly alongside Container image and Apps.
  const tabButtons = html.match(/<button\b[^>]*role="tab"[^>]*>.*?<\/button>/gs) ?? []
  assert.equal(tabButtons.length, 3)
  assert.match(tabButtons[0]!, /aria-selected="true"[^>]*>.*?GitHub/s)
  assert.equal(tabButtons.some((tab) => tab.includes('Public Git URL')), false)
  assert.match(html, />Public Git URL</)
  assert.match(html, />Container image</)
  assert.match(html, />Apps</)
  assert.doesNotMatch(html, />Machine template</)
  assert.doesNotMatch(html, />Connect GitHub</)
  assert.match(html, /placeholder="https:\/\/github.com\/owner\/repo"/)
  assert.match(html, /Railpack or your Dockerfile/)
  assert.match(html, />Deploy any public GitHub repository</)
  assert.doesNotMatch(html, /bg-surface-raised/)
  assert.match(html, /bg-secondary-bg/)

  // Source tabs sit above the steps indicator, which sits above the active source panel.
  const tablistIdx = html.indexOf('role="tablist"')
  const stepsIdx = html.indexOf('aria-label="Deploy steps"')
  const panelIdx = html.indexOf('role="tabpanel"')
  assert.ok(tablistIdx >= 0 && stepsIdx > tablistIdx && panelIdx > stepsIdx, JSON.stringify({ tablistIdx, stepsIdx, panelIdx }))

  // With the GitHub App enabled, there are still 3 orthogonal tabs; Public Git URL lives inside the GitHub tab.
  const threeTabHtml = await render({ githubAppAvailable: true })
  assert.equal((threeTabHtml.match(/role="tab"/g) ?? []).length, 3)
  assert.match(threeTabHtml, /role="tab"[^>]*aria-selected="true"[^>]*>.*?GitHub</s)
  assert.match(threeTabHtml, />Public Git URL</)
  assert.match(threeTabHtml, />No connection needed</)
  assert.match(threeTabHtml, />Container image</)
  assert.match(threeTabHtml, />Apps</)
  assert.doesNotMatch(threeTabHtml, />Machine template</)
  assert.match(threeTabHtml, />Import a connected or public repository</)
  assert.match(threeTabHtml, /Don’t have a repository ready\?/)

  // Defaulting to a container image activates the image tab and advertises tag-to-digest auto-resolution.
  const imageTabHtml = await render({
    githubAppAvailable: true,
    initialPreset: { id: 'image', defaultSource: 'image' },
  })
  assert.match(imageTabHtml, /role="tab"[^>]*aria-selected="true"[^>]*>.*?Container image</s)
  assert.match(imageTabHtml, />Paste a tagged image or SHA-256 digest</)
  assert.match(imageTabHtml, /placeholder="ghcr\.io\/acme\/api:latest"/)
  assert.match(imageTabHtml, />Private registry\? Add sign-in</)

  // Helper round-trips picks back to their exact source tab when returning from Configure.
  const allTabs = getAvailableSourceTabs({ githubAvailable: true, githubAppAvailable: true, imageAvailable: true })
  const noAppTabs = getAvailableSourceTabs({ githubAvailable: true, githubAppAvailable: false, imageAvailable: true })
  const redeployTabs = getAvailableSourceTabs({
    githubAvailable: true,
    githubAppAvailable: true,
    imageAvailable: true,
    appsAvailable: false,
  })
  assert.deepEqual(allTabs.map((item) => item.id), ['github', 'image', 'apps'])
  assert.deepEqual(noAppTabs.map((item) => item.id), ['github', 'image', 'apps'])
  assert.deepEqual(redeployTabs.map((item) => item.id), ['github', 'image'])
  assert.equal(resolveInitialSourceTab(allTabs, 'github'), 'github')
  assert.equal(resolveInitialSourceTab(noAppTabs, 'github'), 'github')
  assert.equal(resolveInitialSourceTab(allTabs, 'image'), 'image')
  assert.equal(resolveInitialSourceTab(allTabs, 'apps'), 'apps')
  assert.equal(
    sourceTabForPick({ kind: 'github', repository: 'acme/web', branch: 'main', installationId: 7 }, allTabs),
    'github',
  )
  assert.equal(
    sourceTabForPick({ kind: 'github', repository: 'acme/web', branch: 'main', installationId: 7 }, noAppTabs),
    'github',
  )
  assert.equal(sourceTabForPick({ kind: 'github', repository: 'acme/web', branch: 'main' }, allTabs), 'github')
  assert.equal(sourceTabForPick({ kind: 'image', image: 'ghcr.io/acme/api@sha256:' + 'a'.repeat(64) }, allTabs), 'image')
  assert.equal(
    sourceTabForPick(
      {
        kind: 'catalog',
        app: {
          id: 'grafana',
          name: 'Grafana',
          description: 'Dashboards.',
          version: '13.3.2',
          access: 'https',
          port: 3000,
          enabled: true,
        },
      },
      allTabs,
    ),
    'apps',
  )
})

test('Configure step shows source, plain-language access, env editor, collapsed settings and a deploy rail', async () => {
  const html = await render({ initialSource: { kind: 'github', repository: 'acme/storefront', branch: 'main' } })
  assert.match(html, /aria-current="step"[^>]*>.*?Configure</s)
  assert.match(html, /<button[^>]*>.*?<span>Import<\/span><\/button>/s)
  assert.doesNotMatch(html, /bg-surface-raised/)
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
  // Five-tier VM size picker is present and defaults to Small (1 vCPU · 2 GB · 10 GB disk).
  assert.match(html, /aria-label="Machine size"/)
  assert.match(html, />Small</)
  assert.match(html, />2X-Large</)
  assert.doesNotMatch(html, /Small · 1 vCPU · 2 GB · 10 GB disk/)
  assert.match(html, /data-root-disk-picker/)
  assert.doesNotMatch(html, /Ephemeral root disk is 6 GB/)

  // Name is pre-filled from the repository; public web access is the default (compact single-line cards without subtitles).
  assert.match(html, /value="storefront"/)
  assert.match(html, />Public web URL</)
  assert.match(html, />Most apps</)
  assert.doesNotMatch(html, /Choose an app name and how people or services reach it\./)
  assert.doesNotMatch(html, /Thin-provisioned/)
  assert.doesNotMatch(html, /Web apps, APIs and WebSockets with a stable HTTPS address\.<\/span>/)
  // Env editor empty state with paste tip, secrets explained.
  assert.match(html, /paste a whole/)
  assert.match(html, /Secrets are encrypted and write-only after saving\./)
  // Advanced settings are collapsed with a readable summary.
  assert.match(html, /aria-expanded="false"/)
  assert.match(html, /Port auto-detected · Health check \//)
  // The rail stays calm by default: only status, cost and Deploy; pipeline details expand on demand.
  assert.match(html, /aria-expanded="false"[^>]*aria-controls="[^"]+"[^>]*>Show details/)
  assert.doesNotMatch(html, /Hide details/)
  assert.doesNotMatch(html, />Clone</)
  assert.doesNotMatch(html, />Go live</)
  assert.doesNotMatch(html, /acme\/storefront@main/)
  assert.doesNotMatch(html, /Watch builds live and roll back anytime\./)
  assert.match(html, />Ready to deploy</)
  assert.match(html, /<button[^>]*type="submit"[^>]*>Deploy<\/button>/)
  assert.doesNotMatch(html, /⌘↵/)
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

test('Configure step for a container image skips build steps, auto-detects HTTPS port, shows pinned source tag, and carries registry sign-in', async () => {
  const image = `ghcr.io/acme/api@sha256:${'c'.repeat(64)}`
  const html = await render({
    initialSource: {
      kind: 'image',
      image,
      sourceTag: 'ghcr.io/acme/api:v1.2',
      registryCredentials: { username: 'octocat', password: 'ghp_secret_value' },
    },
  })
  assert.match(html, />Container image/)
  assert.match(html, /pinned from/)
  assert.match(html, />ghcr\.io\/acme\/api:v1\.2</)
  assert.doesNotMatch(html, />Pull image</)
  assert.doesNotMatch(html, />Clone</)
  assert.match(html, /Port auto-detected · Health check \//)
  assert.match(html, />Ready to deploy</)
  assert.match(html, />Show details/)
  assert.match(html, />Private registry credentials</)
  assert.match(html, /Only if ghcr\.io requires sign-in/)
  assert.match(html, /value="api"/)
  assert.match(html, /value="octocat"/)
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
  assert.match(catalogHtml, /Medium · 2 vCPU · 4 GB · 20 GB disk/)
  assert.match(catalogHtml, /data-root-disk-picker/)
  assert.equal((catalogHtml.match(/data-unavailable="true"/g) ?? []).length, 1)
})

test('Apps source tab shows only the first 3 apps and a clear Show all button when more exist', async () => {
  const apps: CatalogApp[] = ['alpha', 'bravo', 'charlie', 'delta'].map((id) => ({
    id,
    name: id[0]!.toUpperCase() + id.slice(1),
    description: `App ${id}.`,
    version: '1.0.0',
    access: 'https',
    port: 3000,
    enabled: true,
    defaultAdminUsername: 'admin',
    usernameVariable: 'ADMIN_USER',
  }))
  const html = await render(
    {
      githubAppAvailable: true,
      initialPreset: { id: 'apps', defaultSource: 'apps' },
    },
    (queryClient) => {
      queryClient.setQueryData(hostedCatalogQueryKey, apps)
    },
  )
  assert.equal((html.match(/data-catalog-app-card=/g) ?? []).length, 3)
  assert.match(html, /data-catalog-app-card="alpha"/)
  assert.match(html, /data-catalog-app-card="bravo"/)
  assert.match(html, /data-catalog-app-card="charlie"/)
  assert.doesNotMatch(html, /data-catalog-app-card="delta"/)
  assert.match(html, /aria-expanded="false"[^>]*>Show all 4 apps/s)
  assert.match(html, /justify-center[^>]*>Show all 4 apps/s)
  assert.doesNotMatch(html, /aria-label="Search apps"/)
})

test('Apps source tab renders live pre-configured catalog apps and launches DeployCatalogView in step 2', async () => {
  const apps: CatalogApp[] = [
    {
      id: 'openclaw',
      name: 'OpenClaw',
      description: 'Run a private personal AI assistant.',
      version: '2026.11.3',
      access: 'private',
      port: 8080,
      enabled: false,
      requiredVcpu: 2,
      requiredMemoryMib: 4096,
      defaultAdminUsername: 'admin',
      usernameVariable: 'AUTH_USERNAME',
    },
    {
      id: 'grafana',
      name: 'Grafana',
      description: 'Build dashboards for metrics, logs, and traces.',
      version: '13.3.2',
      access: 'https',
      port: 3000,
      enabled: true,
      defaultAdminUsername: 'admin',
      usernameVariable: 'GF_SECURITY_ADMIN_USER',
    },
    {
      id: 'n8n',
      name: 'n8n',
      description: 'Build private workflow automations.',
      version: '2.47.7',
      access: 'private',
      port: 5678,
      enabled: true,
      defaultAdminUsername: 'admin@corevelos.local',
      usernameVariable: 'N8N_INITIAL_OWNER_EMAIL',
    },
  ]

  const html = await render(
    {
      githubAppAvailable: true,
      initialPreset: { id: 'apps', defaultSource: 'apps' },
    },
    (queryClient) => {
      queryClient.setQueryData(hostedCatalogQueryKey, apps)
    },
  )

  assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*>.*?Apps</s)
  assert.match(html, />Pre-configured apps</)
  assert.match(html, /role="radiogroup"[^>]*aria-label="Pre-configured apps"/)
  assert.equal((html.match(/data-catalog-app-card=/g) ?? []).length, 3)
  assert.match(html, /data-template-icon="grafana"/)
  assert.match(html, /data-template-icon="n8n"/)
  assert.match(html, /data-template-icon="openclaw"/)
  // Enabled apps come before unavailable apps and the first enabled app (Grafana) is pre-selected.
  assert.ok(html.indexOf('data-catalog-app-card="grafana"') < html.indexOf('data-catalog-app-card="openclaw"'))
  const grafanaRadio = html.match(/<input\b[^>]*value="grafana"[^>]*>/)?.[0] ?? ''
  assert.match(grafanaRadio, /\bchecked(?:="")?\b/)
  const openclawRadio = html.match(/<input\b[^>]*value="openclaw"[^>]*>/)?.[0] ?? ''
  assert.match(openclawRadio, /\bdisabled(?:="")?\b/)
  assert.match(html, />Port 3000</)
  assert.match(html, />Port 5678</)
  assert.match(html, />Unavailable</)
  assert.match(html, />Continue with Grafana</)
  assert.doesNotMatch(html, /Machine template ID/)
  assert.doesNotMatch(html, /placeholder="tpl-/)
  // Bottom catalog callout is hidden while already on the Apps tab.
  assert.doesNotMatch(html, /Browse apps/)

  // Step 2 renders DeployCatalogView directly with the Deploy steps bar and Change app action.
  const step2Html = await render({
    initialSource: { kind: 'catalog', app: apps[1]! },
  })
  assert.match(step2Html, />Deploy Grafana</)
  assert.match(step2Html, /aria-label="Deploy steps"/)
  assert.match(step2Html, /aria-current="step"[^>]*>.*?Configure</s)
  assert.match(step2Html, />Change app</)
  assert.match(step2Html, />Application &amp; Credentials</)
  assert.match(step2Html, />App Data &amp; Persistence</)
})
