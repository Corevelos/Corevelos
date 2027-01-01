import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import tailwindcss from '@tailwindcss/vite'
import { createServer } from 'vite'

const consoleRoot = fileURLToPath(new URL('..', import.meta.url))

function escapeTailwindSelector(className: string): string {
  return className.replace(/([:/.\[\]\\])/g, '\\$1')
}

function hasUtilitySelector(css: string, className: string): boolean {
  const escaped = escapeTailwindSelector(className).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\w\\\\-])\\.${escaped}(?=[{:,\\s\\[])`).test(css)
}

test('OSS console stylesheet scans @corevelos/console-core and emits shared base + shell utilities', async () => {
  const server = await createServer({
    root: consoleRoot,
    configFile: false,
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, ws: false },
    appType: 'custom',
    plugins: [tailwindcss()],
  })

  try {
    const result = await server.transformRequest('/src/styles/global.css?direct')
    assert.ok(result !== null && typeof result.code === 'string', 'Expected Vite to compile global.css')
    const css = result.code

    // Critical responsive shell, navbar, sidebar, and drawer utilities owned by @corevelos/console-core
    const requiredCoreClasses = [
      'lg:block',
      'lg:hidden',
      'w-56',
      'border-r',
      'h-11',
      'max-w-64',
      'sm:inline-flex',
      'size-6',
      'inset-0',
      'z-50',
      'w-64',
      'h-dvh',
      'max-h-dvh',
      'shadow-overlay',
      'bg-secondary-bg',
    ]
    for (const cls of requiredCoreClasses) {
      assert.ok(
        hasUtilitySelector(css, cls),
        `Compiled CSS is missing @corevelos/console-core utility ".${cls}" — check Tailwind @source scanning`,
      )
    }

    // tw-animate-css radix drawer & dialog animations
    for (const token of ['animate-in', 'fade-in-0', 'slide-in-from-left-8', 'slide-out-to-left-8', '@keyframes enter', '@keyframes exit']) {
      assert.ok(css.includes(token), `Compiled CSS is missing animation token "${token}"`)
    }

    // Shared theme, base layout, xterm/Monaco, VM creation, and Sonner rules owned by @corevelos/console-core/styles.css
    for (const rule of ['#root', 'height: 100dvh', '--surface-base', '--secondary-bg', '.xterm', '.monaco-host', '[data-vm-size-card]', '[data-vm-disclosure]', '[data-sonner-toast]']) {
      assert.ok(css.includes(rule), `Compiled CSS is missing shared base/theme rule "${rule}"`)
    }

    // OSS shell-local utility classes from apps/console/src/features/auth/local-auth-screen.tsx
    for (const cls of ['py-10', 'sm:p-8']) {
      assert.ok(
        hasUtilitySelector(css, cls),
        `Compiled CSS is missing OSS shell utility ".${cls}"`,
      )
    }
  } finally {
    await server.close()
  }
})
