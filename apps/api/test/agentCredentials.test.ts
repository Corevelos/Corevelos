/**
 * Agent credential profiles: encryption, per-harness injection mappings,
 * multi-account activation/failover, profile copy semantics, subject isolation
 * and secret non-disclosure, against real PostgreSQL 17.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { AgentHarness } from '@corevelos/contract'
import {
  AgentCredentialCipher,
  AgentCredentialService,
  AppError,
  PgAgentCredentialStore,
  injectForHarness,
  normalizeCredentialAccountInput,
} from '@corevelos/control-plane'
import type { AuthActor } from '@corevelos/control-plane'

import { createOssSchemaDb } from '../src/migrate.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

const userA: AuthActor = { sub: 'cred-user-a', claims: {} }
const userB: AuthActor = { sub: 'cred-user-b', claims: {} }

function jwtWithEmail(email: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none' })}.${encode({ email })}.sig`
}

test('AgentCredentialCipher seals, authenticates and domain-separates secrets', () => {
  const cipher = new AgentCredentialCipher('master-key-one')
  const sealed = cipher.seal(JSON.stringify({ apiKey: 'sk-secret-value' }))
  assert.match(sealed, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  assert.ok(!sealed.includes('sk-secret-value'))
  assert.deepEqual(JSON.parse(cipher.open(sealed)), { apiKey: 'sk-secret-value' })

  const tampered = sealed.slice(0, -2) + (sealed.endsWith('AA') ? 'BB' : 'AA')
  assert.throws(() => cipher.open(tampered))
  const other = new AgentCredentialCipher('master-key-two')
  assert.throws(() => other.open(sealed))
  assert.throws(() => cipher.open('v2.a.b.c'))
})

test('provider normalization and per-harness injection mappings', () => {
  const inject = (
    body: Parameters<typeof normalizeCredentialAccountInput>[0],
    harness: AgentHarness,
  ) => {
    const normalized = normalizeCredentialAccountInput(body)
    return { normalized, injection: injectForHarness(body.credentialId, normalized.secret, normalized.metadata, harness) }
  }

  // Claude subscription: setup token vs credentials.json
  const token = 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123456789'
  const tokenInjected = inject({ credentialId: 'claude-subscription', loginFile: token }, 'claude')
  assert.equal(tokenInjected.injection?.env.CLAUDE_CODE_OAUTH_TOKEN, token)
  assert.equal(tokenInjected.injection?.loginFiles.length, 0)
  assert.ok(tokenInjected.normalized.summary.endsWith(token.slice(-4)))
  assert.ok(!tokenInjected.normalized.summary.includes(token))
  assert.equal(inject({ credentialId: 'claude-subscription', loginFile: token }, 'codex').injection, null)

  const credsJson = JSON.stringify({
    claudeAiOauth: { accessToken: 'access-token-value-long-enough' },
    oauthAccount: { emailAddress: 'pro@example.com' },
  })
  const fileInjected = inject({ credentialId: 'claude-subscription', loginFile: credsJson }, 'claude')
  assert.equal(fileInjected.normalized.summary, 'pro@example.com')
  assert.deepEqual(fileInjected.injection?.loginFiles, [
    { path: '~/.claude/.credentials.json', content: credsJson },
  ])
  assert.deepEqual(fileInjected.injection?.env, {})

  // ChatGPT subscription auth.json -> ~/.codex/auth.json
  const authJson = JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: {
      access_token: 'access',
      refresh_token: 'refresh-token-123456',
      id_token: jwtWithEmail('chatgpt@example.com'),
      account_id: 'acct_123',
    },
  })
  const chatgpt = inject({ credentialId: 'chatgpt-subscription', loginFile: authJson }, 'codex')
  assert.equal(chatgpt.normalized.summary, 'chatgpt@example.com')
  assert.deepEqual(chatgpt.injection?.loginFiles, [{ path: '~/.codex/auth.json', content: authJson }])

  // OpenCode login file
  const opencodeAuth = JSON.stringify({ anthropic: { type: 'api', key: 'x' }, openai: { type: 'oauth' } })
  const opencode = inject({ credentialId: 'opencode-login', loginFile: opencodeAuth }, 'opencode')
  assert.deepEqual(opencode.injection?.loginFiles, [
    { path: '~/.local/share/opencode/auth.json', content: opencodeAuth },
  ])
  assert.match(opencode.normalized.summary, /anthropic, openai/)

  // API keys pass only to their harnesses
  const anthropic = inject({ credentialId: 'anthropic-api-key', apiKey: 'sk-ant-api03-key' }, 'claude')
  assert.deepEqual(anthropic.injection?.env, { ANTHROPIC_API_KEY: 'sk-ant-api03-key' })
  assert.equal(inject({ credentialId: 'anthropic-api-key', apiKey: 'sk-ant-api03-key' }, 'codex').injection, null)
  assert.equal(
    inject({ credentialId: 'openai-api-key', apiKey: 'sk-openai-key' }, 'claude').injection,
    null,
  )
  assert.deepEqual(inject({ credentialId: 'openai-api-key', apiKey: 'sk-openai-key' }, 'codex').injection?.env, {
    OPENAI_API_KEY: 'sk-openai-key',
    CODEX_API_KEY: 'sk-openai-key',
  })
  assert.deepEqual(inject({ credentialId: 'openai-api-key', apiKey: 'sk-openai-key' }, 'opencode').injection?.env, {
    OPENAI_API_KEY: 'sk-openai-key',
  })

  // OpenRouter: Anthropic-compatible for Claude, provider env for OpenCode
  const openrouterClaude = inject({ credentialId: 'openrouter-api-key', apiKey: 'or-key' }, 'claude')
  assert.deepEqual(openrouterClaude.injection?.env, {
    ANTHROPIC_BASE_URL: 'https://openrouter.ai/api',
    ANTHROPIC_AUTH_TOKEN: 'or-key',
  })
  assert.deepEqual(inject({ credentialId: 'openrouter-api-key', apiKey: 'or-key' }, 'opencode').injection?.env, {
    OPENROUTER_API_KEY: 'or-key',
  })

  // DeepSeek: native Anthropic endpoint for Claude, OpenAI-compatible for Codex, DEEPSEEK_API_KEY for OpenCode
  const deepseekClaude = inject({ credentialId: 'deepseek-api-key', apiKey: 'ds-key' }, 'claude')
  assert.deepEqual(deepseekClaude.injection?.env, {
    ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'ds-key',
    ANTHROPIC_MODEL: 'deepseek-chat',
    ANTHROPIC_SMALL_FAST_MODEL: 'deepseek-chat',
  })
  const deepseekCodex = inject(
    { credentialId: 'deepseek-api-key', apiKey: 'ds-key', metadata: { model: 'deepseek-reasoner' } },
    'codex',
  )
  assert.deepEqual(deepseekCodex.injection?.env, {
    OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
    OPENAI_API_KEY: 'ds-key',
    CODEX_API_KEY: 'ds-key',
  })
  assert.deepEqual(deepseekClaude.normalized.metadata, {})
  assert.deepEqual(deepseekCodex.normalized.metadata, { model: 'deepseek-reasoner' })
  assert.deepEqual(inject({ credentialId: 'deepseek-api-key', apiKey: 'ds-key' }, 'opencode').injection?.env, {
    DEEPSEEK_API_KEY: 'ds-key',
  })

  // xAI + Gemini + Mistral + Moonshot
  assert.deepEqual(inject({ credentialId: 'xai-api-key', apiKey: 'xai-key' }, 'codex').injection?.env, {
    OPENAI_BASE_URL: 'https://api.x.ai/v1',
    OPENAI_API_KEY: 'xai-key',
    CODEX_API_KEY: 'xai-key',
  })
  assert.deepEqual(inject({ credentialId: 'xai-api-key', apiKey: 'xai-key' }, 'opencode').injection?.env, {
    XAI_API_KEY: 'xai-key',
  })
  assert.deepEqual(inject({ credentialId: 'gemini-api-key', apiKey: 'gem-key' }, 'opencode').injection?.env, {
    GEMINI_API_KEY: 'gem-key',
    GOOGLE_GENERATIVE_AI_API_KEY: 'gem-key',
  })
  assert.deepEqual(inject({ credentialId: 'mistral-api-key', apiKey: 'mis-key' }, 'opencode').injection?.env, {
    MISTRAL_API_KEY: 'mis-key',
  })
  assert.deepEqual(inject({ credentialId: 'moonshot-api-key', apiKey: 'mk-key' }, 'claude').injection?.env, {
    ANTHROPIC_BASE_URL: 'https://api.moonshot.ai/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'mk-key',
  })
  assert.deepEqual(inject({ credentialId: 'moonshot-api-key', apiKey: 'mk-key' }, 'opencode').injection?.env, {
    MOONSHOT_API_KEY: 'mk-key',
  })

  // AWS Bedrock: key pair and bearer token variants; region required
  const bedrock = inject(
    {
      credentialId: 'aws-bedrock',
      secret: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'bedrock-secret', sessionToken: 'sess' },
      metadata: { region: 'us-east-1' },
    },
    'claude',
  )
  assert.deepEqual(bedrock.injection?.env, {
    AWS_REGION: 'us-east-1',
    CLAUDE_CODE_USE_BEDROCK: '1',
    AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'bedrock-secret',
    AWS_SESSION_TOKEN: 'sess',
  })
  const bearer = inject(
    { credentialId: 'aws-bedrock', secret: { bearerToken: 'bedrock-bearer' }, metadata: { region: 'eu-west-1' } },
    'opencode',
  )
  assert.deepEqual(bearer.injection?.env, {
    AWS_REGION: 'eu-west-1',
    AWS_BEARER_TOKEN_BEDROCK: 'bedrock-bearer',
  })
  assert.throws(() =>
    normalizeCredentialAccountInput({
      credentialId: 'aws-bedrock',
      secret: { accessKeyId: 'a', secretAccessKey: 'b' },
    }),
  )
  assert.throws(() =>
    normalizeCredentialAccountInput({ credentialId: 'aws-bedrock', apiKey: 'b' }),
  )

  // Corevelos AI gateway + custom compatible endpoint require metadata.baseUrl
  assert.throws(() =>
    normalizeCredentialAccountInput({ credentialId: 'corevelos-ai-key', apiKey: 'cv_gateway_key' }),
  )
  const gateway = inject(
    {
      credentialId: 'corevelos-ai-key',
      apiKey: 'cv_gateway_key',
      metadata: { baseUrl: 'https://api.example.com/api/v1/ai/v1/', model: 'gpt-oss' },
    },
    'codex',
  )
  assert.deepEqual(gateway.injection?.env, {
    COREVELOS_AI_BASE_URL: 'https://api.example.com/api/v1/ai/v1',
    COREVELOS_AI_API_KEY: 'cv_gateway_key',
    COREVELOS_AI_MODEL: 'gpt-oss',
  })
  assert.equal(
    injectForHarness('corevelos-ai-key', gateway.normalized.secret, gateway.normalized.metadata, 'claude'),
    null,
  )
  const customClaude = inject(
    { credentialId: 'custom-api-key', apiKey: 'proxy-key', metadata: { baseUrl: 'https://llm.internal/v1' } },
    'claude',
  )
  assert.deepEqual(customClaude.injection?.env, {
    ANTHROPIC_BASE_URL: 'https://llm.internal/v1',
    ANTHROPIC_AUTH_TOKEN: 'proxy-key',
  })
  assert.deepEqual(
    inject({ credentialId: 'custom-api-key', apiKey: 'proxy-key', metadata: { baseUrl: 'https://llm.internal/v1' } }, 'codex')
      .injection?.env,
    {
      OPENAI_BASE_URL: 'https://llm.internal/v1',
      OPENAI_API_KEY: 'proxy-key',
      CODEX_API_KEY: 'proxy-key',
    },
  )

  // GitHub token is auxiliary and maps for every harness; convenience validation rejects misuse
  for (const harness of ['claude', 'codex', 'opencode'] as const) {
    assert.deepEqual(inject({ credentialId: 'github-token', apiKey: 'ghp_token' }, harness).injection?.env, {
      GH_TOKEN: 'ghp_token',
      GITHUB_TOKEN: 'ghp_token',
    })
  }
  assert.throws(() => normalizeCredentialAccountInput({ credentialId: 'anthropic-api-key', loginFile: 'x' }))
  assert.throws(() => normalizeCredentialAccountInput({ credentialId: 'claude-subscription', apiKey: 'x' }))
  assert.throws(() => normalizeCredentialAccountInput({ credentialId: 'claude-subscription', loginFile: 'short' }))
  assert.throws(() =>
    normalizeCredentialAccountInput({ credentialId: 'claude-subscription', loginFile: 'token with spaces inside it' }),
  )
  assert.throws(() =>
    normalizeCredentialAccountInput({ credentialId: 'chatgpt-subscription', loginFile: '{not json' }),
  )
  assert.throws(() =>
    normalizeCredentialAccountInput({ credentialId: 'opencode-login', loginFile: '[]' }),
  )
})

test('credential profiles: activation, failover, copy semantics, isolation and secret-free responses', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  try {
    const cipher = new AgentCredentialCipher('credentials-test-master-key')
    const store = new PgAgentCredentialStore({ db: schema.db })
    const service = new AgentCredentialService({ store, cipher, now: () => 1_700_000_000_000 })

    const ANTHROPIC_KEY = 'sk-ant-api03-first-secret-key-1111'
    const ANTHROPIC_KEY_2 = 'sk-ant-api03-second-secret-key-2222'
    const OPENAI_KEY = 'sk-proj-openai-secret-key-3333'
    const GH_TOKEN = 'ghp_githubsecret4444'
    const CLAUDE_TOKEN = 'sk-ant-oat01-credentials-test-token-555555555555'
    const authJson = JSON.stringify({
      tokens: { access_token: 'a', refresh_token: 'refresh-secret', id_token: jwtWithEmail('dev@example.com') },
    })

    // Default profile is created lazily.
    const initial = await service.listProfiles(userA)
    assert.equal(initial.profiles.length, 1)
    assert.equal(initial.profiles[0]?.isDefault, true)
    assert.equal(initial.profiles[0]?.name, 'default')

    const anthropic1 = await service.addAccount(userA, {
      credentialId: 'anthropic-api-key',
      apiKey: ANTHROPIC_KEY,
    })
    assert.equal(anthropic1.active, true)
    assert.match(anthropic1.summary, /1111$/)
    assert.ok(!JSON.stringify(anthropic1).includes(ANTHROPIC_KEY))
    await service.addAccount(userA, { credentialId: 'openai-api-key', apiKey: OPENAI_KEY })
    const claudeSub = await service.addAccount(userA, {
      credentialId: 'claude-subscription',
      loginFile: CLAUDE_TOKEN,
    })
    assert.equal(claudeSub.active, true)
    assert.ok(!JSON.stringify(claudeSub).includes(CLAUDE_TOKEN))
    const chatgptSub = await service.addAccount(userA, {
      credentialId: 'chatgpt-subscription',
      loginFile: authJson,
    })
    assert.equal(chatgptSub.summary, 'dev@example.com')
    await service.addAccount(userA, { credentialId: 'github-token', apiKey: GH_TOKEN })

    // Claude: subscription wins over the Anthropic API key; GitHub token is auxiliary.
    const claudeInjection = await service.resolveHarnessCredentials(userA, undefined, 'claude')
    assert.deepEqual(claudeInjection.env, {
      CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN,
      GH_TOKEN,
      GITHUB_TOKEN: GH_TOKEN,
    })
    assert.deepEqual(claudeInjection.loginFiles, [])

    // Codex: ChatGPT auth.json login file + auxiliary GitHub env; no Anthropic/OpenAI key bleed-through.
    const codexInjection = await service.resolveHarnessCredentials(userA, undefined, 'codex')
    assert.deepEqual(codexInjection.env, { GH_TOKEN, GITHUB_TOKEN: GH_TOKEN })
    assert.deepEqual(codexInjection.loginFiles, [{ path: '~/.codex/auth.json', content: authJson }])

    // OpenCode: first active primary in priority order (Anthropic API key) + auxiliary GitHub env.
    const opencodeInjection = await service.resolveHarnessCredentials(userA, undefined, 'opencode')
    assert.deepEqual(opencodeInjection.env, {
      ANTHROPIC_API_KEY: ANTHROPIC_KEY,
      GH_TOKEN,
      GITHUB_TOKEN: GH_TOKEN,
    })
    assert.deepEqual(opencodeInjection.loginFiles, [])

    // Unknown profile -> 400; "none" disables profile injection entirely.
    await assert.rejects(
      service.resolveHarnessCredentials(userA, 'does-not-exist', 'claude'),
      (error: unknown) => error instanceof AppError && error.statusCode === 400,
    )
    assert.deepEqual(await service.resolveHarnessCredentials(userA, 'none', 'claude'), {
      env: {},
      loginFiles: [],
    })

    // Second Anthropic account, activated explicitly, deactivates the first.
    const anthropic2 = await service.addAccount(userA, {
      credentialId: 'anthropic-api-key',
      apiKey: ANTHROPIC_KEY_2,
      activate: true,
    })
    assert.equal(anthropic2.active, true)
    const afterSwitch = await service.listAccounts(userA)
    assert.equal(afterSwitch.filter((a) => a.credentialId === 'anthropic-api-key' && a.active).length, 1)
    assert.equal(afterSwitch.find((a) => a.id === anthropic1.id)?.active, false)

    // copyFrom copies API-key/token accounts only, never subscription logins.
    const apisProfile = await service.createProfile(userA, { name: 'apis', copyFrom: 'default' })
    assert.equal(apisProfile.isDefault, false)
    assert.ok(apisProfile.accounts.every((a) => a.credentialId !== 'claude-subscription'))
    assert.ok(apisProfile.accounts.every((a) => a.credentialId !== 'chatgpt-subscription'))
    assert.equal(apisProfile.accounts.filter((a) => a.credentialId === 'anthropic-api-key').length, 2)
    assert.equal(apisProfile.accounts.filter((a) => a.credentialId === 'openai-api-key').length, 1)
    assert.equal(apisProfile.accounts.filter((a) => a.credentialId === 'github-token').length, 1)
    const copiedActiveAnthropic = apisProfile.accounts.find(
      (a) => a.credentialId === 'anthropic-api-key' && a.active,
    )
    assert.equal(copiedActiveAnthropic?.summary.endsWith('2222'), true)

    // Profile without subscription: Claude uses the active Anthropic key.
    const apisClaude = await service.resolveHarnessCredentials(userA, 'apis', 'claude')
    assert.deepEqual(apisClaude.env, {
      ANTHROPIC_API_KEY: ANTHROPIC_KEY_2,
      GH_TOKEN,
      GITHUB_TOKEN: GH_TOKEN,
    })

    // Switch active in 'apis' back to the first key.
    const copiedFirst = apisProfile.accounts.find(
      (a) => a.credentialId === 'anthropic-api-key' && a.summary.endsWith('1111'),
    )
    assert.ok(copiedFirst)
    const activated = await service.activateAccount(userA, copiedFirst.id)
    assert.equal(activated.active, true)
    const switched = await service.resolveHarnessCredentials(userA, 'apis', 'claude')
    assert.equal(switched.env.ANTHROPIC_API_KEY, ANTHROPIC_KEY)

    // Deleting the active account auto-promotes the oldest remaining account for the credential.
    await service.deleteAccount(userA, copiedFirst.id)
    const failover = await service.resolveHarnessCredentials(userA, 'apis', 'claude')
    assert.equal(failover.env.ANTHROPIC_API_KEY, ANTHROPIC_KEY_2)

    // Replace the default profile's Claude subscription with a credentials.json file login.
    const credsJson = JSON.stringify({
      claudeAiOauth: { accessToken: 'creds-access' },
      oauthAccount: { emailAddress: 'pro@example.com' },
    })
    const claudeFileAccount = await service.addAccount(userA, {
      credentialId: 'claude-subscription',
      loginFile: credsJson,
      activate: true,
    })
    assert.equal(claudeFileAccount.summary, 'pro@example.com')
    assert.equal(claudeFileAccount.active, true)
    const fileInjection = await service.resolveHarnessCredentials(userA, 'default', 'claude')
    assert.deepEqual(fileInjection.env, { GH_TOKEN, GITHUB_TOKEN: GH_TOKEN })
    assert.deepEqual(fileInjection.loginFiles, [{ path: '~/.claude/.credentials.json', content: credsJson }])

    // testAccount never returns secret values.
    const tested = await service.testAccount(userA, anthropic1.id)
    assert.equal(tested.ok, true)
    assert.deepEqual(tested.envKeys, ['ANTHROPIC_API_KEY'])
    assert.deepEqual(tested.loginFiles, [])
    assert.ok(!JSON.stringify(tested).includes(ANTHROPIC_KEY))

    // Corrupted envelopes are skipped safely rather than breaking prompts.
    const tamperProfile = await service.createProfile(userA, { name: 'tamper' })
    const tamperAccount = await service.addAccount(userA, {
      profile: tamperProfile.id,
      credentialId: 'anthropic-api-key',
      apiKey: ANTHROPIC_KEY,
    })
    await schema.db.query(
      `UPDATE agent_credential_accounts SET secret_envelope = 'v1.bad.bad.bad' WHERE id = $1`,
      [tamperAccount.id],
    )
    assert.deepEqual(await service.resolveHarnessCredentials(userA, 'tamper', 'claude'), {
      env: {},
      loginFiles: [],
    })
    const tamperTest = await service.testAccount(userA, tamperAccount.id)
    assert.equal(tamperTest.ok, false)

    // Default-profile delete is refused; non-default can be deleted or made default.
    await assert.rejects(
      service.deleteProfile(userA, 'default'),
      (error: unknown) => error instanceof AppError && error.statusCode === 409,
    )
    await assert.rejects(
      service.createProfile(userA, { name: 'apis' }),
      (error: unknown) => error instanceof AppError && error.statusCode === 409,
    )
    await service.deleteProfile(userA, 'tamper')
    await assert.rejects(
      service.getProfile(userA, 'tamper'),
      (error: unknown) => error instanceof AppError && error.statusCode === 404,
    )
    const promoted = await service.setDefaultProfile(userA, apisProfile.id)
    assert.equal(promoted.isDefault, true)
    const profiles = await service.listProfiles(userA)
    assert.equal(profiles.profiles.find((p) => p.name === 'apis')?.isDefault, true)
    assert.equal(profiles.profiles.find((p) => p.name === 'default')?.isDefault, false)
    // Old default is now deletable.
    await service.deleteProfile(userA, 'default')

    // Cross-subject isolation: another workspace cannot read or resolve these profiles/accounts.
    await assert.rejects(
      service.getProfile(userB, apisProfile.id),
      (error: unknown) => error instanceof AppError && error.statusCode === 404,
    )
    await assert.rejects(
      service.activateAccount(userB, anthropic2.id),
      (error: unknown) => error instanceof AppError && error.statusCode === 404,
    )
    await assert.rejects(
      service.deleteAccount(userB, anthropic2.id),
      (error: unknown) => error instanceof AppError && error.statusCode === 404,
    )
    const otherSubject = await service.resolveHarnessCredentials(userB, undefined, 'claude')
    assert.deepEqual(otherSubject, { env: {}, loginFiles: [] })
    const otherProfiles = await service.listProfiles(userB)
    assert.equal(otherProfiles.profiles.length, 1)
    assert.equal(otherProfiles.profiles[0]?.name, 'default')

    // No secret material anywhere in serialized API responses.
    const serialized = JSON.stringify(profiles)
    for (const secret of [ANTHROPIC_KEY, ANTHROPIC_KEY_2, OPENAI_KEY, GH_TOKEN, CLAUDE_TOKEN]) {
      assert.ok(!serialized.includes(secret), 'secret leaked into profile listing')
    }
    const providers = service.listProviders()
    assert.ok(providers.providers.some((p) => p.id === 'claude-subscription' && p.loginRelay))
    assert.ok(providers.providers.some((p) => p.id === 'chatgpt-subscription' && p.loginRelay))
    assert.ok(providers.providers.some((p) => p.id === 'aws-bedrock'))
    // Retrieved profile by name works too.
    const byName = await service.getProfile(userA, 'apis')
    assert.equal(byName.id, apisProfile.id)
  } finally {
    await schema.drop()
  }
})
