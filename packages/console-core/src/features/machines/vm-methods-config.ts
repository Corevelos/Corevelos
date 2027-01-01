import { stripTrailingSlashes } from '../../lib/text-normalize'
/**
 * Compact, verified command snippets and coding-agent prompts for
 * "Other ways to create VMs" (CLI, Python, JS, and Hosted + Local MCP).
 */

export type CreateVmMethodId = 'cli' | 'python' | 'javascript' | 'mcp'

export interface CreateVmMethodMeta {
  readonly id: CreateVmMethodId
  readonly label: string
}

export const CREATE_VM_METHODS: readonly CreateVmMethodMeta[] = [
  { id: 'cli', label: 'CLI' },
  { id: 'python', label: 'Python' },
  { id: 'javascript', label: 'JS' },
  { id: 'mcp', label: 'MCP' },
] as const

export const DEFAULT_SDK_API_URL = 'https://api.corevelos.com'

export interface VmMethodSnippets {
  readonly usesDefaultApiUrl: boolean
  readonly cli: {
    readonly install: string
    readonly authLabel: 'Sign in' | 'Configure'
    readonly auth: string
    readonly supportsBrowserAuth: boolean
    readonly create: string
  }
  readonly python: {
    readonly install: string
    readonly create: string
  }
  readonly javascript: {
    readonly install: string
    readonly create: string
  }
  readonly mcp: {
    readonly hostedUrl: string
    readonly hostedConfig: string
    readonly localInstall: string
  }
}

export function resolveMcpEndpointUrl(apiUrl: string): string {
  return `${stripTrailingSlashes(apiUrl)}/mcp`
}

export function buildVmMethodSnippets({
  apiUrl,
  edition = 'cloud',
}: {
  apiUrl: string
  edition?: 'oss' | 'cloud'
  projectId?: string | null
}): VmMethodSnippets {
  const normalizedApi = stripTrailingSlashes(apiUrl)
  const usesDefaultApiUrl = normalizedApi === DEFAULT_SDK_API_URL
  const supportsBrowserAuth = edition !== 'oss'
  const mcpUrl = resolveMcpEndpointUrl(normalizedApi)

  const cliAuth = supportsBrowserAuth
    ? usesDefaultApiUrl
      ? 'corevelos auth login'
      : [`corevelos auth configure --api-url ${normalizedApi}`, 'corevelos auth login'].join('\n')
    : [`corevelos auth configure --api-url ${normalizedApi}`, 'export COREVELOS_API_KEY="cv_..."'].join('\n')

  return {
    usesDefaultApiUrl,
    cli: {
      install: 'npm install -g @corevelos/cli',
      authLabel: supportsBrowserAuth ? 'Sign in' : 'Configure',
      auth: cliAuth,
      supportsBrowserAuth,
      create: 'corevelos sandbox create',
    },
    python: {
      install: 'pip install corevelos',
      create: [
        'from corevelos import Sandbox',
        '',
        'sandbox = Sandbox.create()',
        'result = sandbox.commands.run("echo \'Hello from Corevelos\'")',
        'print(result["stdout"])',
      ].join('\n'),
    },
    javascript: {
      install: 'npm install corevelos',
      create: [
        "import { Sandbox } from 'corevelos'",
        '',
        'const sandbox = await Sandbox.create()',
        'const result = await sandbox.commands.run("echo \'Hello from Corevelos\'")',
        'console.log(result.stdout)',
      ].join('\n'),
    },
    mcp: {
      hostedUrl: mcpUrl,
      hostedConfig: [
        '{',
        '  "mcpServers": {',
        `    "corevelos": { "type": "http", "url": "${mcpUrl}", "headers": { "Authorization": "Bearer cv_..." } }`,
        '  }',
        '}',
      ].join('\n'),
      localInstall: [
        'npx -y @corevelos/mcp-server',
        'corevelos mcp config --client cursor',
      ].join('\n'),
    },
  }
}

export type CodeLanguage = 'bash' | 'python' | 'typescript' | 'json' | 'url'

export type SyntaxTokenKind =
  | 'plain'
  | 'keyword'
  | 'command'
  | 'string'
  | 'property'
  | 'number'
  | 'punctuation'

export interface SyntaxToken {
  readonly kind: SyntaxTokenKind
  readonly text: string
}

const BASH_KEYWORDS = new Set(['export', 'if', 'then', 'fi', 'for', 'do', 'done'])
const BASH_COMMANDS = new Set(['npm', 'npx', 'pnpm', 'pip', 'corevelos', 'curl', 'node', 'python3'])
const PY_KEYWORDS = new Set(['from', 'import', 'try', 'finally', 'except', 'as', 'with', 'async', 'await', 'def', 'return'])
const TS_KEYWORDS = new Set(['import', 'from', 'const', 'let', 'var', 'await', 'async', 'try', 'finally', 'catch', 'return', 'new'])
const BUILTIN_FUNCS = new Set(['Sandbox', 'AsyncSandbox', 'CorevelosClient', 'print', 'console'])

