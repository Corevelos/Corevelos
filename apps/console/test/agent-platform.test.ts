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

import type {
  AgentCapabilities,
  AgentConversationList,
  AgentEvent,
  AgentEventType,
  AgentPromptStatus,
  ListAgentCredentialProfilesResponse,
  ListAgentCredentialProvidersResponse,
  SandboxDto,
  SwarmDetail,
  SwarmEvent,
  SwarmStatus,
  SwarmTaskStatus,
} from '@corevelos/contract'
import { CORE_NAV, NAV } from '@corevelos/console-core/components/layout/nav'
import {
  AGENT_TERMINAL_STATUSES,
  latestPromptId,
  mergeAgentEvents,
} from '@corevelos/console-core/features/agents/use-agent-stream'
import { groupAgentEvents } from '@corevelos/console-core/features/agents/agent-event-list'
import { credentialKeys } from '@corevelos/console-core/features/credentials/api'
import {
  SWARM_ACTIVE_STATUSES,
  SWARM_TERMINAL_STATUSES,
  swarmKeys,
  swarmStatusMeta,
  swarmTaskStatusMeta,
} from '@corevelos/console-core/features/swarms/api'
import { mergeSwarmEvents } from '@corevelos/console-core/features/swarms/use-swarm-event-stream'
import { swarmAgentEvent } from '@corevelos/console-core/features/swarms/swarm-event-feed'
import { coreQueryKeys } from '@corevelos/console-core/lib/api/core-keys'
import { pageTitle } from '@corevelos/console-core/lib/document-title'
import { SHORTCUTS } from '@corevelos/console-core/lib/hotkeys'
import { AgentsPage } from '@corevelos/console-core/pages/agents-page'
import { CredentialsPage } from '@corevelos/console-core/pages/credentials-page'
import { SwarmsPage } from '@corevelos/console-core/pages/swarms-page'
import {
  ConsoleProvider,
  DEFAULT_OSS_FEATURES,
} from '@corevelos/console-core/runtime/console-context'
import { agentKeys } from '@corevelos/console-core/features/agents/api'

const viewer = { userId: null, organizationId: null, role: null }
const NOW = '2027-01-02T10:00:00.000Z'
const LATER = '2027-01-02T10:05:00.000Z'

async function renderWithRouter(
  node: () => ReactNode,
  initialPath: string,
  paths: string[] = [],
): Promise<string> {
  const root = createRootRoute({ component: () => node() })
  const routes = [
    '/machines',
    '/machines/$sandboxId',
    '/agents',
    '/swarms',
    '/credentials',
    ...paths,
  ].map((path) => createRoute({ getParentRoute: () => root, path, component: () => null }))
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    isServer: true,
  })
  await router.load()
  return renderToStaticMarkup(createElement(RouterProvider, { router }))
}

function withProviders(client: QueryClient, node: ReactNode): ReactNode {
  return createElement(
    QueryClientProvider,
    { client },
    createElement(
      ConsoleProvider,
      { value: { edition: 'oss', features: DEFAULT_OSS_FEATURES } },
      node,
    ),
  )
}

function agentEvent(
  cursor: number,
  type: AgentEventType,
  extra: Partial<AgentEvent> = {},
): AgentEvent {
  return {
    cursor,
    type,
    conversationId: 'cnv_1',
    promptId: 'prm_1',
    at: NOW,
    ...extra,
  }
}

const sampleSandbox = {
  sandboxId: 'sbx_alpha',
  template: 'base',
  state: 'running',
  startedAt: NOW,
  timeoutSeconds: 3600,
  metadata: { name: 'Agent box' },
  cpuCount: 2,
  memoryMB: 4096,
  diskSizeMB: 20_480,
} as unknown as SandboxDto

const capabilities: AgentCapabilities = {
  application: 'corevelos-agent',
  protocolVersion: 1,
  instanceId: 'inst_1',
  port: 49_999,
  harnesses: [
    { id: 'claude', available: true, version: '1.0.0' },
    { id: 'codex', available: false, version: null },
    { id: 'opencode', available: true, version: '1.19.6' },
  ],
  maxParallelConversations: 2,
  activeRuns: 0,
}

const conversations: AgentConversationList = {
  conversations: [
    {
      id: 'cnv_1',
      harness: 'claude',
      model: null,
      status: 'idle',
      title: 'Fix tests',
      promptCount: 2,
      lastPromptPreview: 'Run the test suite',
      sessionId: null,
      createdAt: NOW,
      updatedAt: LATER,
    },
  ],
  activeRuns: 0,
  maxParallelConversations: 2,
}

