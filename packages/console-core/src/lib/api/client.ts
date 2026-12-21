import { ErrorResponseSchema, parseRetryAfterMs } from '@corevelos/contract'
import type { z } from 'zod'

import { consoleEnv } from '../../runtime/env'

import { parseContentDispositionFilename } from './content-disposition'
import { ApiError } from './errors'

/**
 * The single HTTP boundary between the console and the control plane.
 *
 * Three jobs, all of them worth doing exactly once:
 *
 *  1. Attach the bearer token. The token is pulled through a registered getter
 *     rather than imported, so the auth module can own storage and expiry without
 *     this module depending on it — and so a token rotation is picked up on the
 *     next request with no cache to invalidate.
 *  2. Turn every failure into an `ApiError` with a code worth branching on. A
 *     component should never have to inspect `response.status`.
 *  3. Validate every success against the contract schema. An API that has drifted
 *     then surfaces as a named error at the boundary instead of as a render crash
 *     three components deep.
 */

type TokenGetter = () => string | null

type CookieAuth = boolean

/**
 * The parts of a response the error path needs, spelled so both transports fit:
 * `fetch` supplies a `Response`, the binary transport supplies an `XMLHttpRequest`.
 */
interface ResponseLike {
  status: number
  statusText: string
  header(name: string): string | null
}

/**
 * Answers a 401 by trying to renew the session, and reports whether it worked.
 * `true` means a fresh bearer is now held and the request is worth sending again.
 */
type UnauthorizedHandler = () => Promise<boolean>

type RequestTimingHook = (path: string) =>
  | {
      response?: (response: Response) => void
      finish: (outcome: 'completed' | 'aborted' | 'network-error' | 'response-error') => void
    }
  | null
  | undefined

type ApiErrorObserver = (error: ApiError) => void

let getToken: TokenGetter = () => null
let onUnauthorized: UnauthorizedHandler | undefined
let useCookieAuth: CookieAuth = false
let onRequestTiming: RequestTimingHook | undefined
let onApiError: ApiErrorObserver | undefined

/**
 * Wires the client to the session. Called once during app bootstrap, before the
 * router mounts, so no query can run against an unconfigured client.
 */
export function configureApiClient(options: {
  getToken: TokenGetter
  onUnauthorized: UnauthorizedHandler
  useCookieAuth?: CookieAuth
  onRequestTiming?: RequestTimingHook
  onApiError?: ApiErrorObserver
}): void {
  getToken = options.getToken
  onUnauthorized = options.onUnauthorized
  useCookieAuth = options.useCookieAuth ?? false
  onRequestTiming = options.onRequestTiming
  onApiError = options.onApiError
}

function csrfToken(): string | undefined {
  if (typeof document === 'undefined') return undefined
  const prefix = `${consoleEnv.csrfCookieName}=`
  const value = document.cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
  return value === undefined ? undefined : decodeURIComponent(value.slice(prefix.length))
}

function isUnsafe(method: string): boolean {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
}

export type QueryValue = string | number | boolean | undefined | null

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  query?: Record<string, QueryValue>
  body?: unknown
  /** Retry token for allocation requests. Validated by their contract. */
  idempotencyKey?: string
  signal?: AbortSignal | undefined
  /**
   * Send without an `Authorization` header. The public health probe and the token
   * exchange are the only two: one has no bearer to offer, the other exists to mint
   * it, and sending a stale token there would turn an expired session into a 401 on
   * the route meant to replace it.
   */
  anonymous?: boolean
  /** Treat `path` as API-root relative: absolute API bases keep their origin; relative bases use this site. */
  rootRelative?: boolean
}

/**
 * `?a=1&b=2`, or the empty string when nothing survives.
 *
 * Empty, `null` and `undefined` values are dropped rather than sent: the API's query
 * schemas are strict, and `?cursor=` is a different request from one with no cursor.
 * Exported because the PTY socket URL needs the same encoding without going through
 * `fetch`.
 */
export function buildQuery(query: Record<string, QueryValue> | undefined): string {
  if (!query) return ''
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue
    search.set(key, String(value))
  }
  const serialized = search.toString()
  return serialized.length > 0 ? `?${serialized}` : ''
}

