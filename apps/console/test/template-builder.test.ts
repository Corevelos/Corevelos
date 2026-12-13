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

import type { SandboxDto, TemplateSummary } from '@corevelos/contract'
import { BuildImageView } from '@corevelos/console-core/features/templates/build-image-view'
import { BuildMonitor } from '@corevelos/console-core/features/templates/build-monitor'
import { queryKeys } from '@corevelos/console-core/lib/api/core-keys'
import { TemplatesSearchSchema } from '@corevelos/console-core/lib/core-url-state'
import {
  STARTER_RECIPES,
  TEMPLATE_BUILD_MAX_TIMEOUT_SECONDS,
  buildPhaseSteps,
  buildRecipeExecutionCommand,
  eligibleCaptureSandboxes,
  formatBinarySize,
  parseBuildQueueBusyError,
  resolveDefaultBuildMode,
  resolveTemplateBuildSizing,
  validateOptionalAlias,
} from '@corevelos/console-core/lib/template-builder'

async function renderWithRouter(node: () => ReactNode, queryClient: QueryClient): Promise<string> {
  const root = createRootRoute({ component: () => node() })
  const templates = createRoute({
    getParentRoute: () => root,
    path: '/templates',
    component: () => null,
  })
  const sandbox = createRoute({
    getParentRoute: () => root,
    path: '/machines/$sandboxId',
    component: () => null,
  })
  const router = createRouter({
    routeTree: root.addChildren([templates, sandbox]),
    history: createMemoryHistory({ initialEntries: ['/templates'] }),
  })
  await router.load()
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: queryClient }, createElement(RouterProvider, { router })),
  )
}