const providersResponse: ListAgentCredentialProvidersResponse = {
  providers: [
    {
      id: 'anthropic-api-key',
      label: 'Anthropic API key',
      kind: 'api-key',
      description: 'Claude API key for Claude Code and compatible harnesses.',
      harnesses: ['claude'],
      fields: [
        { key: 'apiKey', label: 'API key', required: true, secret: true, placeholder: 'sk-ant-…' },
      ],
      metadataKeys: ['email'],
      loginRelay: false,
    },
    {
      id: 'claude-subscription',
      label: 'Claude subscription',
      kind: 'subscription',
      description: 'Claude Pro/Max sign-in via setup token or login file.',
      harnesses: ['claude'],
      fields: [
        { key: 'oauthToken', label: 'Setup token', required: false, secret: true },
        { key: 'content', label: 'Credentials JSON', required: false, secret: true },
      ],
      metadataKeys: ['email'],
      loginRelay: true,
    },
  ],
}

const profilesResponse: ListAgentCredentialProfilesResponse = {
  profiles: [
    {
      id: 'prf_default',
      name: 'Work profile',
      isDefault: true,
      accounts: [
        {
          id: 'acc_1',
          profileId: 'prf_default',
          credentialId: 'anthropic-api-key',
          label: 'Anthropic key',
          summary: 'key ending 1234',
          active: true,
          metadata: { email: 'dev@example.com' },
          createdAt: NOW,
          updatedAt: NOW,
          lastUsedAt: null,
        },
      ],
      createdAt: NOW,
      updatedAt: NOW,
    },
  ],
}

function sampleSwarm(overrides: Partial<SwarmDetail['swarm']> = {}): SwarmDetail['swarm'] {
  return {
    id: 'swm_test123',
    name: 'Refactor billing',
    status: 'completed',
    mode: 'template',
    template: 'base',
    sourceSandboxId: null,
    harness: 'claude',
    model: 'claude-sonnet-5-6',
    cwd: '/workspace',
    concurrency: 2,
    timeoutSeconds: 3600,
    promptTimeoutSeconds: 3600,
    taskCount: 2,
    completedCount: 1,
    failedCount: 1,
    runningCount: 0,
    integrationEnabled: true,
    integrationResult: null,
    autoCleanup: false,
    metadata: { ticket: 'ENG-1' },
    error: null,
    createdAt: NOW,
    updatedAt: LATER,
    startedAt: NOW,
    finishedAt: LATER,
    ...overrides,
  }
}

const swarmDetail: SwarmDetail = {
  swarm: sampleSwarm({
    integrationResult: {
      sandboxId: 'sbx_integrated',
      baseSource: 'created',
      cwd: '/workspace',
      applied: [
        { taskId: 'swt_a', ok: true, error: null },
        { taskId: 'swt_b', ok: false, error: 'Patch did not apply' },
      ],
      skipped: [{ taskId: 'swt_c', reason: 'No changes' }],
      verify: { ran: true, exitCode: 0, stdout: 'tests passed', stderr: '' },
      previewPort: 3000,
      previewPath: '/preview/sbx_integrated/3000/',
      startedAt: LATER,
      finishedAt: LATER,
    },
  }),
  tasks: [
    {
      id: 'swt_a',
      swarmId: 'swm_test123',
      index: 0,
      title: 'Fix auth',
      prompt: 'Fix the auth flow and add tests.',
      status: 'completed',
      harness: null,
      model: null,
      cwd: '/workspace',
      sandboxId: 'sbx_worker_a',
      agentPromptId: 'prm_a',
      conversationId: 'cnv_a',
      summary: 'Updated auth middleware.',
      error: null,
      exitCode: 0,
      diffStat: 'src/auth.ts | 2 ++',
      patchBytes: 512,
      patchTruncated: false,
      metadata: {},
      createdAt: NOW,
      updatedAt: LATER,
      startedAt: NOW,
      finishedAt: LATER,
    },
    {
      id: 'swt_b',
      swarmId: 'swm_test123',
      index: 1,
      title: 'Fix billing',
      prompt: 'Fix the billing flow.',
      status: 'failed',
      harness: 'codex',
      model: 'gpt-5',
      cwd: '/workspace',
      sandboxId: 'sbx_worker_b',
      agentPromptId: 'prm_b',
      conversationId: 'cnv_b',
      summary: null,
      error: 'Agent turn exited with status failed.',
      exitCode: 1,
      diffStat: null,
      patchBytes: 0,
      patchTruncated: false,
      metadata: {},
      createdAt: NOW,
      updatedAt: LATER,
      startedAt: NOW,
      finishedAt: LATER,
    },
  ],
}

