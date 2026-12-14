import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient } from '@tanstack/react-query'

import { DEFAULT_LIMITS, type EffectiveLimits } from '@corevelos/contract'
import { buildGuestEditorModelUri } from '@corevelos/console-core/lib/file-tree'
import { parseDotenv } from '@corevelos/console-core/features/networking/deploy/env-editor'
import { parseGitHubUrl } from '@corevelos/console-core/features/networking/deploy/source-picker'
import { executeRegisteredIntent, registerRuntimeIntents } from '@corevelos/console-core/lib/actions/core-execute'
import { coreIntents } from '@corevelos/console-core/lib/actions/core-intents'
import { parseContentDispositionFilename } from '@corevelos/console-core/lib/api/content-disposition'
import { ptyUrl } from '@corevelos/console-core/lib/api/core-endpoints'
import { coreQueryKeys } from '@corevelos/console-core/lib/api/core-keys'
import { ApiError, describeError } from '@corevelos/console-core/lib/api/errors'
import {
  FleetSearchSchema,
  WorkspaceSearchSchema,
  parseFleetLocation,
} from '@corevelos/console-core/lib/core-url-state'
import { dockerContextFiles } from '@corevelos/console-core/lib/docker-template-inputs'
import { formatReleaseHeading } from '@corevelos/console-core/lib/hosting-display'
import { parseSseFrames } from '@corevelos/console-core/lib/transport/sse-parser'
import { buildCreateSandboxPayload } from '@corevelos/console-core/lib/vm-creation'

test('core intents validate timeouts against served EffectiveLimits rather than static DEFAULT_LIMITS', async () => {
  const queryClient = new QueryClient()
  const elevatedLimits: EffectiveLimits = {
    ...DEFAULT_LIMITS,
    maxSandboxTimeoutSeconds: 86_400,
  }
  queryClient.setQueryData(coreQueryKeys.limits, elevatedLimits)

  // Verify resolveInput schemas accept 4h (14400s) and 24h (86400s) under elevated limits,
  // while rejecting >86400s and still rejecting >3600s under DEFAULT_LIMITS.
  const createElevated = coreIntents['sandbox.create'].resolveInput!(elevatedLimits)
  assert.equal(createElevated.safeParse({ timeoutSeconds: 14_400 }).success, true)
  assert.equal(createElevated.safeParse({ timeoutSeconds: 86_400 }).success, true)
  assert.equal(createElevated.safeParse({ timeoutSeconds: 86_401 }).success, false)

  const extendElevated = coreIntents['sandbox.extend'].resolveInput!(elevatedLimits)
  assert.equal(extendElevated.safeParse({ sandboxId: 'sbx_1', timeoutSeconds: 86_400 }).success, true)

  const forkElevated = coreIntents['sandbox.fork'].resolveInput!(elevatedLimits)
  assert.equal(forkElevated.safeParse({ sandboxId: 'sbx_1', timeoutSeconds: 14_400 }).success, true)

  // Verify DEFAULT_LIMITS remains pinned at 3600s for parity tests.
  assert.equal(DEFAULT_LIMITS.maxSandboxTimeoutSeconds, 3_600)
  assert.equal(coreIntents['sandbox.create'].input.safeParse({ timeoutSeconds: 14_400 }).success, false)

  // Verify executeRegisteredIntent passes served limits to resolveInput and invalidates summary/groups.
  const invalidated: unknown[][] = []
  const origInvalidate = queryClient.invalidateQueries.bind(queryClient)
  queryClient.invalidateQueries = (async (filters: { queryKey?: unknown[] }) => {
    if (filters?.queryKey) invalidated.push(filters.queryKey)
    return origInvalidate(filters as never)
  }) as typeof queryClient.invalidateQueries

  registerRuntimeIntents({
    'test.dynamicLimits': {
      ...(coreIntents['sandbox.create'] as unknown as Parameters<typeof registerRuntimeIntents>[0][string]),
      name: 'test.dynamicLimits',
      run: async (input) => ({ sandboxId: 'sbx_new', timeoutSeconds: (input as { timeoutSeconds?: number }).timeoutSeconds }),
    },
  })
  const res = await executeRegisteredIntent<{ sandboxId: string; timeoutSeconds?: number }>(
    queryClient,
    'test.dynamicLimits',
    { timeoutSeconds: 14_400 },
    { silent: true },
  )
  assert.equal(res.timeoutSeconds, 14_400)
  assert.ok(
    invalidated.some((k) => JSON.stringify(k) === JSON.stringify(coreQueryKeys.sandboxes.summary)),
    'sandbox.create must invalidate sandboxes.summary',
  )
  assert.ok(
    invalidated.some((k) => JSON.stringify(k) === JSON.stringify(coreQueryKeys.sandboxes.groupsAll)),
    'sandbox.create must invalidate sandboxes.groupsAll',
  )
})