function buildUrl(options: RequestOptions): string {
  const query = buildQuery(options.query)
  if (!options.rootRelative) return `${consoleEnv.apiBaseUrl}${options.path}${query}`

  // A Pages-hosted SPA may use a separate API hostname. Root-level endpoints such
  // as `/health` still belong to that API origin, not to the static app host. For
  // same-origin deployments, the relative API base keeps the existing site-root
  // behavior and relies on the configured reverse proxy.
  if (/^https?:\/\//i.test(consoleEnv.apiBaseUrl)) {
    return `${new URL(options.path, consoleEnv.apiBaseUrl).toString()}${query}`
  }
  return `${options.path}${query}`
}

/** `null` when the body is absent or is not JSON, so a caller can fall back. */
async function readJsonBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205 || response.status === 304) return null
  const text = await response.text()
  if (text.length === 0) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return { __nonJsonBody: text }
  }
}

/**
 * Maps a non-2xx response onto an `ApiError`.
 *
 * The control plane answers every failure with `ErrorResponseSchema`, so the happy
 * path here is exact. The fallbacks matter anyway: a reverse proxy returning its
 * own 502 HTML, or a dev server answering the SPA's index.html because the proxy
 * is not running, both land here and must still produce something readable.
 *
 * Takes a `ResponseLike` rather than a `Response` because the binary transport
 * below runs on `XMLHttpRequest`, and a failed upload deserves the same envelope
 * parsing, the same codes and the same `retry-after` handling as a failed `fetch`.
 */
function toApiError(response: ResponseLike, body: unknown, requestId: string | undefined): ApiError {
  const retryAfterMs = parseRetryAfterMs(response.header('retry-after'))
  const parsed = ErrorResponseSchema.safeParse(body)

  if (parsed.success) {
    const { code, message, details } = parsed.data.error
    return new ApiError({
      status: response.status,
      // Passed through verbatim rather than narrowed to a known code: an
      // unrecognised code is information, and flattening it would destroy it.
      code,
      message,
      details,
      retryAfterMs,
      requestId,
    })
  }

  const fallbackCode =
    response.status === 401
      ? 'unauthorized'
      : response.status === 403
        ? 'forbidden'
        : response.status === 404
          ? 'not_found'
          : response.status === 429
            ? 'rate_limited'
            : response.status >= 500
              ? 'internal_error'
              : 'bad_request'

  return new ApiError({
    status: response.status,
    code: fallbackCode,
    message: `The control plane returned ${response.status} ${response.statusText || 'without a readable error body'}.`,
    details: body,
    retryAfterMs,
    requestId,
  })
}

/**
 * Performs the call and returns the raw response plus its decoded body.
 *
 * `allowRenewal` is false on the second attempt, so a 401 can cost at most one
 * renewal and one retry however many requests hit an expired token at once.
 */
