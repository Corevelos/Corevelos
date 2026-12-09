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

import { NEVER_TIMEOUT, defaultRequestSchemas, type TemplateDetail } from '@corevelos/contract'
import { CreateSandboxView } from '@corevelos/console-core/features/sandboxes/create-sandbox-dialog'
import { queryKeys } from '@corevelos/console-core/lib/api/core-keys'
import {
  DEFAULT_VM_SIZE_ID,
  VM_SIZES,
  buildCreateSandboxPayload,
  buildDurationPresets,
  convertDurationUnit,
  evaluateTemplateSizing,
  formatCompactDuration,
  formatTemplateBaseSpec,
  generateMachineName,
  initialDurationState,
  parseDurationToSeconds,
  redactSandboxPayloadForPreview,
  resolveSizeChoiceForTemplate,
} from '@corevelos/console-core/lib/vm-creation'

const { CreateSandboxBodySchema } = defaultRequestSchemas

async function renderWithRouter(node: () => ReactNode): Promise<string> {
  const root = createRootRoute({ component: () => node() })
  const machines = createRoute({
    getParentRoute: () => root,
    path: '/machines',
    component: () => null,
  })
  const sandbox = createRoute({
    getParentRoute: () => root,
    path: '/machines/$sandboxId',
    component: () => null,
  })
  const volumes = createRoute({
    getParentRoute: () => root,
    path: '/volumes',
    component: () => null,
  })
  const router = createRouter({
    routeTree: root.addChildren([machines, sandbox, volumes]),
    history: createMemoryHistory({ initialEntries: ['/machines'] }),
    isServer: true,
  })
  await router.load()
  return renderToStaticMarkup(createElement(RouterProvider, { router }))
}

test('VM_SIZES defines the 5 requested compute tiers and every tier validates against CreateSandboxBodySchema', () => {
  assert.deepEqual(
    VM_SIZES.map((tier) => `${tier.label} (${tier.spec})`),
    [
      'S (1 vCPU / 2 GB RAM)',
      'M (2 vCPU / 4 GB RAM)',
      'L (4 vCPU / 8 GB RAM)',
      'XL (8 vCPU / 16 GB RAM)',
      'XXL (16 vCPU / 32 GB RAM)',
    ],
  )
  assert.equal(DEFAULT_VM_SIZE_ID, 'S')

  for (const tier of VM_SIZES) {
    const payload = buildCreateSandboxPayload({
      name: `vm-${tier.id.toLowerCase()}`,
      template: '',
      sizeChoice: tier.id,
      unlimited: true,
      timeoutSeconds: 600,
      autoPause: true,
      autoResume: false,
      restartPolicy: 'Always',
      probeKind: 'none',
      probePort: '',
      probePath: '',
      publicExposure: false,
      volumeMounts: [],
    })
    const parsed = CreateSandboxBodySchema.safeParse(payload)
    assert.equal(parsed.success, true, `Expected ${tier.id} payload to pass schema validation`)
    if (parsed.success) {
      assert.equal(parsed.data.cpu, tier.cpuMilli)
      assert.equal(parsed.data.memory, tier.memoryMib)
      assert.equal(parsed.data.timeoutSeconds, NEVER_TIMEOUT)
    }
  }
})

test('template-default size choice omits cpu and memory overrides and preview redacts env values', () => {
  const payload = buildCreateSandboxPayload({
    name: 'custom-tpl-vm',
    template: 'tpl-custom',
    sizeChoice: 'template',
    unlimited: false,
    timeoutSeconds: 1_800,
    autoPause: true,
    autoResume: true,
    restartPolicy: 'OnFailure',
    probeKind: 'http',
    probePort: '8080',
    probePath: '/healthz',
    publicExposure: true,
    envs: { API_TOKEN: 'super-secret-value', NODE_ENV: 'production' },
    volumeMounts: [{ name: 'data-vol', path: '/mnt/data', readOnly: false }],
  })

  const parsed = CreateSandboxBodySchema.parse(payload)
  assert.equal(parsed.cpu, undefined)
  assert.equal(parsed.memory, undefined)
  assert.equal(parsed.timeoutSeconds, 1_800)
  assert.equal(parsed.autoResume, true)
  assert.deepEqual(parsed.livenessProbe, { httpGet: { port: 8080, path: '/healthz' } })

  const preview = redactSandboxPayloadForPreview(payload)
  assert.deepEqual(preview.envs, { API_TOKEN: '•••', NODE_ENV: '•••' })
  assert.equal(JSON.stringify(preview).includes('super-secret-value'), false)
})

