import assert from 'node:assert/strict'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'

import type { Db } from '@corevelos/control-plane/db/pool.js'
import {
  allowedTokenUri, GoogleAccessTokenSource, GoogleTokenError, isGoogleRegistryHost, parseGoogleServiceAccount,
} from '@corevelos/control-plane/hosting/googleToken.js'
import { HostedRegistryCredentials } from '@corevelos/control-plane/hosting/registry.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const keyJson = JSON.stringify({
  type: 'service_account',
  client_email: 'builder@example-project.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  private_key_id: 'test-key-id',
  token_uri: 'https://oauth2.googleapis.com/token',
})

type Call = { url: string, body: URLSearchParams, init: RequestInit }

function tokenFetch(calls: Call[], tokens: string[], expiresIn = 3599) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: new URLSearchParams(String(init?.body)), init: init! })
    return new Response(JSON.stringify({ access_token: tokens[calls.length - 1] ?? 'ya29.extra', expires_in: expiresIn, token_type: 'Bearer' }),
      { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

// The platform-credential path never finds a per-service row.
const emptyDb = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Db
const namespace = 'us-central1-docker.pkg.dev/example-project/builds'
const serviceId = 'svc_abc123'
const image = `${namespace}/svc-abc123:release`

function decodeAuth(config: { auths: Record<string, { auth: string }> }, registry: string) {
  return Buffer.from(config.auths[registry]!.auth, 'base64').toString('utf8')
}

test('Google registry host detection', () => {
  assert.equal(isGoogleRegistryHost('us-central1-docker.pkg.dev'), true)
  assert.equal(isGoogleRegistryHost('europe-docker.pkg.dev'), true)
  assert.equal(isGoogleRegistryHost('gcr.io'), true)
  assert.equal(isGoogleRegistryHost('eu.gcr.io'), true)
  assert.equal(isGoogleRegistryHost('ghcr.io'), false)
  assert.equal(isGoogleRegistryHost('docker.pkg.dev.evil.test'), false)
  assert.equal(isGoogleRegistryHost('registry.example.com'), false)
})

test('token_uri must be an HTTPS googleapis.com endpoint', () => {
  assert.equal(allowedTokenUri(undefined), 'https://oauth2.googleapis.com/token')
  assert.equal(allowedTokenUri('https://oauth2.googleapis.com/token'), 'https://oauth2.googleapis.com/token')
  assert.equal(allowedTokenUri('https://sts.googleapis.com/v1/token'), 'https://sts.googleapis.com/v1/token')
  for (const bad of ['http://oauth2.googleapis.com/token', 'https://evil.test/token', 'https://googleapis.com.evil.test/x',
    'https://user:pass@oauth2.googleapis.com/token', 'https://oauth2.googleapis.com:8443/token', 'not a url']) {
    assert.throws(() => allowedTokenUri(bad), GoogleTokenError, bad)
  }
  assert.throws(() => parseGoogleServiceAccount('_json_key', JSON.stringify({ ...JSON.parse(keyJson), token_uri: 'https://evil.test/token' })),
    GoogleTokenError)
})

test('mints an RS256 JWT-bearer assertion with Google claims and caches the access token', async () => {
  const calls: Call[] = []
  let now = Date.UTC(2026, 11, 10, 12, 0, 0)
  const key = parseGoogleServiceAccount('_json_key_base64', Buffer.from(keyJson).toString('base64'))!
  const source = new GoogleAccessTokenSource(key, { fetchImpl: tokenFetch(calls, ['ya29.first', 'ya29.second']), now: () => now })

  const [first, concurrent] = await Promise.all([source.token(), source.token()])
  assert.equal(first, 'ya29.first')
  assert.equal(concurrent, 'ya29.first')
  assert.equal(calls.length, 1, 'concurrent callers share one mint')

  const call = calls[0]!
  assert.equal(call.url, 'https://oauth2.googleapis.com/token')
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.redirect, 'error')
  assert.ok(call.init.signal, 'token requests carry a timeout signal')
  assert.equal(call.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer')
  const [header, claims, signature] = call.body.get('assertion')!.split('.')
  assert.deepEqual(JSON.parse(Buffer.from(header!, 'base64url').toString()), { alg: 'RS256', typ: 'JWT', kid: 'test-key-id' })
  const payload = JSON.parse(Buffer.from(claims!, 'base64url').toString())
  const issuedAt = Math.floor(now / 1000)
  assert.deepEqual(payload, {
    iss: 'builder@example-project.iam.gserviceaccount.com',
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token',
    iat: issuedAt, exp: issuedAt + 3600,
  })
  assert.ok(payload.exp - payload.iat <= 3600)
  const verifier = createVerify('RSA-SHA256')
  verifier.update(`${header}.${claims}`)
  assert.equal(verifier.verify(publicKey, signature!, 'base64url'), true, 'assertion signature verifies with the public key')

  now += 50 * 60 * 1000
  assert.equal(await source.token(), 'ya29.first', 'token is reused until five minutes before expiry')
  assert.equal(calls.length, 1)
  now += 6 * 60 * 1000
  assert.equal(await source.token(), 'ya29.second', 'token is refreshed near expiry')
  assert.equal(calls.length, 2)
})

test('token minting failures surface without leaking key material', async () => {
  const key = parseGoogleServiceAccount('_json_key', keyJson)!
  const rejecting = new GoogleAccessTokenSource(key, {
    fetchImpl: (async () => new Response('{"error":"invalid_grant"}', { status: 400 })) as typeof fetch,
  })
  await assert.rejects(rejecting.token(), (error: Error) => error instanceof GoogleTokenError &&
    error.message.includes('HTTP 400') && !error.message.includes('PRIVATE KEY'))
  const offline = new GoogleAccessTokenSource(key, { fetchImpl: (async () => { throw new TypeError('fetch failed') }) as typeof fetch })
  await assert.rejects(offline.token(), GoogleTokenError)
  const malformed = new GoogleAccessTokenSource(key, {
    fetchImpl: (async () => new Response('{"access_token":"has space"}', { status: 200 })) as typeof fetch,
  })
  await assert.rejects(malformed.token(), GoogleTokenError)
  assert.throws(() => parseGoogleServiceAccount('_json_key', '{"client_email":"x"}'), GoogleTokenError)
  assert.equal(parseGoogleServiceAccount('robot$builder', 'secret'), undefined)
})

test('platform registry credentials hand guests a short-lived oauth2accesstoken instead of the JSON key', async () => {
  const calls: Call[] = []
  const registries = new HostedRegistryCredentials(emptyDb, undefined,
    { namespace, username: '_json_key_base64', password: Buffer.from(keyJson).toString('base64') },
    { fetchImpl: tokenFetch(calls, ['ya29.platform']) })
  const config = await registries.dockerConfig(serviceId, image)
  assert.equal(decodeAuth(config, 'us-central1-docker.pkg.dev'), 'oauth2accesstoken:ya29.platform')
  assert.ok(!JSON.stringify(config).includes(Buffer.from(keyJson).toString('base64')))
  await registries.dockerConfig(serviceId, image)
  assert.equal(calls.length, 1, 'cached token is reused across builds')

  const raw = new HostedRegistryCredentials(emptyDb, undefined, { namespace, username: '_json_key', password: keyJson },
    { fetchImpl: tokenFetch([], ['ya29.raw']) })
  assert.equal(decodeAuth(await raw.dockerConfig(serviceId, image), 'us-central1-docker.pkg.dev'), 'oauth2accesstoken:ya29.raw')

  // Other services' repositories never receive platform credentials.
  assert.deepEqual(await registries.dockerConfig(serviceId, `${namespace}/svc-other1:x`), { auths: {} })
})

test('non-Google platform credentials pass through unchanged and never call Google', async () => {
  const calls: Call[] = []
  const registries = new HostedRegistryCredentials(emptyDb, undefined,
    { namespace: 'registry.example.com/builds', username: 'robot', password: 'token-value' },
    { fetchImpl: tokenFetch(calls, []) })
  const config = await registries.dockerConfig(serviceId, 'registry.example.com/builds/svc-abc123:release')
  assert.equal(decodeAuth(config, 'registry.example.com'), 'robot:token-value')
  // A `_json_key` username on a non-Google registry is also left as-is.
  const other = new HostedRegistryCredentials(emptyDb, undefined,
    { namespace: 'registry.example.com/builds', username: '_json_key', password: keyJson }, { fetchImpl: tokenFetch(calls, []) })
  assert.equal(decodeAuth(await other.dockerConfig(serviceId, 'registry.example.com/builds/svc-abc123:release'), 'registry.example.com'),
    `_json_key:${keyJson}`)
  assert.equal(calls.length, 0)
})

test('token failures for platform credentials become upstream errors', async () => {
  const registries = new HostedRegistryCredentials(emptyDb, undefined, { namespace, username: '_json_key', password: keyJson },
    { fetchImpl: (async () => new Response('nope', { status: 503 })) as typeof fetch })
  await assert.rejects(registries.dockerConfig(serviceId, image), (error: Error & { statusCode?: number }) =>
    error.statusCode === 503 && !error.message.includes('PRIVATE KEY'))
})