async function send(
  options: RequestOptions,
  allowRenewal = true,
): Promise<{ response: Response; body: unknown }> {
  const headers = new Headers({ accept: 'application/json' })
  if (options.idempotencyKey !== undefined) headers.set('Idempotency-Key', options.idempotencyKey)

  if (!options.anonymous) {
    if (!useCookieAuth) {
      const token = getToken()
      if (!token) {
        throw new ApiError({
          status: 0,
          code: 'not_authenticated',
          message: 'No access token is held, so the request was not sent.',
        })
      }
      headers.set('authorization', `Bearer ${token}`)
    }
  }

  if (useCookieAuth && isUnsafe(options.method ?? 'GET')) {
    const token = csrfToken()
    if (token !== undefined) headers.set('x-csrf-token', token)
  }

  let payload: string | undefined
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
    payload = JSON.stringify(options.body)
  }

  const timing = onRequestTiming?.(options.path) ?? null
  let response: Response
  try {
    response = await fetch(buildUrl(options), {
      method: options.method ?? 'GET',
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      ...(options.signal ? { signal: options.signal } : {}),
      credentials: useCookieAuth ? 'include' : 'omit',
      redirect: 'error',
    })
  } catch (cause) {
    timing?.finish(cause instanceof DOMException && cause.name === 'AbortError' ? 'aborted' : 'network-error')
    if (cause instanceof DOMException && cause.name === 'AbortError') {
      throw new ApiError({
        status: 0,
        code: 'request_aborted',
        message: 'The request was cancelled.',
        cause,
      })
    }
    throw new ApiError({
      status: 0,
      code: 'network_unreachable',
      message: 'The control plane could not be reached.',
      cause,
    })
  }

  timing?.response?.(response)
  let body: unknown
  try {
    body = await readJsonBody(response)
    timing?.finish('completed')
  } catch (cause) {
    const aborted = options.signal?.aborted || (cause instanceof DOMException && cause.name === 'AbortError')
    timing?.finish(aborted ? 'aborted' : 'response-error')
    if (aborted) {
      throw new ApiError({
        status: 0,
        code: 'request_aborted',
        message: 'The request was cancelled.',
        cause,
      })
    }
    throw new ApiError({
      status: 0,
      code: 'network_unreachable',
      message: 'The connection was interrupted while reading the response.',
      cause,
    })
  }

  if (!response.ok) {
    const error = toApiError(
      {
        status: response.status,
        statusText: response.statusText,
        header: (name) => response.headers.get(name),
      },
      body,
      response.headers.get('x-request-id') ?? undefined,
    )
    // A rejected token is a property of the session, not of this call, so recovery
    // happens here rather than in each caller's error handler: renew once, then
    // replay the request. If renewal is impossible the session has already been
    // ended with the reason, and the original error stands.
    if (response.status === 401 && !options.anonymous && allowRenewal && onUnauthorized) {
      if (await onUnauthorized()) return send(options, false)
    }
    onApiError?.(error)
    throw error
  }

  return { response, body }
}

/**
 * Sends a request and validates the response against `schema`.
 *
 * The schema is required, not optional: a route that returns a body has a
 * contract, and skipping validation here is what lets a drifted field reach a
 * component as `undefined` and crash it far from the cause.
 */
export async function apiRequest<S extends z.ZodType>(
  schema: S,
  options: RequestOptions,
): Promise<z.output<S>> {
  const { body } = await send(options)
  const parsed = schema.safeParse(body)

  if (!parsed.success) {
    throw new ApiError({
      status: 0,
      code: 'response_contract_mismatch',
      message: `The response to ${options.method ?? 'GET'} ${options.path} does not match the API contract.`,
      details: parsed.error.issues,
    })
  }

  return parsed.data as z.output<S>
}

/** For the routes that answer 204 with no body — currently only sandbox delete. */
export async function apiRequestVoid(options: RequestOptions): Promise<void> {
  await send(options)
}

// ── Streaming (SSE) ────────────────────────────────────────────────────────
//
// A third transport beside JSON and binary, for the server→client-only feeds.
// It returns the raw `Response` with its body unread: an event stream is
// consumed incrementally by the caller's parser, and reading it here would
// buffer the whole feed into memory — the opposite of why it exists. The
// boundary keeps the same three promises as `send` (bearer attached, failures
// mapped to `ApiError`, one renewal-and-retry on a rejected token) and adds a
// deliberate fourth: no timeout. A stream's lifetime is its consumer's, and a
// keepalive-disciplined feed can legitimately outlive any per-request budget.

export interface StreamRequestOptions {
  method?: 'GET' | 'POST'
  path: string
  query?: Record<string, QueryValue>
  body?: unknown
  signal?: AbortSignal | undefined
}

/**
 * Opens a server-sent event stream. Resolves only on a 2xx; every failure is
 * an `ApiError`, so a failed open looks like every other failed call.
 */
