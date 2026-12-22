import assert from 'node:assert/strict'
import { test } from 'node:test'

import { detectSource, exampleEnvironmentKeys } from '@corevelos/control-plane/hosting/sourceDetect.js'
import { suggestSourcePort } from '@corevelos/control-plane/hosting/sourcePort.js'
import type { SourceDirectoryEntry } from '@corevelos/control-plane/hosting/github.js'

type Tree = Record<string, string | null>

/** A fake repository: `null` marks a directory, strings are file contents. */
function repo(tree: Tree) {
  const reads: string[] = []
  const read = async (path: string) => {
    reads.push(path)
    const value = tree[path]
    return typeof value === 'string' ? value : undefined
  }
  const list = async (path: string): Promise<SourceDirectoryEntry[] | undefined> => {
    if (path !== '' && tree[path] !== null) return undefined
    const prefix = path ? `${path}/` : ''
    const names = new Map<string, SourceDirectoryEntry['type']>()
    for (const [key, value] of Object.entries(tree)) {
      if (!key.startsWith(prefix) || key === path) continue
      const rest = key.slice(prefix.length)
      const [head, ...tail] = rest.split('/')
      names.set(head!, tail.length > 0 || value === null ? 'dir' : 'file')
    }
    return [...names].map(([name, type]) => ({ name, type }))
  }
  return { read, list, reads }
}

const source = (extra: Record<string, unknown> = {}) => ({
  kind: 'github' as const, repository: 'acme/app', ref: 'main', builder: 'auto' as const, ...extra,
})

test('detectSource recognises a pnpm Next.js app, its commands, and .env.example keys', async () => {
  const fake = repo({
    'package.json': JSON.stringify({
      packageManager: 'pnpm@9.12.0',
      scripts: { build: 'next build', start: 'next start' },
      dependencies: { next: '15.0.0', react: '19.0.0', express: '4.0.0' },
    }),
    'pnpm-lock.yaml': 'lockfileVersion: 9',
    '.env.example': '# comment\nDATABASE_URL=\nexport STRIPE_KEY="sk"\nPORT=3000\nDATABASE_URL=dup\n',
    src: null,
  })
  const detection = await detectSource(source(), fake.read, fake.list)
  assert.deepEqual(detection, {
    builder: 'railpack',
    railpackConfig: false,
    envKeys: ['DATABASE_URL', 'STRIPE_KEY'],
    envFile: '.env.example',
    workspaces: [],
    language: 'Node.js',
    packageManager: 'pnpm',
    framework: { id: 'nextjs', name: 'Next.js' },
    buildCommand: 'pnpm run build',
    startCommand: 'pnpm run start',
  })
  // Lockfiles are only listed, never downloaded (they can exceed the file API limit).
  assert.equal(fake.reads.includes('pnpm-lock.yaml'), false)
})

test('detectSource prefers a Dockerfile in auto mode and honours explicit builders', async () => {
  const fake = repo({ Dockerfile: 'FROM node:22', 'package.json': '{"dependencies":{"vite":"6"}}', 'railpack.json': '{}' })
  assert.equal((await detectSource(source(), fake.read, fake.list))?.builder, 'dockerfile')
  const forced = await detectSource(source({ builder: 'railpack' }), fake.read, fake.list)
  assert.equal(forced?.builder, 'railpack')
  assert.equal(forced?.railpackConfig, true)
  assert.deepEqual(forced?.framework, { id: 'vite', name: 'Vite' })
  assert.equal(forced?.packageManager, 'npm')
})

