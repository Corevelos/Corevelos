import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { ConsoleProvider, DEFAULT_OSS_FEATURES } from '@corevelos/console-core/runtime/console-context'
import {
  CreateResourceMenu,
  CreateResourceMenuItems,
  resolveCreateMenuAvailability,
} from '@corevelos/console-core/features/machines/create-resource-menu'
import { CreateVmMethodsPanel } from '@corevelos/console-core/features/machines/create-vm-methods'
import {
  CREATE_VM_METHODS,
  buildVmMethodAgentPrompt,
  buildVmMethodSnippets,
  resolveMcpEndpointUrl,
  tokenizeCodeSnippet,
} from '@corevelos/console-core/features/machines/vm-methods-config'
import { resolveMachinePagePresentation } from '@corevelos/console-core/lib/machine-inventory'
import {
  ONBOARDING_STORAGE_KEY,
  readGraduatedUsers,
  writeGraduatedUsers,
} from '@corevelos/console-core/features/onboarding/onboarding-state'

async function renderWithRouter(node: () => ReactNode): Promise<string> {
  const root = createRootRoute({ component: () => node() })
  const routes = ['/machines', '/keys'].map((path) =>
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

test('resolveMachinePagePresentation enforces one-way graduation, fail-closed readiness, workspace maturity, and manual quickstart re-entry', () => {
  const base = {
    choosingProject: false,
    loading: false,
    hasPageData: true,
    entryCount: 0,
    narrowed: false,
    quickstartRequested: false,
    onboardingSkipped: false,
    onboardingGraduated: false,
    onboardingReady: true,
    workspaceHasResources: false,
    managedReleasesAvailable: false,
    hostingError: false,
  }

  // Truly new user with empty fleet opens Quickstart automatically.
  assert.deepEqual(resolveMachinePagePresentation(base), {
    isEmptyFleet: true,
    showOnboarding: true,
    showManagedDeploymentsDisabled: false,
  })

  // Experienced user who graduated (created 1 VM or 1 app, or dismissed) NEVER gets auto-Quickstart on empty fleet.
  assert.deepEqual(
    resolveMachinePagePresentation({ ...base, onboardingGraduated: true }),
    { isEmptyFleet: true, showOnboarding: false, showManagedDeploymentsDisabled: true },
  )

  // Graduated user can still open Quickstart explicitly via ?quickstart=true (e.g. Cmd+K or empty-state button).
  assert.deepEqual(
    resolveMachinePagePresentation({ ...base, onboardingGraduated: true, quickstartRequested: true }),
    { isEmptyFleet: true, showOnboarding: true, showManagedDeploymentsDisabled: false },
  )

  // Pending or errored onboarding query fails closed against auto-Quickstart so veteran users never see a flicker.
  assert.deepEqual(
    resolveMachinePagePresentation({ ...base, onboardingReady: false }),
    { isEmptyFleet: true, showOnboarding: false, showManagedDeploymentsDisabled: true },
  )

  // Brand-new member viewing an empty project inside an established org with active workloads is not ambushed by Quickstart.
  assert.deepEqual(
    resolveMachinePagePresentation({ ...base, workspaceHasResources: true }),
    { isEmptyFleet: true, showOnboarding: false, showManagedDeploymentsDisabled: true },
  )

  // Active search/filters always take precedence over ?quickstart=true.
  assert.deepEqual(
    resolveMachinePagePresentation({ ...base, quickstartRequested: true, narrowed: true }),
    { isEmptyFleet: false, showOnboarding: false, showManagedDeploymentsDisabled: true },
  )

  // Backwards-compatibility: omitting the new optional flags preserves legacy default behavior.
  assert.deepEqual(
    resolveMachinePagePresentation({
      choosingProject: false,
      loading: false,
      hasPageData: true,
      entryCount: 0,
      narrowed: false,
      quickstartRequested: false,
      onboardingSkipped: false,
      managedReleasesAvailable: false,
      hostingError: false,
    }),
    { isEmptyFleet: true, showOnboarding: true, showManagedDeploymentsDisabled: false },
  )
})

test('onboarding localStorage helpers persist per-user graduation and degrade cleanly when storage is corrupt or blocked', () => {
  const data = new Map<string, string>()
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
  }

  assert.deepEqual(readGraduatedUsers(storage), {})

  writeGraduatedUsers({ user_alice: true }, storage)
  assert.deepEqual(readGraduatedUsers(storage), { user_alice: true })

  // Non-boolean or empty keys in tampered storage are ignored safely.
  data.set(ONBOARDING_STORAGE_KEY, JSON.stringify({ user_alice: true, user_bad: 'yes', '': true, user_false: false }))
  assert.deepEqual(readGraduatedUsers(storage), { user_alice: true })

  // Corrupt JSON degrades to empty map.
  data.set(ONBOARDING_STORAGE_KEY, '{not-json')
  assert.deepEqual(readGraduatedUsers(storage), {})

  // Throwing storage (Safari private mode / sandboxed iframe) never crashes reads or writes.
  const throwingStorage = {
    getItem: () => {
      throw new Error('SecurityError')
    },
    setItem: () => {
      throw new Error('QuotaExceededError')
    },
  }
  assert.deepEqual(readGraduatedUsers(throwingStorage), {})
  assert.doesNotThrow(() => writeGraduatedUsers({ user_alice: true }, throwingStorage))
})

test('buildVmMethodSnippets and buildVmMethodAgentPrompt produce accurate, secret-safe CLI, Python, JS, and Hosted+Local MCP instructions', () => {
  assert.equal(resolveMcpEndpointUrl('https://api.corevelos.com/'), 'https://api.corevelos.com/mcp')

  const snippets = buildVmMethodSnippets({
    apiUrl: 'https://api.corevelos.com',
    projectId: 'proj_123',
  })

  // Cloud CLI on default api.corevelos.com uses single-line browser login without redundant auth configure
  assert.equal(snippets.usesDefaultApiUrl, true)
  assert.equal(snippets.cli.install, 'npm install -g @corevelos/cli')
  assert.equal(snippets.cli.authLabel, 'Sign in')
  assert.equal(snippets.cli.supportsBrowserAuth, true)
  assert.equal(snippets.cli.auth, 'corevelos auth login')
  assert.equal(snippets.cli.create, 'corevelos sandbox create')

  // Self-hosted OSS CLI uses endpoint configure + API key (no browser device auth)
  const ossSnippets = buildVmMethodSnippets({
    apiUrl: 'https://sandboxes.example.com',
    edition: 'oss',
  })
  assert.equal(ossSnippets.usesDefaultApiUrl, false)
  assert.equal(ossSnippets.cli.authLabel, 'Configure')
  assert.equal(ossSnippets.cli.supportsBrowserAuth, false)
  assert.match(ossSnippets.cli.auth, /corevelos auth configure --api-url https:\/\/sandboxes\.example\.com/)
  assert.match(ossSnippets.cli.auth, /export COREVELOS_API_KEY="cv_\.\.\."/)
  assert.doesNotMatch(ossSnippets.cli.auth, /auth login/)

  // Python (uses deployment default template & timeouts, keeps VM running)
  assert.equal(snippets.python.install, 'pip install corevelos')
  assert.match(snippets.python.create, /from corevelos import Sandbox/)
  assert.match(snippets.python.create, /sandbox = Sandbox\.create\(\)/)
  assert.match(snippets.python.create, /sandbox\.commands\.run\("echo 'Hello from Corevelos'"\)/)
  assert.match(snippets.python.create, /print\(result\["stdout"\]\)/)
  assert.doesNotMatch(snippets.python.create, /timeout|kill/)

  // JavaScript / TypeScript (uses deployment default template & timeouts, keeps VM running)
  assert.equal(snippets.javascript.install, 'npm install corevelos')
  assert.match(snippets.javascript.create, /import \{ Sandbox \} from 'corevelos'/)
  assert.match(snippets.javascript.create, /const sandbox = await Sandbox\.create\(\)/)
  assert.match(snippets.javascript.create, /await sandbox\.commands\.run\("echo 'Hello from Corevelos'"\)/)
  assert.match(snippets.javascript.create, /console\.log\(result\.stdout\)/)
  assert.doesNotMatch(snippets.javascript.create, /timeout|kill/)

  // MCP: both Hosted Streamable HTTP URL and Local stdio setup
  assert.equal(snippets.mcp.hostedUrl, 'https://api.corevelos.com/mcp')
  assert.match(snippets.mcp.hostedConfig, /"type": "http"/)
  assert.match(snippets.mcp.hostedConfig, /"url": "https:\/\/api\.corevelos\.com\/mcp"/)
  assert.match(snippets.mcp.localInstall, /npx -y @corevelos\/mcp-server/)
  assert.match(snippets.mcp.localInstall, /corevelos mcp config --client cursor/)

  // Prompts across all 4 methods are tailored and secret-safe
  for (const item of CREATE_VM_METHODS) {
    const prompt = buildVmMethodAgentPrompt({
      method: item.id,
      apiUrl: 'https://api.corevelos.com',
      consoleKeysUrl: 'https://app.corevelos.com/keys',
      projectId: 'proj_123',
      projectName: 'Production',
    })
    assert.match(prompt, /COREVELOS_API_URL/)
    assert.match(prompt, /COREVELOS_API_KEY/)
    assert.match(prompt, /project "Production" \(proj_123\)/)
    assert.match(prompt, /Never ask for the key in chat/i)
    if (item.id === 'javascript') {
      assert.match(prompt, /Node >= 20\.19/)
    }
  }

  const ossCliPrompt = buildVmMethodAgentPrompt({
    method: 'cli',
    apiUrl: 'https://sandboxes.example.com',
    consoleKeysUrl: 'https://sandboxes.example.com/keys',
    edition: 'oss',
  })
  assert.doesNotMatch(ossCliPrompt, /corevelos auth login/)
})

test('CreateVmMethodsPanel renders balanced table-like UI with white row labels, IDE syntax highlighting, 4 tabs, CLI default, and coding-agent footer', async () => {
  const inlineHtml = await renderWithRouter(() =>
    createElement(CreateVmMethodsPanel, {
      variant: 'inline',
      projectId: 'proj_abc',
      projectName: 'Core',
    }),
  )

  assert.match(inlineHtml, /Other ways to create VMs/)
  assert.match(inlineHtml, /max-w-\[52rem\]/)
  assert.match(inlineHtml, /col-start-1 row-start-1/)
  assert.match(inlineHtml, /role="tablist"/)
  assert.match(inlineHtml, /role="tab"[^>]*>CLI<\/button>/)
  assert.match(inlineHtml, /role="tab"[^>]*>Python<\/button>/)
  assert.match(inlineHtml, /role="tab"[^>]*>JS<\/button>/)
  assert.match(inlineHtml, /role="tab"[^>]*>MCP<\/button>/)
  // Default runtime is Cloud edition: CLI tab is active by default with Sign in + browser auth note
  assert.match(inlineHtml, /aria-selected="true"[^>]*>CLI<\/button>/)
  assert.match(inlineHtml, /text-text-primary[^>]*>Install</)
  assert.match(inlineHtml, /text-text-primary[^>]*>Sign in</)
  assert.match(inlineHtml, /text-text-primary[^>]*>Create VM</)
  assert.match(inlineHtml, /Authentication opens in your browser and uses your Console account\./)
  // Syntax-highlighted IDE tokens and slightly smaller monospace code font
  assert.match(inlineHtml, /text-\[12px\]/)
  assert.match(inlineHtml, /text-accent-300[^>]*>npm</)
  assert.match(inlineHtml, /text-accent-300[^>]*>corevelos</)
  assert.match(inlineHtml, /text-info-300[^>]*>--api-url</)
  assert.match(inlineHtml, />sandbox</)
  assert.match(inlineHtml, />create</)
  // Shared coding-agent prompt CTA & icons
  assert.match(inlineHtml, /Coding agent/)
  assert.match(inlineHtml, /<button[^>]*>Copy prompt<\/button>/)
  assert.doesNotMatch(inlineHtml, /Copy prompt for coding agent/)
  assert.match(inlineHtml, /\/coding-agents\/claude\.webp/)
  assert.match(inlineHtml, /\/coding-agents\/codex\.webp/)
  assert.match(inlineHtml, /\/coding-agents\/cursor\.webp/)
  assert.doesNotMatch(inlineHtml, /bg-gradient/)

  // Self-hosted OSS edition renders Configure + API key env note (and COREVELOS_API_URL for SDK tabs)
  const ossHtml = await renderWithRouter(() =>
    createElement(
      ConsoleProvider,
      { value: { edition: 'oss', features: DEFAULT_OSS_FEATURES } },
      createElement(CreateVmMethodsPanel, { variant: 'inline', projectId: 'proj_abc' }),
    ),
  )
  assert.match(ossHtml, /text-text-primary[^>]*>Configure</)
  assert.match(ossHtml, /COREVELOS_API_KEY/)
  assert.match(ossHtml, /COREVELOS_API_URL/)
  assert.match(ossHtml, />Create key</)
  assert.doesNotMatch(ossHtml, /Authentication opens in your browser/)

  // Tokenizer round-trips exact text across all languages
  for (const [lang, sample] of [
    ['bash', 'export COREVELOS_API_KEY="cv_..."'],
    ['python', 'from corevelos import Sandbox\nsb = Sandbox.create(timeout_seconds=600)'],
    ['typescript', "import { Sandbox } from 'corevelos'\nconst sb = await Sandbox.create({ timeoutSeconds: 600 })"],
    ['json', '{"mcpServers":{"corevelos":{"url":"https://api.corevelos.com/mcp"}}}'],
    ['url', 'https://api.corevelos.com/mcp'],
  ] as const) {
    const reconstructed = tokenizeCodeSnippet(sample, lang)
      .map((line) => line.map((token) => token.text).join(''))
      .join('\n')
    assert.equal(reconstructed, sample)
  }

  // Dialog variant omits the duplicate inline h2 heading while keeping tabs and prompt bar
  const dialogHtml = await renderWithRouter(() =>
    createElement(CreateVmMethodsPanel, {
      variant: 'dialog',
      projectId: 'proj_abc',
    }),
  )
  assert.doesNotMatch(dialogHtml, /<h2[^>]*>Other ways to create VMs<\/h2>/)
  assert.match(dialogHtml, /<button[^>]*>Copy prompt<\/button>/)
  assert.match(dialogHtml, /text-accent-300[^>]*>npm</)
})

test('resolveCreateMenuAvailability enforces project, hosting, and GitHub edge cases', () => {
  const ready = resolveCreateMenuAvailability({
    hasProject: true,
    projectArchived: false,
    hostingPending: false,
    hostingError: false,
    managedReleasesAvailable: true,
    githubReleasesAvailable: true,
  })
  assert.deepEqual(ready, {
    createVm: { disabled: false },
    deployAppFromGithub: { disabled: false },
  })

  const noGithub = resolveCreateMenuAvailability({
    hasProject: true,
    projectArchived: false,
    hostingPending: false,
    hostingError: false,
    managedReleasesAvailable: true,
    githubReleasesAvailable: false,
  })
  assert.equal(noGithub.createVm.disabled, false)
  assert.deepEqual(noGithub.deployAppFromGithub, {
    disabled: true,
    reason: 'GitHub deployments are disabled',
  })

  const noManagedReleases = resolveCreateMenuAvailability({
    hasProject: true,
    projectArchived: false,
    hostingPending: false,
    hostingError: false,
    managedReleasesAvailable: false,
    githubReleasesAvailable: false,
  })
  assert.equal(noManagedReleases.createVm.disabled, false)
  assert.deepEqual(noManagedReleases.deployAppFromGithub, {
    disabled: true,
    reason: 'Managed deployments are disabled',
  })

  const noProject = resolveCreateMenuAvailability({
    hasProject: false,
    projectArchived: false,
    hostingPending: false,
    hostingError: false,
  })
  assert.equal(noProject.createVm.disabled, false)
  assert.deepEqual(noProject.deployAppFromGithub, {
    disabled: true,
    reason: 'Select an active project first',
  })

  const loading = resolveCreateMenuAvailability({
    hasProject: true,
    projectArchived: false,
    hostingPending: true,
    hostingError: false,
  })
  assert.equal(loading.createVm.disabled, false)
  assert.deepEqual(loading.deployAppFromGithub, {
    disabled: true,
    reason: 'Checking deployment availability…',
  })

  const failedHosting = resolveCreateMenuAvailability({
    hasProject: true,
    projectArchived: false,
    hostingPending: false,
    hostingError: true,
  })
  assert.deepEqual(failedHosting.deployAppFromGithub, {
    disabled: true,
    reason: 'Could not check deployment availability',
  })

  const archived = resolveCreateMenuAvailability({
    hasProject: true,
    projectArchived: true,
    hostingPending: false,
    hostingError: false,
    managedReleasesAvailable: true,
    githubReleasesAvailable: true,
  })
  assert.deepEqual(archived.createVm, { disabled: true, reason: 'Project is archived' })
  assert.deepEqual(archived.deployAppFromGithub, { disabled: true, reason: 'Project is archived' })
})

test('CreateResourceMenu renders compact single-line + Create new menu without headings, divider, or subtitles', async () => {
  const DropdownMenuPrimitive = await import('@radix-ui/react-dropdown-menu')
  const triggerHtml = renderToStaticMarkup(
    createElement(CreateResourceMenu, {
      availability: resolveCreateMenuAvailability({
        hasProject: true,
        projectArchived: false,
        hostingPending: false,
        hostingError: false,
        managedReleasesAvailable: true,
        githubReleasesAvailable: true,
      }),
      onCreateVm: () => {},
      onDeployAppFromGithub: () => {},
    }),
  )
  assert.match(triggerHtml, />Create new</)
  assert.match(triggerHtml, /aria-label="Create new resource"/)
  assert.match(triggerHtml, /focus-visible:outline-none/)
  assert.match(triggerHtml, /group-data-\[state=open\]\/create-trigger:rotate-180/)

  // Render menu items directly inside Radix Root + Content (skipping Portal in Node SSR).
  const lockedHtml = renderToStaticMarkup(
    createElement(
      DropdownMenuPrimitive.Root,
      { open: true },
      createElement(
        DropdownMenuPrimitive.Content,
        null,
        createElement(CreateResourceMenuItems, {
          availability: resolveCreateMenuAvailability({
            hasProject: true,
            projectArchived: false,
            hostingPending: false,
            hostingError: false,
            managedReleasesAvailable: false,
            githubReleasesAvailable: false,
          }),
          onCreateVm: () => {},
          onDeployAppFromGithub: () => {},
        }),
      ),
    ),
  )
  assert.match(lockedHtml, /Create a VM/)
  assert.match(lockedHtml, /Deploy app from GitHub/)
  assert.match(lockedHtml, /title="Managed deployments are disabled"/)
  assert.match(lockedHtml, /class="sr-only"[^>]*> — Managed deployments are disabled</)
  assert.doesNotMatch(lockedHtml, /Virtual machines/)
  assert.doesNotMatch(lockedHtml, /Applications/)
  assert.doesNotMatch(lockedHtml, /role="separator"/)
  assert.doesNotMatch(lockedHtml, /Launch a blank microVM/)
  assert.doesNotMatch(lockedHtml, /Build and host from a GitHub repository/)
  assert.doesNotMatch(lockedHtml, /Create a VM from templates/)
  assert.doesNotMatch(lockedHtml, /Deploy app from templates/)
})
