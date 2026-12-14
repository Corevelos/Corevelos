import type { HostedPortSuggestionRequest, HostedSourceDetection } from '@corevelos/contract'
import type { SourceDirectoryEntry } from './github.js'

type Source = HostedPortSuggestionRequest['source']
type ReadFile = (path: string) => Promise<string | undefined>
type ListDirectory = (path: string) => Promise<SourceDirectoryEntry[] | undefined>

const ENV_EXAMPLE_FILES = ['.env.example', '.env.sample', '.env.template', '.env.local.example', '.env.dist', 'example.env']
const WORKSPACE_ROOTS = ['apps', 'packages', 'services']
// Variables the platform owns or that never belong in an app's configuration.
const PLATFORM_KEYS = new Set(['PORT', 'HOST', 'HOSTNAME', 'NODE_ENV', 'PATH', 'HOME'])

/** Ordered by specificity: meta-frameworks before the libraries they build on. */
const NODE_FRAMEWORKS: readonly [dependency: string, id: string, name: string][] = [
  ['next', 'nextjs', 'Next.js'],
  ['nuxt', 'nuxt', 'Nuxt'],
  ['@remix-run/node', 'remix', 'Remix'],
  ['@react-router/dev', 'react-router', 'React Router'],
  ['@sveltejs/kit', 'sveltekit', 'SvelteKit'],
  ['astro', 'astro', 'Astro'],
  ['@tanstack/react-start', 'tanstack-start', 'TanStack Start'],
  ['@nestjs/core', 'nestjs', 'NestJS'],
  ['@angular/core', 'angular', 'Angular'],
  ['gatsby', 'gatsby', 'Gatsby'],
  ['@docusaurus/core', 'docusaurus', 'Docusaurus'],
  ['vite', 'vite', 'Vite'],
  ['hono', 'hono', 'Hono'],
  ['fastify', 'fastify', 'Fastify'],
  ['express', 'express', 'Express'],
  ['koa', 'koa', 'Koa'],
]

