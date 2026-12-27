import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createElement } from 'react'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'

import { API_PREFIX } from '@corevelos/contract'
import { CORE_NAV } from '@corevelos/console-core/components/layout/nav'
import { resolveCodingAgentEndpoints } from '@corevelos/console-core/features/onboarding/onboarding-config'
import { ApiError, describeError, isRetryable } from '@corevelos/console-core/lib/api/errors'
import { templateGuide } from '@corevelos/console-core/lib/template-guides'
import {
  ConsoleProvider,
  DEFAULT_OSS_FEATURES,
  useUsageGuard,
  type ConsoleUsageAction,
} from '@corevelos/console-core/runtime/console-context'
import { apiRequestVoid, configureApiClient } from '@corevelos/console-core/lib/api/client'
import { consoleEnv } from '@corevelos/console-core/runtime/env'
import { LocalAccountMenuView } from '../src/components/local-account-menu'
import { OssRuntimeBannerView } from '../src/components/oss-runtime-banner'
import { LocalAuthView } from '../src/features/auth/local-auth-screen'
import { initOssConsoleRuntime } from '../src/lib/local-auth'

const noopAsync = async () => {}

test('OSS Console navigation excludes billing, usage, and organization routes', () => {
  const paths = CORE_NAV.map((item) => item.to)
  assert.ok(paths.includes('/machines'))
  assert.ok(paths.includes('/templates'))
  assert.ok(paths.includes('/volumes'))
  assert.ok(paths.includes('/snapshots'))
  assert.ok(paths.includes('/keys'))
  assert.ok(paths.includes('/webhooks'))
  assert.ok(paths.includes('/schedules'))
  assert.ok(paths.includes('/velos-ai'))
  assert.ok(paths.includes('/settings'))
  assert.ok(!paths.some((p) => p.includes('billing') || p.includes('usage') || p.includes('organization')))
  assert.equal(DEFAULT_OSS_FEATURES.billing, false)
  assert.equal(DEFAULT_OSS_FEATURES.multiWorkspace, false)
  assert.equal(DEFAULT_OSS_FEATURES.managedAiKeys, false)
  assert.equal(DEFAULT_OSS_FEATURES.velosByoc, true)
})

test('LocalAuthView renders accessible first-boot setup form with autocomplete=new-password and aria-invalid=false', () => {
  const html = renderToStaticMarkup(
    createElement(LocalAuthView, {
      mode: 'local',
      needsSetup: true,
      onSetup: noopAsync,
      onLogin: noopAsync,
      onApiKeyLogin: noopAsync,
    }),
  )
  const lower = html.toLowerCase()
  assert.ok(html.includes('Create local admin account'))
  assert.ok(lower.includes('autocomplete="username"'))
  assert.ok(lower.includes('autocomplete="new-password"'))
  assert.ok(lower.includes('aria-invalid="false"'))
  assert.ok(html.includes('Create admin account'))
  assert.ok(!lower.includes('workos'))
  assert.ok(!lower.includes('billing'))
})

test('LocalAuthView renders sign-in form with autocomplete=current-password once setup is complete', () => {
  const html = renderToStaticMarkup(
    createElement(LocalAuthView, {
      mode: 'local',
      needsSetup: false,
      onSetup: noopAsync,
      onLogin: noopAsync,
      onApiKeyLogin: noopAsync,
    }),
  )
  assert.ok(html.includes('Sign in to Corevelos'))
  assert.ok(html.toLowerCase().includes('autocomplete="current-password"'))
  assert.ok(html.includes('Sign in'))
})

test('LocalAuthView renders API-key mode login form when COREVELOS_AUTH_MODE=api-key', () => {
  const html = renderToStaticMarkup(
    createElement(LocalAuthView, {
      mode: 'api-key',
      needsSetup: false,
      onSetup: noopAsync,
      onLogin: noopAsync,
      onApiKeyLogin: noopAsync,
    }),
  )
  assert.ok(html.includes('Sign in with API key'))
  assert.ok(html.includes('bootstrap-api-key.txt'))
})

test('ConsoleProvider mounts cleanly with DEFAULT_OSS_FEATURES', () => {
  const html = renderToStaticMarkup(
    createElement(
      ConsoleProvider,
      {
        value: {
          edition: 'oss',
          features: DEFAULT_OSS_FEATURES,
          navItems: CORE_NAV,
        },
      },
      createElement('div', null, 'oss-ready'),
    ),
  )
  assert.ok(html.includes('oss-ready'))
})

test('initOssConsoleRuntime preserves the /api/v1 API prefix by default', () => {
  initOssConsoleRuntime()
  assert.equal(consoleEnv.apiBaseUrl, API_PREFIX)
})

