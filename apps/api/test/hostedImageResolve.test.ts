import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { AppError } from '@corevelos/control-plane/errors.js'
import { readPublicGitHubRepository } from '@corevelos/control-plane/hosting/github.js'
import {
  assertPublicRegistryAddress,
  assertRegistryHttpsUrl,
  parseOciImageReference,
  parseWwwAuthenticate,
  resolveOciImageDigest,
  UnsafeRegistryDestinationError,
  type RegistryHttpRequest,
  type RegistryHttpResponse,
} from '@corevelos/control-plane/hosting/imageResolve.js'

const DIGEST_A = `sha256:${'a'.repeat(64)}`
const DIGEST_B = `sha256:${'b'.repeat(64)}`

test('parseOciImageReference normalizes GHCR, Docker Hub, docker pull commands, and pinned digests', () => {
  assert.deepEqual(parseOciImageReference('ghcr.io/Acme/Web-App:v1.2.3'), {
    registry: 'ghcr.io',
    apiHost: 'ghcr.io',
    repository: 'acme/web-app',
    tag: 'v1.2.3',
    canonicalPrefix: 'ghcr.io/acme/web-app',
  })

  assert.deepEqual(parseOciImageReference('ghcr.io/acme/api'), {
    registry: 'ghcr.io',
    apiHost: 'ghcr.io',
    repository: 'acme/api',
    tag: 'latest',
    canonicalPrefix: 'ghcr.io/acme/api',
  })

  assert.deepEqual(parseOciImageReference('nginx:1.27-alpine'), {
    registry: 'docker.io',
    apiHost: 'registry-1.docker.io',
    repository: 'library/nginx',
    tag: '1.27-alpine',
    canonicalPrefix: 'docker.io/library/nginx',
  })

  assert.deepEqual(parseOciImageReference('nginx'), {
    registry: 'docker.io',
    apiHost: 'registry-1.docker.io',
    repository: 'library/nginx',
    tag: 'latest',
    canonicalPrefix: 'docker.io/library/nginx',
  })

  assert.deepEqual(parseOciImageReference('myorg/myapp:2.0'), {
    registry: 'docker.io',
    apiHost: 'registry-1.docker.io',
    repository: 'myorg/myapp',
    tag: '2.0',
    canonicalPrefix: 'docker.io/myorg/myapp',
  })

  assert.deepEqual(parseOciImageReference('index.docker.io/nginx:1.27'), {
    registry: 'docker.io',
    apiHost: 'registry-1.docker.io',
    repository: 'library/nginx',
    tag: '1.27',
    canonicalPrefix: 'docker.io/library/nginx',
  })

  assert.deepEqual(parseOciImageReference('docker pull --platform linux/amd64 ghcr.io/acme/api:release-4'), {
    registry: 'ghcr.io',
    apiHost: 'ghcr.io',
    repository: 'acme/api',
    tag: 'release-4',
    canonicalPrefix: 'ghcr.io/acme/api',
  })

  assert.deepEqual(parseOciImageReference(`docker pull "ghcr.io/acme/api:1.0@${DIGEST_A}"`), {
    registry: 'ghcr.io',
    apiHost: 'ghcr.io',
    repository: 'acme/api',
    tag: '1.0',
    digest: DIGEST_A,
    canonicalPrefix: 'ghcr.io/acme/api',
  })

  assert.deepEqual(parseOciImageReference('registry.example.com:5000/team/app:v2'), {
    registry: 'registry.example.com:5000',
    apiHost: 'registry.example.com:5000',
    repository: 'team/app',
    tag: 'v2',
    canonicalPrefix: 'registry.example.com:5000/team/app',
  })

  for (const invalid of [
    '',
    'localhost:5000/app:latest',
    '127.0.0.1/app:latest',
    '169.254.169.254/meta:latest',
    'http://ghcr.io/acme/api:latest',
    'ghcr.io/acme/api@sha256:nothex',
    'ghcr.io/acme/api?token=1',
    'ghcr.io/acme/api#frag',
    'ghcr.io/acme/../secret:latest',
  ]) {
    assert.throws(
      () => parseOciImageReference(invalid),
      (err: unknown) => err instanceof AppError && err.statusCode === 400,
      `expected 400 for ${JSON.stringify(invalid)}`,
    )
  }
})