test('describeError surfaces concrete Zod validation_failed issue paths and messages', () => {
  const err = new ApiError({
    status: 0,
    code: 'validation_failed',
    message: 'Input for sandbox.create is not valid.',
    details: [
      { path: ['timeoutSeconds'], message: 'Number must be less than or equal to 3600' },
    ],
  })
  const desc = describeError(err)
  assert.match(desc.hint ?? '', /timeoutSeconds/)
  assert.match(desc.hint ?? '', /3600/)
})

test('ptyUrl resolves relative and absolute API bases cleanly to ws/wss URLs', () => {
  const prevWindow = (globalThis as { window?: unknown }).window
  try {
    ;(globalThis as { window?: unknown }).window = {
      location: { href: 'https://app.corevelos.com/machines/sbx_1', protocol: 'https:', host: 'app.corevelos.com' },
    }
    const url = ptyUrl('sbx_1', { cols: 120, rows: 40 })
    assert.ok(url.startsWith('wss://') || url.startsWith('ws://'), `Unexpected ptyUrl: ${url}`)
    assert.match(url, /\/sandboxes\/sbx_1\/pty\?/)
    assert.match(url, /cols=120/)
    assert.match(url, /rows=40/)
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = prevWindow
  }
})

test('parseContentDispositionFilename blocks quoted filename*= spoofing', () => {
  const spoofed = `attachment; filename="safe; filename*=UTF-8''evil.sh"`
  const parsed = parseContentDispositionFilename(spoofed)
  assert.equal(parsed, `safe; filename*=UTF-8''evil.sh`)
  assert.notEqual(parsed, 'evil.sh')
})

test('buildGuestEditorModelUri encodes #, ?, %, and spaces safely per path segment', () => {
  const uri = buildGuestEditorModelUri('sbx_1', '/workspace/my #1?file%20name.ts')
  assert.equal(uri, 'guest://sbx_1/workspace/my%20%231%3Ffile%2520name.ts')
  assert.equal(uri.includes('#'), false)
  assert.equal(uri.includes('?'), false)
})

test('dockerContextFiles filters excluded dirs before strict path validation and handles missing webkitRelativePath', () => {
  const result = dockerContextFiles(
    [
      { name: 'Dockerfile', webkitRelativePath: 'myapp/Dockerfile', size: 100 },
      { name: 'bad:file', webkitRelativePath: 'myapp/.git/objects/bad:file', size: 50 },
      { name: 'secret', webkitRelativePath: 'myapp/.env.local', size: 20 },
      { name: 'example', webkitRelativePath: 'myapp/.env.example', size: 20 },
      { name: 'weird', webkitRelativePath: 'myapp/node_modules/pkg/weird\x01file', size: 10 },
      { name: 'app.js', webkitRelativePath: '', size: 42 },
    ],
    true,
  )
  assert.deepEqual(result.paths, ['Dockerfile', '.env.example', 'app.js'])
  assert.equal(result.excluded.length, 3)
})

