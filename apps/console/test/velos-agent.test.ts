import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import type { VelosConversation, VelosProviderInfo } from '@corevelos/contract'

import { TooltipProvider } from '@corevelos/console-core/components/ui/tooltip'
import { VelosByocCredentialsPanel } from '@corevelos/console-core/features/velos/byoc-credentials-panel'
import { ModelPicker } from '@corevelos/console-core/features/velos/model-picker'
import { VelosChat, WelcomeState } from '@corevelos/console-core/features/velos/velos-chat'
import {
  agentConfiguration,
  agentConfigurationPatch,
  isVelosModelAvailable,
} from '@corevelos/console-core/features/velos/workspace-model'
import { queryKeys } from '@corevelos/console-core/lib/api/core-keys'
import { VelosAiPage } from '@corevelos/console-core/pages/velos-ai-page'
import {
  ConsoleProvider,
  DEFAULT_CLOUD_FEATURES,
  DEFAULT_OSS_FEATURES,
} from '@corevelos/console-core/runtime/console-context'

const at = '2026-12-10T00:00:00.000Z'

function makeConversation(patch: Partial<VelosConversation> = {}): VelosConversation {
  return {
    id: 'vconv_test1',
    title: 'Test conversation',
    state: 'draft',
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    credentialId: 'vcred_1',
    projectId: null,
    sandboxId: null,
    lastError: null,
    lastActivityAt: at,
    createdAt: at,
    updatedAt: at,
    ...patch,
  }
}

const byocProviders: VelosProviderInfo[] = [
  {
    providerId: 'anthropic',
    name: 'Anthropic (Personal)',
    credentialId: 'vcred_1',
    models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
  },
  {
    providerId: 'openai',
    name: 'OpenAI (env)',
    models: [{ id: 'gpt-5', name: 'GPT-5' }],
  },
  {
    providerId: 'openai-compatible',
    name: 'OpenAI-Compatible (Ollama)',
    credentialId: 'vcred_ollama',
    baseUrl: 'http://192.168.1.10:11434/v1',
    models: [{ id: 'qwen2.5-coder:14b', name: 'qwen2.5-coder:14b' }],
  },
]

const cloudProviders: VelosProviderInfo[] = [
  {
    providerId: 'corevelos',
    name: 'Corevelos',
    models: [{ id: 'muse-ember-1.0', name: 'Muse Ember 1.0' }],
  },
]

async function renderInsideRouter(
  element: React.ReactElement,
  edition: 'oss' | 'cloud' = 'oss',
  client = new QueryClient(),
) {
  const rootRoute = createRootRoute({
    component: () =>
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          TooltipProvider,
          null,
          createElement(
            ConsoleProvider,
            {
              value: {
                edition,
                features: edition === 'oss' ? DEFAULT_OSS_FEATURES : DEFAULT_CLOUD_FEATURES,
              },
            },
            element,
          ),
        ),
      ),
  })
  const velosRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/velos-ai',
    component: () => null,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([velosRoute]),
    history: createMemoryHistory({ initialEntries: ['/velos-ai'] }),
  })
  await router.load()
  return renderToStaticMarkup(createElement(RouterProvider, { router }))
}

test('VelosAiPage does not depend on navigate in its entry useEffect (prevents infinite abort/loading loops)', () => {
  const pagePath = fileURLToPath(
    new URL('../../../packages/console-core/src/pages/velos-ai-page.tsx', import.meta.url),
  )
  const src = readFileSync(pagePath, 'utf8')
  const depsMatch = src.match(/useEffect\([\s\S]*?controller\.open[\s\S]*?\},\s*\[([^\]]+)\]\)/)
  assert.ok(depsMatch, 'VelosAiPage must have an entry useEffect calling controller.open')
  assert.ok(
    !depsMatch[1]!.split(',').map((s) => s.trim()).includes('navigate'),
    'VelosAiPage entry useEffect must not list navigate in deps',
  )
})

test('VelosAiPage mounts inside TanStack Router + ConsoleProvider without throwing', async () => {
  const client = new QueryClient()
  try {
    const html = await renderInsideRouter(createElement(VelosAiPage, {}), 'oss', client)
    assert.ok(html.includes('Velos Agent'))
    assert.ok(html.includes('Loading conversation'))
  } finally {
    client.clear()
  }
})