export async function apiStream(options: StreamRequestOptions, allowRenewal = true): Promise<Response> {
  const token = useCookieAuth ? null : getToken()
  if (!useCookieAuth && !token) {
    throw new ApiError({
      status: 0,
      code: 'not_authenticated',
      message: 'No access token is held, so the stream was not opened.',
    })
  }

  let response: Response
  try {
    const method = options.method ?? 'GET'
    const headers = new Headers({ accept: 'text/event-stream' })
    if (token !== null) headers.set('authorization', `Bearer ${token}`)
    const csrf = csrfToken()
    if (useCookieAuth && isUnsafe(method) && csrf !== undefined) headers.set('x-csrf-token', csrf)
    let payload: string | undefined
    if (options.body !== undefined) {
      headers.set('content-type', 'application/json')
      payload = JSON.stringify(options.body)
    }
    response = await fetch(buildUrl({ path: options.path, query: options.query }), {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      ...(options.signal ? { signal: options.signal } : {}),
      credentials: useCookieAuth ? 'include' : 'omit',
      redirect: 'error',
    })
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') {
      throw new ApiError({
        status: 0,
        code: 'request_aborted',
        message: 'The stream was cancelled.',
        cause,
      })
    }
    throw new ApiError({
      status: 0,
      code: 'network_unreachable',
      message: 'The control plane could not be reached.',
      cause,
    })
  }

  if (!response.ok) {
    let body: unknown
    try {
      body = await readJsonBody(response)
    } catch (cause) {
      if (options.signal?.aborted || (cause instanceof DOMException && cause.name === 'AbortError')) {
        throw new ApiError({
          status: 0,
          code: 'request_aborted',
          message: 'The stream was cancelled.',
          cause,
        })
      }
      throw new ApiError({
        status: 0,
        code: 'network_unreachable',
        message: 'The connection was interrupted while reading the stream error.',
        cause,
      })
    }
    const error = toApiError(
      {
        status: response.status,
        statusText: response.statusText,
        header: (name) => response.headers.get(name),
      },
      body,
      response.headers.get('x-request-id') ?? undefined,
    )
    if (response.status === 401 && allowRenewal && onUnauthorized) {
      if (await onUnauthorized()) return apiStream(options, false)
    }
    onApiError?.(error)
    throw error
  }

  return response
}

// ── Binary transfer (stage S4 item 6) ─────────────────────────────────────
//
// A second transport beside `fetch`, on `XMLHttpRequest`, for exactly one reason:
// `fetch` cannot report upload progress. There is no event, no callback and no
// stream position on a request body — a request-body `ReadableStream` needs HTTP/2
// and duplex support that no Safari ships, and even then it reports what the page
// has *handed over*, not what the network has taken. A progress bar driven by a
// timer instead of by the transfer is a lie that gets more convincing the slower
// the connection is, so the console uses the transport that can tell the truth.
//
// `Blob` bodies rather than streams for a second reason: a 401 mid-upload is
// recoverable here. A Blob can be sent twice, so the renewal-and-replay the JSON
// path does is available to a 32 MiB upload too; a consumed stream could not.

/** What a transfer has moved so far. `total` is absent until the transport knows. */
export interface TransferProgress {
  loaded: number
  total: number | undefined
}

export interface BinaryRequestOptions {
  path: string
  query?: Record<string, QueryValue>
  signal?: AbortSignal | undefined
  /** Called on every progress event of the direction that carries the bytes. */
  onProgress?: ((progress: TransferProgress) => void) | undefined
}

/** `null` when the text is absent or is not JSON, so a caller can fall back. */
function parseJsonText(text: string): unknown {
  if (text.length === 0) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return { __nonJsonBody: text }
  }
}

function abortedError(): ApiError {
  return new ApiError({ status: 0, code: 'request_aborted', message: 'The transfer was cancelled.' })
}

/**
 * One `XMLHttpRequest`, with the same auth, renewal and error mapping as `send`.
 *
 * `allowRenewal` is false on the replay for the same reason it is there: a 401
 * costs at most one renewal and one retry, however many transfers hit an expired
 * token at once.
 */
