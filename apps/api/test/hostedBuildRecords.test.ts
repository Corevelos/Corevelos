import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { HostedReleaseSpecSchema } from '@corevelos/contract'

import { readHostingEnv } from '@corevelos/control-plane/hosting/config.js'
import { mergeBuildAndFailureLog } from '@corevelos/control-plane/hosting/releases.js'
import { redactRuntimeSecrets } from '@corevelos/control-plane/hosting/releaseRunner.js'
import { HostingService } from '@corevelos/control-plane/hosting/service.js'
import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { OSS_LOCAL_SUBJECT_ID } from '../src/localAuthPlugin.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

test('source build records keep 64 KiB logs and expose the last live Railpack package versions', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const cube = await startInMemoryCubeDouble(new InMemorySandboxDriver())
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test', COREVELOS_AUTH_MODE: 'local', DATABASE_URL: TEST_DB_URL, DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl, E2B_API_KEY: 'oss-test-cube-key', PUBLIC_API_URL: 'http://localhost:8787',
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({ config, env, db: schema.db, ownsDb: false, driver: new InMemorySandboxDriver(), cubeApi: cube.client, logger: false })
  const hosting = new HostingService(schema.db, app.projects, readHostingEnv({
    HOSTING_ENABLED: 'true', HOSTING_DOMAIN: 'hosted.example', HOSTING_CONNECT_HOST: 'connect.hosted.example',
    HOSTING_EDGE_TOKEN: randomBytes(32).toString('base64url'), HOSTING_DNS_MODE: 'wildcard', HOSTING_RELEASES_ENABLED: 'true',
  })!)
  try {
    await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const project = await app.projects.getOrCreateDefault('personal', OSS_LOCAL_SUBJECT_ID)
    const actor = { sub: OSS_LOCAL_SUBJECT_ID, claims: {} }
    const service = await hosting.create(actor, { name: 'railpack-app', projectId: project.id, mode: 'worker' })
    const spec = HostedReleaseSpecSchema.parse({ source: { kind: 'template', templateId: 'tpl-base' }, command: ['python3', '-m', 'http.server'] })

    const enqueueSettled = async (status: string, railpack: unknown, activatedAgoMinutes: number | null, builder = 'railpack') => {
      const release = await hosting.releases.enqueue(actor, service.id, randomUUID(), spec)
      await schema.db.query(`UPDATE hosted_releases SET status=$2,railpack_info=$3::jsonb,
          built_image=$4::jsonb,activated_at=CASE WHEN $5::int IS NULL THEN NULL ELSE now()-$5::int*interval '1 minute' END
        WHERE id=$1`, [release.id, status, railpack === null ? null : JSON.stringify(railpack),
        JSON.stringify({ image: `registry.example.com/apps/x@sha256:${'a'.repeat(64)}`, commit: 'b'.repeat(40), builder }),
        activatedAgoMinutes])
      return release
    }

    assert.deepEqual(await hosting.releases.previousRailpackPackages(service.id, randomUUID()), [])
    await enqueueSettled('retired', { providers: ['node'], packages: [{ name: 'node', version: '20.11.0' }] }, 120)
    await enqueueSettled('retired', { providers: ['node'], packages: [{ name: 'node', version: '22.11.0' }, { name: 'pnpm', version: '9.15.0' }] }, 60)
    // Never-live failures and Dockerfile releases are ignored.
    await enqueueSettled('failed', { providers: ['node'], packages: [{ name: 'node', version: '24.0.0' }] }, null)
    await enqueueSettled('retired', { providers: ['node'], packages: [{ name: 'node', version: '23.0.0' }] }, 5, 'dockerfile')
    const current = await enqueueSettled('active', null, 1)
    assert.deepEqual(await hosting.releases.previousRailpackPackages(service.id, current.id),
      [{ name: 'node', version: '22.11.0' }, { name: 'pnpm', version: '9.15.0' }])

    // recordBuild keeps the newest 64 KiB of output, and the column accepts exactly that much.
    await schema.db.query(`UPDATE hosted_releases SET status='retired' WHERE service_id=$1 AND status='active'`, [service.id])
    const building = await hosting.releases.enqueue(actor, service.id, randomUUID(), spec)
    const claimed = (await hosting.releases.claim())!
    assert.equal(claimed.id, building.id)
    const output = 'early-error\n' + 'x'.repeat(70_000) + 'tail-marker'
    assert.equal(await hosting.releases.recordBuild(claimed, 'build', output), true)
    const logs = await hosting.releases.buildLogs(service.id, building.id)
    assert.equal(logs.output.length, 65_536)
    assert.ok(logs.output.endsWith('tail-marker'))
    await assert.rejects(schema.db.query(`UPDATE hosted_releases SET build_log=repeat('y', 65537) WHERE id=$1`, [building.id]),
      /hosted_releases_build_log_check/)

    // Runtime failure logs persist in build_log without overwriting build_phase='complete',
    // preserve the build header + runtime traceback under 64 KiB, and redact raw + base64 secrets.
    await hosting.releases.recordBuild(claimed, 'complete', 'railpack-header\n' + 'b'.repeat(60_000) + '\nbuild-end',
      { image: `registry.example.com/apps/x@sha256:${'d'.repeat(64)}`, commit: 'e'.repeat(40), builder: 'railpack' },
      { providers: ['python'], packages: [{ name: 'python', version: '3.13.18' }] })
    const secret = 'sk_live_SuperSecretToken123'
    const encoded = Buffer.from(secret, 'utf8').toString('base64')
    const redacted = redactRuntimeSecrets(`boom raw=${secret} b64=${encoded} ok=visible`, [secret, 'tiny'])
    assert.equal(redacted, 'boom raw=[REDACTED] b64=[REDACTED] ok=visible')

    const merged = mergeBuildAndFailureLog('railpack-header\n' + 'x'.repeat(60_000) + '\nbuild-end', 'traceback-tail')
    assert.ok(merged.length <= 65_536)
    assert.ok(merged.startsWith('railpack-header'))
    assert.ok(merged.includes('build-end'))
    assert.ok(merged.endsWith('traceback-tail'))

    await hosting.releases.fail(claimed, 'The app did not pass readiness on port 8080 before the deployment deadline.', redacted)
    const afterFail = await hosting.releases.buildLogs(service.id, building.id)
    assert.equal(afterFail.phase, 'complete')
    assert.ok(afterFail.output.length <= 65_536)
    assert.ok(afterFail.output.includes('Runtime startup log'))
    assert.ok(afterFail.output.includes('ok=visible'))
    assert.ok(!afterFail.output.includes(secret))
    assert.ok(!afterFail.output.includes(encoded))

    // Failed release logs must survive past 7 days (10d stays) and expire only after 14d (15d clears).
    await schema.db.query(`UPDATE hosted_releases SET updated_at = now() - interval '10 days' WHERE id = $1`, [building.id])
    await hosting.releases.expireBuildLogs()
    assert.ok((await hosting.releases.buildLogs(service.id, building.id)).output.includes('ok=visible'))
    await schema.db.query(`UPDATE hosted_releases SET updated_at = now() - interval '15 days' WHERE id = $1`, [building.id])
    await hosting.releases.expireBuildLogs()
    assert.equal((await hosting.releases.buildLogs(service.id, building.id)).output, '')
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})
