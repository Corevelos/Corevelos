/**
 * Authenticate the control plane's guest traffic for restricted Cube sandboxes.
 * CubeProxy gates every port, including envd (49983) and Jupyter (49999).
 * Cube delivers its traffic token at create only; a reconnected E2B handle can
 * therefore lack the token even though the durable exposure record retains it.
 *
 * envd RPC uses SDK-local undici; code-interpreter 2.7 uses global fetch for
 * Jupyter. Wrap both transports before their first use, and attach the token
 * only to sandbox-shaped hosts under the configured sandbox domain. Other
 * outbound requests receive no additional headers.
 *
 * The in-memory registry is populated at create and hydrated from PostgreSQL
 * at app boot. An optional synchronous resolver supports another local source;
 * token lookup never requires an asynchronous database query or logs a token.
 */
import { createRequire } from 'node:module'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isSandboxHost } from './sandboxGateway.js'

/** Both spellings the proxy accepts; upstream's SDK sends the same pair. */
export const TRAFFIC_TOKEN_HEADERS = ['e2b-traffic-access-token', 'cube-traffic-access-token'] as const

/** Set on the patched exports so a second install is a no-op rather than a stack. */
const INSTALLED = Symbol.for('corevelos.sandboxTrafficTokenFetch')

type UndiciFetch = (input: unknown, init?: { headers?: unknown; signal?: AbortSignal | null }) => Promise<unknown>
const executionScope = new AsyncLocalStorage<{ sandboxId: string; signal: AbortSignal; maxBytes?: number; limitError?: () => Error; pathPrefixes?: readonly string[] }>()

/** Bridge cancellation through the official SDK's existing fetch transport. */
export function withSandboxExecutionSignal<T>(sandboxId: string, signal: AbortSignal, run: () => Promise<T>, limits: { maxBytes?: number; limitError?: () => Error; pathPrefixes?: readonly string[] } = {}): Promise<T> {
  return executionScope.run({ sandboxId, signal, ...limits }, run)
}

/** The per-sandbox tokens this process knows without touching the store. */
const registry = new Map<string, string>()

/**
 * The sandbox id a preview-style hostname addresses, or `null`.
 *
 * Preview hosts are `<port>-<sandboxId>.<domain>`; the port is digits and the
 * id matches the upstream shape, so one pattern reads both the envd host
 * (49983-…) and any guest port. A hostname that is not that shape returns
 * `null` and is sent on untouched — which is what keeps this from adding a
 * header to CubeAPI or any other upstream request.
 */
export function sandboxIdFromTrafficHost(hostname: string): string | null {
  const match = /^(\d+)-([^.]+)\./.exec(hostname)
  return match === null ? null : (match[2] ?? null)
}

/**
 * Registers a sandbox's token for the in-memory fast path.
 *
 * Idempotent by overwrite: a re-register after a resume is the same token
 * upstream preserved (verified against `refreshProxyMapAfterResume`), so either
 * value works and the newest is the honest one.
 */
export function registerSandboxTrafficToken(sandboxId: string, token: string): void {
  registry.set(sandboxId, token)
}

/** Drops the in-memory entry — the durable store row is the caller's to drop. */
export function unregisterSandboxTrafficToken(sandboxId: string): void {
  registry.delete(sandboxId)
}

/** How many tokens the in-memory registry holds — for tests and diagnostics only. */
export function registeredTrafficTokenCount(): number {
  return registry.size
}

/**
 * Wraps one undici `fetch` export with the token lookup.
 *
 * Exported for tests: the behaviour under test is the wrapping, not the
 * module-resolution that finds the export in a real process.
 */
