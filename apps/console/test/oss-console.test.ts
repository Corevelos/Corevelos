import assert from 'node:assert/strict'
import { createElement } from 'react'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'

import { CORE_NAV } from '@corevelos/console-core/components/layout/nav'
import {
  ConsoleProvider,
  DEFAULT_OSS_FEATURES,
} from '@corevelos/console-core/runtime/console-context'
import { LocalAuthView } from '../src/features/auth/local-auth-screen'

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