test('agent platform navigation, titles, and shortcuts cover agents, swarms, and credentials', () => {
  for (const path of ['/agents', '/swarms', '/credentials']) {
    assert.ok(CORE_NAV.some((item) => item.to === path), `CORE_NAV missing ${path}`)
    assert.ok(NAV.some((item) => item.to === path), `NAV missing ${path}`)
  }
  assert.equal(pageTitle('/agents'), 'Agents')
  assert.equal(pageTitle('/swarms'), 'Agent swarms')
  assert.equal(pageTitle('/credentials'), 'Credentials')

  const sequences = [
    ['G', 'then', 'A'],
    ['G', 'then', 'R'],
    ['G', 'then', 'D'],
  ]
  for (const sequence of sequences) {
    assert.ok(
      SHORTCUTS.some((shortcut) => shortcut.keys.join(' ') === sequence.join(' ')),
      `missing shortcut ${sequence.join(' ')}`,
    )
  }
})

test('agent and swarm event helpers merge, sort, group, and normalize events', () => {
  const first = agentEvent(1, 'prompt')
  const oldSecond = agentEvent(2, 'text', { text: 'old' })
  const newSecond = agentEvent(2, 'text', { text: 'new' })
  const third = agentEvent(3, 'text', { promptId: 'prm_2', text: 'done' })

  assert.deepEqual(
    mergeAgentEvents([third, oldSecond], [first, newSecond]).map((event) => event.cursor),
    [1, 2, 3],
  )
  assert.equal(mergeAgentEvents([oldSecond], [newSecond])[0]?.text, 'new')
  assert.equal(latestPromptId([first, oldSecond, third]), 'prm_2')
  assert.equal(latestPromptId([]), null)

  const rows = groupAgentEvents([
    agentEvent(1, 'prompt'),
    agentEvent(2, 'text', { text: 'Hel' }),
    agentEvent(3, 'text', { text: 'lo' }),
    agentEvent(4, 'tool_start', { tool: { name: 'bash' } }),
    agentEvent(5, 'text', { text: 'world' }),
  ])
  assert.equal(rows.length, 4)
  assert.deepEqual(rows[1], { kind: 'text', key: 'text-2', text: 'Hello' })
  assert.equal(rows[2]?.kind, 'event')
  assert.deepEqual(rows[3], { kind: 'text', key: 'text-5', text: 'world' })

  for (const status of ['completed', 'failed', 'interrupted', 'cancelled']) {
    assert.ok(AGENT_TERMINAL_STATUSES.has(status as AgentPromptStatus))
  }
  assert.equal(AGENT_TERMINAL_STATUSES.has('running'), false)
  assert.equal(AGENT_TERMINAL_STATUSES.has('queued'), false)

  const swarmAgent: SwarmEvent = {
    cursor: 10,
    swarmId: 'swm_test123',
    taskId: 'swt_a',
    type: 'agent',
    at: LATER,
    data: {
      cursor: 4,
      type: 'text',
      conversationId: 'cnv_a',
      promptId: 'prm_a',
      at: NOW,
      text: 'hello',
    },
  }
  const normalized = swarmAgentEvent(swarmAgent)
  assert.equal(normalized?.cursor, 10)
  assert.equal(normalized?.at, LATER)
  assert.equal(normalized?.text, 'hello')
  assert.equal(
    swarmAgentEvent({ ...swarmAgent, data: { type: 'text', conversationId: 'cnv_a' } }),
    null,
  )
  assert.equal(
    swarmAgentEvent({ ...swarmAgent, type: 'task' }),
    null,
  )

  assert.deepEqual(
    mergeSwarmEvents(
      [
        { ...swarmAgent, cursor: 3 },
        { ...swarmAgent, cursor: 1 },
      ],
      [
        { ...swarmAgent, cursor: 2 },
        { ...swarmAgent, cursor: 3, taskId: 'swt_b' },
      ],
    ).map((event) => [event.cursor, event.taskId]),
    [
      [1, 'swt_a'],
      [2, 'swt_a'],
      [3, 'swt_b'],
    ],
  )

  for (const status of [
    'queued',
    'provisioning',
    'running',
    'integrating',
    'completed',
    'failed',
    'cancelled',
  ] satisfies SwarmStatus[]) {
    const meta = swarmStatusMeta(status)
    assert.ok(meta.label.length > 0)
    assert.equal(meta.active, SWARM_ACTIVE_STATUSES.has(status))
  }
  for (const status of [
    'queued',
    'provisioning',
    'running',
    'completed',
    'failed',
    'interrupted',
    'cancelled',
  ] satisfies SwarmTaskStatus[]) {
    assert.ok(swarmTaskStatusMeta(status).label.length > 0)
  }
  for (const status of ['completed', 'failed', 'cancelled'] satisfies SwarmStatus[]) {
    assert.ok(SWARM_TERMINAL_STATUSES.has(status))
  }
})

