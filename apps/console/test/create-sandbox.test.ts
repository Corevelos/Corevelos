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

import { DEFAULT_LIMITS, NEVER_TIMEOUT, defaultRequestSchemas, type TemplateDetail } from '@corevelos/contract'
import { CreateSandboxView } from '@corevelos/console-core/features/sandboxes/create-sandbox-dialog'
import { effectiveSandboxEndAt, isEffectiveUnlimited, Lifetime } from '@corevelos/console-core/features/sandboxes/sandbox-state'
import { TooltipProvider } from '@corevelos/console-core/components/ui/tooltip'
import { queryKeys } from '@corevelos/console-core/lib/api/core-keys'
import {
  DEFAULT_VM_SIZE_ID,
  VM_SIZES,
  REDACTED_ENV_VALUE,
  buildCreateSandboxPayload,
  buildDurationPresets,
  buildLaunchSnippets,
  convertDurationUnit,
  describeLifetime,
  effectiveTierDiskMib,
  evaluateTemplateSizing,
  formatCompactCompute,
  formatCompactDuration,
  formatDiskMibLabel,
  formatFullSizeSpec,
  formatSizeSpec,
  formatTemplateBaseSpec,
  generateMachineName,
  initialDurationState,
  parseCustomDiskGbToMib,
  parseDurationToSeconds,
  redactSandboxPayloadForPreview,
  resolveEffectiveDiskMib,
  resolveRootfsSizeForPayload,
  resolveSizeChoiceForTemplate,
  summarizeTemplateDescription,
  toPythonLiteral,
} from '@corevelos/console-core/lib/vm-creation'

const { CreateSandboxBodySchema } = defaultRequestSchemas

/** Whether the server-rendered radio with this value is checked (attribute order agnostic). */
function radioChecked(html: string, value: string): boolean {
  return [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)]
    .some(([tag]) => tag.includes(`value="${value}"`) && tag.includes('checked=""'))
}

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