test('assertPublicRegistryAddress allows public IPv4/IPv6/NAT64 and blocks loopback, RFC1918, metadata, and private NAT64', () => {
  assert.doesNotThrow(() => assertPublicRegistryAddress('3.214.189.82', 4))
  assert.doesNotThrow(() => assertPublicRegistryAddress('20.207.73.86', 4))
  assert.doesNotThrow(() => assertPublicRegistryAddress('2606:4700:8ca2:c26c:41a7:a5b:e230:34ae', 6))
  // DNS64-synthesized NAT64 pointing at public 20.207.73.86 (ghcr.io) is allowed.
  assert.doesNotThrow(() => assertPublicRegistryAddress('64:ff9b::14cf:4956', 6))

  for (const [ip, family] of [
    ['127.0.0.1', 4],
    ['10.0.0.5', 4],
    ['172.16.0.1', 4],
    ['192.168.1.1', 4],
    ['169.254.169.254', 4],
    ['100.64.0.1', 4],
    ['::1', 6],
    ['fc00::1', 6],
    ['fe80::1', 6],
    ['::ffff:127.0.0.1', 6],
    ['::ffff:3.214.189.82', 6],
    ['64:ff9b::7f00:1', 6], // NAT64 -> 127.0.0.1
    ['64:ff9b::a9fe:a9fe', 6], // NAT64 -> 169.254.169.254
    ['64:ff9b::10.0.0.1', 6], // NAT64 -> 10.0.0.1
  ] as const) {
    assert.throws(
      () => assertPublicRegistryAddress(ip, family),
      UnsafeRegistryDestinationError,
      `expected UnsafeRegistryDestinationError for ${ip}`,
    )
  }
})

test('assertRegistryHttpsUrl blocks non-HTTPS, credentials, IP literals, and single-label hosts', () => {
  assert.equal(assertRegistryHttpsUrl('https://ghcr.io/token').hostname, 'ghcr.io')
  assert.equal(assertRegistryHttpsUrl('https://auth.docker.io/token').hostname, 'auth.docker.io')

  for (const unsafe of [
    'http://ghcr.io/token',
    'https://user:pass@ghcr.io/token',
    'https://127.0.0.1/token',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.1/token',
    'https://[::1]/token',
    'https://8.8.8.8/token',
    'https://localhost/token',
    'https://metadata/computeMetadata/v1/',
  ]) {
    assert.throws(
      () => assertRegistryHttpsUrl(unsafe),
      UnsafeRegistryDestinationError,
      `expected UnsafeRegistryDestinationError for ${unsafe}`,
    )
  }
})

test('parseWwwAuthenticate extracts Bearer realm, service, and scope parameters', () => {
  assert.deepEqual(
    parseWwwAuthenticate('Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:acme/api:pull"'),
    {
      scheme: 'bearer',
      params: {
        realm: 'https://ghcr.io/token',
        service: 'ghcr.io',
        scope: 'repository:acme/api:pull',
      },
    },
  )
  assert.deepEqual(parseWwwAuthenticate('Basic realm="Registry"'), {
    scheme: 'basic',
    params: { realm: 'Registry' },
  })
})

test('resolveOciImageDigest short-circuits already-pinned digests without calling the network', async () => {
  let called = false
  const result = await resolveOciImageDigest(
    { image: `ghcr.io/Acme/Api@${DIGEST_A}` },
    {
      transport: async () => {
        called = true
        throw new Error('should not contact registry')
      },
    },
  )
  assert.equal(called, false)
  assert.deepEqual(result, {
    image: `ghcr.io/acme/api@${DIGEST_A}`,
    registry: 'ghcr.io',
    repository: 'acme/api',
    digest: DIGEST_A,
    alreadyPinned: true,
  })
})