export function trafficTokenFetch(
  original: UndiciFetch,
  resolveToken: (sandboxId: string) => string | undefined,
  domain: string,
): UndiciFetch {
  return function trafficTokenFetchWrapper(input, init) {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input as { url?: string } | null | undefined)?.url
    if (typeof url === 'string' && url.length > 0) {
      let hostname: string
      try {
        hostname = new URL(url).hostname
      } catch {
        return original(input, init)
      }
      if (!isSandboxHost(hostname, domain)) return original(input, init)
      const sandboxId = sandboxIdFromTrafficHost(hostname)
      const scope = executionScope.getStore()
      if (scope?.sandboxId === sandboxId && (scope.pathPrefixes ?? ['/execute']).some(prefix => new URL(url).pathname.startsWith(prefix))) {
        const previous = init?.signal ?? (input as { signal?: AbortSignal } | null)?.signal
        init = { ...init, signal: previous ? AbortSignal.any([scope.signal, previous]) : scope.signal }
        const sourceHeaders = init.headers ?? (input as { headers?: unknown } | null)?.headers
        const headers = new Headers(sourceHeaders as Headers | Record<string, string> | undefined)
        const scopedToken = sandboxId === null ? undefined : resolveToken(sandboxId)
        if (scopedToken !== undefined) for (const name of TRAFFIC_TOKEN_HEADERS) headers.set(name, scopedToken)
        return original(input, { ...init, headers }).then(response => {
          // SDK-local Undici has its own Response constructor. Use the Web
          // Response interface instead of instanceof across transport realms.
          const wire = response as Response
          if (!wire?.body || !scope.maxBytes) return response
          let bytes = 0
          const bounded = wire.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              bytes += chunk.byteLength
              if (bytes > scope.maxBytes!) throw scope.limitError?.() ?? new Error('Code response exceeded its byte budget')
              controller.enqueue(chunk)
            },
          }))
          return new Response(bounded, { status: wire.status, statusText: wire.statusText, headers: wire.headers })
        })
      }
      const token = sandboxId === null ? undefined : resolveToken(sandboxId)
      if (token !== undefined) {
        const sourceHeaders =
          (init?.headers as Headers | Record<string, string> | undefined | null) ??
          (input as { headers?: Headers | Record<string, string> } | null | undefined)?.headers
        const headers = new Headers(sourceHeaders ?? undefined)
        for (const name of TRAFFIC_TOKEN_HEADERS) headers.set(name, token)
        return original(input, { ...(init ?? {}), headers })
      }
    }
    return original(input, init)
  }
}

/**
 * The undici module paths to patch, in the order the SDK itself tries them.
 *
 * `undici8` is the SDK's Node-24 lane; `undici` is its fallback and the one a
 * Node <24 process uses exclusively. Missing candidates are skipped, so the
 * same install works across Node versions and SDK revisions.
 */
const UNDICI_CANDIDATES = ['undici8', 'undici'] as const

/**
 * Installs the token-injecting `fetch` process-wide. Idempotent.
 *
 * `resolveToken` is consulted on every sandbox-shaped request after the
 * registry misses, and is expected to be a synchronous read of the durable
 * store — a fallback that throws is caught per-candidate and treated as
 * "no token", because a store hiccup must not break an otherwise valid
 * request; the proxy will say 403 if a token really was needed.
 *
 * Returns what happened, for the boot log: which candidates were found and
 * patched, or that none were (an `e2b` install changed shape — the lane works
 * only for sandboxes the registry cannot help anyway, so this is reportable,
 * not fatal).
 */
export function installSandboxTrafficAuth(
  resolveToken: (sandboxId: string) => string | undefined,
  domain: string,
): { patched: string[]; skipped: string[] } {
  const lookup = (sandboxId: string): string | undefined => {
    const inMemory = registry.get(sandboxId)
    if (inMemory !== undefined) return inMemory
    try {
      return resolveToken(sandboxId)
    } catch {
      return undefined
    }
  }

  const patched: string[] = []
  const skipped: string[] = []
  // code-interpreter 2.7 uses global fetch for Jupyter, while envd RPC uses
  // SDK-local undici. Reconnected SDK handles omit Cube's create-only token,
  // so both transports need the same durable-registry lookup. The domain guard
  // prevents unrelated outbound requests from acquiring a sandbox credential.
  const globalFetch = globalThis.fetch as typeof fetch & { [INSTALLED]?: true }
  if (globalFetch[INSTALLED] !== true) {
    const wrapper = trafficTokenFetch(
      (input, init) => globalFetch.call(globalThis, input as string | Request | URL, init as RequestInit),
      lookup,
      domain,
    ) as typeof globalFetch
    wrapper[INSTALLED] = true
    globalThis.fetch = wrapper
    patched.push('global')
  }
  for (const candidate of UNDICI_CANDIDATES) {
    let undiciEntry: string
    try {
      // Resolve from the SDK's own context, so the copy patched is the copy the
      // SDK calls — never the app's undici, never another consumer's.
      const e2bEntry = createRequire(import.meta.url).resolve('e2b', {
        paths: [createRequire(import.meta.url).resolve('@e2b/code-interpreter')],
      })
      undiciEntry = createRequire(e2bEntry).resolve(candidate)
    } catch {
      skipped.push(candidate)
      continue
    }
    const undici = createRequire(import.meta.url)(undiciEntry) as {
      fetch?: UndiciFetch & { [INSTALLED]?: true }
    }
    if (typeof undici.fetch !== 'function' || undici.fetch[INSTALLED] === true) {
      skipped.push(candidate)
      continue
    }
    const wrapper = trafficTokenFetch(undici.fetch.bind(undici), lookup, domain) as UndiciFetch & {
      [INSTALLED]?: true
    }
    wrapper[INSTALLED] = true
    undici.fetch = wrapper
    patched.push(candidate)
  }
  return { patched, skipped }
}