test('template-builder resolves modes, filters eligible capture VMs, validates aliases, and maps build phases', () => {
  assert.equal(resolveDefaultBuildMode({ sandboxCapture: true, ociImport: false, capturePreservesMemory: true }), 'recipe')
  assert.equal(resolveDefaultBuildMode({ sandboxCapture: false, ociImport: true, capturePreservesMemory: true }), 'oci')
  assert.equal(
    resolveDefaultBuildMode({ sandboxCapture: false, ociImport: false, ociGuestAgentInjection: true, capturePreservesMemory: true }),
    'oci',
  )

  const sandboxes: SandboxDto[] = [
    {
      sandboxId: 'sbx-eligible',
      template: 'tpl-base',
      state: 'running',
      metadata: { 'corevelos.templateBuild': 'true' },
      startedAt: '2026-12-13T00:00:00Z',
    },
    {
      sandboxId: 'sbx-ordinary',
      template: 'tpl-base',
      state: 'running',
      metadata: {},
      startedAt: '2026-12-13T00:00:00Z',
    },
    {
      sandboxId: 'sbx-paused',
      template: 'tpl-base',
      state: 'paused',
      metadata: { 'corevelos.templateBuild': 'true' },
      startedAt: '2026-12-13T00:00:00Z',
    },
    {
      sandboxId: 'sbx-velos',
      template: 'tpl-velos',
      state: 'running',
      metadata: { 'corevelos.templateBuild': 'true', 'velos.conversation': 'conv-1' },
      startedAt: '2026-12-13T00:00:00Z',
    },
    {
      sandboxId: 'sbx-mounted',
      template: 'tpl-base',
      state: 'running',
      metadata: { 'corevelos.templateBuild': 'true' },
      volumeMounts: [{ name: 'vol-1', path: '/data' }],
      startedAt: '2026-12-13T00:00:00Z',
    },
  ]
  assert.deepEqual(
    eligibleCaptureSandboxes(sandboxes).map((s) => s.sandboxId),
    ['sbx-eligible'],
  )

  assert.equal(validateOptionalAlias(''), undefined)
  assert.equal(validateOptionalAlias('my-python-312'), undefined)
  assert.match(validateOptionalAlias('corevelos-bad') ?? '', /cannot start/)
  assert.match(validateOptionalAlias('tpl-bad') ?? '', /cannot start/)
  assert.match(validateOptionalAlias('BAD_ALIAS') ?? '', /lowercase/)

  assert.equal(formatBinarySize(0), '0 B')
  assert.equal(formatBinarySize(1536), '1.5 KiB')
  assert.equal(formatBinarySize(5 * 1024 * 1024), '5.0 MiB')

  assert.ok(STARTER_RECIPES.length >= 4)
  const cmd = buildRecipeExecutionCommand("echo 'hello'", 'true')
  assert.match(cmd, /^bash -lc '/)
  assert.match(cmd, /set -euo pipefail/)
  assert.match(cmd, /sync/)

  const snapSteps = buildPhaseSteps('building', 'SNAPSHOTTING', 80)
  assert.deepEqual(
    snapSteps.map((s) => s.status),
    ['complete', 'complete', 'active', 'pending'],
  )
  const readySteps = buildPhaseSteps('ready', 'READY', 100)
  assert.ok(readySteps.every((s) => s.status === 'complete'))

  const failedSteps = buildPhaseSteps('failed', 'UNPACKING failed', 20)
  assert.deepEqual(
    failedSteps.map((s) => s.status),
    ['complete', 'failed', 'pending', 'pending'],
  )

  const parsedSearch = TemplatesSearchSchema.parse({ create: 'image' })
  assert.equal(parsedSearch.create, 'image')

  // Build VM sizing defaults to base template size (so captured templates stay
  // bootable on Free Trial 1 vCPU / 2 GiB and keep snapshot storage minimal),
  // and scales up to Railpack size (2 vCPU / 6 GiB) under 'performance' when
  // hotplug ceilings permit, safely omitting overrides on fixed-size templates.
  assert.equal(TEMPLATE_BUILD_MAX_TIMEOUT_SECONDS, 1200)
  assert.deepEqual(
    resolveTemplateBuildSizing({ cpu: 1000, memory: 2048, maxCpu: 8000, maxMemory: 16384 }),
    {},
  )
  assert.deepEqual(
    resolveTemplateBuildSizing({ cpu: 1000, memory: 2048, maxCpu: 8000, maxMemory: 16384 }, 'performance'),
    { cpu: 2000, memory: 6144 },
  )
  assert.deepEqual(
    resolveTemplateBuildSizing({ cpu: 1000, memory: 2048, maxCpu: 2000, maxMemory: 4096 }, 'performance'),
    { cpu: 2000, memory: 4096 },
  )
  assert.deepEqual(resolveTemplateBuildSizing({ cpu: 1000, memory: 2048 }, 'performance'), {})
  assert.deepEqual(
    parseBuildQueueBusyError({ status: 429, retryAfterSeconds: 7, details: { reason: 'template_build_queue', scope: 'node' } }),
    { retryAfterSeconds: 7, scope: 'node' },
  )
  assert.equal(parseBuildQueueBusyError({ status: 429, details: { reason: 'other' } }), null)
})

test('BuildImageView and BuildMonitor render cleanly for enabled and disabled capture deployments', async () => {
  const readyCatalog: { templates: TemplateSummary[] } = {
    templates: [
      {
        templateId: 'tpl-base',
        name: 'Base',
        aliases: ['corevelos-base'],
        status: 'READY',
        public: true,
        source: 'platform',
        kind: 'template',
        isDefault: true,
      },
      {
        templateId: 'tpl-docker',
        name: 'Docker',
        aliases: ['corevelos-docker'],
        status: 'READY',
        public: true,
        source: 'platform',
        kind: 'template',
      },
    ],
  }

  const enabledClient = new QueryClient()
  enabledClient.setQueryData(['templates', 'capabilities'], {
    sandboxCapture: true,
    ociImport: false,
    ociGuestAgentInjection: true,
    capturePreservesMemory: true,
  })
  enabledClient.setQueryData(queryKeys.templates.list({ kind: 'template', source: 'all' }), readyCatalog)

  const enabledHtml = await renderWithRouter(
    () =>
      createElement(BuildImageView, {
        onClose: () => {},
        onStarted: () => {},
        onCreateVm: () => {},
      }),
    enabledClient,
  )
  assert.match(enabledHtml, /Build a machine image/)
  assert.match(enabledHtml, /Base \+ setup script/)
  assert.match(enabledHtml, /Docker \/ Dockerfile/)
  assert.match(enabledHtml, /Capture build machine/)
  assert.match(enabledHtml, /Direct OCI import/)
  assert.match(enabledHtml, /How image builds work/)
  assert.match(enabledHtml, /Isolated temporary VM/)
  assert.doesNotMatch(enabledHtml, /Template capture is not enabled on this deployment/)

  const disabledClient = new QueryClient()
  disabledClient.setQueryData(['templates', 'capabilities'], {
    sandboxCapture: false,
    ociImport: false,
    ociGuestAgentInjection: false,
    capturePreservesMemory: true,
  })
  disabledClient.setQueryData(queryKeys.templates.list({ kind: 'template', source: 'all' }), readyCatalog)

  const disabledHtml = await renderWithRouter(
    () =>
      createElement(BuildImageView, {
        onClose: () => {},
        onStarted: () => {},
        onCreateVm: () => {},
      }),
    disabledClient,
  )
  assert.match(disabledHtml, /Template capture is not enabled on this deployment/)
  assert.match(disabledHtml, /CUBE_TEMPLATE_CAPTURE_MODE=api/)

  const monitorClient = new QueryClient()
  monitorClient.setQueryData(queryKeys.templates.build('tpl-ready-1', 'job-ready-1'), {
    templateId: 'tpl-ready-1',
    buildId: 'job-ready-1',
    status: 'ready',
    state: 'ready',
    progress: 100,
    message: 'READY',
  })
  const monitorHtml = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: monitorClient },
      createElement(BuildMonitor, {
        templateId: 'tpl-ready-1',
        buildId: 'job-ready-1',
        onDismiss: () => {},
        onCreateVm: () => {},
      }),
    ),
  )
  assert.match(monitorHtml, /aria-label="Build stages"/)
  assert.match(monitorHtml, /Set alias/)
  assert.match(monitorHtml, /Create VM/)
})