test('VM_SIZES defines the 5 requested compute + packed disk tiers and every tier validates against CreateSandboxBodySchema', () => {
  assert.deepEqual(
    VM_SIZES.map((tier) => `${tier.label} (${tier.spec})`),
    [
      'S (1 vCPU / 2 GB RAM / 10 GB disk)',
      'M (2 vCPU / 4 GB RAM / 20 GB disk)',
      'L (4 vCPU / 8 GB RAM / 50 GB disk)',
      'XL (8 vCPU / 16 GB RAM / 100 GB disk)',
      'XXL (16 vCPU / 32 GB RAM / 200 GB disk)',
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
      assert.equal(parsed.data.rootfsSize, tier.rootfsSize)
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
  assert.equal(parsed.rootfsSize, undefined)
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

test('CreateSandboxView renders a ready-to-launch, decision-ordered form with a summary rail and no dialog role', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const render = (props: Partial<Parameters<typeof CreateSandboxView>[0]> = {}) =>
    renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(CreateSandboxView, {
          projectId: `proj_${'a'.repeat(32)}`,
          projectName: 'Core API',
          backLabel: 'Machines',
          onClose: () => {},
          ...props,
        }),
      ),
    )
  try {
    const html = await render()

    assert.doesNotMatch(html, /role="dialog"/)
    assert.match(html, />Create a VM</)
    assert.match(html, />Core API</)
    assert.doesNotMatch(html, /An isolated microVM, ready in seconds/)

    // Ready on arrival: the name is pre-filled with a generated, DNS-friendly slug.
    assert.match(html, /name="machine-name"[^>]*value="[a-z]+-[a-z]+-\d{2}"/)

    // Sections follow the user's decisions in plain language.
    const order = [
      '>What should it run?<',
      '>How much power does it need?<',
      '>How long should it run?<',
      '>Advanced settings<',
      '>Summary<',
    ].map((marker) => html.indexOf(marker))
    assert.ok(order.every((index) => index >= 0), `missing section: ${JSON.stringify(order)}`)
    assert.deepEqual([...order].sort((a, b) => a - b), order)

    // Five named sizes with exact specs + packed disk, as native radios — without workload taglines or descriptions.
    for (const tier of VM_SIZES) {
      assert.match(html, new RegExp(`type="radio"[^>]*value="${tier.id}"`))
      assert.match(html, new RegExp(`>${tier.name}<`))
      assert.match(html, new RegExp(`>${tier.vcpu} vCPU · ${tier.ramGb} GB<`))
      assert.match(html, new RegExp(`>${tier.diskGb} GB disk<`))
      assert.doesNotMatch(html, new RegExp(tier.tagline.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      assert.doesNotMatch(html, new RegExp(tier.description.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    }
    assert.doesNotMatch(html, /Small · 1 vCPU · 2 GB · 10 GB disk/)
    assert.match(html, /data-root-disk-picker/)
    assert.match(html, /aria-label="Root disk presets"/)
    assert.match(html, /aria-label="Custom root disk size in GB"/)
    assert.doesNotMatch(html, />10 GB root disk</)

    // Lifetime stays a primary decision; preview access lives in Advanced settings (collapsed).
    assert.match(html, /aria-label="VM duration mode"/)
    assert.match(html, />Keep running</)
    assert.match(html, />Stop automatically</)
    assert.equal(radioChecked(html, 'always-on'), true)
    assert.doesNotMatch(html, />Who can reach it?</)
    assert.doesNotMatch(html, /aria-label="Preview access"/)
    assert.doesNotMatch(html, />Private</)
    assert.doesNotMatch(html, />Public preview URL</)
    assert.doesNotMatch(html, />Recommended</)
    // Summary details stay hidden by default so the rail only shows cost + launch.
    assert.match(html, /aria-expanded="false"[^>]*aria-controls="[^"]+"[^>]*>Show details/)
    assert.doesNotMatch(html, /Hide details/)
    assert.doesNotMatch(html, />Runs until you stop or delete it</)
    assert.doesNotMatch(html, />Private, token required</)
    assert.doesNotMatch(html, /Access, restarts, and health checks are fixed after boot\./)
    assert.doesNotMatch(html, /Run until you stop it, or set an automatic time limit\./)
    assert.doesNotMatch(html, /Choose whether preview URLs stay private or open to anyone with the link\./)
    assert.doesNotMatch(html, /Use a template ID or alias/)
    assert.doesNotMatch(html, /Thin-provisioned/)
    assert.doesNotMatch(html, /Runs until you stop or delete it\. Best for apps/)
    assert.doesNotMatch(html, /Stops after a set time\. Best for experiments/)
    assert.doesNotMatch(html, /Preview links require an access token/)
    assert.doesNotMatch(html, /Anyone with a preview link can open exposed ports/)
    assert.equal(radioChecked(html, 'S'), true)

    // Advanced settings stay collapsed but summarise what is configured.
    assert.match(html, /aria-expanded="false"[^>]*>.*Advanced settings/s)
    assert.match(html, />Always restart</)
    assert.doesNotMatch(html, /name="envs"/)

    // Engineers get the same launch as code; the summary owns the one primary action.
    assert.match(html, />Create with the API</)
    assert.match(html, />Ready to create</)
    assert.match(html, /type="submit"[^>]*>Create VM<\/button>/)
    assert.doesNotMatch(html, /⌘↵|lucide-play/)

    // Timed preset: quick-select chips, custom duration, and the expiry choice.
    const timedHtml = await render({
      initialPreset: { id: 'timed-agent', runMode: 'timed', timeoutSeconds: '1800', size: 'L' },
    })
    assert.match(timedHtml, /aria-label="Quick duration presets"/)
    for (const label of ['5m', '15m', '30m', '1h']) assert.match(timedHtml, new RegExp(`>${label}<`))
    assert.match(timedHtml, /aria-label="Custom runtime duration"/)
    assert.match(timedHtml, />When time is up</)
    assert.match(timedHtml, />Pause &amp; save</)
    assert.match(timedHtml, />Delete VM</)
    assert.match(timedHtml, />Wake up on preview visit</)
    assert.doesNotMatch(timedHtml, /Keeps files and memory/)
    assert.doesNotMatch(timedHtml, /Removes the machine and frees every resource/)
    assert.doesNotMatch(timedHtml, />Pauses after 30 min, resume any time</)
    assert.match(timedHtml, />Never restart</)

    // Template gallery: cards with plain descriptions, default first, private tagged.
    const templateList = [
      { templateId: 'tpl-private', status: 'READY', public: false, aliases: ['team-image'], kind: 'template', source: 'user', name: 'Team image' },
      { templateId: 'tpl-docker', status: 'READY', public: true, aliases: ['corevelos-docker'], kind: 'template', source: 'platform', name: 'Docker' },
      { templateId: 'tpl-hotplug-v09', status: 'READY', public: true, aliases: ['corevelos-base'], kind: 'template', source: 'platform', isDefault: true, name: 'Base' },
      { templateId: 'tpl-broken', status: 'FAILED', public: true, aliases: [], kind: 'template', source: 'platform', name: 'Broken' },
    ]
    queryClient.setQueryData(queryKeys.templates.list({ kind: 'template' }), { templates: templateList })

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
    const hotplugHtml = await render({ initialPreset: { id: 'hp', size: 'XL' } })
    const cards = [...hotplugHtml.matchAll(/data-template-card[^>]*>.*?value="([^"]+)"/gs)].map((match) => match[1])
    assert.deepEqual(cards, ['tpl-hotplug-v09', 'tpl-private', 'tpl-docker'])
    assert.equal(radioChecked(hotplugHtml, 'tpl-hotplug-v09'), true)
    assert.equal(radioChecked(hotplugHtml, 'XL'), true)
    // Compact template cards show icon medallion + name + info trigger; descriptions live inside the info popover.
    assert.match(hotplugHtml, /data-template-icon="base"/)
    assert.match(hotplugHtml, /data-template-icon="docker"/)
    assert.match(hotplugHtml, /data-template-icon="image"/)
    assert.match(hotplugHtml, /data-template-info="tpl-hotplug-v09"/)
    assert.match(hotplugHtml, /aria-label="Details for Base"/)
    assert.match(hotplugHtml, /aria-label="Details for Team image"/)
    assert.match(hotplugHtml, /aria-label="Details for Docker"/)
    assert.doesNotMatch(hotplugHtml, /Run nested containers and container-based build tools inside an isolated workspace\./)
    assert.doesNotMatch(hotplugHtml, /X-Large · 8 vCPU · 16 GB · 100 GB disk/)
    assert.doesNotMatch(hotplugHtml, /data-unavailable="true"/)

    // Template-aware SSR: legacy fixed v0.8 template (2000m/2000Mi, no ceilings) falls back to its fixed size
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
    const fixedHtml = await render({ initialPreset: { id: 'fx', template: fixedTemplate.templateId, size: 'L' } })
    assert.match(fixedHtml, />Fixed by template</)
    assert.match(fixedHtml, /Fixed size · 2 vCPU \/ 2,000 MiB RAM/)
    assert.match(fixedHtml, /data-unavailable="true"/)
    assert.match(fixedHtml, />maxCpu</)
  } finally {
    queryClient.clear()
  }
})

test('Template gallery shows the first 3 templates and offers a full-width Show all button', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const templates = [
    ...['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].map((name, index) => ({
      templateId: `tpl-${name.toLowerCase()}`,
      status: 'READY',
      public: true,
      aliases: [],
      kind: 'template',
      source: 'platform',
      name,
      ...(index === 0 ? { isDefault: true } : {}),
    })),
    // Non-ready templates must never be counted or shown.
    {
      templateId: 'tpl-failed',
      status: 'FAILED',
      public: true,
      aliases: [],
      kind: 'template',
      source: 'platform',
      name: 'Failed',
    },
  ]
  queryClient.setQueryData(queryKeys.templates.list({ kind: 'template' }), { templates })
  try {
    const html = await renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(CreateSandboxView, {
          projectId: `proj_${'a'.repeat(32)}`,
          onClose: () => {},
        }),
      ),
    )
    const cards = [...html.matchAll(/data-template-card[^>]*>.*?value="([^"]+)"/gs)].map((match) => match[1])
    assert.equal(cards.length, 3)
    assert.equal(new Set(cards).size, 3)
    assert.equal(cards.includes('tpl-alpha'), true)
    const toggle = html.match(/<button[^>]*aria-expanded="false"[^>]*>Show all 5 templates/)
    assert.ok(toggle, 'expected the Show all toggle with the ready-template count')
    // Borderless (ghost) toggle: no resting background fill, only a hover tint.
    const toggleClasses = toggle[0].match(/class="([^"]+)"/)?.[1] ?? ''
    assert.equal(/(^|[ "'"'])bg-/.test(toggleClasses), false)
    assert.match(toggleClasses, /justify-center/)
    assert.match(toggleClasses, /hover:bg-surface-hover/)
    assert.doesNotMatch(html, /aria-label="Search templates"/)
    assert.doesNotMatch(html, /tpl-failed/)
  } finally {
    queryClient.clear()
  }
})

test('launch helpers describe lifetimes plainly and emit runnable, secret-safe API snippets', () => {
  assert.equal(describeLifetime({ unlimited: true, seconds: 600, autoPause: true, autoResume: false }), 'Runs until you stop or delete it')
  assert.equal(describeLifetime({ unlimited: false, seconds: 600, autoPause: false, autoResume: false }), 'Deleted after 10 min')
  assert.equal(describeLifetime({ unlimited: false, seconds: 3_600, autoPause: true, autoResume: true }), 'Pauses after 1 hr, wakes on preview traffic')
  assert.equal(describeLifetime({ unlimited: false, seconds: undefined, autoPause: true, autoResume: false }), 'Pauses after a set time, resume any time')

  assert.equal(summarizeTemplateDescription('Headless Chromium for automation. Connect on 9222.'), 'Headless Chromium for automation.')
  assert.equal(summarizeTemplateDescription('  No trailing period  '), 'No trailing period')
  assert.equal(summarizeTemplateDescription(undefined), undefined)
  assert.equal(formatSizeSpec(VM_SIZES[0]!), '1 vCPU · 2 GB')

  assert.equal(
    toPythonLiteral({ a: true, b: false, c: null, d: [1, 'x'], e: {} }),
    '{\n    "a": True,\n    "b": False,\n    "c": None,\n    "d": [\n        1,\n        "x",\n    ],\n    "e": {},\n}',
  )

  const payload = buildCreateSandboxPayload({
    name: "o'brien-vm",
    template: 'tpl-custom',
    sizeChoice: 'M',
    unlimited: false,
    timeoutSeconds: 900,
    autoPause: true,
    autoResume: false,
    restartPolicy: 'OnFailure',
    probeKind: 'http',
    probePort: '8080',
    probePath: '/healthz',
    publicExposure: false,
    envs: { API_TOKEN: 'super-secret-value' },
    volumeMounts: [],
  })
  const snippets = buildLaunchSnippets('https://cv.example.com/', payload)
  for (const snippet of Object.values(snippets)) {
    assert.equal(snippet.includes('super-secret-value'), false)
    assert.ok(snippet.includes('https://cv.example.com/api/v1/sandboxes'))
    assert.ok(snippet.includes('COREVELOS_API_KEY'))
    assert.ok(snippet.includes(REDACTED_ENV_VALUE))
  }
  assert.match(snippets.curl, /^# Replace <redacted>/)
  assert.ok(snippets.curl.includes(`"name": "o'\\''brien-vm"`), 'single quotes are shell-escaped')
  assert.match(snippets.javascript, /method: 'POST'/)
  assert.match(snippets.python, /"autoPause": True/)
  assert.match(snippets.python, /timeout=60/)

  // The JSON body inside the cURL snippet round-trips to the console payload (minus secrets).
  const curlBody = snippets.curl.slice(snippets.curl.indexOf("-d '") + 4, -1).replace(/'\\''/g, "'")
  assert.deepEqual(JSON.parse(curlBody), { ...payload, envs: { API_TOKEN: REDACTED_ENV_VALUE } })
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

  // 7. Root disk scale-up-only helpers & clamping against template baseline disk floor
  assert.equal(effectiveTierDiskMib(VM_SIZES[0]!, 20_480), 20_480)
  assert.equal(effectiveTierDiskMib(VM_SIZES[2]!, 6_144), 51_200)
  assert.equal(resolveEffectiveDiskMib({ selectedSize: VM_SIZES[0], baseDiskMib: 20_480 }), 20_480)
  assert.equal(resolveEffectiveDiskMib({ selectedSize: VM_SIZES[0], customDiskMib: 51_200, baseDiskMib: 6_144 }), 51_200)
  assert.equal(resolveRootfsSizeForPayload(20_480, 20_480), undefined)
  assert.equal(resolveRootfsSizeForPayload(10_240, 20_480), undefined)
  assert.equal(resolveRootfsSizeForPayload(51_200, 20_480), '50Gi')
  assert.equal(resolveRootfsSizeForPayload(10_240, undefined), '10Gi')
  assert.equal(parseCustomDiskGbToMib('40'), 40_960)
  assert.equal(parseCustomDiskGbToMib('0'), undefined)
  assert.equal(parseCustomDiskGbToMib('2000'), undefined)
  assert.equal(formatDiskMibLabel(10_240), '10 GB')
  assert.equal(formatDiskMibLabel(2_560), '2,560 MiB')
  assert.equal(formatFullSizeSpec(VM_SIZES[0]!), '1 vCPU · 2 GB · 10 GB disk')
  assert.equal(formatFullSizeSpec(VM_SIZES[0]!, 51_200), '1 vCPU · 2 GB · 50 GB disk')
  assert.equal(formatCompactCompute(2000, 4096, '20Gi'), '2 vCPU · 4 GB · 20 GB disk')
  assert.equal(formatTemplateBaseSpec({ cpu: 1000, memory: 2048, diskMib: 6144 }), '1 vCPU / 2 GB RAM / 6 GB disk')
})

test('CreateSandboxView disables Keep running and defaults to Stop automatically when workspace policy disallows unlimited lifetimes', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(queryKeys.limits, {
    ...DEFAULT_LIMITS,
    maxSandboxTimeoutSeconds: 3_600,
    defaultSandboxTimeoutSeconds: 600,
    allowUnlimitedSandboxTimeout: false,
    hardMaxSandboxLifetimeSeconds: 3_600,
  })

  const html = await renderWithRouter(() =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(CreateSandboxView, {
        onClose: () => {},
        initialPreset: { id: 'app', runMode: 'always-on' },
      }),
    ),
  )

  assert.equal(radioChecked(html, 'timed'), true, 'Stop automatically MUST be selected when unlimited is disallowed')
  assert.equal(radioChecked(html, 'always-on'), false, 'Keep running MUST NOT be selected when unlimited is disallowed')
  const alwaysOnRadio = [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].find(([tag]) =>
    tag.includes('value="always-on"'),
  )?.[0]
  assert.ok(alwaysOnRadio?.includes('disabled=""'), 'Keep running radio MUST be disabled')
  assert.equal(html.includes('Paid plans'), true)
  assert.equal(html.includes('Up to 1 hr'), true)
  assert.equal(html.includes('timeoutSeconds": -1'), false, 'launch code preview must not emit -1')
})

test('Lifetime and effectiveSandboxEndAt never claim No expiry when hard_max_lifetime_seconds metadata is stamped', () => {
  const startedAt = new Date(Date.now() + 60_000).toISOString()
  const boundedLegacy = {
    sandboxId: 'sbx-legacy-trial',
    template: 'tpl-base',
    state: 'running' as const,
    startedAt,
    timeoutSeconds: NEVER_TIMEOUT,
    metadata: { 'corevelos.hard_max_lifetime_seconds': '3600' },
  }
  assert.equal(isEffectiveUnlimited(boundedLegacy), false)
  assert.ok(effectiveSandboxEndAt(boundedLegacy))
  const boundedHtml = renderToStaticMarkup(
    createElement(TooltipProvider, null, createElement(Lifetime, { sandbox: boundedLegacy })),
  )
  assert.equal(boundedHtml.includes('No expiry'), false, 'hard-capped sandbox must never display No expiry')

  const trueUnlimited = {
    sandboxId: 'sbx-paid-unlimited',
    template: 'tpl-base',
    state: 'running' as const,
    startedAt,
    endAt: new Date(Date.now() + 3_600_000).toISOString(),
    timeoutSeconds: NEVER_TIMEOUT,
    metadata: {},
  }
  assert.equal(isEffectiveUnlimited(trueUnlimited), true)
  assert.equal(effectiveSandboxEndAt(trueUnlimited), undefined)
  const unlimitedHtml = renderToStaticMarkup(
    createElement(TooltipProvider, null, createElement(Lifetime, { sandbox: trueUnlimited })),
  )
  assert.equal(unlimitedHtml.includes('No expiry'), true)
})
