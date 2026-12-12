import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { velosDisplayError, velosErrorMessage, type VelosConversation, type VelosProviderInfo } from '@corevelos/contract'

import { TooltipProvider } from '@corevelos/console-core/components/ui/tooltip'
import { VelosByocCredentialsPanel } from '@corevelos/console-core/features/velos/byoc-credentials-panel'
import { ModelPicker, modelDisplayName } from '@corevelos/console-core/features/velos/model-picker'
import { VelosChat, WelcomeState } from '@corevelos/console-core/features/velos/velos-chat'
import { workStatusActivityDetail, workStatusAttention, workStatusView } from '@corevelos/console-core/features/velos/work-status-view'
import { streamingMarkdownPlan, streamingMarkdownView } from '@corevelos/console-core/features/velos/markdown-blocks'
import { reconcileTurn, useVelosStore } from '@corevelos/console-core/features/velos/store'
import { createVelosEventBatch } from '@corevelos/console-core/features/velos/batch'
import { parseSseFrames } from '@corevelos/console-core/lib/transport/sse-parser'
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
    models: [{ id: 'muse-ember-1.1', name: 'Muse Ember 1.1' }],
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
    modelId: 'muse-ember-1.1',
    credentialId: undefined,
  })
  assert.equal(isVelosModelAvailable(staleCloudDraft, byocProviders), false)
  assert.throws(() => agentConfigurationPatch({ providerId: 'corevelos', modelId: 'muse-ember-1.1' }, byocProviders))

  // Cloud selection emits NO credentialId (Cloud DB has no credential_id column)
  assert.equal(isVelosModelAvailable(staleCloudDraft, cloudProviders), true)
  const cloudPatch = agentConfigurationPatch(agentConfiguration(staleCloudDraft), cloudProviders)
  assert.deepEqual(cloudPatch, { providerId: 'corevelos', modelId: 'muse-ember-1.1' })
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