test('workspace-model supports both OSS BYOC multi-provider selections and Cloud corevelos selections', () => {
  const anthropicConv = makeConversation()
  assert.equal(isVelosModelAvailable(anthropicConv, byocProviders), true)
  assert.deepEqual(agentConfigurationPatch(agentConfiguration(anthropicConv), byocProviders), {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    credentialId: 'vcred_1',
  })

  // Switching from saved credential to env fallback clears credentialId via null
  assert.deepEqual(
    agentConfigurationPatch({ providerId: 'openai', modelId: 'gpt-5', credentialId: null }, byocProviders),
    { providerId: 'openai', modelId: 'gpt-5', credentialId: null },
  )

  // OpenAI-compatible custom model resolves cleanly
  assert.deepEqual(
    agentConfigurationPatch(
      { providerId: 'openai-compatible', modelId: 'qwen2.5-coder:14b', credentialId: 'vcred_ollama' },
      byocProviders,
    ),
    { providerId: 'openai-compatible', modelId: 'qwen2.5-coder:14b', credentialId: 'vcred_ollama' },
  )

  // Stale Cloud 'corevelos' draft is unavailable in OSS BYOC
  const staleCloudDraft = makeConversation({
    providerId: 'corevelos',
    modelId: 'muse-ember-1.0',
    credentialId: undefined,
  })
  assert.equal(isVelosModelAvailable(staleCloudDraft, byocProviders), false)
  assert.throws(() => agentConfigurationPatch({ providerId: 'corevelos', modelId: 'muse-ember-1.0' }, byocProviders))

  // Cloud selection emits NO credentialId (Cloud DB has no credential_id column)
  assert.equal(isVelosModelAvailable(staleCloudDraft, cloudProviders), true)
  const cloudPatch = agentConfigurationPatch(agentConfiguration(staleCloudDraft), cloudProviders)
  assert.deepEqual(cloudPatch, { providerId: 'corevelos', modelId: 'muse-ember-1.0' })
  assert.equal('credentialId' in cloudPatch, false)
})

test('VelosChat enables BYOC sending, renders accessible composer, and hides stale Cloud model names in OSS', async () => {
  const client = new QueryClient()
  try {
    const conv = makeConversation()
    client.setQueryData(queryKeys.velos.conversation(conv.id), conv)
    client.setQueryData(queryKeys.velos.providers, { providers: byocProviders })
    client.setQueryData([...queryKeys.velos.messages(conv.id), null], {
      messages: [],
      turns: [],
      page: { olderThan: null, newerThan: null },
    })
    const html = await renderInsideRouter(
      createElement(VelosChat, { conversationId: conv.id, onSelect: () => {} }),
      'oss',
      client,
    )
    assert.ok(html.includes('Claude Sonnet 4.5'))
    assert.ok(html.includes('Message Velos Agent'))
    assert.ok(html.includes('aria-label="Choose model, selected Claude Sonnet 4.5"'))

    const readyWelcome = await renderInsideRouter(
      createElement(WelcomeState, { canSend: true, needsByocSetup: false, onPick: () => {} }),
      'oss',
      client,
    )
    assert.ok(readyWelcome.includes('What should we build?'))
    assert.ok(readyWelcome.includes('Build and test a task manager'))

    // Stale 'corevelos' draft on OSS shows Choose model instead of 'muse-ember-1.0' both with BYOC keys and with 0 keys
    for (const providersList of [byocProviders, [] as VelosProviderInfo[]]) {
      const staleHtml = renderToStaticMarkup(
        createElement(
          ConsoleProvider,
          { value: { edition: 'oss', features: DEFAULT_OSS_FEATURES } },
          createElement(ModelPicker, {
            conversation: makeConversation({ providerId: 'corevelos', modelId: 'muse-ember-1.0', credentialId: undefined }),
            providers: providersList,
            loading: false,
            loadError: false,
            busy: false,
            saving: false,
            onRetry: () => {},
            onSelect: async () => {},
          }),
        ),
      )
      assert.ok(staleHtml.includes('Choose model'))
      assert.ok(!staleHtml.includes('muse-ember-1.0'))
    }
  } finally {
    client.clear()
  }
})

test('WelcomeState shows BYOC setup CTA linking to /settings in OSS when zero providers are configured', async () => {
  const client = new QueryClient()
  try {
    const ossHtml = await renderInsideRouter(
      createElement(WelcomeState, { canSend: false, needsByocSetup: true, onPick: () => {} }),
      'oss',
      client,
    )
    assert.ok(ossHtml.includes('Configure LLM credentials'))
    assert.ok(ossHtml.includes('href="/settings"'))

    const cloudHtml = await renderInsideRouter(
      createElement(WelcomeState, { canSend: false, needsByocSetup: false, onPick: () => {} }),
      'cloud',
      client,
    )
    assert.ok(!cloudHtml.includes('Configure LLM credentials'))
    assert.ok(cloudHtml.includes('Choose an available model beside the send button'))
  } finally {
    client.clear()
  }
})

test('VelosByocCredentialsPanel renders model ID input and neutral Velos error copy has no Cloud billing leakage', () => {
  const client = new QueryClient()
  try {
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(VelosByocCredentialsPanel)),
    )
    assert.ok(html.includes('Velos Agent LLM Credentials (BYOC)'))
    assert.ok(html.includes('Custom Model ID (optional)'))
    assert.ok(!html.toLowerCase().includes('billing'))
  } finally {
    client.clear()
  }

  for (const rel of ['store.ts', 'events.ts']) {
    const src = readFileSync(
      fileURLToPath(new URL(`../../../packages/console-core/src/features/velos/${rel}`, import.meta.url)),
      'utf8',
    )
    assert.ok(!src.toLowerCase().includes('billing account'), `${rel} must not hardcode Cloud billing copy`)
  }
})
