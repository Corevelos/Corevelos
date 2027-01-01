import { DockerContextPathSchema, type HostedPortSuggestion, type HostedPortSuggestionRequest } from '@corevelos/contract'
import { nodeServerPort } from './nodeServerPort.js'
import { detectNestedPythonStartCommand } from './sourceDetect.js'

type Source = HostedPortSuggestionRequest['source']
type ReadFile = (path: string) => Promise<string | undefined>
type Command = string | readonly string[]
const unknownPort = { kind: 'unknown', port: null } as const

function portNumber(value: string) {
  const port = /^\d{1,5}$/.test(value) ? Number(value) : 0
  return port >= 1 && port <= 65535 ? port : undefined
}

function shellArguments(script: string) {
  // Recognize a single simple command. Expansion, pipelines and shell control
  // flow outside a PORT parameter make the effective listener ambiguous.
  const args: string[] = []
  const token = /\s+|'([^'\n]*)'|"([^"\n]*)"|([^\s'"]+)/gy
  const trimmedScript = script.trim()
  let command = trimmedScript
  if (command.endsWith('2>&1')) {
    const beforeRedirect = command.slice(0, -4)
    const previous = beforeRedirect.at(-1) ?? ''
    if (previous !== '' && previous.trim() === '') command = beforeRedirect.trimEnd()
  }
  let argument: string | undefined
  while (token.lastIndex < command.length) {
    const part = token.exec(command)
    if (!part) return undefined
    const value = part[1] ?? part[2] ?? part[3]
    if (value === undefined) {
      if (argument !== undefined) args.push(argument)
      argument = undefined
      continue
    }
    if (argument === undefined && part[3]?.startsWith('#')) break
    const literal = value.replace(/\$(?:PORT\b|\{PORT(?::-\d+)?\})/g, '')
    if (/[;&|<>\\\x60$*?]/.test(literal) || (part[1] !== undefined && literal !== value)) return undefined
    argument = (argument ?? '') + value
  }
  if (argument !== undefined) args.push(argument)
  return args
}

function commandPort(command: Command, allowShell = true): HostedPortSuggestion | undefined {
  let args = typeof command === 'string' ? (allowShell ? shellArguments(command) : undefined) : [...command]
  if (!args?.length) return undefined
  let expandsPort = typeof command === 'string'
  if (/^(?:.*\/)?(?:sh|bash)$/.test(args[0]!) && ['-c', '-ec', '-lc'].includes(args[1] ?? '')) {
    args = shellArguments(args[2] ?? '')
    if (!args?.length) return undefined
    expandsPort = true
  }
  if (expandsPort && args[0] === 'exec') args.shift()
  if (/^(?:.*\/)?python(?:3(?:\.\d+)?)?$/.test(args[0] ?? '') && args[1] === '-m') args = args.slice(2)
  const program = args.shift()?.split('/').at(-1)
  let flag: RegExp
  switch (program) {
    case 'uvicorn': case 'flask': case 'fastapi': case 'vite':
      flag = /^--port(?:=(.*))?$/
      break
    case 'next': case 'http-server':
      flag = /^(?:--port|-p)(?:=(.*))?$/
      break
    case 'serve':
      flag = /^(?:--listen|-l)(?:=(.*))?$/
      break
    case 'gunicorn': case 'hypercorn':
      flag = /^(?:--bind|-b)(?:=(.*))?$/
      break
    default:
      return undefined
  }
  const ports = new Map<string, HostedPortSuggestion>()
  for (let index = 0; index < args.length && args[index] !== '--'; index++) {
    const match = flag.exec(args[index]!)
    if (!match) continue
    const value = match[1] ?? args[++index] ?? ''
    const address = program === 'serve' || program === 'gunicorn' || program === 'hypercorn'
      ? /^(?:tcp:\/\/)?(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])?:(.+)$/.exec(value)?.[1] ?? value
      : value
    const fixed = portNumber(address)
    const variable = /^\$(?:PORT|\{PORT(?::-(\d+))?\})$/.exec(address)
    if (fixed !== undefined) ports.set('fixed:' + fixed, { kind: 'command', port: fixed })
    else if (expandsPort && variable) {
      const port = portNumber(variable[1] ?? '3000')
      if (port === undefined) return unknownPort
      ports.set('environment:' + port, { kind: 'environment', port })
    } else return unknownPort
  }
  return ports.size > 1 ? unknownPort : ports.values().next().value
}

function dockerCommand(value: string): Command | undefined {
  if (!value.startsWith('[')) return value
  try {
    const args: unknown = JSON.parse(value)
    if (Array.isArray(args) && args.every(arg => typeof arg === 'string')) return args
  } catch { /* Invalid or extended Dockerfile syntax is left to the builder. */ }
  return undefined
}

