import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { parseSkillFrontmatter, MCP_SKILLS_EXTENSION_ID } from '@corevelos/control-plane/mcp/skills.js'
import { velosKnowledgeFiles } from '@corevelos/control-plane/velos/knowledge.js'
import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

function parseMcpBody(body: string): Record<string, any> {
  const trimmed = body.trim()
  if (trimmed.startsWith('{')) return JSON.parse(trimmed)
  // Handle text/event-stream SSE framing if returned
  const dataLines = trimmed
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
  assert.ok(dataLines.length > 0, `Expected JSON or SSE data in MCP response: ${body}`)
  return JSON.parse(dataLines[dataLines.length - 1]!)
}

test('OSS /mcp implements SEP-2640 (io.modelcontextprotocol/skills), exact SHA-256/size/frontmatter parity, and fallback tools', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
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
    const mcpHeaders = {
      authorization: `Bearer ${boot.bootstrapApiKey}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }

    const rpc = async (
      id: number,
      method: string,
      params?: Record<string, unknown>,
      protocolVersion?: string,
    ) => {
      const mcpName =
        protocolVersion && method === 'resources/read' && typeof params?.uri === 'string'
          ? params.uri
          : protocolVersion && method === 'tools/call' && typeof params?.name === 'string'
            ? params.name
            : undefined
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          ...mcpHeaders,
          ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion, 'mcp-method': method } : {}),
          ...(mcpName ? { 'mcp-name': mcpName } : {}),
        },
        payload: { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) },
      })
      assert.equal(res.statusCode, 200, `${method} failed (${res.statusCode}): ${res.body}`)
      return parseMcpBody(res.body)
    }

    // 1. Legacy initialize advertises resources + io.modelcontextprotocol/skills extension (without directoryRead)
    const init = await rpc(1, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'oss-skills-test', version: '1.0.0' },
    })
    assert.ok(init.result?.capabilities?.resources, 'resources capability must be declared')
    assert.deepEqual(init.result?.capabilities?.extensions?.[MCP_SKILLS_EXTENSION_ID], {})
    assert.match(String(init.result?.instructions), /skills\/list/)
    assert.match(String(init.result?.instructions), /list_skills/)

    // 2. Modern 2026-07-28 server/discover also advertises the skills extension
    const MODERN = '2026-07-28'
    const modernMeta = {
      'io.modelcontextprotocol/protocolVersion': MODERN,
      'io.modelcontextprotocol/clientInfo': { name: 'oss-skills-test', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    }
    const discover = await rpc(2, 'server/discover', { _meta: modernMeta }, MODERN)
    assert.deepEqual(discover.result?.capabilities?.extensions?.[MCP_SKILLS_EXTENSION_ID], {})

    // 3. skills/list returns complete manifests with CacheableResult fields
    const listed = await rpc(3, 'skills/list', { _meta: modernMeta }, MODERN)
    assert.equal(listed.result.resultType, 'complete')
    assert.equal(listed.result.ttlMs, 300_000)
    assert.equal(listed.result.cacheScope, 'public')
    assert.ok(Array.isArray(listed.result.skills))
    assert.equal(listed.result.skills.length, 14)
    assert.ok(listed.result.skills.some((s: any) => s.frontmatter.name === 'corevelos'))
    assert.ok(listed.result.skills.some((s: any) => s.frontmatter.name === 'corevelos-ssh'))
    assert.ok(listed.result.skills.some((s: any) => s.frontmatter.name === 'corevelos-databases'))
    assert.ok(listed.result.skills.some((s: any) => s.frontmatter.name === 'corevelos-hosting'))
    assert.ok(listed.result.skills.some((s: any) => s.frontmatter.name === 'corevelos-evals-and-sdks'))
    assert.ok(listed.result.skills.some((s: any) => s.frontmatter.name === 'corevelos-self-hosting'))

    // 4. Verify EXACT byte-size, SHA-256 digest, and verbatim frontmatter parity for EVERY file in EVERY skill
    let reqId = 10
    for (const skill of listed.result.skills) {
      assert.equal(skill.uri, `skill://${skill.frontmatter.name}/SKILL.md`)
      assert.ok(Array.isArray(skill.resources) && skill.resources.length >= 1)
      assert.equal(skill.resources[0].uri, skill.uri)

      for (const resEntry of skill.resources) {
        const readRes = await rpc(reqId++, 'resources/read', { _meta: modernMeta, uri: resEntry.uri }, MODERN)
        const contentItem = readRes.result?.contents?.[0]
        assert.ok(contentItem, `Missing resource contents for ${resEntry.uri}`)
        assert.equal(contentItem.uri, resEntry.uri)
        assert.equal(typeof contentItem.text, 'string')
        const rawBytes = Buffer.from(contentItem.text, 'utf8')
        assert.equal(
          rawBytes.byteLength,
          resEntry.size,
          `Byte size mismatch for ${resEntry.uri}: got ${rawBytes.byteLength}, manifest ${resEntry.size}`,
        )
        const computedDigest = `sha256:${createHash('sha256').update(rawBytes).digest('hex')}`
        assert.equal(
          computedDigest,
          resEntry.digest,
          `SHA-256 mismatch for ${resEntry.uri}: got ${computedDigest}, manifest ${resEntry.digest}`,
        )

        if (resEntry.uri === skill.uri) {
          assert.equal(contentItem.mimeType, 'text/markdown')
          const { frontmatter } = parseSkillFrontmatter(contentItem.text)
          assert.deepEqual(frontmatter, skill.frontmatter, `Frontmatter parity mismatch for ${skill.uri}`)
        }
      }
    }

    // 5. skills/get returns identical manifest for known skill and -32602 for unknown skill
    const got = await rpc(
      reqId++,
      'skills/get',
      {
        _meta: modernMeta,
        uri: 'skill://corevelos-templates/SKILL.md',
      },
      MODERN,
    )
    assert.equal(got.result.resultType, 'complete')
    assert.equal(got.result.ttlMs, 300_000)
    assert.equal(got.result.cacheScope, 'public')
    const fromList = listed.result.skills.find((s: any) => s.uri === 'skill://corevelos-templates/SKILL.md')
    assert.deepEqual(got.result.skill, fromList)

    const missing = await rpc(
      reqId++,
      'skills/get',
      {
        _meta: modernMeta,
        uri: 'skill://does-not-exist/SKILL.md',
      },
      MODERN,
    )
    assert.equal(missing.error?.code, -32602)

    // 6. Fallback tools list_skills & get_skill match canonical content and reject traversal
    const fallbackList = await rpc(
      reqId++,
      'tools/call',
      {
        _meta: modernMeta,
        name: 'list_skills',
        arguments: {},
      },
      MODERN,
    )
    assert.equal(fallbackList.result.isError, undefined)
    const fallbackListData = JSON.parse(fallbackList.result.content[0].text).data
    assert.equal(fallbackListData.skills.length, 14)

    const fallbackGet = await rpc(
      reqId++,
      'tools/call',
      {
        _meta: modernMeta,
        name: 'get_skill',
        arguments: { name: 'corevelos-templates', path: 'scripts/run-step.sh' },
      },
      MODERN,
    )
    assert.equal(fallbackGet.result.isError, undefined)
    const fallbackScript = JSON.parse(fallbackGet.result.content[0].text).data
    const scriptManifest = fromList.resources.find((r: any) => r.uri === 'skill://corevelos-templates/scripts/run-step.sh')
    assert.equal(fallbackScript.size, scriptManifest.size)
    assert.equal(fallbackScript.digest, scriptManifest.digest)
    assert.equal(Buffer.byteLength(fallbackScript.content, 'utf8'), scriptManifest.size)

    const badPath = await rpc(
      reqId++,
      'tools/call',
      {
        _meta: modernMeta,
        name: 'get_skill',
        arguments: { name: 'corevelos', path: '../corevelos-templates/SKILL.md' },
      },
      MODERN,
    )
    assert.equal(badPath.result.isError, true)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('velosKnowledgeFiles stays byte-identical to canonical root skills/', async () => {
  const canonicalRoot = fileURLToPath(new URL('../../../skills/', import.meta.url))
  async function walk(dir: string, prefix = ''): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true })
    const files: string[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) files.push(...(await walk(`${dir}/${entry.name}`, rel)))
      else if (entry.isFile()) files.push(rel)
    }
    return files
  }
  const canonical = (await walk(canonicalRoot)).sort()
  const shipped = velosKnowledgeFiles()
  assert.deepEqual(
    shipped.map((f) => f.path.replace('/workspace/.opencode/skills/', '')).sort(),
    canonical,
  )
  for (const file of shipped) {
    const rel = file.path.replace('/workspace/.opencode/skills/', '')
    assert.equal(file.content, await readFile(`${canonicalRoot}/${rel}`, 'utf8'))
  }
})