const PYTHON_FRAMEWORKS: readonly [pattern: RegExp, id: string, name: string][] = [
  [/^\s*["']?django\b/im, 'django', 'Django'],
  [/^\s*["']?fastapi\b/im, 'fastapi', 'FastAPI'],
  [/^\s*["']?flask\b/im, 'flask', 'Flask'],
  [/^\s*["']?streamlit\b/im, 'streamlit', 'Streamlit'],
  [/^\s*["']?gradio\b/im, 'gradio', 'Gradio'],
]

function objectJson(file: string | undefined): Record<string, unknown> | undefined {
  if (file === undefined) return undefined
  try {
    const data: unknown = JSON.parse(file)
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>
  } catch { /* An invalid manifest provides no evidence. */ }
  return undefined
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

function clip(value: string | undefined, max = 512) {
  const text = value?.replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, max) : undefined
}

/** Declared variable names from a dotenv example file, in file order. */
export function exampleEnvironmentKeys(file: string): string[] {
  const keys: string[] = []
  for (const line of file.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,127})\s*=/.exec(line)
    const key = match?.[1]
    if (key && !PLATFORM_KEYS.has(key) && !key.startsWith('COREVELOS_') && !keys.includes(key)) keys.push(key)
    if (keys.length >= 50) break
  }
  return keys
}

function nodePackageManager(manifest: Record<string, unknown>, names: ReadonlySet<string>) {
  const declared = typeof manifest.packageManager === 'string' ? /^(npm|pnpm|yarn|bun)@/.exec(manifest.packageManager)?.[1] : undefined
  if (declared) return declared
  if (names.has('pnpm-lock.yaml')) return 'pnpm'
  if (names.has('bun.lock') || names.has('bun.lockb')) return 'bun'
  if (names.has('yarn.lock')) return 'yarn'
  return 'npm'
}

function pythonPackageManager(names: ReadonlySet<string>) {
  if (names.has('uv.lock')) return 'uv'
  if (names.has('poetry.lock')) return 'poetry'
  if (names.has('Pipfile') || names.has('Pipfile.lock')) return 'pipenv'
  return 'pip'
}

async function workspaceDirectories(list: ListDirectory, rootNames: ReadonlyMap<string, SourceDirectoryEntry['type']>) {
  const roots = WORKSPACE_ROOTS.filter(name => rootNames.get(name) === 'dir')
  const nested = await Promise.all(roots.map(async root => {
    const entries = await list(root).catch(() => undefined)
    return (entries ?? [])
      .filter(entry => entry.type === 'dir' && !entry.name.startsWith('.'))
      .map(entry => `${root}/${entry.name}`)
  }))
  return nested.flat().slice(0, 24)
}

/**
 * Describes what a repository is (language, framework, package manager, builder)
 * and which variables it expects, for the deploy flow's "Detected" summary.
 * Uses one directory listing plus a handful of small manifests; any failure
 * yields `undefined` so detection can never block a deploy.
 */
export async function detectSource(source: Source, read: ReadFile, list: ListDirectory): Promise<HostedSourceDetection | undefined> {
  const base = source.directory ?? ''
  const at = (path: string) => (base ? `${base}/${path}` : path)
  const entries = await list(base)
  if (!entries) return undefined
  const types = new Map(entries.map(entry => [entry.name, entry.type]))
  const names = new Set(types.keys())
  const has = (name: string) => types.get(name) === 'file' || types.get(name) === 'symlink'

  const dockerfilePath = source.dockerfile ?? 'Dockerfile'
  const hasDockerfile = dockerfilePath.includes('/')
    ? (await read(at(dockerfilePath)).catch(() => undefined)) !== undefined
    : has(dockerfilePath)
  const builder = source.builder === 'auto' ? (hasDockerfile || source.dockerfile ? 'dockerfile' : 'railpack') : source.builder

  const envFile = ENV_EXAMPLE_FILES.find(has)
  const [packageFile, requirements, pyproject, gemfile, envExample, procfile, workspaces] = await Promise.all([
    has('package.json') ? read(at('package.json')).catch(() => undefined) : undefined,
    has('requirements.txt') ? read(at('requirements.txt')).catch(() => undefined) : undefined,
    has('pyproject.toml') ? read(at('pyproject.toml')).catch(() => undefined) : undefined,
    has('Gemfile') ? read(at('Gemfile')).catch(() => undefined) : undefined,
    envFile ? read(at(envFile)).catch(() => undefined) : undefined,
    has('Procfile') ? read(at('Procfile')).catch(() => undefined) : undefined,
    base ? Promise.resolve([]) : workspaceDirectories(list, types),
  ])

  const detection: HostedSourceDetection = {
    builder,
    railpackConfig: has('railpack.json'),
    envKeys: envExample === undefined ? [] : exampleEnvironmentKeys(envExample),
    workspaces,
    ...(envFile && envExample !== undefined ? { envFile } : {}),
  }
  const procfileWeb = procfile?.match(/^[ \t]*web:[ \t]+([^\r\n]+)$/m)?.[1]

  const manifest = objectJson(packageFile)
  if (manifest) {
    const dependencies = { ...stringRecord(manifest.dependencies), ...stringRecord(manifest.devDependencies) }
    const scripts = stringRecord(manifest.scripts)
    const packageManager = nodePackageManager(manifest, names)
    const framework = NODE_FRAMEWORKS.find(([dependency]) => dependency in dependencies)
    const run = (script: string) => (packageManager === 'npm' && script === 'start' ? 'npm start' : `${packageManager} run ${script}`)
    return {
      ...detection,
      language: packageManager === 'bun' ? 'Bun' : 'Node.js',
      packageManager,
      ...(framework ? { framework: { id: framework[1], name: framework[2] } } : {}),
      ...(scripts.build ? { buildCommand: run('build') } : {}),
      ...(scripts.start ? { startCommand: run('start') } : procfileWeb ? { startCommand: clip(procfileWeb)! } : {}),
    }
  }

  const pythonText = [requirements, pyproject].filter((text): text is string => text !== undefined).join('\n')
  if (pythonText || has('Pipfile') || has('uv.lock') || has('main.py') || has('manage.py')) {
    const framework = has('manage.py')
      ? PYTHON_FRAMEWORKS[0]
      : PYTHON_FRAMEWORKS.find(([pattern]) => pattern.test(pythonText))
    return {
      ...detection,
      language: 'Python',
      packageManager: pythonPackageManager(names),
      ...(framework ? { framework: { id: framework[1], name: framework[2] } } : {}),
      ...(procfileWeb ? { startCommand: clip(procfileWeb)! } : {}),
    }
  }

  const simple: [file: string | ((name: string) => boolean), language: string, framework?: [string, string]][] = [
    ['go.mod', 'Go'],
    ['Cargo.toml', 'Rust'],
    ['composer.json', 'PHP', has('artisan') ? ['laravel', 'Laravel'] : undefined],
    ['mix.exs', 'Elixir'],
    ['deno.json', 'Deno'],
    ['deno.jsonc', 'Deno'],
    ['pom.xml', 'Java'],
    ['build.gradle', 'Java'],
    ['build.gradle.kts', 'Java'],
    [name => name.endsWith('.csproj'), '.NET'],
    ['gleam.toml', 'Gleam'],
  ]
  if (gemfile !== undefined) {
    const rails = /^\s*gem\s+['"]rails['"]/m.test(gemfile)
    return { ...detection, language: 'Ruby', ...(rails ? { framework: { id: 'rails', name: 'Rails' } } : {}), ...(procfileWeb ? { startCommand: clip(procfileWeb)! } : {}) }
  }
  for (const [file, language, framework] of simple) {
    const present = typeof file === 'string' ? has(file) : [...names].some(file)
    if (present) {
      return {
        ...detection,
        language,
        ...(framework ? { framework: { id: framework[0], name: framework[1] } } : {}),
        ...(procfileWeb ? { startCommand: clip(procfileWeb)! } : {}),
      }
    }
  }
  if (has('index.html') || has('Staticfile')) return { ...detection, language: 'Static site' }
  if (procfileWeb) return { ...detection, startCommand: clip(procfileWeb)! }
  return detection
}