test('Velos frontend improvements: Muse Ember 1.1 label, lazy terminal trigger, status cues, multi-tab preservation, batch non-text deltas, and SSE timeout', async () => {
  // 1. ModelPicker fallback names Muse Ember 1.1 cleanly while catalog loads.
  assert.equal(modelDisplayName('muse-ember-1.1', []), 'Muse Ember 1.1')
  assert.equal(modelDisplayName('muse-ember-1.0', []), 'Muse Ember 1.0')

  // 2. Header includes lazy Workspace terminal trigger without eagerly mounting xterm.
  const client = new QueryClient()
  try {
    const conv = makeConversation({ state: 'active', sandboxId: 'sb_live' })
    client.setQueryData(queryKeys.velos.conversation(conv.id), conv)
    client.setQueryData(queryKeys.velos.providers, { providers: byocProviders })
    client.setQueryData([...queryKeys.velos.messages(conv.id), null], { messages: [], turns: [], runtime: { status: 'idle' } })
    const html = await renderInsideRouter(createElement(VelosChat, { conversationId: conv.id, onSelect: () => {} }), 'oss', client)
    assert.ok(html.includes('aria-label="Workspace terminal"'))
    assert.ok(!html.includes('xterm'))
  } finally {
    client.clear()
  }

  // 3. Work status helpers surface live tool/retry/reconnect detail and waiting_input/quiet attention.
  const baseStatus = { observedAt: at, validForMs: 15_000, lastProgressAt: null, requestMessageId: 'u1' } as const
  assert.equal(workStatusView({ ...baseStatus, state: 'waiting_input', reason: 'input' }, 1000, 1100), null)
  assert.equal(
    workStatusActivityDetail({ ...baseStatus, state: 'working', reason: 'tool', tool: 'bash' }, 1000, 1100),
    'Running terminal command…',
  )
  assert.equal(
    workStatusActivityDetail({ ...baseStatus, state: 'retrying', reason: 'retry', retry: { attempt: 2, nextAt: null } }, 1000, 1100),
    'Retrying model request (attempt 2)…',
  )
  assert.equal(workStatusActivityDetail(undefined, 0, 1100, true), 'Reconnecting live stream…')
  assert.deepEqual(
    workStatusAttention({ ...baseStatus, state: 'waiting_input', reason: 'input', question: { id: 'q1', prompt: 'Deploy to staging?' } }, 1000, 1100),
    { kind: 'waiting_input', text: 'Waiting for your reply: Deploy to staging?' },
  )
  assert.equal(workStatusAttention({ ...baseStatus, state: 'quiet', reason: 'no_progress' }, 1000, 1100)?.kind, 'quiet')

  // 4. streamingMarkdownPlan returns pre-lexed blocks matching streamingMarkdownView.
  const plan = streamingMarkdownPlan('Hello.\n\nWorld.')
  assert.deepEqual({ source: plan.source, pending: plan.pending }, streamingMarkdownView('Hello.\n\nWorld.'))
  assert.equal(plan.blocks.length, 2)

  // 5. reconcileTurn preserves non-baseline buffered live messages during cross-tab adoption.
  useVelosStore.getState().reset()
  useVelosStore.getState().applyPart('conv_mt', 'ans_new', 'assistant', { id: 'p1', type: 'text', text: 'streamed early' })
  reconcileTurn('conv_mt', {
    messages: [{ opencodeMessageId: 'u_new', role: 'user', info: {} }],
    runtime: { status: 'busy' },
  })
  assert.equal(useVelosStore.getState().turns['conv_mt']?.messages['ans_new']?.parts[0]?.text, 'streamed early')

  // 6. Event batch flushes pending text deltas before message.updated error settles the turn.
  const req = useVelosStore.getState().beginTurn('conv_batch', 'q', [])
  useVelosStore.getState().acceptTurn('conv_batch', req, 'u_batch')
  const batch = createVelosEventBatch('conv_batch', () => {}, 5_000)
  batch.handle({ type: 'message.part.updated', properties: { part: { id: 'p_text', messageID: 'a_batch', type: 'text', text: 'before ' } } })
  batch.handle({ type: 'message.part.delta', properties: { messageID: 'a_batch', partID: 'p_text', field: 'text', delta: 'err' } })
  batch.handle({ type: 'message.updated', properties: { info: { id: 'a_batch', parentID: 'u_batch', role: 'assistant', error: { name: 'AgentError' } } } })
  assert.equal(useVelosStore.getState().turns['conv_batch']?.messages['a_batch']?.parts[0]?.text, 'before err')
  assert.equal(useVelosStore.getState().turns['conv_batch']?.phase, 'error')
  batch.dispose()
  useVelosStore.getState().reset()

  // 7. parseSseFrames aborts stalled streams on readTimeoutMs.
  let cancelled = false
  const stalled = new Response(new ReadableStream({ start() {}, cancel() { cancelled = true } }))
  await assert.rejects(async () => {
    for await (const _ of parseSseFrames(stalled, 1024, 25)) {
      /* never yields */
    }
  }, /timed out/i)
  assert.equal(cancelled, true)

  // 8. velosDisplayError & velosErrorMessage classify safe categories without leaking raw upstream text.
  const secret503 = { name: 'APIError', data: { statusCode: 503, message: 'SECRET_UPSTREAM_HOST overloaded' } }
  assert.deepEqual(velosDisplayError(secret503), { name: 'ProviderUnavailableError' })
  assert.match(velosErrorMessage(secret503), /temporarily unavailable/i)
  assert.ok(!velosErrorMessage(secret503).includes('SECRET_UPSTREAM_HOST'))
  assert.deepEqual(velosDisplayError({ name: 'APIError', data: { statusCode: 429, message: 'PRIVATE_KEY' } }), { name: 'RateLimitError' })
  assert.deepEqual(velosDisplayError({ name: 'APIError', data: { statusCode: 402, responseBody: '{"error":{"code":"payment_required"}}' } }), { name: 'BillingError' })
  assert.deepEqual(velosDisplayError({ name: 'APIError', data: { statusCode: 422, responseBody: '{"error":{"code":"inference_review_required"}}' } }), { name: 'InferenceReviewError' })
  assert.deepEqual(velosDisplayError({ name: 'MessageAbortedError', data: { message: 'SECRET' } }), { name: 'MessageAbortedError' })
  assert.deepEqual(velosDisplayError({ name: 'UnknownFailure', message: 'PRIVATE_DETAILS' }), { name: 'AgentError' })
  const req503 = useVelosStore.getState().beginTurn('conv_503', 'q', [])
  useVelosStore.getState().acceptTurn('conv_503', req503, 'u_503')
  const batch503 = createVelosEventBatch('conv_503', () => {}, 5_000)
  batch503.handle({ type: 'message.updated', properties: { info: { id: 'a_503', parentID: 'u_503', role: 'assistant', error: velosDisplayError(secret503) } } })
  assert.match(useVelosStore.getState().turns['conv_503']?.error ?? '', /temporarily unavailable/i)
  batch503.dispose()
  useVelosStore.getState().reset()
})