test('resolveOciImageDigest resolves public GHCR and Docker Hub tags via OCI Bearer token exchange', async () => {
  const seen: RegistryHttpRequest[] = []
  const transport = async (req: RegistryHttpRequest): Promise<RegistryHttpResponse> => {
    seen.push(req)
    if (req.url === 'https://ghcr.io/v2/acme/web/manifests/v1.2' && !req.headers.authorization) {
      return {
        status: 401,
        headers: {
          'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:acme/web:pull"',
        },
        body: Buffer.alloc(0),
      }
    }
    if (req.url === 'https://ghcr.io/token?service=ghcr.io&scope=repository%3Aacme%2Fweb%3Apull') {
      assert.equal(req.headers.authorization, undefined)
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ token: 'anon-ghcr-token' })),
      }
    }
    if (req.url === 'https://ghcr.io/v2/acme/web/manifests/v1.2' && req.headers.authorization === 'Bearer anon-ghcr-token') {
      return {
        status: 200,
        headers: { 'docker-content-digest': DIGEST_A },
        body: Buffer.alloc(0),
      }
    }
    throw new Error(`unexpected request: ${req.method} ${req.url}`)
  }

  const resolved = await resolveOciImageDigest({ image: 'ghcr.io/acme/web:v1.2' }, { transport })
  assert.deepEqual(resolved, {
    image: `ghcr.io/acme/web@${DIGEST_A}`,
    registry: 'ghcr.io',
    repository: 'acme/web',
    tag: 'v1.2',
    digest: DIGEST_A,
    alreadyPinned: false,
  })
  assert.equal(seen.length, 3)

  // Docker Hub official short image maps to registry-1.docker.io/v2/library/nginx.
  const dockerSeen: string[] = []
  const dockerResolved = await resolveOciImageDigest(
    { image: 'nginx:1.27' },
    {
      transport: async (req) => {
        dockerSeen.push(`${req.method} ${req.url}`)
        if (req.url === 'https://registry-1.docker.io/v2/library/nginx/manifests/1.27' && !req.headers.authorization) {
          return {
            status: 401,
            headers: {
              'www-authenticate':
                'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"',
            },
            body: Buffer.alloc(0),
          }
        }
        if (req.url.startsWith('https://auth.docker.io/token?')) {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ access_token: 'docker-anon-token' })),
          }
        }
        return {
          status: 200,
          headers: { 'docker-content-digest': DIGEST_B },
          body: Buffer.alloc(0),
        }
      },
    },
  )
  assert.equal(dockerResolved.image, `docker.io/library/nginx@${DIGEST_B}`)
  assert.equal(dockerResolved.registry, 'docker.io')
  assert.equal(dockerResolved.repository, 'library/nginx')
  assert.equal(dockerSeen[0], 'HEAD https://registry-1.docker.io/v2/library/nginx/manifests/1.27')
})