test('CredentialsPage renders profiles, safe account summaries, and provider catalog', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    queryClient.setQueryData([...credentialKeys.providers, viewer], providersResponse)
    queryClient.setQueryData([...credentialKeys.profiles, viewer], profilesResponse)
    const html = await renderWithRouter(
      () => withProviders(queryClient, createElement(CredentialsPage)),
      '/credentials',
    )
    assert.ok(html.includes('Agent credentials'))
    assert.ok(html.includes('Work profile'))
    assert.ok(html.includes('Default'))
    assert.ok(html.includes('Anthropic key'))
    assert.ok(html.includes('key ending 1234'))
    assert.ok(html.includes('Active'))
    assert.ok(html.includes('Supported credential providers'))
    assert.ok(html.includes('Claude subscription'))
    assert.ok(html.includes('Guided sign-in'))
  } finally {
    queryClient.clear()
  }
})

test('AgentsPage renders selected machine, capabilities, conversations, and composer', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    queryClient.setQueryData(coreQueryKeys.sandboxes.listForViewer({}, viewer), {
      sandboxes: [sampleSandbox],
    })
    queryClient.setQueryData([...agentKeys.capabilities('sbx_alpha'), viewer], capabilities)
    queryClient.setQueryData([...agentKeys.conversations('sbx_alpha'), viewer], conversations)
    queryClient.setQueryData([...credentialKeys.profiles, viewer], profilesResponse)
    const html = await renderWithRouter(
      () =>
        withProviders(
          queryClient,
          createElement(AgentsPage, { sandbox: 'sbx_alpha', conversation: 'cnv_1' }),
        ),
      '/agents?sandbox=sbx_alpha&conversation=cnv_1',
    )
    assert.ok(html.includes('<h1>Agents</h1>'))
    assert.ok(html.includes('Open machine'))
    assert.ok(html.includes('Claude Code 1.0.0'))
    assert.ok(html.includes('Fix tests'))
    assert.ok(html.includes('Claude Code'))
    assert.ok(html.includes('Continue cnv_1'))
    assert.ok(html.includes('Agent conversations'))
    assert.ok(html.includes('2 prompts'))
    assert.ok(html.includes('Credential profile'))
  } finally {
    queryClient.clear()
  }
})

test('SwarmsPage renders the swarm list with progress and integration labels', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    queryClient.setQueryData([...swarmKeys.list(undefined), viewer], {
      pages: [{ swarms: [sampleSwarm()], nextCursor: null }],
      pageParams: [undefined],
    })
    const html = await renderWithRouter(
      () => withProviders(queryClient, createElement(SwarmsPage)),
      '/swarms',
    )
    assert.ok(html.includes('<h1>Agent swarms</h1>'))
    assert.ok(html.includes('Refactor billing'))
    assert.ok(html.includes('Completed'))
    assert.ok(html.includes('1/2 completed'))
    assert.ok(html.includes('1 failed'))
    assert.ok(html.includes('Template'))
    assert.ok(html.includes('Enabled'))
    assert.ok(html.includes('Open'))
  } finally {
    queryClient.clear()
  }
})

test('SwarmsPage deep link renders task table and integration result', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    queryClient.setQueryData([...swarmKeys.detail('swm_test123'), viewer], swarmDetail)
    const html = await renderWithRouter(
      () => withProviders(queryClient, createElement(SwarmsPage, { swarm: 'swm_test123' })),
      '/swarms?swarm=swm_test123',
    )
    assert.ok(html.includes('Refactor billing'))
    assert.ok(html.includes('All swarms'))
    assert.ok(html.includes('Integration result'))
    assert.ok(html.includes('Applied patches (2)'))
    assert.ok(html.includes('Patch did not apply'))
    assert.ok(html.includes('Skipped patches (1)'))
    assert.ok(html.includes('No changes'))
    assert.ok(html.includes('tests passed'))
    assert.ok(html.includes('/preview/sbx_integrated/3000/'))
    assert.ok(html.includes('Fix auth'))
    assert.ok(html.includes('Fix billing'))
    assert.ok(html.includes('Updated auth middleware.'))
    assert.ok(html.includes('Agent turn exited with status failed.'))
    assert.ok(html.includes('Collect patches'))
    assert.ok(html.includes('Swarm events'))
  } finally {
    queryClient.clear()
  }
})
