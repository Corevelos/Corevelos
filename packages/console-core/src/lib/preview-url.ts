/**
 * The preview-URL builder, pure on purpose.
 *
 * CubeProxy routes a request to a sandbox by *hostname* — `{port}-{sandboxId}.{domain}` —
 * so the rule is a platform fact, not a console convention, and this module is the one
 * place in the console that knows it. Everything here is a pure function over the
 * fields the `GET /sandboxes/{id}/preview-urls` route returns, so the rule can be
 * tested without a sandbox and a panel that drifts from it has no place to drift to.
 *
 * The port is validated rather than coerced: a builder that quietly accepted `0`,
 * `65536` or `-1` would hand the operator a hostname the proxy parses into a
 * different sandbox (or none), which is worse than refusing the typo.
 */

/** The port range a hostname segment can carry. Outside it there is no URL. */
export const MIN_PREVIEW_PORT = 1
export const MAX_PREVIEW_PORT = 65535

/**
 * Parses operator-typed port text. Accepts a plain integer, nothing else — no
 * `:8080`, no `0x`, no whitespace padding — and answers `undefined` rather than
 * throwing, because an empty or half-typed field is a normal editing state and the
 * panel's job is to show "not a port yet", not an error.
 */
export function parsePreviewPort(input: string): number | undefined {
  if (!/^\d+$/.test(input)) return undefined
  const port = Number(input)
  return port >= MIN_PREVIEW_PORT && port <= MAX_PREVIEW_PORT ? port : undefined
}

/**
 * Normalizes a URL path suffix to one that can be appended to a host.
 *
 * `''` and `'/'` both mean "the root"; anything else is forced to start with `/`
 * (so `index.html` works as typed) and kept as-is otherwise — the guest serves the
 * path, and rewriting it here would produce a URL that opens somewhere other than
 * what the operator typed.
 */
export function normalizePreviewPath(path: string): string {
  const trimmed = path.trim()
  if (trimmed === '' || trimmed === '/') return ''
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

export interface PreviewUrlInput {
  readonly domain: string
  readonly sandboxId: string
  readonly port: number
  /** Path suffix; normalized by {@link normalizePreviewPath}. */
  readonly path?: string
  /** `https` unless the deployment's proxy is reached over plain HTTP. */
  readonly scheme?: 'https' | 'http'
}

/** The host a port of this sandbox answers on. */
export function buildPreviewHost(domain: string, sandboxId: string, port: number): string {
  return `${port}-${sandboxId}.${domain}`
}

/** The full URL: scheme, per-port host, and the path suffix. */
export function buildPreviewUrl(input: PreviewUrlInput): string {
  const host = buildPreviewHost(input.domain, input.sandboxId, input.port)
  return `${input.scheme ?? 'https'}://${host}${normalizePreviewPath(input.path ?? '')}`
}

/**
 * The header line a programmatic client needs for a restricted sandbox.
 *
 * A browser navigation cannot carry headers, so this is for `curl`-shaped clients —
 * the panel says so rather than implying the Open button works for both exposures.
 */
export function previewTokenHeaderName(): 'e2b-traffic-access-token' {
  return 'e2b-traffic-access-token'
}