test('duration helpers handle presets, formatting, unit conversions, and name generation cleanly', () => {
  assert.deepEqual(
    buildDurationPresets(3_600).map((item) => item.label),
    ['5m', '15m', '30m', '1h'],
  )
  assert.deepEqual(
    buildDurationPresets(86_400).map((item) => item.label),
    ['15m', '1h', '4h', '24h'],
  )
  assert.equal(buildDurationPresets(120).every((item) => item.seconds <= 120), true)

  assert.equal(formatCompactDuration(45), '45s')
  assert.equal(formatCompactDuration(600), '10 min')
  assert.equal(formatCompactDuration(3_600), '1 hr')
  assert.equal(formatCompactDuration(5_400), '1 hr 30 min')

  assert.deepEqual(initialDurationState(600), { value: '10', unit: 'min' })
  assert.deepEqual(initialDurationState('90'), { value: '90', unit: 'sec' })
  assert.equal(parseDurationToSeconds('15', 'min'), 900)
  assert.equal(parseDurationToSeconds('45', 'sec'), 45)
  assert.equal(parseDurationToSeconds('', 'min'), undefined)
  assert.equal(parseDurationToSeconds('0', 'sec'), undefined)

  assert.equal(convertDurationUnit('10', 'min', 'sec'), '600')
  assert.equal(convertDurationUnit('1800', 'sec', 'min'), '30')

  const slug = generateMachineName(() => 0.25)
  assert.match(slug, /^[a-z]+-[a-z]+-\d{2}$/)
  assert.ok(slug.length <= 128)
})

test('CreateSandboxView renders 5 VM size boxes, space-optimized duration controls, and summary without dialog role', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    const html = await renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(CreateSandboxView, {
          projectId: `proj_${'a'.repeat(32)}`,
          projectName: 'Core API',
          backLabel: 'Machines',
          onClose: () => {},
        }),
      ),
    )

    assert.doesNotMatch(html, /role="dialog"/)
    assert.match(html, />Create a VM</)
    assert.match(html, />Identity &amp; Image</)
    assert.match(html, />Runtime &amp; Lifecycle</)
    assert.match(html, />Environment &amp; Persistent Storage</)
    assert.match(html, />VM summary</)
    assert.match(html, />Core API</)

    // 5 semantic radio VM size boxes directly below name & base template
    for (const tier of VM_SIZES) {
      assert.match(html, new RegExp(`type="radio"[^>]*name="vm-size"[^>]*value="${tier.id}"`))
      assert.match(html, new RegExp(`>${tier.vcpu} vCPU<`))
      assert.match(html, new RegExp(`>${tier.ramGb} GB RAM<`))
    }
    assert.match(html, /S \(1 vCPU \/ 2 GB RAM\)/)
    assert.match(html, /1,000 mCPU/)
    assert.match(html, /2,048 MiB/)

    // Compact duration mode switcher and SSR-safe Radix select labels
    assert.match(html, /aria-label="VM duration mode"/)
    assert.match(html, />Always on</)
    assert.match(html, />Timed</)
    assert.match(html, />Always restart</)
    assert.match(html, />No health check</)

    // Timed preset renders compact inline quick-select duration chips and custom unit input
    const timedHtml = await renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(CreateSandboxView, {
          projectId: `proj_${'a'.repeat(32)}`,
          projectName: 'Core API',
          initialPreset: {
            id: 'timed-agent',
            runMode: 'timed',
            timeoutSeconds: '1800',
            size: 'L',
          },
          onClose: () => {},
        }),
      ),
    )
    assert.match(timedHtml, /aria-label="Quick duration presets"/)
    assert.match(timedHtml, />5m</)
    assert.match(timedHtml, />15m</)
    assert.match(timedHtml, />30m</)
    assert.match(timedHtml, />1h</)
    assert.match(timedHtml, /aria-label="Custom runtime duration"/)
    assert.match(timedHtml, /L \(4 vCPU \/ 8 GB RAM\)/)

    // Template-aware SSR: v0.9 hotplug-ready template (1000m/2048Mi -> 16000m/32768Mi)
    const hotplugTemplate: TemplateDetail = {
      templateId: 'tpl-hotplug-v09',
      status: 'READY',
      public: true,
      aliases: ['corevelos-base'],
      kind: 'template',
      source: 'platform',
      isDefault: true,
      name: 'Base',
      cpu: 1000,
      memory: 2048,
      maxCpu: 16000,
      maxMemory: 32768,
    }
    queryClient.setQueryData(queryKeys.templates.detail(hotplugTemplate.templateId), hotplugTemplate)
    const hotplugHtml = await renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(CreateSandboxView, {
          projectId: `proj_${'a'.repeat(32)}`,
          projectName: 'Core API',
          initialPreset: { id: 'hp', template: hotplugTemplate.templateId, size: 'XL' },
          onClose: () => {},
        }),
      ),
    )
    assert.match(hotplugHtml, />Base</)
    assert.match(hotplugHtml, /XL \(8 vCPU \/ 16 GB RAM\)/)
    assert.doesNotMatch(hotplugHtml, /data-unavailable="true"/)

    // Template-aware SSR: legacy fixed v0.8 template (2000m/2000Mi, no ceilings) auto-falls back to Template default
    const fixedTemplate: TemplateDetail = {
      templateId: 'tpl-legacy-v08',
      status: 'READY',
      public: true,
      aliases: ['corevelos-legacy'],
      kind: 'template',
      source: 'platform',
      name: 'Legacy v0.8',
      cpu: 2000,
      memory: 2000,
    }
    queryClient.setQueryData(queryKeys.templates.detail(fixedTemplate.templateId), fixedTemplate)
    const fixedHtml = await renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(CreateSandboxView, {
          projectId: `proj_${'a'.repeat(32)}`,
          projectName: 'Core API',
          initialPreset: { id: 'fx', template: fixedTemplate.templateId, size: 'L' },
          onClose: () => {},
        }),
      ),
    )
    assert.match(fixedHtml, /Fixed · 2 vCPU \/ 2,000 MiB RAM/)
    assert.match(fixedHtml, /data-unavailable="true"/)
    assert.match(fixedHtml, /2 vCPU \/ 2,000 MiB RAM/)
  } finally {
    queryClient.clear()
  }
})

