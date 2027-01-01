import { stripLeadingTrailingSlashes, stripTrailingSlashes } from '../text-normalize.js'
import type { HostedPortSuggestionRequest, HostedSourceDetection } from '@corevelos/contract'
import type { SourceDirectoryEntry } from './github.js'

type Source = HostedPortSuggestionRequest['source']
type ReadFile = (path: string) => Promise<string | undefined>
type ListDirectory = (path: string) => Promise<SourceDirectoryEntry[] | undefined>

const ENV_EXAMPLE_FILES = ['.env.example', '.env.sample', '.env.template', '.env.local.example', '.env.dist', 'example.env']
const JS_LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb']
const PYTHON_NESTED_ENTRYPOINTS = ['app/main.py', 'app/app.py', 'src/main.py', 'src/app.py']
const SAFE_WORKSPACE_PKG_NAME = /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/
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

const WORKSPACE_ROOTS = ['apps', 'packages', 'services']

function parsePnpmWorkspacePatterns(file: string): string[] {
  const patterns: string[] = []
  let inPackages = false
  let packagesIndent = 0
  for (const raw of file.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    if (!inPackages) {
      if (/^packages\s*:\s*$/.test(trimmed)) {
        inPackages = true
        packagesIndent = indent
      } else {
        const inline = /^packages\s*:\s*\[(.*)\]\s*$/.exec(trimmed)
        if (inline) {
          return inline[1]!.split(',').map(item => item.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
        }
      }
      continue
    }
    if (indent <= packagesIndent && !trimmed.startsWith('-')) break
    if (trimmed.startsWith('-')) {
      let value = trimmed.slice(1).trim()
      if (value.startsWith('"') || value.startsWith("'")) {
        const end = value.indexOf(value[0]!, 1)
        value = end > 0 ? value.slice(1, end) : value.slice(1)
      } else {
        value = value.split('#', 1)[0]!.trim()
      }
      if (value) patterns.push(value)
    }
  }
  return patterns
}

function globMatchesWorkspace(relPath: string, rawPattern: string): boolean {
  const norm = stripLeadingTrailingSlashes(rawPattern.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
  if (!norm) return false
  if (norm.endsWith('/**')) {
    const prefix = stripTrailingSlashes(norm.slice(0, -3))
    return relPath === prefix || relPath.startsWith(`${prefix}/`)
  }
  const escaped = norm
    .split('**/')
    .map(part => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]'))
    .join('(?:.*/)?')
  return new RegExp(`^${escaped}$`).test(relPath)
}

function matchesWorkspacePatterns(relPath: string, patterns: readonly string[]): boolean {
  let matched = false
  for (const raw of patterns) {
    const trimmed = raw.trim()
    const negated = trimmed.startsWith('!')
    const pattern = negated ? trimmed.slice(1) : trimmed
    if (globMatchesWorkspace(relPath, pattern)) matched = !negated
  }
  return matched
}

function workspaceHasTurbo(rootNames: ReadonlySet<string>, rootManifest: Record<string, unknown>, memberManifest: Record<string, unknown>) {
  if (!rootNames.has('turbo.json')) return false
  for (const manifest of [rootManifest, memberManifest]) {
    const deps = { ...stringRecord(manifest.dependencies), ...stringRecord(manifest.devDependencies) }
    if ('turbo' in deps) return true
  }
  return false
}

export async function detectNestedPythonStartCommand(at: (path: string) => string, read: ReadFile, pythonText: string): Promise<string | undefined> {
  const wantsUvicorn = /\buvicorn\b/i.test(pythonText) && /\b(?:fastapi|starlette|litestar|python-fasthtml)\b/i.test(pythonText)
  const wantsGunicorn = /\bgunicorn\b/i.test(pythonText) && /\bflask\b/i.test(pythonText)
  if (!wantsUvicorn && !wantsGunicorn) return undefined
  const files = await Promise.all(PYTHON_NESTED_ENTRYPOINTS.map(async rel => ({
    rel,
    content: await read(at(rel)).catch(() => undefined),
  })))
  const matches: string[] = []
  const pattern = wantsUvicorn
    ? /^(?:app|application)\s*(?::[^=\n]+)?=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)?(?:FastAPI|Starlette|Litestar|FastHTML)\s*\(/m
    : /^(?:app|application)\s*(?::[^=\n]+)?=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)?Flask\s*\(/m
  for (const { rel, content } of files) {
    if (!content) continue
    const match = pattern.exec(content)
    if (!match) continue
    const symbol = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(match[0])?.[1] ?? 'app'
    const module = rel.slice(0, -3).replaceAll('/', '.')
    matches.push(
      wantsUvicorn
        ? `uvicorn ${module}:${symbol} --host 0.0.0.0 --port \${PORT:-8000}`
        : `gunicorn ${module}:${symbol} --bind 0.0.0.0:\${PORT:-8000}`,
    )
  }
  return matches.length === 1 ? matches[0] : undefined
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
    let packageManager = nodePackageManager(manifest, names)
    let buildCommand = scripts.build
      ? (packageManager === 'npm' ? 'npm run build' : `${packageManager} run build`)
      : undefined
    let startCommand = scripts.start
      ? (packageManager === 'npm' ? 'npm start' : `${packageManager} run start`)
      : (procfileWeb ? clip(procfileWeb)! : undefined)

    // When a JS package inside a monorepo has no own lockfile or Dockerfile,
    // reflect the root workspace's package manager and scoped build/start commands.
    if (base && builder !== 'dockerfile' && !JS_LOCKFILES.some(has) && !has('pnpm-workspace.yaml')) {
      const [rootEntries, rootPkgFile, rootPnpmWs] = await Promise.all([
        list('').catch(() => undefined),
        read('package.json').catch(() => undefined),
        read('pnpm-workspace.yaml').catch(() => undefined),
      ])
      const rootNames = new Set((rootEntries ?? []).map(entry => entry.name))
      const rootManifest = objectJson(rootPkgFile) ?? {}
      const patterns = rootPnpmWs !== undefined
        ? parsePnpmWorkspacePatterns(rootPnpmWs)
        : Array.isArray(rootManifest.workspaces)
          ? rootManifest.workspaces.filter((item): item is string => typeof item === 'string')
          : rootManifest.workspaces && typeof rootManifest.workspaces === 'object' && Array.isArray((rootManifest.workspaces as { packages?: unknown }).packages)
            ? ((rootManifest.workspaces as { packages: unknown[] }).packages).filter((item): item is string => typeof item === 'string')
            : []
      if (patterns.length && matchesWorkspacePatterns(base, patterns)) {
        packageManager = nodePackageManager(rootManifest, rootNames)
        const rawName = typeof manifest.name === 'string' ? manifest.name : undefined
        const pkgName = rawName && SAFE_WORKSPACE_PKG_NAME.test(rawName) ? rawName : undefined
        const useTurbo = Boolean(pkgName) && workspaceHasTurbo(rootNames, rootManifest, manifest)
        if (scripts.build) {
          if (useTurbo) {
            const turboExec = packageManager === 'pnpm' ? 'pnpm exec turbo'
              : packageManager === 'yarn' ? 'yarn turbo'
                : packageManager === 'bun' ? 'bunx turbo'
                  : 'npx turbo'
            buildCommand = `${turboExec} run build --filter=${pkgName}...`
          } else if (packageManager === 'pnpm') {
            buildCommand = pkgName ? `pnpm --filter ${pkgName} build` : undefined
          } else if (packageManager === 'yarn') {
            buildCommand = pkgName ? `yarn workspace ${pkgName} build` : undefined
          } else if (packageManager === 'bun') {
            buildCommand = `bun --cwd ${base} run build`
          } else {
            buildCommand = `npm --workspace=${base} run build`
          }
        }
        if (scripts.start) {
          if (packageManager === 'pnpm') {
            startCommand = pkgName ? `pnpm --filter ${pkgName} start` : undefined
          } else if (packageManager === 'yarn') {
            startCommand = pkgName ? `yarn workspace ${pkgName} start` : undefined
          } else if (packageManager === 'bun') {
            startCommand = `bun --cwd ${base} run start`
          } else {
            startCommand = `npm --workspace=${base} run start`
          }
        }
      }
    }

    const framework = NODE_FRAMEWORKS.find(([dependency]) => dependency in dependencies)
    return {
      ...detection,
      language: packageManager === 'bun' ? 'Bun' : 'Node.js',
      packageManager,
      ...(framework ? { framework: { id: framework[1], name: framework[2] } } : {}),
      ...(buildCommand ? { buildCommand } : {}),
      ...(startCommand ? { startCommand } : {}),
    }
  }

  const pythonText = [requirements, pyproject].filter((text): text is string => text !== undefined).join('\n')
  if (pythonText || has('Pipfile') || has('uv.lock') || has('main.py') || has('manage.py')) {
    const framework = has('manage.py')
      ? PYTHON_FRAMEWORKS[0]
      : PYTHON_FRAMEWORKS.find(([pattern]) => pattern.test(pythonText))
    const nestedStart = !procfileWeb && !has('main.py') && !has('app.py') && !has('manage.py')
      ? await detectNestedPythonStartCommand(at, read, pythonText)
      : undefined
    const inferredStart = procfileWeb ? clip(procfileWeb)! : nestedStart
    return {
      ...detection,
      language: 'Python',
      packageManager: pythonPackageManager(names),
      ...(framework ? { framework: { id: framework[1], name: framework[2] } } : {}),
      ...(inferredStart ? { startCommand: inferredStart } : {}),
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