function tokenizeBashLine(line: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = []
  const pattern =
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:\$\(|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)|--?[A-Za-z][A-Za-z0-9-]*|\b[A-Z][A-Z0-9_]{2,}(?==)|\b[a-z_][a-z0-9_]*(?==)|\b\d+(?:_\d+)*\b|[A-Za-z0-9@._/:+-]+|[=();|&]+|\s+/g

  let isCommandPosition = true
  for (const match of line.matchAll(pattern)) {
    const text = match[0]
    if (/^\s+$/.test(text)) {
      tokens.push({ kind: 'plain', text })
      continue
    }
    if (text.startsWith('"') || text.startsWith("'")) {
      tokens.push({ kind: 'string', text })
      isCommandPosition = false
    } else if (text === '$(' || text === ')' || text === '=' || text === '--') {
      tokens.push({ kind: 'punctuation', text })
      if (text === '$(') isCommandPosition = true
    } else if (text.startsWith('$')) {
      tokens.push({ kind: 'number', text })
      isCommandPosition = false
    } else if (/^--?[A-Za-z]/.test(text)) {
      tokens.push({ kind: 'property', text })
      isCommandPosition = false
    } else if (BASH_KEYWORDS.has(text)) {
      tokens.push({ kind: 'keyword', text })
      isCommandPosition = false
    } else if (BASH_COMMANDS.has(text) && isCommandPosition) {
      tokens.push({ kind: 'command', text })
      isCommandPosition = false
    } else if (/^[A-Z][A-Z0-9_]{2,}$/.test(text)) {
      tokens.push({ kind: 'property', text })
      isCommandPosition = false
    } else if (/^[a-z_][a-z0-9_]*$/.test(text) && line.slice((match.index ?? 0) + text.length).startsWith('=')) {
      tokens.push({ kind: 'number', text })
      isCommandPosition = false
    } else if (/^\d+(?:_\d+)*$/.test(text)) {
      tokens.push({ kind: 'number', text })
      isCommandPosition = false
    } else if (/^https?:\/\//.test(text) || (text.startsWith('@') && text.includes('/'))) {
      tokens.push({ kind: 'string', text })
      isCommandPosition = false
    } else {
      tokens.push({ kind: 'plain', text })
      isCommandPosition = false
    }
  }
  return tokens
}

const isDigitCode = (c: number): boolean => c >= 48 && c <= 57
const isIdentStartCode = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
const isIdentPartCode = (c: number): boolean => isIdentStartCode(c) || isDigitCode(c)
const isWhitespaceCode = (c: number): boolean =>
  c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12

function scanQuotedToken(line: string, start: number): number {
  const quote = line.charCodeAt(start)
  let i = start + 1
  while (i < line.length) {
    const c = line.charCodeAt(i)
    if (c === 92) {
      i += 2
      continue
    }
    if (c === quote) return i + 1
    i += 1
  }
  return -1
}