test('detectSource covers Python, Go, static sites, monorepo workspaces, and sub-directories', async () => {
  const python = repo({ 'requirements.txt': 'fastapi==0.115\nuvicorn\n', 'uv.lock': '', 'main.py': '' })
  assert.deepEqual(
    await detectSource(source(), python.read, python.list),
    { builder: 'railpack', railpackConfig: false, envKeys: [], workspaces: [], language: 'Python', packageManager: 'uv', framework: { id: 'fastapi', name: 'FastAPI' } },
  )

  const go = repo({ 'go.mod': 'module x', Procfile: 'web: ./server --port $PORT\n' })
  const goDetection = await detectSource(source(), go.read, go.list)
  assert.equal(goDetection?.language, 'Go')
  assert.equal(goDetection?.startCommand, './server --port $PORT')

  const site = repo({ 'index.html': '<h1>hi</h1>' })
  assert.equal((await detectSource(source(), site.read, site.list))?.language, 'Static site')

  const mono = repo({
    'package.json': '{"private":true,"workspaces":["apps/*"]}',
    apps: null, 'apps/web': null, 'apps/web/package.json': '{"dependencies":{"astro":"5"}}', 'apps/api': null,
    packages: null, 'packages/ui': null, 'packages/.cache': null,
  })
  const root = await detectSource(source(), mono.read, mono.list)
  assert.deepEqual(root?.workspaces.sort(), ['apps/api', 'apps/web', 'packages/ui'])
  const nested = await detectSource(source({ directory: 'apps/web' }), mono.read, mono.list)
  assert.deepEqual(nested?.framework, { id: 'astro', name: 'Astro' })
  assert.deepEqual(nested?.workspaces, [])

  assert.equal(await detectSource(source({ directory: 'missing' }), mono.read, mono.list), undefined)
})

test('exampleEnvironmentKeys ignores comments, duplicates and platform-owned names', () => {
  assert.deepEqual(exampleEnvironmentKeys('A=1\n#B=2\n  export C = 3\nNODE_ENV=production\nA=4\nnot a line\n'), ['A', 'C'])
  const many = Array.from({ length: 80 }, (_, index) => `K${index}=`).join('\n')
  assert.equal(exampleEnvironmentKeys(many).length, 50)
})

test('detectSource detects pnpm Turborepo workspace members and nested FastAPI entrypoints', async () => {
  const mono = repo({
    'package.json': JSON.stringify({
      name: 'northstar',
      private: true,
      packageManager: 'pnpm@11.25.0',
      devDependencies: { turbo: '^2.5.4' },
    }),
    'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
    'pnpm-lock.yaml': 'lockfileVersion: 9.0',
    'turbo.json': '{}',
    apps: null,
    'apps/api': null,
    'apps/api/package.json': JSON.stringify({
      name: '@northstar/api',
      scripts: { build: 'tsc', start: 'node dist/index.js' },
      dependencies: { fastify: '^5.0.0', '@northstar/types': 'workspace:*' },
    }),
    services: null,
    'services/analytics': null,
    'services/analytics/requirements.txt': 'fastapi==0.115.12\nuvicorn==0.34.2\n',
    'services/analytics/app': null,
    'services/analytics/app/__init__.py': '',
    'services/analytics/app/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
  })

  const api = await detectSource(source({ directory: 'apps/api' }), mono.read, mono.list)
  assert.equal(api?.packageManager, 'pnpm')
  assert.equal(api?.buildCommand, 'pnpm exec turbo run build --filter=@northstar/api...')
  assert.equal(api?.startCommand, 'pnpm --filter @northstar/api start')
  assert.deepEqual(api?.framework, { id: 'fastify', name: 'Fastify' })

  const analytics = await detectSource(source({ directory: 'services/analytics' }), mono.read, mono.list)
  assert.equal(analytics?.language, 'Python')
  assert.deepEqual(analytics?.framework, { id: 'fastapi', name: 'FastAPI' })
  assert.equal(analytics?.startCommand, 'uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}')
  assert.deepEqual(
    await suggestSourcePort(source({ directory: 'services/analytics' }), mono.read),
    { kind: 'environment', port: 8000 },
  )

  const nestedFlask = repo({
    'svc/requirements.txt': 'flask==3.1\ngunicorn==23.0\n',
    'svc/src/app.py': 'from flask import Flask\napp = Flask(__name__)\n',
  })
  assert.deepEqual(
    await suggestSourcePort(source({ directory: 'svc' }), nestedFlask.read),
    { kind: 'environment', port: 8000 },
  )

  const ambiguous = repo({
    'pyproject.toml': 'dependencies = ["fastapi", "uvicorn"]\n',
    'app/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    'src/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
  })
  assert.deepEqual(await suggestSourcePort(source(), ambiguous.read), { kind: 'unknown', port: null })
})