test('evaluateTemplateSizing and resolveSizeChoiceForTemplate handle v0.9 hotplug, partial bounds, fixed v0.8, and 128 MiB step rules', () => {
  // 1. Unknown bounds: all 5 sizes remain selectable
  const unknown = evaluateTemplateSizing(undefined)
  assert.equal(unknown.known, false)
  assert.equal(Object.values(unknown.tiers).every((t) => t.supported), true)
  assert.equal(resolveSizeChoiceForTemplate('L', unknown), 'L')

  // 2. Full v0.9 hotplug (1000m / 2048Mi -> 16000m / 32768Mi): all 5 tiers supported, S is baseline
  const full = evaluateTemplateSizing({ cpu: 1000, memory: 2048, maxCpu: 16000, maxMemory: 32768 })
  assert.equal(full.known, true)
  assert.equal(full.supportsHotplug, true)
  assert.equal(Object.values(full.tiers).every((t) => t.supported), true)
  assert.equal(full.tiers.S.isBaseline, true)
  assert.equal(full.tiers.XXL.isBaseline, false)
  assert.equal(resolveSizeChoiceForTemplate('XXL', full), 'XXL')
  assert.equal(formatTemplateBaseSpec({ cpu: 1000, memory: 2048 }), '1 vCPU / 2 GB RAM')

  // 3. Partial hotplug (2000m / 4096Mi -> 8000m / 16384Mi): S < base, M..XL supported, XXL > ceiling
  const partial = evaluateTemplateSizing({ cpu: 2000, memory: 4096, maxCpu: 8000, maxMemory: 16384 })
  assert.equal(partial.supportsHotplug, true)
  assert.deepEqual(
    VM_SIZES.map((tier) => [tier.id, partial.tiers[tier.id].supported]),
    [
      ['S', false],
      ['M', true],
      ['L', true],
      ['XL', true],
      ['XXL', false],
    ],
  )
  assert.equal(resolveSizeChoiceForTemplate('S', partial), 'M')
  assert.equal(resolveSizeChoiceForTemplate('XXL', partial), 'M')
  assert.equal(resolveSizeChoiceForTemplate('L', partial), 'L')

  // 4. Legacy v0.8 fixed template (2000m / 2000Mi, no ceilings): no preset matches -> falls back to 'template'
  const legacy = evaluateTemplateSizing({ cpu: 2000, memory: 2000 })
  assert.equal(legacy.known, true)
  assert.equal(legacy.supportsHotplug, false)
  assert.equal(Object.values(legacy.tiers).every((t) => !t.supported), true)
  assert.equal(resolveSizeChoiceForTemplate('S', legacy), 'template')
  assert.equal(resolveSizeChoiceForTemplate('M', legacy), 'template')
  assert.equal(formatTemplateBaseSpec({ cpu: 2000, memory: 2000 }), '2 vCPU / 2,000 MiB RAM')

  // 5. Fixed template that happens to match M exactly (2000m / 4096Mi, no ceilings): only M selectable
  const fixedM = evaluateTemplateSizing({ cpu: 2000, memory: 4096 })
  assert.equal(fixedM.supportsHotplug, false)
  assert.equal(fixedM.tiers.M.supported, true)
  assert.equal(fixedM.tiers.M.isBaseline, true)
  assert.equal(fixedM.tiers.L.supported, false)
  assert.equal(resolveSizeChoiceForTemplate('L', fixedM), 'M')

  // 6. Misaligned 128 MiB ACPI step (baseline 2000Mi -> ceiling 32720Mi): 4096 - 2000 = 2096 (not multiple of 128)
  const misaligned = evaluateTemplateSizing({ cpu: 1000, memory: 2000, maxCpu: 16000, maxMemory: 32720 })
  assert.equal(misaligned.tiers.M.supported, false)
  assert.match(misaligned.tiers.M.reason ?? '', /128 MiB/)
})