test('Quickstart coding-agent icon assets exist as valid WebP images in public/coding-agents', () => {
  const publicDir = fileURLToPath(new URL('../public', import.meta.url))
  for (const name of ['claude.webp', 'codex.webp', 'cursor.webp']) {
    const filePath = `${publicDir}/coding-agents/${name}`
    assert.ok(existsSync(filePath), `Missing quickstart icon asset: ${filePath}`)
    const bytes = readFileSync(filePath)
    assert.ok(bytes.length > 100, `Quickstart icon asset ${name} is unexpectedly small`)
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF', `${name} must start with RIFF header`)
    assert.equal(bytes.subarray(8, 12).toString('ascii'), 'WEBP', `${name} must carry WEBP signature`)
  }
})

test('LocalAccountMenuView renders single-row flex-1 trigger without duplicate border-t divider', () => {
  const html = renderToStaticMarkup(
    createElement(LocalAccountMenuView, {
      mode: 'none',
      email: 'admin@localhost',
      open: false,
      onOpenChange: () => {},
      onOpenShortcuts: () => {},
      onSignOut: () => {},
    }),
  )
  // NavRail owns the single full-width footer divider; LocalAccountMenu must never draw a second border-t
  assert.ok(!html.includes('border-t'), 'LocalAccountMenuView must not render a duplicate border-t')
  // Must carry min-w-0 flex-1 so long emails truncate without clipping NotificationButton
  assert.ok(html.includes('min-w-0'), 'LocalAccountMenuView trigger must include min-w-0')
  assert.ok(html.includes('flex-1'), 'LocalAccountMenuView trigger must include flex-1')
  assert.ok(html.includes('aria-label="Account menu for admin@localhost"'))
  assert.ok(html.includes('admin@localhost'))
  assert.ok(html.includes('No auth (local)'))
})

test('OssRuntimeBannerView stays invisible when healthy and guides operators when runtime or templates are missing', () => {
  const okHtml = renderToStaticMarkup(
    createElement(OssRuntimeBannerView, { state: { kind: 'ok' } }),
  )
  assert.equal(okHtml, '')

  const downHtml = renderToStaticMarkup(
    createElement(OssRuntimeBannerView, {
      state: { kind: 'runtime-unreachable', apiUrl: 'http://host.docker.internal:3000' },
      onRetry: () => {},
    }),
  )
  assert.ok(downHtml.includes('Corevelos Runtime is unreachable'))
  assert.ok(downHtml.includes('./scripts/doctor.sh'))
  assert.ok(downHtml.includes('Retry'))

  const noTplHtml = renderToStaticMarkup(
    createElement(OssRuntimeBannerView, {
      state: { kind: 'no-templates' },
      onSyncTemplates: () => {},
    }),
  )
  assert.ok(noTplHtml.includes('no <strong'))
  assert.ok(noTplHtml.includes('Sync from runtime'))

  const unauthHtml = renderToStaticMarkup(
    createElement(OssRuntimeBannerView, {
      state: { kind: 'runtime-unauthorized', apiUrl: 'http://127.0.0.1:3000' },
      onRetry: () => {},
    }),
  )
  assert.ok(unauthHtml.includes('role="alert"'))
  assert.ok(unauthHtml.includes('E2B_API_KEY'))
  assert.ok(unauthHtml.includes('HTTP 401'))
  assert.ok(unauthHtml.includes('./scripts/doctor.sh'))
  assert.ok(unauthHtml.includes('Retry'))

  const degradedHtml = renderToStaticMarkup(
    createElement(OssRuntimeBannerView, {
      state: { kind: 'runtime-degraded', apiUrl: 'http://127.0.0.1:3000', reason: 'rate_limited' },
      onRetry: () => {},
    }),
  )
  assert.ok(degradedHtml.includes('failed sandbox readiness'))
  assert.ok(degradedHtml.includes('(throttled)'))
})

test('upstream_unauthorized (HTTP 502) is not retried automatically and guides operator to E2B_API_KEY', () => {
  const unauth = new ApiError({
    status: 502,
    code: 'upstream_unauthorized',
    message: 'CubeAPI rejected the gateway credentials on GET /v2/sandboxes — check E2B_API_KEY.',
  })
  assert.equal(isRetryable(unauth), false)
  const copy = describeError(unauth)
  assert.ok(copy.hint?.includes('E2B_API_KEY'))

  const transient = new ApiError({
    status: 502,
    code: 'upstream_error',
    message: 'Transient gateway failure',
  })
  assert.equal(isRetryable(transient), true)
})

test('useConsoleNavigate returns a memoized stable callback to prevent VelosAiPage effect loops', () => {
  const consoleLinkPath = fileURLToPath(
    new URL('../../../packages/console-core/src/runtime/console-link.tsx', import.meta.url),
  )
  const src = readFileSync(consoleLinkPath, 'utf8')
  assert.match(src, /export function useConsoleNavigate\(\)[\s\S]*?useCallback\([\s\S]*?,\s*\[\]\)/)
})

