import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import type { TemplateSummary } from '@corevelos/contract'
import { TemplateGrid } from '@corevelos/console-core/features/templates/template-grid'
import { TemplateIcon, TemplateIconTile } from '@corevelos/console-core/features/templates/template-icons'
import {
  resolveAppIconId,
  resolveTemplateIconId,
  templateCardDescription,
  templateCategoryHint,
  type TemplateIconId,
} from '@corevelos/console-core/lib/template-icons'
import { buildUnifiedTemplates, type HostedCatalogApp } from '@corevelos/console-core/lib/unified-templates'

const ALL_CATALOG_APPS: HostedCatalogApp[] = [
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
    id: 'openclaw',
    name: 'OpenClaw',
    description: 'Run a private personal AI assistant with your own model provider and channels.',
    version: '2026.11.3',
    access: 'private',
    port: 8080,
    enabled: true,
    requiredVcpu: 2,
    requiredMemoryMib: 4096,
    defaultAdminUsername: 'admin',
    usernameVariable: 'AUTH_USERNAME',
  },
  {
    id: '9router',
    name: '9Router',
    description: 'Route AI requests through a private gateway for your team.',
    version: '0.5.116',
    access: 'private',
    port: 20128,
    enabled: true,
  },
  {
    id: 'n8n',
    name: 'n8n',
    description: 'Build private workflow automations with visual nodes and webhooks.',
    version: '2.47.7',
    access: 'private',
    port: 5678,
    enabled: true,
    defaultAdminUsername: 'admin@corevelos.local',
    usernameVariable: 'N8N_INITIAL_OWNER_EMAIL',
  },
]

