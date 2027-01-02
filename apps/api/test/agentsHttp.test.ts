/**
 * HTTP surface for agent credentials, guided login sessions, swarms and the
 * in-sandbox agent routes: auth, validation envelopes, secret-free responses,
 * idempotency, event log reads, cancel/delete lifecycle and MCP tool wiring.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

function parseMcpBody(body: string): Record<string, any> {
  const trimmed = body.trim()
  if (trimmed.startsWith('{')) return JSON.parse(trimmed)
  const dataLines = trimmed
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
  assert.ok(dataLines.length > 0, `Expected JSON or SSE data in MCP response: ${body}`)
  return JSON.parse(dataLines[dataLines.length - 1]!)
}

test('agent credentials, login sessions, swarms and agent routes work over HTTP with secret-free responses and MCP tools', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    E2B_DOMAIN: 'sandbox.local.test',
    COREVELOS_DATA_DIR: '',
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({
    config,
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    logger: false,
  })

  try {
    const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    assert.ok(boot.bootstrapApiKey)
    const headers = { authorization: `Bearer ${boot.bootstrapApiKey}` }

    // ── Agent credentials ────────────────────────────────────────────────
    const unauth = await app.inject({ method: 'GET', url: '/api/v1/agent-credentials/providers' })
    assert.equal(unauth.statusCode, 401)

    const providersRes = await app.inject({
      method: 'GET',
      url: '/api/v1/agent-credentials/providers',
      headers,
    })
    assert.equal(providersRes.statusCode, 200, providersRes.body)
    const providers = providersRes.json().providers as Array<Record<string, any>>
    assert.equal(providers.length, 15)
    assert.ok(providers.some((p) => p.id === 'claude-subscription' && p.loginRelay === true))
    assert.ok(providers.some((p) => p.id === 'chatgpt-subscription' && p.loginRelay === true))
    assert.ok(providers.some((p) => p.id === 'aws-bedrock'))
    assert.ok(providers.some((p) => p.id === 'corevelos-ai-key'))

    const profilesRes = await app.inject({
      method: 'GET',
      url: '/api/v1/agent-credentials/profiles',
      headers,
    })
    assert.equal(profilesRes.statusCode, 200)
    const profiles = profilesRes.json().profiles as Array<Record<string, any>>
    assert.equal(profiles.length, 1)
    assert.equal(profiles[0]?.name, 'default')
    assert.equal(profiles[0]?.isDefault, true)
    const defaultProfileId = String(profiles[0]?.id)

    const createProfile = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-credentials/profiles',
      headers,
      payload: { name: 'work' },
    })
    assert.equal(createProfile.statusCode, 201, createProfile.body)
    assert.equal(createProfile.json().name, 'work')
    assert.equal(createProfile.json().isDefault, false)

    const duplicateProfile = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-credentials/profiles',
      headers,
      payload: { name: 'work' },
    })
    assert.equal(duplicateProfile.statusCode, 409)
    assert.equal(duplicateProfile.json().error.code, 'conflict')

    const claudeToken = 'sk-ant-oat01-http-test-token-abcdefghijklmnopqrstuvwxyz'
    const addClaude = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-credentials/accounts',
      headers,
      payload: { profile: 'work', credentialId: 'claude-subscription', loginFile: claudeToken },
    })
    assert.equal(addClaude.statusCode, 201, addClaude.body)
    const claudeAccount = addClaude.json()
    assert.equal(claudeAccount.credentialId, 'claude-subscription')
    assert.equal(claudeAccount.active, true)
    assert.ok(String(claudeAccount.summary).endsWith('wxyz'))
    assert.ok(!addClaude.body.includes(claudeToken))
    assert.equal(claudeAccount.secret, undefined)

    const openaiKey = 'sk-openai-http-secret-9876'
    const addOpenai = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-credentials/accounts',
      headers,
      payload: { credentialId: 'openai-api-key', apiKey: openaiKey },
    })
    assert.equal(addOpenai.statusCode, 201, addOpenai.body)
    assert.ok(!addOpenai.body.includes(openaiKey))
    assert.equal(addOpenai.json().profileId, defaultProfileId)

    const badAdd = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-credentials/accounts',
      headers,
      payload: { credentialId: 'corevelos-ai-key', apiKey: 'cv_key' },
    })
    assert.equal(badAdd.statusCode, 400)
    assert.equal(badAdd.json().error.code, 'bad_request')

    const profileWork = await app.inject({
      method: 'GET',
      url: '/api/v1/agent-credentials/profiles/work',
      headers,
    })
    assert.equal(profileWork.statusCode, 200)
    assert.equal(profileWork.json().accounts.length, 1)
    assert.equal(profileWork.json().accounts[0].credentialId, 'claude-subscription')
    assert.ok(!profileWork.body.includes(claudeToken))

    const accountsList = await app.inject({
      method: 'GET',
      url: '/api/v1/agent-credentials/profiles/work/accounts',
      headers,
    })
    assert.equal(accountsList.statusCode, 200)
    assert.equal(accountsList.json().accounts.length, 1)

    const testAccount = await app.inject({
      method: 'POST',
      url: `/api/v1/agent-credentials/accounts/${String(claudeAccount.id)}/test`,
      headers,
    })
    assert.equal(testAccount.statusCode, 200, testAccount.body)
    assert.equal(testAccount.json().ok, true)
    assert.deepEqual(testAccount.json().envKeys, ['CLAUDE_CODE_OAUTH_TOKEN'])
    assert.ok(!testAccount.body.includes(claudeToken))

    const activate = await app.inject({
      method: 'POST',
      url: `/api/v1/agent-credentials/accounts/${String(claudeAccount.id)}/activate`,
      headers,
    })
    assert.equal(activate.statusCode, 200)
    assert.equal(activate.json().active, true)

    const defaultDelete = await app.inject({
      method: 'DELETE',
      url: '/api/v1/agent-credentials/profiles/default',
      headers,
    })
    assert.equal(defaultDelete.statusCode, 409)

    const makeDefault = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-credentials/profiles/work/default',
      headers,
    })
    assert.equal(makeDefault.statusCode, 200)
    assert.equal(makeDefault.json().isDefault, true)

    const deleteOldDefault = await app.inject({
      method: 'DELETE',
      url: '/api/v1/agent-credentials/profiles/default',
      headers,
    })
    assert.equal(deleteOldDefault.statusCode, 204)

    const missingProfile = await app.inject({
      method: 'GET',
      url: '/api/v1/agent-credentials/profiles/default',
      headers,
    })
    assert.equal(missingProfile.statusCode, 404)

    const missingAccountDelete = await app.inject({
      method: 'DELETE',
      url: '/api/v1/agent-credentials/accounts/acc_doesnotexist000000000000',
      headers,
    })
    assert.equal(missingAccountDelete.statusCode, 404)

    // Guided sign-in without a configured template fails cleanly before provisioning.
    const loginSession = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-credentials/login-sessions',
      headers,
      payload: { credentialId: 'claude-subscription' },
    })
    assert.equal(loginSession.statusCode, 400)
    assert.match(loginSession.json().error.message, /template/i)

    // ── MCP tool wiring ──────────────────────────────────────────────────
    const mcpHeaders = {
      ...headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    let rpcId = 1
    const mcpRpc = async (method: string, params?: Record<string, unknown>) => {
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: mcpHeaders,
        payload: { jsonrpc: '2.0', id: rpcId++, method, ...(params ? { params } : {}) },
      })
      assert.equal(res.statusCode, 200, `${method} failed: ${res.body}`)
      return parseMcpBody(res.body)
    }
    const toolsList = await mcpRpc('tools/list')
    const toolNames = new Set(
      (toolsList.result?.tools as Array<{ name: string }>).map((tool) => tool.name),
    )
    for (const name of [
      'prompt_agent',
      'agent_events',
      'steer_agent',
      'interrupt_agent',
      'create_swarm',
      'swarm_events',
      'cancel_swarm',
      'list_agent_credential_providers',
      'list_agent_credential_profiles',
      'add_agent_credential_account',
      'start_agent_login',
      'submit_agent_login',
    ]) {
      assert.ok(toolNames.has(name), `missing MCP tool ${name}`)
    }
    const mcpProfiles = await mcpRpc('tools/call', {
      name: 'list_agent_credential_profiles',
      arguments: {},
    })
    const mcpProfilesData = JSON.parse(mcpProfiles.result.content[0].text).data
    assert.ok(
      (mcpProfilesData.profiles as Array<{ name: string }>).some((profile) => profile.name === 'work'),
    )
    const mcpCredentialAdd = await mcpRpc('tools/call', {
      name: 'add_agent_credential_account',
      arguments: {
        credentialId: 'github-token',
        apiKey: 'ghp_mcp_secret_token_0000',
      },
    })
    assert.equal(mcpCredentialAdd.result.isError, undefined)
    assert.ok(!JSON.stringify(mcpCredentialAdd).includes('ghp_mcp_secret_token_0000'))

    // ── Agent routes validation / authorization ──────────────────────────
    const badPrompt = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes/sbx_missing/agent/prompts',
      headers,
      payload: {},
    })
    assert.equal(badPrompt.statusCode, 400)

    const missingSandboxPrompt = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes/sbx_missing/agent/prompts',
      headers,
      payload: { prompt: 'hello' },
    })
    assert.equal(missingSandboxPrompt.statusCode, 404)

    const badEventsQuery = await app.inject({
      method: 'GET',
      url: '/api/v1/sandboxes/sbx_missing/agent/events?after=-5',
      headers,
    })
    assert.equal(badEventsQuery.statusCode, 400)

    // ── Swarm routes ─────────────────────────────────────────────────────
    const invalidSwarm = await app.inject({
      method: 'POST',
      url: '/api/v1/swarms',
      headers,
      payload: { template: 'tpl-a', sourceSandboxId: 'sbx-a', tasks: [{ prompt: 'x' }] },
    })
    assert.equal(invalidSwarm.statusCode, 400)

    const missingSource = await app.inject({
      method: 'POST',
      url: '/api/v1/swarms',
      headers,
      payload: { sourceSandboxId: 'sbx_missing', tasks: [{ prompt: 'x' }] },
    })
    assert.equal(missingSource.statusCode, 404)

    const swarmPayload = {
      name: 'http swarm',
      template: 'tpl-test',
      concurrency: 2,
      timeoutSeconds: 600,
      promptTimeoutSeconds: 60,
      tasks: [{ prompt: 'first task' }, { prompt: 'second task', title: 'Second' }],
      idempotencyKey: 'http-swarm-idem-0001',
    }
    const createSwarm = await app.inject({
      method: 'POST',
      url: '/api/v1/swarms',
      headers,
      payload: swarmPayload,
    })
    assert.equal(createSwarm.statusCode, 201, createSwarm.body)
    const swarmDetail = createSwarm.json()
    assert.equal(swarmDetail.swarm.status, 'queued')
    assert.equal(swarmDetail.swarm.mode, 'template')
    assert.equal(swarmDetail.swarm.taskCount, 2)
    assert.equal(swarmDetail.tasks.length, 2)
    assert.equal(swarmDetail.tasks[1].title, 'Second')
    assert.equal(swarmDetail.swarm.cwd, '/workspace')
    assert.equal(swarmDetail.swarm.integrationEnabled, false)
    const swarmId = String(swarmDetail.swarm.id)
    const firstTaskId = String(swarmDetail.tasks[0].id)

    const replaySwarm = await app.inject({
      method: 'POST',
      url: '/api/v1/swarms',
      headers,
      payload: swarmPayload,
    })
    assert.equal(replaySwarm.statusCode, 200)
    assert.equal(replaySwarm.json().swarm.id, swarmId)

    const swarmList = await app.inject({ method: 'GET', url: '/api/v1/swarms', headers })
    assert.equal(swarmList.statusCode, 200)
    assert.equal(swarmList.json().swarms.length, 1)
    assert.equal(swarmList.json().swarms[0].id, swarmId)
    assert.equal(swarmList.json().nextCursor, null)

    const getSwarm = await app.inject({ method: 'GET', url: `/api/v1/swarms/${swarmId}`, headers })
    assert.equal(getSwarm.statusCode, 200)
    assert.equal(getSwarm.json().tasks.length, 2)

    const getTask = await app.inject({
      method: 'GET',
      url: `/api/v1/swarms/${swarmId}/tasks/${firstTaskId}`,
      headers,
    })
    assert.equal(getTask.statusCode, 200)
    assert.equal(getTask.json().status, 'queued')

    const getPatch = await app.inject({
      method: 'GET',
      url: `/api/v1/swarms/${swarmId}/tasks/${firstTaskId}/patch`,
      headers,
    })
    assert.equal(getPatch.statusCode, 200)
    assert.equal(getPatch.json().patch, null)
    assert.equal(getPatch.json().bytes, 0)

    const swarmEvents = await app.inject({
      method: 'GET',
      url: `/api/v1/swarms/${swarmId}/events?waitMs=0`,
      headers,
    })
    assert.equal(swarmEvents.statusCode, 200)
    assert.equal(swarmEvents.json().events.length, 1)
    assert.equal(swarmEvents.json().events[0].type, 'swarm')
    const lastCursor = swarmEvents.json().nextCursor as number
    assert.equal(typeof lastCursor, 'number')

    const swarmEventsAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/swarms/${swarmId}/events?after=${lastCursor}&waitMs=0&types=swarm`,
      headers,
    })
    assert.equal(swarmEventsAfter.statusCode, 200)
    assert.equal(swarmEventsAfter.json().events.length, 0)
    assert.equal(swarmEventsAfter.json().nextCursor, lastCursor)

    const badEventTypes = await app.inject({
      method: 'GET',
      url: `/api/v1/swarms/${swarmId}/events?types=bogus`,
      headers,
    })
    assert.equal(badEventTypes.statusCode, 400)

    const steerQueued = await app.inject({
      method: 'POST',
      url: `/api/v1/swarms/${swarmId}/tasks/${firstTaskId}/steer`,
      headers,
      payload: { prompt: 'redirect' },
    })
    assert.equal(steerQueued.statusCode, 409)

    const interruptQueued = await app.inject({
      method: 'POST',
      url: `/api/v1/swarms/${swarmId}/tasks/${firstTaskId}/interrupt`,
      headers,
    })
    assert.equal(interruptQueued.statusCode, 409)

    const collect = await app.inject({
      method: 'POST',
      url: `/api/v1/swarms/${swarmId}/collect`,
      headers,
    })
    assert.equal(collect.statusCode, 200)
    assert.equal(collect.json().swarm.status, 'queued')

    const cancel = await app.inject({
      method: 'POST',
      url: `/api/v1/swarms/${swarmId}/cancel`,
      headers,
      payload: { killSandboxes: false },
    })
    assert.equal(cancel.statusCode, 200, cancel.body)
    assert.equal(cancel.json().swarm.status, 'cancelled')
    assert.ok(cancel.json().tasks.every((task: { status: string }) => task.status === 'cancelled'))

    const deleteSwarm = await app.inject({
      method: 'DELETE',
      url: `/api/v1/swarms/${swarmId}`,
      headers,
    })
    assert.equal(deleteSwarm.statusCode, 204)

    const getDeleted = await app.inject({ method: 'GET', url: `/api/v1/swarms/${swarmId}`, headers })
    assert.equal(getDeleted.statusCode, 404)

    const deleteMissing = await app.inject({
      method: 'DELETE',
      url: '/api/v1/swarms/swm_doesnotexist000000000000',
      headers,
    })
    assert.equal(deleteMissing.statusCode, 404)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})