test('resolveCodingAgentEndpoints preserves single-origin self-hosted URLs in OSS edition', () => {
  initOssConsoleRuntime()
  assert.deepEqual(
    resolveCodingAgentEndpoints({
      origin: 'http://localhost:9000',
      hostname: 'localhost',
      edition: 'oss',
    }),
    {
      apiUrl: 'http://localhost:9000',
      consoleKeysUrl: 'http://localhost:9000/keys',
    },
  )
  assert.deepEqual(
    resolveCodingAgentEndpoints({
      origin: 'https://app.internal.company.com',
      hostname: 'app.internal.company.com',
      edition: 'oss',
    }),
    {
      apiUrl: 'https://app.internal.company.com',
      consoleKeysUrl: 'https://app.internal.company.com/keys',
    },
  )
})

test('templateGuide resolves OpenAI Codex CLI and Linux Desktop (Computer-Use) platform guides', () => {
  const codex = templateGuide({ source: 'platform', aliases: ['corevelos-codex-cli'], name: 'OpenAI Codex CLI' })
  assert.ok(codex)
  assert.equal(codex.title, 'OpenAI Codex CLI')
  assert.ok(codex.start.includes('corevelos-codex-configure'))
  assert.ok(codex.start.includes('--dangerously-bypass-approvals-and-sandbox'))

  const desktop = templateGuide({ source: 'platform', aliases: ['corevelos-desktop-cua'], name: 'Linux Desktop (Computer-Use)' })
  assert.ok(desktop)
  assert.equal(desktop.title, 'Linux Desktop (Computer-Use)')
  assert.ok(desktop.start.includes('6080'))
  assert.ok(desktop.start.includes('9222'))
  assert.ok(desktop.start.includes('AT-SPI2'))

  const swe = templateGuide({ source: 'platform', aliases: ['corevelos-swe-bench'], name: 'SWE-bench / mini-swe-agent' })
  assert.ok(swe)
  assert.equal(swe.title, 'SWE-bench / mini-swe-agent')
  assert.ok(swe.start.includes('corevelos-swe-configure'))
  assert.ok(swe.start.includes('/workspace'))

  const rlvr = templateGuide({ source: 'platform', aliases: ['corevelos-rlvr-code'], name: 'RLVR Verifiable Code Judge' })
  assert.ok(rlvr)
  assert.equal(rlvr.title, 'RLVR Verifiable Code Judge')
  assert.ok(rlvr.start.includes('/run_code'))
  assert.ok(rlvr.start.includes('8080'))
  assert.ok(rlvr.start.includes('verl#4074'))
})

test('templateGuide resolves the T3 Code platform guide', () => {
  const t3code = templateGuide({ source: 'platform', aliases: ['corevelos-t3code'], name: 'T3 Code' })
  assert.ok(t3code)
  assert.equal(t3code.title, 'T3 Code')
  assert.ok(t3code.start.includes('corevelos-t3code start'))
  assert.ok(t3code.start.includes('corevelos-t3code pair --base-url'))
  assert.ok(t3code.start.includes('3773'))
  assert.ok(t3code.description.includes('v0.1.18'))
})

test('useUsageGuard allows by default and delegates to host guardUsageAction when configured', () => {
  const seen: ConsoleUsageAction[] = []
  function Probe() {
    const guard = useUsageGuard()
    const allowed = guard('create-vm')
    return createElement('span', null, allowed ? 'allowed' : 'blocked')
  }

  const defaultHtml = renderToStaticMarkup(
    createElement(
      ConsoleProvider,
      { value: { edition: 'oss', features: DEFAULT_OSS_FEATURES } },
      createElement(Probe),
    ),
  )
  assert.equal(defaultHtml, '<span>allowed</span>')

  const guardedHtml = renderToStaticMarkup(
    createElement(
      ConsoleProvider,
      {
        value: {
          edition: 'oss',
          features: DEFAULT_OSS_FEATURES,
          guardUsageAction: (action) => {
            seen.push(action)
            return false
          },
        },
      },
      createElement(Probe),
    ),
  )
  assert.equal(guardedHtml, '<span>blocked</span>')
  assert.deepEqual(seen, ['create-vm'])
})

test('configureApiClient notifies onApiError observer on non-2xx API responses', async () => {
  const originalFetch = globalThis.fetch
  const observed: ApiError[] = []
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'payment_required',
            message: 'Action requires workspace verification.',
            details: { reason: 'verification_required' },
          },
        }),
        { status: 402, headers: { 'content-type': 'application/json' } },
      )
    configureApiClient({
      getToken: () => 'test-token',
      onUnauthorized: async () => false,
      onApiError: (error) => {
        observed.push(error)
      },
    })

    await assert.rejects(
      () => apiRequestVoid({ method: 'POST', path: '/api/v1/sandboxes' }),
      (err: unknown) => err instanceof ApiError && err.status === 402,
    )
    assert.equal(observed.length, 1)
    assert.equal(observed[0]?.status, 402)
    assert.equal(observed[0]?.code, 'payment_required')
  } finally {
    configureApiClient({ getToken: () => null, onUnauthorized: async () => false })
    globalThis.fetch = originalFetch
  }
})