test('parseSseFrames flushes split CRLF across chunks and trailing buffered UTF-8 frames', async () => {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('event: log\r'))
      controller.enqueue(encoder.encode('\ndata: {"msg":"caf'))
      controller.enqueue(new Uint8Array([0xc3])) // first byte of UTF-8 'é'
      controller.enqueue(new Uint8Array([0xa9])) // second byte of UTF-8 'é'
      controller.enqueue(encoder.encode('"}\r\n\r'))
      controller.enqueue(encoder.encode('\nevent: gone\ndata: {}'))
      controller.close()
    },
  })
  const frames = []
  for await (const frame of parseSseFrames(new Response(stream))) {
    frames.push(frame)
  }
  assert.deepEqual(frames, [
    { event: 'log', data: '{"msg":"café"}' },
    { event: 'gone', data: '{}' },
  ])
})

test('URL search schemas and parseFleetLocation recover safely from malformed query params', () => {
  assert.equal(WorkspaceSearchSchema.parse({ level: 'invalid-level' }).level, 'all')
  assert.equal(FleetSearchSchema.parse({ q: 'a'.repeat(500) }).q, undefined)

  const recovered = parseFleetLocation({ state: 'killed', cursor: '', q: 'web', label: 'env=prod' })
  assert.equal(recovered.state, undefined)
  assert.equal(recovered.cursor, undefined)
  assert.equal(recovered.q, 'web')
  assert.equal(recovered.label, 'env=prod')
})

test('buildCreateSandboxPayload omits livenessProbe when port is invalid instead of sending NaN', () => {
  const payload = buildCreateSandboxPayload({
    template: 'base',
    name: 'demo',
    sizeChoice: 'S',
    unlimited: false,
    timeoutSeconds: 3600,
    autoPause: false,
    autoResume: false,
    restartPolicy: 'OnFailure',
    probeKind: 'http',
    probePort: '',
    probePath: '/health',
    publicExposure: false,
    volumeMounts: [],
  })
  assert.equal(payload.livenessProbe, undefined)

  const valid = buildCreateSandboxPayload({
    template: 'base',
    name: 'demo',
    sizeChoice: 'S',
    unlimited: false,
    timeoutSeconds: 3600,
    autoPause: false,
    autoResume: false,
    restartPolicy: 'OnFailure',
    probeKind: 'http',
    probePort: '8080',
    probePath: '/health',
    publicExposure: false,
    volumeMounts: [],
  })
  assert.deepEqual(valid.livenessProbe, { httpGet: { port: 8080, path: '/health' } })
})

test('Hosting UI helpers: parseGitHubUrl (.git/ & malformed %), parseDotenv escapes/comments, and OpenClaw template release heading', () => {
  assert.deepEqual(parseGitHubUrl('https://github.com/Acme/App.git/'), { repository: 'acme/app' })
  assert.equal(parseGitHubUrl('https://github.com/acme/app/tree/feat%ZZbroken'), undefined)
  assert.deepEqual(parseGitHubUrl('https://github.com/acme/app/tree/feat%2Fhello'), {
    repository: 'acme/app',
    branch: 'feat/hello',
  })

  assert.deepEqual(
    parseDotenv(`
QUOTED_COMMENT="hello # world" # trailing comment
ESCAPED="say \\"hi\\"\\\\done\\nnext"
SINGLE='raw \\n # keep' # comment after single
`),
    [
      { name: 'QUOTED_COMMENT', value: 'hello # world' },
      { name: 'ESCAPED', value: 'say "hi"\\done\nnext' },
      { name: 'SINGLE', value: 'raw \\n # keep' },
    ],
  )

  const openclawHeading = formatReleaseHeading(
    {
      spec: { source: { kind: 'template', templateId: 'tpl-openclaw' }, readinessTimeoutSeconds: 60 },
      builtImage: undefined,
      commitMessage: undefined,
      trigger: 'manual',
    },
    { catalogAppId: 'openclaw' },
  )
  assert.equal(openclawHeading.title, 'OpenClaw')
  assert.equal(openclawHeading.subtitle, 'Managed app')
})