const ALL_PLATFORM_TEMPLATES: readonly { template: TemplateSummary; expectedIcon: TemplateIconId }[] = [
  {
    template: { templateId: 'tpl-base', name: 'Base', aliases: ['corevelos-base'], status: 'READY', public: true, source: 'platform', kind: 'template', isDefault: true, updatedAt: '2026-12-12T09:30:00Z' },
    expectedIcon: 'base',
  },
  {
    template: { templateId: 'tpl-docker', name: 'Docker', aliases: ['corevelos-docker'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'docker',
  },
  {
    template: { templateId: 'tpl-hosted-docker', name: 'Hosted Docker Runtime', aliases: [], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'docker',
  },
  {
    template: { templateId: 'tpl-openclaw-rt', name: 'OpenClaw Runtime', aliases: [], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'openclaw',
  },
  {
    template: { templateId: 'tpl-builder', name: 'Hosted Builder', aliases: ['corevelos-hosted-builder'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'hosted-builder',
  },
  {
    template: { templateId: 'tpl-chromium', name: 'Chromium', aliases: ['corevelos-chromium'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'chromium',
  },
  {
    template: { templateId: 'tpl-pi', name: 'Pi Agent', aliases: ['corevelos-pi-agent'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'pi-agent',
  },
  {
    template: { templateId: 'tpl-ds', name: 'Python Data Science / Code Interpreter', aliases: ['corevelos-data-science'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'python',
  },
  {
    template: { templateId: 'tpl-swe', name: 'SWE-bench / mini-swe-agent', aliases: ['corevelos-swe-bench'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'swe-bench',
  },
  {
    template: { templateId: 'tpl-rlvr', name: 'RLVR Verifiable Code Judge', aliases: ['corevelos-rlvr-code'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'rlvr',
  },
  {
    template: { templateId: 'tpl-lc', name: 'LangChain', aliases: ['corevelos-langchain'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'langchain',
  },
  {
    template: { templateId: 'tpl-oai', name: 'OpenAI Agents SDK', aliases: ['corevelos-openai-agents'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'openai',
  },
  {
    template: { templateId: 'tpl-oh', name: 'OpenHands', aliases: ['corevelos-openhands'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'openhands',
  },
  {
    template: { templateId: 'tpl-hermes', name: 'Hermes Agent', aliases: ['corevelos-hermes-agent'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'hermes',
  },
  {
    template: { templateId: 'tpl-claude', name: 'Claude Code', aliases: ['corevelos-claude-code'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'claude',
  },
  {
    template: { templateId: 'tpl-codex', name: 'OpenAI Codex CLI', aliases: ['corevelos-codex-cli'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'codex',
  },
  {
    template: { templateId: 'tpl-cua', name: 'Linux Desktop (Computer-Use)', aliases: ['corevelos-desktop-cua'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'linux',
  },
  {
    template: { templateId: 'tpl-opencode', name: 'OpenCode Runtime', aliases: ['corevelos-opencode'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 'opencode',
  },
  {
    template: { templateId: 'tpl-t3code', name: 'T3 Code', aliases: ['corevelos-t3code'], status: 'READY', public: true, source: 'platform', kind: 'template' },
    expectedIcon: 't3code',
  },
]

test('every hosted app and published platform template resolves to a dedicated brand/runtime icon', () => {
  for (const app of ALL_CATALOG_APPS) {
    const iconId = resolveAppIconId(app)
    assert.equal(iconId, app.id)
    const svg = renderToStaticMarkup(createElement(TemplateIcon, { id: iconId }))
    assert.match(svg, /^<svg\b[^>]*aria-hidden="true"/, `Expected inline SVG for app ${app.id}`)
  }

  for (const { template, expectedIcon } of ALL_PLATFORM_TEMPLATES) {
    const iconId = resolveTemplateIconId(template)
    assert.equal(iconId, expectedIcon, `Unexpected icon for ${template.name}`)
    const rendered = renderToStaticMarkup(createElement(TemplateIcon, { id: iconId }))
    if (iconId === 'base') {
      assert.match(rendered, /<img\b[^>]*src="\/corevelos-logo\.png"[^>]*aria-hidden="true"/, 'Expected shared Corevelos logo for Base template')
    } else {
      assert.match(rendered, /^<svg\b[^>]*aria-hidden="true"/, `Expected inline SVG for template ${template.name}`)
    }
    const desc = templateCardDescription(template)
    assert.ok(desc.length > 15, `Expected meaningful card description for ${template.name}`)
    assert.doesNotMatch(desc, /Corevelos/, `Card description for ${template.name} must stay brand-neutral`)
    assert.ok(templateCategoryHint(template), `Expected concise category hint for ${template.name}`)
  }
  assert.equal(templateCategoryHint(ALL_PLATFORM_TEMPLATES[0]!.template), 'Default')
})

test('custom OCI images, Velos builds, snapshots, and unknown items resolve to clean semantic fallbacks', () => {
  assert.equal(
    resolveTemplateIconId({ aliases: [], name: 'Node 22 API', image: 'node:22-slim', kind: 'template', source: 'user' }),
    'nodejs',
  )
  assert.equal(
    resolveTemplateIconId({ aliases: [], name: 'Ubuntu Worker', image: 'ubuntu:24.04', kind: 'template', source: 'user' }),
    'ubuntu',
  )
  assert.equal(
    resolveTemplateIconId({ aliases: [], name: 'Velos Build', kind: 'template', source: 'user', createdBy: 'velos' }),
    'velos',
  )
  assert.equal(
    resolveTemplateIconId({ aliases: [], name: 'Saved box', kind: 'snapshot', source: 'snapshot' }),
    'snapshot',
  )
  assert.equal(
    resolveTemplateIconId({ aliases: [], name: 'Custom Box', kind: 'template', source: 'user' }),
    'image',
  )
  assert.equal(resolveAppIconId({ id: 'future-tool', name: 'Future Tool' }), 'app')
  assert.equal(
    templateCardDescription({
      aliases: [],
      name: 'Node API',
      image: 'docker.io/library/node:22-slim@sha256:abcdef1234',
      kind: 'template',
      source: 'user',
      status: 'READY',
    }),
    'Built from docker.io/library/node:22-slim.',
  )
})

test('TemplateGrid renders redesigned icon cards for both apps and images with unique gradient IDs and intact invariants', () => {
  const unified = buildUnifiedTemplates({
    apps: ALL_CATALOG_APPS,
    images: ALL_PLATFORM_TEMPLATES.map((entry) => entry.template),
    type: 'all',
    source: 'all',
    kind: 'template',
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TemplateGrid, {
          items: unified.items,
          canDeployApps: true,
          canCreateVm: true,
          onDeployApp: () => {},
          onCreateVm: () => {},
          onBuildStarted: () => {},
        }),
      ),
    )

    const totalCards = ALL_CATALOG_APPS.length + ALL_PLATFORM_TEMPLATES.length
    assert.match(html, /<ul aria-label="Templates"/)
    assert.equal((html.match(/rounded-md border border-border-subtle bg-secondary-bg/g) ?? []).length, totalCards)
    assert.equal((html.match(/data-template-icon="/g) ?? []).length, totalCards)
    assert.equal((html.match(/data-card-info-trigger=/g) ?? []).length, totalCards)
    assert.equal((html.match(/<article class="@container/g) ?? []).length, totalCards)
    assert.doesNotMatch(html, /Get started/)
    assert.doesNotMatch(html, /Corevelos/)

    // Card faces stay clean: raw template IDs and inline descriptions live inside the hoverable Info popover.
    assert.doesNotMatch(html, /tpl-base|tpl-docker|tpl-codex|tpl-opencode/)
    assert.doesNotMatch(html, /Build dashboards for metrics, logs, and traces\./)
    assert.doesNotMatch(html, /Run nested containers and container-based build tools/)
    assert.match(html, /aria-label="Details for Grafana"/)
    assert.match(html, /aria-label="Details for Base"/)
    assert.match(html, /aria-label="Details for OpenAI Codex CLI"/)

    // Updated timestamp shows date only, never clock time.
    const timeLabels = [...html.matchAll(/<time\b[^>]*>([^<]+)<\/time>/g)].map((m) => m[1]!)
    assert.ok(timeLabels.length > 0, 'Expected at least one Updated date label')
    for (const label of timeLabels) {
      assert.match(label, /^Updated\s+/)
      assert.doesNotMatch(label, /\d{1,2}:\d{2}/, `Updated label must not display time: ${label}`)
    }

    // Repeated gradient-using icons (e.g. OpenClaw app + OpenClaw Runtime image) must never collide on SVG IDs.
    const ids = [...html.matchAll(/<(?:linear|radial)Gradient[^>]*\bid="([^"]+)"/g)].map((m) => m[1])
    assert.ok(ids.length > 0, 'Expected gradient definitions in rendered template icons')
    assert.equal(new Set(ids).size, ids.length, 'Every rendered SVG gradient ID must be unique')

    // Verify TemplateIconTile renders crisp decorative medallion attributes.
    const tileHtml = renderToStaticMarkup(createElement(TemplateIconTile, { id: 'grafana', tone: 'app' }))
    assert.match(tileHtml, /data-template-icon="grafana"/)
    assert.match(tileHtml, /aria-hidden="true"/)
  } finally {
    queryClient.clear()
  }
})