function tokenizeCodeLine(line: string, keywords: ReadonlySet<string>): SyntaxToken[] {
  const tokens: SyntaxToken[] = []
  let i = 0
  while (i < line.length) {
    const c = line.charCodeAt(i)
    if (c === 34 || c === 39) {
      const end = scanQuotedToken(line, i)
      if (end === -1) {
        i += 1
        continue
      }
      tokens.push({ kind: 'string', text: line.slice(i, end) })
      i = end
      continue
    }
    if (isWhitespaceCode(c)) {
      let j = i + 1
      while (j < line.length && isWhitespaceCode(line.charCodeAt(j))) j += 1
      tokens.push({ kind: 'plain', text: line.slice(i, j) })
      i = j
      continue
    }
    if (isDigitCode(c)) {
      let j = i
      while (j < line.length && isDigitCode(line.charCodeAt(j))) j += 1
      while (
        j + 1 < line.length &&
        line.charCodeAt(j) === 95 &&
        isDigitCode(line.charCodeAt(j + 1))
      ) {
        j += 1
        while (j < line.length && isDigitCode(line.charCodeAt(j))) j += 1
      }
      const boundaryStart = i === 0 || !isIdentPartCode(line.charCodeAt(i - 1))
      const boundaryEnd = j === line.length || !isIdentPartCode(line.charCodeAt(j))
      if (boundaryStart && boundaryEnd) {
        tokens.push({ kind: 'number', text: line.slice(i, j) })
        i = j
        continue
      }
      i += 1
      continue
    }
    if (isIdentStartCode(c)) {
      let j = i + 1
      while (j < line.length && isIdentPartCode(line.charCodeAt(j))) j += 1
      const text = line.slice(i, j)
      const rest = line.slice(j)
      if (keywords.has(text)) {
        tokens.push({ kind: 'keyword', text })
      } else if (BUILTIN_FUNCS.has(text) || /^\s*\(/.test(rest)) {
        tokens.push({ kind: 'command', text })
      } else if (/^\s*(?::|=[^=])/.test(rest)) {
        tokens.push({ kind: 'property', text })
      } else {
        tokens.push({ kind: 'plain', text })
      }
      i = j
      continue
    }
    if (
      c === 123 || c === 125 || c === 40 || c === 41 || c === 91 || c === 93 ||
      c === 46 || c === 44 || c === 58 || c === 61 || c === 59
    ) {
      let j = i + 1
      while (j < line.length) {
        const d = line.charCodeAt(j)
        if (
          d === 123 || d === 125 || d === 40 || d === 41 || d === 91 || d === 93 ||
          d === 46 || d === 44 || d === 58 || d === 61 || d === 59
        ) j += 1
        else break
      }
      tokens.push({ kind: 'punctuation', text: line.slice(i, j) })
      i = j
      continue
    }
    i += 1
  }
  return tokens
}

function tokenizeJsonLine(line: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = []
  let i = 0
  while (i < line.length) {
    const c = line.charCodeAt(i)
    if (c === 34) {
      const end = scanQuotedToken(line, i)
      if (end === -1) {
        i += 1
        continue
      }
      const text = line.slice(i, end)
      const rest = line.slice(end)
      tokens.push({ kind: /^\s*:/.test(rest) ? 'property' : 'string', text })
      i = end
      continue
    }
    if (isWhitespaceCode(c)) {
      let j = i + 1
      while (j < line.length && isWhitespaceCode(line.charCodeAt(j))) j += 1
      tokens.push({ kind: 'plain', text: line.slice(i, j) })
      i = j
      continue
    }
    if (c === 123 || c === 125 || c === 91 || c === 93 || c === 58 || c === 44) {
      let j = i + 1
      while (j < line.length) {
        const d = line.charCodeAt(j)
        if (d === 123 || d === 125 || d === 91 || d === 93 || d === 58 || d === 44) j += 1
        else break
      }
      tokens.push({ kind: 'punctuation', text: line.slice(i, j) })
      i = j
      continue
    }
    if (isDigitCode(c)) {
      let j = i
      while (j < line.length && isDigitCode(line.charCodeAt(j))) j += 1
      const boundaryStart = i === 0 || !isIdentPartCode(line.charCodeAt(i - 1))
      const boundaryEnd = j === line.length || !isIdentPartCode(line.charCodeAt(j))
      if (boundaryStart && boundaryEnd) {
        tokens.push({ kind: 'number', text: line.slice(i, j) })
        i = j
        continue
      }
      i += 1
      continue
    }
    if (isIdentStartCode(c)) {
      let j = i + 1
      while (j < line.length && isIdentPartCode(line.charCodeAt(j))) j += 1
      const text = line.slice(i, j)
      const boundaryStart = i === 0 || !isIdentPartCode(line.charCodeAt(i - 1))
      const boundaryEnd = j === line.length || !isIdentPartCode(line.charCodeAt(j))
      if (boundaryStart && boundaryEnd && (text === 'true' || text === 'false' || text === 'null')) {
        tokens.push({ kind: 'keyword', text })
      } else {
        i += 1
        continue
      }
      i = j
      continue
    }
    i += 1
  }
  return tokens
}

function tokenizeUrlLine(line: string): SyntaxToken[] {
  let scheme = ''
  let rest = ''
  if (line.startsWith('https://')) {
    scheme = 'https://'
    rest = line.slice(scheme.length)
  } else if (line.startsWith('http://')) {
    scheme = 'http://'
    rest = line.slice(scheme.length)
  } else {
    return [{ kind: 'string', text: line }]
  }
  const slashIndex = rest.indexOf('/')
  const host = slashIndex === -1 ? rest : rest.slice(0, slashIndex)
  const suffix = slashIndex === -1 ? '' : rest.slice(slashIndex)
  if (host.length === 0) return [{ kind: 'string', text: line }]
  const out: SyntaxToken[] = [
    { kind: 'punctuation', text: scheme },
    { kind: 'command', text: host },
  ]
  if (suffix) out.push({ kind: 'string', text: suffix })
  return out
}

/**
 * Lightweight, React-safe tokenizer for the 4 VM creation tabs so commands
 * render with crisp IDE-style syntax colors and zero external highlight deps.
 */
export function tokenizeCodeSnippet(code: string, language: CodeLanguage): SyntaxToken[][] {
  return code.split('\n').map((line) => {
    if (language === 'bash') return tokenizeBashLine(line)
    if (language === 'python') return tokenizeCodeLine(line, PY_KEYWORDS)
    if (language === 'typescript') return tokenizeCodeLine(line, TS_KEYWORDS)
    if (language === 'json') return tokenizeJsonLine(line)
    return tokenizeUrlLine(line)
  })
}

/**
 * Generates a secret-safe, method-aware prompt to paste into a coding agent
 * (Claude Code, Codex, Cursor, etc.).
 */
export function buildVmMethodAgentPrompt({
  method,
  apiUrl,
  consoleKeysUrl,
  edition = 'cloud',
  projectId,
  projectName,
}: {
  method: CreateVmMethodId
  apiUrl: string
  consoleKeysUrl: string
  edition?: 'oss' | 'cloud'
  projectId?: string | null
  projectName?: string
}): string {
  const normalizedApi = stripTrailingSlashes(apiUrl)
  const usesDefaultApiUrl = normalizedApi === DEFAULT_SDK_API_URL
  const supportsBrowserAuth = edition !== 'oss'
  const mcpUrl = resolveMcpEndpointUrl(normalizedApi)
  const projectHint = projectId
    ? projectName
      ? `project "${projectName}" (${projectId})`
      : `project ${projectId}`
    : 'my active Corevelos project'
  const envStep = `Use ${normalizedApi} as COREVELOS_API_URL and read COREVELOS_API_KEY from my private environment. If COREVELOS_API_KEY is missing, pause and ask me to mint a project API key at ${consoleKeysUrl} and export it privately. Never ask for the key in chat or write secrets into versioned files.`

  if (method === 'cli') {
    const projectFlag = projectId ? ` --project ${projectId}` : ''
    const authStep = supportsBrowserAuth
      ? usesDefaultApiUrl
        ? `2. Sign in via browser (\`corevelos auth login\`), or for headless automation ${envStep}`
        : `2. Configure the endpoint (\`corevelos auth configure --api-url ${normalizedApi}\`) and sign in via browser (\`corevelos auth login\`), or for headless automation ${envStep}`
      : `2. Configure the endpoint (\`corevelos auth configure --api-url ${normalizedApi}\`). ${envStep}`
    return [
      `Set up the Corevelos CLI and help me launch a MicroVM in ${projectHint}.`,
      '',
      '1. Check `corevelos --version`; if missing, install `@corevelos/cli` (`npm install -g @corevelos/cli`).',
      authStep,
      '3. Verify access with `corevelos auth status` and `corevelos sandbox list`.',
      `4. Propose a \`corevelos sandbox create${projectFlag}\` command and wait for my approval before creating a VM.`,
    ].join('\n')
  }

  if (method === 'python') {
    return [
      `Integrate the Corevelos Python SDK (\`corevelos\`) to create and manage MicroVMs in ${projectHint}.`,
      '',
      '1. Install `corevelos` (`pip install corevelos`, Python >= 3.10).',
      `2. ${envStep}`,
      '3. Wire `Sandbox.create()` with `sandbox.commands.run(...)` (platform defaults handle template and timeouts automatically; omit `project_id` with project-bound API keys).',
      '4. Show me the diff and wait for my approval before running a live VM.',
    ].join('\n')
  }

  if (method === 'javascript') {
    return [
      `Integrate the Corevelos TypeScript/JS SDK (\`corevelos\`) to create and manage MicroVMs in ${projectHint}.`,
      '',
      '1. Install `corevelos` (`npm install corevelos`, Node >= 20.19).',
      `2. ${envStep}`,
      '3. Wire `await Sandbox.create()` with `await sandbox.commands.run(...)` (platform defaults handle template and timeouts automatically; omit `projectId` with project-bound API keys).',
      '4. Show me the diff and wait for my approval before running a live VM.',
    ].join('\n')
  }

  return [
    `Connect my coding agent to Corevelos MCP for ${projectHint}.`,
    '',
    `1. Prefer Hosted Streamable HTTP MCP at ${mcpUrl} (\`Authorization: Bearer $COREVELOS_API_KEY\`). For local stdio MCP, run \`npx -y @corevelos/mcp-server\` or \`corevelos mcp config --client <claude|cursor|windsurf|vscode>\`.`,
    `2. ${envStep}`,
    '3. Preserve existing MCP servers in my client config and never inline raw keys in committed files.',
    '4. Verify with `list_sandboxes` and wait for my approval before creating a VM.',
  ].join('\n')
}