test('resolveOciImageDigest handles private registry auth, wrong credentials, 404, GET fallback, and unsafe realm SSRF', async () => {
  // 1. Private image without credentials -> 403 forbidden with registry_auth_required (never 401 session logout).
  await assert.rejects(
    () =>
      resolveOciImageDigest(
        { image: 'ghcr.io/private-org/secret:v1' },
        {
          transport: async (req) => {
            if (req.url.includes('/token')) {
              return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ token: 'empty-scope' })) }
            }
            if (!req.headers.authorization) {
              return {
                status: 401,
                headers: {
                  'www-authenticate':
                    'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:private-org/secret:pull"',
                },
                body: Buffer.alloc(0),
              }
            }
            return { status: 401, headers: {}, body: Buffer.alloc(0) }
          },
        },
      ),
    (err: unknown) =>
      err instanceof AppError &&
      err.statusCode === 403 &&
      err.code === 'forbidden' &&
      (err.details as { reason?: string; registry?: string })?.reason === 'registry_auth_required' &&
      (err.details as { registry?: string })?.registry === 'ghcr.io',
  )

  // 2. Private image WITH credentials sends Basic auth to the token realm and succeeds.
  let seenAuthHeader: string | undefined
  const privateResolved = await resolveOciImageDigest(
    { image: 'ghcr.io/private-org/secret:v1', username: 'octocat', password: 'ghp_secret_token' },
    {
      transport: async (req) => {
        if (req.url.includes('/token')) {
          seenAuthHeader = req.headers.authorization
          return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ token: 'scoped-private-token' })) }
        }
        if (!req.headers.authorization) {
          return {
            status: 401,
            headers: {
              'www-authenticate':
                'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:private-org/secret:pull"',
            },
            body: Buffer.alloc(0),
          }
        }
        assert.equal(req.headers.authorization, 'Bearer scoped-private-token')
        return { status: 200, headers: { 'docker-content-digest': DIGEST_A }, body: Buffer.alloc(0) }
      },
    },
  )
  assert.equal(seenAuthHeader, `Basic ${Buffer.from('octocat:ghp_secret_token').toString('base64')}`)
  assert.equal(privateResolved.image, `ghcr.io/private-org/secret@${DIGEST_A}`)

  // 3. Rejected credentials -> 403 forbidden with registry_auth_failed.
  await assert.rejects(
    () =>
      resolveOciImageDigest(
        { image: 'ghcr.io/private-org/secret:v1', username: 'octocat', password: 'wrong' },
        {
          transport: async (req) => {
            if (req.url.includes('/token')) return { status: 403, headers: {}, body: Buffer.alloc(0) }
            return {
              status: 401,
              headers: {
                'www-authenticate':
                  'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:private-org/secret:pull"',
              },
              body: Buffer.alloc(0),
            }
          },
        },
      ),
    (err: unknown) =>
      err instanceof AppError &&
      err.statusCode === 403 &&
      (err.details as { reason?: string })?.reason === 'registry_auth_failed',
  )

  // 4. Missing tag -> 404 not_found.
  await assert.rejects(
    () =>
      resolveOciImageDigest(
        { image: 'quay.io/acme/app:missing' },
        { transport: async () => ({ status: 404, headers: {}, body: Buffer.alloc(0) }) },
      ),
    (err: unknown) => err instanceof AppError && err.statusCode === 404 && err.code === 'not_found',
  )

  // 5. Fallback to GET + body hash when HEAD omits Docker-Content-Digest.
  const manifestBody = Buffer.from('{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json"}')
  const expectedHash = `sha256:${createHash('sha256').update(manifestBody).digest('hex')}`
  const fallbackResolved = await resolveOciImageDigest(
    { image: 'quay.io/acme/app:v2' },
    {
      transport: async (req) => {
        if (req.method === 'HEAD') return { status: 405, headers: {}, body: Buffer.alloc(0) }
        return {
          status: 200,
          headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
          body: manifestBody,
        }
      },
    },
  )
  assert.equal(fallbackResolved.digest, expectedHash)
  assert.equal(fallbackResolved.image, `quay.io/acme/app@${expectedHash}`)

  // 6. Malicious Bearer challenge pointing realm at cloud metadata IP is rejected before calling transport again.
  let calls = 0
  await assert.rejects(
    () =>
      resolveOciImageDigest(
        { image: 'evil.example.com/app:latest' },
        {
          transport: async () => {
            calls += 1
            return {
              status: 401,
              headers: {
                'www-authenticate': 'Bearer realm="http://169.254.169.254/latest/meta-data",service="evil"',
              },
              body: Buffer.alloc(0),
            }
          },
        },
      ),
    (err: unknown) => err instanceof AppError && err.statusCode === 400 && err.code === 'bad_request',
  )
  assert.equal(calls, 1)
})

test('readPublicGitHubRepository resolves non-main default branches and handles 404 and upstream errors', async () => {
  const repo = await readPublicGitHubRepository('expressjs/express', {
    signal: AbortSignal.timeout(5_000),
    fetchImpl: async () =>
      new Response(JSON.stringify({ full_name: 'expressjs/express', default_branch: 'master', private: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  })
  assert.deepEqual(repo, { repository: 'expressjs/express', defaultBranch: 'master' })

  await assert.rejects(
    () =>
      readPublicGitHubRepository('acme/missing', {
        signal: AbortSignal.timeout(5_000),
        fetchImpl: async () => new Response('Not Found', { status: 404 }),
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 404 && err.code === 'not_found',
  )

  await assert.rejects(
    () =>
      readPublicGitHubRepository('acme/rate-limited', {
        signal: AbortSignal.timeout(5_000),
        fetchImpl: async () => new Response('Rate limited', { status: 403 }),
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 502 && err.code === 'upstream_error',
  )
})
