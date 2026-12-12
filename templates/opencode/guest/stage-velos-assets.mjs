/**
 * Build-time Velos asset stager (runs inside `docker build` with Node 24).
 *
 * Reads the single source of truth from `packages/control-plane/src/velos/` and
 * `packages/control-plane/skills/` so baked skills, `/workspace/AGENTS.md`,
 * `/root/.config/opencode/opencode.json`, and `/opt/corevelos/velos/manifest.json`
 * can never drift out of sync with the control plane.
 */
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      try {
        return nextResolve(specifier.slice(0, -3) + '.ts', context)
      } catch {
        // Fall through to default resolution.
      }
    }
    return nextResolve(specifier, context)
  },
})

const srcRoot = resolve(process.argv[2] ?? '/tmp/velos-src')
const opencodeVersion = process.argv[3]
const destRoot = resolve(process.env.VELOS_STAGE_ROOT ?? '/')
const outPath = (guestPath) => resolve(destRoot, guestPath.replace(/^\/+/, ''))
if (!opencodeVersion) {
  console.error('Usage: node stage-velos-assets.mjs <src-root> <opencode-version>')
  process.exit(2)
}

const knowledgeMod = await import(
  pathToFileURL(resolve(srcRoot, 'packages/control-plane/src/velos/knowledge.ts')).href
)
const runtimeMod = await import(
  pathToFileURL(resolve(srcRoot, 'packages/control-plane/src/velos/runtime.ts')).href
)

const { COREVELOS_AGENTS_MD, velosKnowledgeFiles } = knowledgeMod
const { VELOS_RUNTIME_DEFAULTS, VELOS_SERVER_ENV } = runtimeMod

const stagedFiles = [
  ...velosKnowledgeFiles(),
  { path: '/workspace/AGENTS.md', content: COREVELOS_AGENTS_MD },
]

for (const file of stagedFiles) {
  const target = outPath(file.path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, file.content, 'utf8')
  chmodSync(target, file.path.endsWith('.sh') ? 0o755 : 0o644)
}

const defaults = {
  $schema: 'https://opencode.ai/config.json',
  ...VELOS_RUNTIME_DEFAULTS,
  agent: {
    velos: {
      ...VELOS_RUNTIME_DEFAULTS.agent.velos,
      mode: 'primary',
      description: 'Velos Agent — the Corevelos platform coding agent',
    },
  },
}

const opencodeConfigPath = outPath('/root/.config/opencode/opencode.json')
mkdirSync(dirname(opencodeConfigPath), { recursive: true })
writeFileSync(opencodeConfigPath, JSON.stringify(defaults, null, 2) + '\n', 'utf8')
chmodSync(opencodeConfigPath, 0o644)

const manifest = {
  version: 2,
  opencode: opencodeVersion,
  runtimeDefaults: VELOS_RUNTIME_DEFAULTS,
  serverEnv: VELOS_SERVER_ENV,
  files: stagedFiles.map((file) => ({
    path: file.path,
    sha256: createHash('sha256').update(file.content, 'utf8').digest('hex'),
  })),
}

const manifestPath = outPath('/opt/corevelos/velos/manifest.json')
mkdirSync(dirname(manifestPath), { recursive: true })
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
chmodSync(manifestPath, 0o644)

console.log(
  `Staged ${stagedFiles.length} Velos knowledge files + defaults for OpenCode ${opencodeVersion}.`,
)
