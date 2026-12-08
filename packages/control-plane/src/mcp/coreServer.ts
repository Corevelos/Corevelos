/**
 * Built-in open-source Streamable HTTP MCP server factory for `@corevelos/control-plane`.
 *
 * Exposes core sandbox, execution, file, snapshot, volume, template, project,
 * hosting, webhook, and schedule tools over in-process HTTP dispatch without
 * any external SDK, billing, or multi-tenant Cloud dependencies.
 */
import { McpServer } from '@modelcontextprotocol/server'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { z } from 'zod'

import type { McpServerFactory, McpToolDescriptor, McpToolSelection } from '../ports/mcp.js'

interface CoreToolDef {
  readonly name: string
  readonly description: string
  readonly readOnly: boolean
  readonly profiles: readonly ('agent' | 'sandbox' | 'full')[]
  readonly inputSchema: Record<string, z.ZodType>
  readonly run: (
    args: Record<string, unknown>,
    callApi: (method: string, path: string, body?: unknown) => Promise<unknown>,
  ) => Promise<unknown>
}

const CORE_TOOLS: readonly CoreToolDef[] = [
  {
    name: 'get_limits',
    description: 'Read configured execution, file, and sandbox limits for this Corevelos control plane.',
    readOnly: true,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: {},
    run: (_args, callApi) => callApi('GET', '/api/v1/limits'),
  },
  {
    name: 'list_sandboxes',
    description: 'List active and paused sandboxes visible to the authenticated API key.',
    readOnly: true,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: {
      state: z.enum(['running', 'paused']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    run: (args, callApi) => {
      const params = new URLSearchParams()
      if (typeof args.state === 'string') params.set('state', args.state)
      if (typeof args.limit === 'number') params.set('limit', String(args.limit))
      const qs = params.toString()
      return callApi('GET', `/api/v1/sandboxes${qs ? `?${qs}` : ''}`)
    },
  },
  {
    name: 'get_sandbox',
    description: 'Get details for a single sandbox by ID.',
    readOnly: true,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: { sandboxId: z.string().min(1) },
    run: (args, callApi) => callApi('GET', `/api/v1/sandboxes/${encodeURIComponent(String(args.sandboxId))}`),
  },
  {
    name: 'create_sandbox',
    description: 'Boot a new hardware-isolated MicroVM sandbox.',
    readOnly: false,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: {
      template: z.string().min(1).optional(),
      timeoutSeconds: z.number().int().min(30).max(86_400).optional(),
      autoPause: z.boolean().optional(),
      autoResume: z.boolean().optional(),
      metadata: z.record(z.string(), z.string()).optional(),
    },
    run: (args, callApi) => callApi('POST', '/api/v1/sandboxes', args),
  },
  {
    name: 'pause_sandbox',
    description: 'Pause a running sandbox while preserving memory and disk state.',
    readOnly: false,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: { sandboxId: z.string().min(1) },
    run: (args, callApi) => callApi('POST', `/api/v1/sandboxes/${encodeURIComponent(String(args.sandboxId))}/pause`),
  },
  {
    name: 'resume_sandbox',
    description: 'Resume a paused sandbox.',
    readOnly: false,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: {
      sandboxId: z.string().min(1),
      timeoutSeconds: z.number().int().min(30).max(86_400).optional(),
    },
    run: (args, callApi) => {
      const { sandboxId, ...body } = args
      return callApi('POST', `/api/v1/sandboxes/${encodeURIComponent(String(sandboxId))}/resume`, body)
    },
  },
  {
    name: 'kill_sandbox',
    description: 'Terminate and permanently delete a sandbox.',
    readOnly: false,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: { sandboxId: z.string().min(1) },
    run: (args, callApi) => callApi('DELETE', `/api/v1/sandboxes/${encodeURIComponent(String(args.sandboxId))}`),
  },
  {
    name: 'run_command',
    description: 'Execute a shell command inside a sandbox and return stdout, stderr, and exitCode.',
    readOnly: false,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: {
      sandboxId: z.string().min(1),
      command: z.string().min(1),
      cwd: z.string().min(1).optional(),
      timeoutMs: z.number().int().min(100).max(600_000).optional(),
    },
    run: (args, callApi) => {
      const { sandboxId, ...body } = args
      return callApi('POST', `/api/v1/sandboxes/${encodeURIComponent(String(sandboxId))}/commands`, body)
    },
  },
  {
    name: 'run_code',
    description: 'Execute code in a sandbox stateful interpreter (Python, JavaScript, etc.).',
    readOnly: false,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: {
      sandboxId: z.string().min(1),
      code: z.string().min(1),
      language: z.string().min(1).optional(),
      timeoutMs: z.number().int().min(100).max(600_000).optional(),
    },
    run: (args, callApi) => {
      const { sandboxId, ...body } = args
      return callApi('POST', `/api/v1/sandboxes/${encodeURIComponent(String(sandboxId))}/code`, body)
    },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file from inside a sandbox.',
    readOnly: true,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: {
      sandboxId: z.string().min(1),
      path: z.string().min(1),
    },
    run: (args, callApi) =>
      callApi(
        'GET',
        `/api/v1/sandboxes/${encodeURIComponent(String(args.sandboxId))}/files?path=${encodeURIComponent(String(args.path))}`,
      ),
  },
  {
    name: 'write_file',
    description: 'Write a UTF-8 text file inside a sandbox.',
    readOnly: false,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: {
      sandboxId: z.string().min(1),
      path: z.string().min(1),
      content: z.string(),
    },
    run: (args, callApi) =>
      callApi('POST', `/api/v1/sandboxes/${encodeURIComponent(String(args.sandboxId))}/files`, {
        path: args.path,
        content: args.content,
      }),
  },
  {
    name: 'list_files',
    description: 'List directory entries inside a sandbox.',
    readOnly: true,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: {
      sandboxId: z.string().min(1),
      path: z.string().min(1),
      depth: z.number().int().min(1).max(5).optional(),
    },
    run: (args, callApi) => {
      const params = new URLSearchParams({ path: String(args.path) })
      if (typeof args.depth === 'number') params.set('depth', String(args.depth))
      return callApi('GET', `/api/v1/sandboxes/${encodeURIComponent(String(args.sandboxId))}/files/list?${params.toString()}`)
    },
  },
  {
    name: 'list_snapshots',
    description: 'List saved sandbox snapshots.',
    readOnly: true,
    profiles: ['agent', 'full'],
    inputSchema: {},
    run: (_args, callApi) => callApi('GET', '/api/v1/snapshots'),
  },
  {
    name: 'list_volumes',
    description: 'List persistent storage volumes.',
    readOnly: true,
    profiles: ['agent', 'full'],
    inputSchema: {},
    run: (_args, callApi) => callApi('GET', '/api/v1/volumes'),
  },
  {
    name: 'list_templates',
    description: 'List available VM templates.',
    readOnly: true,
    profiles: ['agent', 'sandbox', 'full'],
    inputSchema: {},
    run: (_args, callApi) => callApi('GET', '/api/v1/templates'),
  },
  {
    name: 'list_projects',
    description: 'List projects in this Corevelos installation.',
    readOnly: true,
    profiles: ['agent', 'full'],
    inputSchema: {},
    run: (_args, callApi) => callApi('GET', '/api/v1/projects'),
  },
  {
    name: 'list_hosted_services',
    description: 'List App Hosting services.',
    readOnly: true,
    profiles: ['agent', 'full'],
    inputSchema: {},
    run: (_args, callApi) => callApi('GET', '/api/v1/hosting/services'),
  },
  {
    name: 'list_webhooks',
    description: 'List configured lifecycle webhooks.',
    readOnly: true,
    profiles: ['agent', 'full'],
    inputSchema: {},
    run: (_args, callApi) => callApi('GET', '/api/v1/webhooks'),
  },
  {
    name: 'list_schedules',
    description: 'List recurring sandbox schedules.',
    readOnly: true,
    profiles: ['agent', 'full'],
    inputSchema: {},
    run: (_args, callApi) => callApi('GET', '/api/v1/schedules'),
  },
]

function redact(text: string, credentials: readonly string[]): string {
  let out = text
  for (const cred of credentials) {
    if (cred && cred.length >= 8) out = out.replaceAll(cred, '[REDACTED]')
  }
  return out
}

function selectCoreTools(selection: McpToolSelection): readonly CoreToolDef[] {
  const byName = new Map(CORE_TOOLS.map((t) => [t.name, t]))
  let list: CoreToolDef[]
  if (selection.tools && selection.tools.length > 0) {
    list = []
    for (const raw of selection.tools) {
      const name = raw.trim()
      if (!name) continue
      const def = byName.get(name)
      if (!def) throw new Error(`Unknown MCP tool: ${name}`)
      list.push(def)
    }
  } else {
    list = CORE_TOOLS.filter((t) => t.profiles.includes(selection.profile))
  }
  if (selection.readOnly) {
    list = list.filter((t) => t.readOnly)
  }
  return list
}

export function createCoreMcpServerFactory(): McpServerFactory {
  return {
    selectTools(selection: McpToolSelection): readonly McpToolDescriptor[] {
      return selectCoreTools(selection).map((t) => ({
        name: t.name,
        annotations: { readOnlyHint: t.readOnly },
      }))
    },
    createServer(options): McpServer {
      const selected = selectCoreTools(options)
      const server = new McpServer(
        { name: 'corevelos', version: '1.0.0' },
        {
          instructions:
            options.authenticationGuide ??
            'Corevelos self-hosted MCP control plane. Authenticate with Authorization: Bearer cv_....',
        },
      )
      const credentials = options.protectedCredentials ?? []
      const base = options.clientOptions.apiBaseUrl.replace(/\/$/, '')
      const fetchImpl = options.clientOptions.fetch

      const callApi = async (method: string, path: string, body?: unknown): Promise<unknown> => {
        const res = await fetchImpl(`${base}${path}`, {
          method,
          headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: options.signal,
        })
        const text = await res.text()
        let parsed: unknown = text
        try {
          parsed = text ? JSON.parse(text) : {}
        } catch {
          parsed = { raw: text }
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}: ${redact(text.slice(0, 500), credentials)}`)
        }
        return parsed
      }

      for (const tool of selected) {
        server.registerTool(
          tool.name,
          {
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: {
              readOnlyHint: tool.readOnly,
              destructiveHint: !tool.readOnly && tool.name.startsWith('kill_'),
            },
          },
          async (args: Record<string, unknown>): Promise<CallToolResult> => {
            try {
              const data = await tool.run(args ?? {}, callApi)
              const serialized = redact(JSON.stringify({ data, truncated: false }), credentials)
              return {
                content: [{ type: 'text', text: serialized }],
              }
            } catch (error) {
              const msg = redact(error instanceof Error ? error.message : String(error), credentials)
              return {
                isError: true,
                content: [{ type: 'text', text: JSON.stringify({ error: { message: msg } }) }],
              }
            }
          },
        )
      }

      return server
    },
  }
}