async function sendBinary(
  method: 'GET' | 'POST',
  options: BinaryRequestOptions,
  body: Blob | undefined,
  allowRenewal = true,
): Promise<{ status: number; blob: Blob; header(name: string): string | null }> {
  const token = useCookieAuth ? null : getToken()
  if (!useCookieAuth && !token) {
    throw new ApiError({
      status: 0,
      code: 'not_authenticated',
      message: 'No access token is held, so the transfer was not started.',
    })
  }

  const result = await new Promise<{
    status: number
    statusText: string
    blob: Blob
    header(name: string): string | null
  }>((resolve, reject) => {
    if (options.signal?.aborted) {
      // Nothing to abort yet: `xhr.abort()` before `send` fires no event, so a
      // signal that is already aborted has to be answered directly or this
      // promise would never settle.
      reject(abortedError())
      return
    }

    const xhr = new XMLHttpRequest()
    xhr.open(method, buildUrl({ path: options.path, query: options.query }), true)
    // A Blob, so an error envelope and a downloaded file are read the same way and
    // a large download is never materialised as a JavaScript string.
    xhr.responseType = 'blob'
    if (token !== null) xhr.setRequestHeader('authorization', `Bearer ${token}`)
    const csrf = csrfToken()
    if (useCookieAuth && csrf !== undefined) xhr.setRequestHeader('x-csrf-token', csrf)
    xhr.setRequestHeader('accept', 'application/octet-stream, application/json')
    if (body !== undefined) xhr.setRequestHeader('content-type', 'application/octet-stream')
    xhr.withCredentials = useCookieAuth

    const { onProgress } = options
    if (onProgress) {
      const report = (event: ProgressEvent): void => {
        onProgress({ loaded: event.loaded, total: event.lengthComputable ? event.total : undefined })
      }
      // The direction that carries the payload: the request for an upload, the
      // response for a download. Listening to both would report one as the other.
      if (body === undefined) xhr.addEventListener('progress', report)
      else xhr.upload.addEventListener('progress', report)
    }

    xhr.addEventListener('load', () => {
      resolve({
        status: xhr.status,
        statusText: xhr.statusText,
        // `response` is null for a 204 or a failed CORS preflight.
        blob: (xhr.response as Blob | null) ?? new Blob([]),
        header: (name) => xhr.getResponseHeader(name),
      })
    })
    // `error` is also what a browser reports for a CORS rejection, which it
    // deliberately does not distinguish from an unreachable host.
    xhr.addEventListener('error', () => {
      reject(
        new ApiError({
          status: 0,
          code: 'network_unreachable',
          message: 'The control plane could not be reached, so the transfer did not finish.',
        }),
      )
    })
    xhr.addEventListener('abort', () => {
      reject(abortedError())
    })
    options.signal?.addEventListener('abort', () => { xhr.abort() }, { once: true })

    xhr.send(body ?? null)
  })

  if (result.status >= 200 && result.status < 300) return result

  const error = toApiError(
    result,
    parseJsonText(await result.blob.text()),
    result.header('x-request-id') ?? undefined,
  )
  if (result.status === 401 && allowRenewal && onUnauthorized) {
    if (await onUnauthorized()) return sendBinary(method, options, body, false)
  }
  throw error
}

/**
 * Uploads raw bytes and validates the JSON answer, as `apiRequest` does.
 *
 * The body goes up as `application/octet-stream` with nothing wrapped around it:
 * no base64, which would add a third to every byte and buffer a second copy on
 * each end, and no multipart, which would add an envelope for a single file.
 */
export async function apiUpload<S extends z.ZodType>(
  schema: S,
  options: BinaryRequestOptions & { body: Blob },
): Promise<z.output<S>> {
  const { blob } = await sendBinary('POST', options, options.body)
  const parsed = schema.safeParse(parseJsonText(await blob.text()))

  if (!parsed.success) {
    throw new ApiError({
      status: 0,
      code: 'response_contract_mismatch',
      message: `The response to POST ${options.path} does not match the API contract.`,
      details: parsed.error.issues,
    })
  }

  return parsed.data as z.output<S>
}

/**
 * Downloads bytes, with the filename the API named them by.
 *
 * `filename` is whatever `Content-Disposition` carried, which is the guest's own
 * basename; it is `undefined` when the header is missing or unusable — as it is
 * cross-origin unless the API exposes the header, which is why `app.ts` does.
 */
export async function apiDownload(
  options: BinaryRequestOptions,
): Promise<{ blob: Blob; filename: string | undefined }> {
  const { blob, header } = await sendBinary('GET', options, undefined)
  return { blob, filename: parseContentDispositionFilename(header('content-disposition')) }
}