function dockerPort(file: string, override?: readonly string[]): HostedPortSuggestion {
  type Stage = { exposed: Set<number>, command?: Command, entrypoint?: Command, hasCommand?: boolean, customShell?: boolean }
  const stages = new Map<string, Stage>()
  let stage: Stage | undefined
  let continuation = ''
  for (const raw of file.split(/\r?\n/)) {
    const line = raw.trim()
    if (/^#\s*escape\s*=\s*\x60/i.test(line)) return unknownPort
    if (!line || line.startsWith('#')) continue
    if (line.endsWith('\\')) {
      continuation += line.slice(0, -1)
      continue
    }
    const instruction = /^([a-z]+)\s+(.+)$/i.exec(continuation + line)
    continuation = ''
    if (!instruction) continue
    const name = instruction[1]!.toUpperCase()
    const value = instruction[2]!
    // Heredoc contents can look exactly like Dockerfile instructions.
    if (['RUN', 'COPY', 'ADD'].includes(name) && value.includes('<<')) return unknownPort
    if (name === 'FROM') {
      const parts = value.split(/\s+/).filter(part => !part.startsWith('--'))
      const base = stages.get(parts[0]?.toLowerCase() ?? '')
      stage = { ...base, exposed: new Set(base?.exposed), hasCommand: false }
      if (parts[1]?.toLowerCase() === 'as' && parts[2]) stages.set(parts[2].toLowerCase(), stage)
    } else if (stage && name === 'CMD') {
      stage.command = dockerCommand(value)
      stage.hasCommand = true
    } else if (stage && name === 'ENTRYPOINT') {
      stage.entrypoint = dockerCommand(value)
      if (!stage.hasCommand) stage.command = undefined
    } else if (stage && name === 'SHELL') {
      stage.customShell = true
    } else if (stage && name === 'EXPOSE') {
      for (const item of value.split(/\s+/)) {
        const port = portNumber(item.replace(/\/tcp$/i, ''))
        if (port !== undefined) stage.exposed.add(port)
        else if (!/^\d{1,5}\/udp$/i.test(item)) stage.exposed.add(0)
      }
    }
  }
  if (!stage || continuation) return unknownPort
  const { entrypoint, command, customShell, exposed } = stage
  const args = override ?? command
  // Shell-form ENTRYPOINT ignores CMD. An exec-form ENTRYPOINT uses CMD as its arguments.
  const start = typeof entrypoint === 'string' ? entrypoint
    : entrypoint?.length ? [...entrypoint, ...(typeof args === 'string' ? [] : (args ?? []))] : args
  const explicit = start && commandPort(start, !customShell)
  if (explicit) return explicit
  const [port] = exposed
  return !override && exposed.size === 1 && port ? { kind: 'expose', port } : unknownPort
}

function objectJson(file: string): Record<string, unknown> | undefined {
  try {
    const data: unknown = JSON.parse(file)
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>
  } catch { /* An invalid configuration supplies no hint. */ }
}

const defaultCaddyPort = async (read: ReadFile): Promise<HostedPortSuggestion> => {
  // Both pinned Railpack Caddy templates use :{$PORT:80}. A custom one
  // may route more than one listener or use a different port.
  const files = await Promise.all([read('Caddyfile.template'), read('Caddyfile')])
  return files.every(file => file === undefined) ? { kind: 'environment', port: 80 } : unknownPort
}

async function railpackCommandPort(start: string, read: ReadFile): Promise<HostedPortSuggestion> {
  const configured = commandPort(start)
  if (configured) return configured
  const args = shellArguments(start)
  if (args?.length === 2 && args[0]?.split('/').at(-1) === 'next' && args[1] === 'start') {
    return { kind: 'environment', port: 3000 }
  }
  if (args?.length === 2 && (args[0] === 'node' || args[0] === 'bun')) {
    const path = DockerContextPathSchema.safeParse(args[1]?.replace(/^\.\//, ''))
    if (path.success && /\.(?:cjs|mjs|js|ts)$/.test(path.data)) {
      const file = await read(path.data)
      if (file !== undefined) return nodeServerPort(file)
    }
  }
  return unknownPort
}

async function railpackPort(read: ReadFile, override?: readonly string[]): Promise<HostedPortSuggestion> {
  if (override) return commandPort(override) ?? unknownPort
  const configFile = await read('railpack.json')
  const config = configFile === undefined ? {} : objectJson(configFile)
  if (!config) return unknownPort
  const deploy = config.deploy as { startCommand?: unknown } | undefined
  const provider = typeof config.provider === 'string' ? config.provider.toLowerCase() : undefined
  let start = typeof deploy?.startCommand === 'string' ? deploy.startCommand.trim() : undefined
  if (!start) {
    const procfile = await read('Procfile')
    if (procfile !== undefined) {
      const processes = [...procfile.matchAll(/^[ \t]*([\w-]+):[ \t]+([^\r\n]+)$/gm)]
      start = processes.find(item => item[1] === 'web')?.[2]?.trim() ?? (processes.length === 1 ? processes[0]?.[2]?.trim() : undefined)
      if (!start) return unknownPort
    }
  }
  const delegation = /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+([\w:-]+)|(start))$/.exec(start ?? '')
  if (start && !delegation) return railpackCommandPort(start, read)
  if (provider === 'staticfile') return defaultCaddyPort(read)
  if (provider && provider !== 'node' && provider !== 'python' && !delegation) return unknownPort

  const [packageFile, requirements, pyproject] = await Promise.all([
    provider === 'python' ? Promise.resolve(undefined) : read('package.json'),
    provider === 'node' || delegation ? Promise.resolve(undefined) : read('requirements.txt'),
    provider === 'node' || delegation ? Promise.resolve(undefined) : read('pyproject.toml'),
  ])
  if (requirements !== undefined || pyproject !== undefined) {
    // Railpack checks Python before Node. Mirror both top-level requirements.txt
    // web commands and nested ASGI/WSGI apps declared in requirements.txt or pyproject.toml.
    const pythonText = [requirements, pyproject].filter((text): text is string => text !== undefined).join('\n')
    if (requirements !== undefined) {
      const dependencies = new Set(requirements.split(/\r?\n/).flatMap(line =>
        /^\s*([a-z][a-z0-9_-]*)(?:\s|[;[=<>!~@]|$)/i.exec(line)?.[1]?.toLowerCase() ?? []))
      const usesUvicorn = (dependencies.has('fastapi') || dependencies.has('python-fasthtml')) && dependencies.has('uvicorn')
      const usesGunicorn = dependencies.has('flask') && dependencies.has('gunicorn')
      if ((usesUvicorn || usesGunicorn) && (await read('main.py')) !== undefined) return { kind: 'environment', port: 8000 }
    }
    const nestedStart = await detectNestedPythonStartCommand(path => path, read, pythonText)
    if (nestedStart) return commandPort(nestedStart) ?? unknownPort
    if (requirements !== undefined || provider === 'python') return unknownPort
  }

  if (packageFile !== undefined) {
    const manifest = objectJson(packageFile)
    if (!manifest) return unknownPort
    const scripts = manifest.scripts as Record<string, unknown> | undefined
    const startScript = scripts?.[delegation?.[1] ?? 'start']
    const script = typeof startScript === 'string' ? startScript.trim() : ''
    const dependencies = { ...manifest.dependencies as object, ...manifest.devDependencies as object }
    // Railpack treats exactly "next start" as its default command. An
    // export config then selects Caddy, while SSR uses Next's runtime PORT.
    if (!start && script === 'next start' && 'next' in dependencies) {
      const configs = await Promise.all(['next.config.js', 'next.config.mjs', 'next.config.ts'].map(path => read(path)))
      if (/output: ['"]export['"]/.test(configs.find(file => file !== undefined) ?? '')) return defaultCaddyPort(read)
    }
    if (script) return railpackCommandPort(script, read)
    if (!start && 'vite' in dependencies && typeof scripts?.build === 'string' &&
        /\bvite\s+build\b(?![^;&|]*--ssr\b)/.test(scripts.build) &&
        !['@sveltejs/kit', '@tanstack/react-start', '@react-router/dev'].some(name => name in dependencies)) {
      return defaultCaddyPort(read)
    }
    return unknownPort
  }

  if (!provider && !start) {
    const [html, staticfile] = await Promise.all([read('index.html'), read('Staticfile')])
    if (html !== undefined || /^\s*root:\s*\S/m.test(staticfile ?? '')) {
      // Don't suggest a static server for common backends that also carry HTML.
      const backend = await Promise.all(['pyproject.toml', 'main.py', 'go.mod', 'composer.json', 'Cargo.toml', 'Gemfile'].map(path => read(path)))
      if (backend.every(file => file === undefined)) return defaultCaddyPort(read)
    }
  }
  return unknownPort
}

export async function suggestSourcePort(source: Source, read: ReadFile, override?: readonly string[]): Promise<HostedPortSuggestion> {
  const fromContext: ReadFile = path => read(source.directory ? source.directory + '/' + path : path)
  if (source.builder !== 'railpack') {
    const file = await fromContext(source.dockerfile ?? 'Dockerfile')
    if (file !== undefined) return dockerPort(file, override)
    if (source.builder === 'dockerfile' || source.dockerfile) return unknownPort
  }
  return railpackPort(fromContext, override)
}
