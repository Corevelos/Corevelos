import { createHash, randomBytes } from 'node:crypto'
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import net from 'node:net'
import { Duplex, pipeline } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { HostedHostnameSchema } from '@corevelos/contract'
import { MUX_WS_MAX_PAYLOAD, MuxSession } from './mux.js'
import type { EdgeQuery, EdgeRoute } from './service.js'
import {
  clientBucketOf,
  EdgeOverloadError,
  EdgeOverloadManager,
  FairWaitQueue,
  IpRateLimiter,
  ServiceCircuitBreaker,
  type QueuedWaiter,
  type ServiceTier,
} from './trafficControl.js'

const FRAME = 64 * 1024
const LEGACY_HTTP_CONCURRENCY = 128
const LEGACY_HTTP_QUEUE = 256
const DEFAULT_FREE_HTTP_CONCURRENCY = 150
const DEFAULT_FREE_HTTP_QUEUE = 200
const DEFAULT_PAID_HTTP_CONCURRENCY = 500
const DEFAULT_PAID_HTTP_QUEUE = 500
const DEFAULT_FREE_PERSISTENT = 32
const DEFAULT_PAID_PERSISTENT = 256
const DEFAULT_MAX_HTTP_STREAMS = 4096
const DEFAULT_MAX_PERSISTENT_STREAMS = 2048
const DEFAULT_MAX_PUBLISHERS = 1024
const DEFAULT_MAX_CONNECTIONS = 4096
const DEFAULT_MAX_UPGRADING = 256
const DEFAULT_QUEUE_TIMEOUT = 5_000
const DEFAULT_UPLOAD_IDLE_MS = 15_000
const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60_000
const DEFAULT_MUX_PING_INTERVAL_MS = 20_000
const DEFAULT_MUX_PONG_TIMEOUT_MS = 45_000
const IDLE = 5 * 60_000
const CONNECT_TIMEOUT = 7_000
const DRAIN_TIMEOUT = 30_000
const MAX_UNVERIFIED = 60_000
const IP_RATE_WINDOW_MS = 10_000
const tokenPattern = /^Bearer ([A-Za-z0-9_-]{43})$/

type Lookup = ((input: EdgeQuery) => Promise<EdgeRoute | null>) & {
  invalidateService?: (serviceId: string) => void
}
type StreamKind = 'http' | 'persistent'
export type HostingGatewayOptions = {
  connectHost: string
  connectPort?: number
  lookup: Lookup
  routeCheckIntervalMs?: number
  muxPingIntervalMs?: number
  muxPongTimeoutMs?: number
  requestTimeoutMs?: number
  maxHttpStreams?: number
  maxPersistentStreams?: number
  maxPublishers?: number
  maxConnections?: number
  maxUpgrading?: number
  memoryLimitBytes?: number
  freeHttpConcurrency?: number
  freeHttpQueue?: number
  paidHttpConcurrency?: number
  paidHttpQueue?: number
  freePersistentLimit?: number
  paidPersistentLimit?: number
  ipRateLimitPer10s?: number
  wsRateLimitPer10s?: number
  drainTimeoutMs?: number
  queueTimeoutMs?: number
  uploadIdleMs?: number
  overloadSample?: () => { rssBytes: number, lagMs: number }
}
type Publisher = {
  route: EdgeRoute
  socket: WebSocket
  mux?: MuxSession
  httpStreams: Set<Duplex>
  persistentStreams: Set<Duplex>
  privateStreams: Map<Duplex, string>
  pending: Set<string>
  pendingHttpCount: number
  pendingPersistentCount: number
  breaker: ServiceCircuitBreaker
  verifiedAt: number
  lastPongAt: number
  pingSeq: number
}
type Pending = {
  publisher: Publisher
  kind: StreamKind
  resolve: (socket: WebSocket) => void
  reject: (error: Error) => void
}

function websocketStream(ws: WebSocket): Duplex {
  let peerEnded = false
  let sentEnd = false
  let idle: NodeJS.Timeout | undefined
  const touch = () => {
    clearTimeout(idle)
    idle = setTimeout(() => stream.destroy(new Error('Idle tunnel.')), IDLE).unref()
  }
  const stream = new Duplex({
    allowHalfOpen: true,
    readableHighWaterMark: FRAME * 2,
    writableHighWaterMark: FRAME * 2,
    read() { ws.resume() },
    write(chunk: Buffer, _encoding, callback) {
      touch()
      let offset = 0
      const send = (error?: Error) => {
        if (error || offset === chunk.length) return callback(error)
        const part = chunk.subarray(offset, offset + FRAME)
        offset += part.length
        ws.send(part, { binary: true }, send)
      }
      send()
    },
    final(callback) {
      sentEnd = true
      ws.send('end', { binary: false }, error => {
        callback(error)
        if (peerEnded && ws.readyState === WebSocket.OPEN) ws.close()
      })
    },
    destroy(error, callback) {
      clearTimeout(idle)
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CLOSING) ws.terminate()
      callback(error)
    },
  })
  stream.on('error', () => {})
  ws.on('message', (data, binary) => {
    touch()
    if (!binary && !peerEnded && data.toString() === 'end') {
      peerEnded = true
      stream.push(null)
      if (sentEnd && ws.readyState === WebSocket.OPEN) ws.close()
    } else if (binary && !peerEnded && Buffer.isBuffer(data)) {
      if (!stream.push(data)) ws.pause()
    } else {
      stream.destroy(new Error('Invalid tunnel frame.'))
    }
  })
  ws.on('error', error => stream.destroy(error))
  ws.on('close', () => {
    if (!peerEnded || !sentEnd) stream.destroy(new Error('Tunnel closed.'))
    else clearTimeout(idle)
  })
  touch()
  return stream
}

function bridge(from: Duplex, to: Duplex) {
  from.pipe(to)
  to.pipe(from)
  from.on('error', () => to.destroy())
  to.on('error', () => from.destroy())
  from.once('close', () => to.destroy())
  to.once('close', () => from.destroy())
}

function cleanHeaders(headers: IncomingHttpHeaders, upgrade = false): IncomingHttpHeaders {
  const connection = new Set(headers.connection?.split(',').map(value => value.trim().toLowerCase()))
  const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
    'te', 'trailer', 'transfer-encoding', 'upgrade'])
  const output: IncomingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !connection.has(name) && !hopByHop.has(name)) output[name] = value
  }
  if (upgrade) {
    output.connection = 'Upgrade'
    output.upgrade = 'websocket'
  }
  return output
}

function responseCacheControl(status: number, headers: IncomingHttpHeaders): string {
  const contentType = String(headers['content-type'] ?? '').toLowerCase()
  if (contentType.includes('text/event-stream')) return 'no-store, no-transform'
  if (status < 200 || status >= 400 || headers['set-cookie']) return 'no-store'
  if (contentType.includes('text/html')) return 'no-store'
  const raw = headers['cache-control']
  const upstream = Array.isArray(raw) ? raw.join(', ') : raw
  if (upstream) {
    const trimmed = upstream.trim()
    if (/\bno-store\b/i.test(trimmed)) return 'no-store'
    // Keep Cloudflare shared edge caching disabled while allowing the browser to reuse immutable static chunks.
    return /\bprivate\b/i.test(trimmed)
      ? trimmed
      : /\bpublic\b/i.test(trimmed)
        ? trimmed.replace(/\bpublic\b/gi, 'private')
        : `private, ${trimmed}`
  }
  if ((headers.etag || headers['last-modified']) &&
      /^(application\/javascript|text\/javascript|text\/css|font\/|image\/|application\/font|application\/wasm)\b/.test(contentType)) {
    return 'private, no-cache'
  }
  return 'no-store'
}

function requestHeaders(req: IncomingMessage, upgrade = false, nextEdgeHop = 1): IncomingHttpHeaders {
  const headers = cleanHeaders(req.headers, upgrade)
  for (const name of Object.keys(headers)) {
    if (name.startsWith('cf-') || name.startsWith('x-forwarded-') || name === 'forwarded' ||
        name === 'e2b-traffic-access-token' || name === 'x-corevelos-connection') delete headers[name]
  }
  const ip = req.headers['cf-connecting-ip']
  if (typeof ip === 'string' && net.isIP(ip)) headers['x-forwarded-for'] = ip
  headers.host = req.headers.host
  headers['x-forwarded-host'] = req.headers.host
  headers['x-forwarded-proto'] = 'https'
  headers['x-corevelos-edge'] = String(nextEdgeHop)
  if (!upgrade) headers.connection = 'close'
  return headers
}

function clientIpOf(req: IncomingMessage | undefined, socket: Duplex): string | undefined {
  const forwarded = req?.headers['cf-connecting-ip']
  if (typeof forwarded === 'string' && net.isIP(forwarded)) return forwarded
  if ('remoteAddress' in socket && typeof socket.remoteAddress === 'string') return socket.remoteAddress
  return undefined
}

function edgeHopCount(req: IncomingMessage): number {
  const raw = req.headers['x-corevelos-edge']
  const value = Number(Array.isArray(raw) ? raw[0] : raw)
  return Number.isFinite(value) && value >= 0 ? value : 0
}

function requestHost(req: IncomingMessage, connectHost: string, connectPort: number) {
  const authority = req.headers.host?.toLowerCase()
  const host = authority === `${connectHost}:${connectPort}` ? connectHost : authority?.replace(/:443$/, '')
  const result = HostedHostnameSchema.safeParse(host)
  return result.success ? result.data : undefined
}

function requestPath(req: IncomingMessage) {
  return req.url?.startsWith('/') && !req.url.startsWith('//') && !req.url.includes('\\') ? req.url : undefined
}

function httpError(res: ServerResponse, status: number, options: { retryAfterSeconds?: number, closeConnection?: boolean } = {}) {
  if (res.headersSent || res.destroyed) return res.destroy()
  const headers: Record<string, string> = {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  }
  if ((status === 429 || status === 503) && options.retryAfterSeconds) {
    headers['retry-after'] = String(options.retryAfterSeconds)
  }
  if (options.closeConnection) headers.connection = 'close'
  res.writeHead(status, headers)
  const message = status === 404
    ? 'Hosted service not found.\n'
    : status === 429
      ? 'Too many requests.\n'
      : status === 508
        ? 'Loop detected.\n'
        : 'Hosted service unavailable.\n'
  res.end(message)
}

function deny(socket: Duplex, status = 404, retryAfterSeconds?: number) {
  if (socket.destroyed) return
  const extra = (status === 429 || status === 503) && retryAfterSeconds ? `Retry-After: ${retryAfterSeconds}\r\n` : ''
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? 'Error'}\r\nConnection: close\r\n${extra}Content-Length: 0\r\n\r\n`)
}

export function createHostingGateway({
  connectHost,
  connectPort = 443,
  lookup,
  routeCheckIntervalMs = 20_000,
  muxPingIntervalMs = DEFAULT_MUX_PING_INTERVAL_MS,
  muxPongTimeoutMs = DEFAULT_MUX_PONG_TIMEOUT_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  maxHttpStreams = DEFAULT_MAX_HTTP_STREAMS,
  maxPersistentStreams = DEFAULT_MAX_PERSISTENT_STREAMS,
  maxPublishers = DEFAULT_MAX_PUBLISHERS,
  maxConnections = DEFAULT_MAX_CONNECTIONS,
  maxUpgrading = DEFAULT_MAX_UPGRADING,
  memoryLimitBytes,
  freeHttpConcurrency = DEFAULT_FREE_HTTP_CONCURRENCY,
  freeHttpQueue = DEFAULT_FREE_HTTP_QUEUE,
  paidHttpConcurrency = DEFAULT_PAID_HTTP_CONCURRENCY,
  paidHttpQueue = DEFAULT_PAID_HTTP_QUEUE,
  freePersistentLimit = DEFAULT_FREE_PERSISTENT,
  paidPersistentLimit = DEFAULT_PAID_PERSISTENT,
  ipRateLimitPer10s = 600,
  wsRateLimitPer10s = 30,
  drainTimeoutMs = DRAIN_TIMEOUT,
  queueTimeoutMs = DEFAULT_QUEUE_TIMEOUT,
  uploadIdleMs = DEFAULT_UPLOAD_IDLE_MS,
  overloadSample,
}: HostingGatewayOptions) {
  const websocket = new WebSocketServer({ noServer: true, maxPayload: MUX_WS_MAX_PAYLOAD, perMessageDeflate: false })
  const publishers = new Map<string, Publisher>()
  const draining = new Map<Publisher, { revision: number, timeout: NodeJS.Timeout }>()
  const pending = new Map<string, Pending>()
  const sockets = new Set<Duplex>()
  const waitQueue = new FairWaitQueue()
  const overloadManager = new EdgeOverloadManager({ memoryLimitBytes, sample: overloadSample })
  const httpIpLimiter = new IpRateLimiter(ipRateLimitPer10s, IP_RATE_WINDOW_MS)
  const persistentIpLimiter = new IpRateLimiter(wsRateLimitPer10s, IP_RATE_WINDOW_MS)
  let activeHttpStreams = 0
  let activePersistentStreams = 0
  let upgrading = 0
  let drainingGateway = false
  let closed = false
  let drainResolvers: Array<() => void> = []

  function resolveDrainWaiters() {
    if (activeHttpStreams > 0 || activePersistentStreams > 0 || pending.size > 0) return
    const list = drainResolvers
    drainResolvers = []
    for (const done of list) done()
  }

  function serviceLimits(publisher: Publisher, kind: StreamKind) {
    const tier: ServiceTier = publisher.route.tier ?? 'free'
    if (kind === 'http') {
      if (!publisher.mux) {
        return tier === 'paid'
          ? { concurrency: paidHttpConcurrency, queue: paidHttpQueue }
          : { concurrency: LEGACY_HTTP_CONCURRENCY, queue: LEGACY_HTTP_QUEUE }
      }
      return tier === 'paid'
        ? { concurrency: paidHttpConcurrency, queue: paidHttpQueue }
        : { concurrency: freeHttpConcurrency, queue: freeHttpQueue }
    }
    const maxPersistent = tier === 'paid' ? paidPersistentLimit : freePersistentLimit
    return { concurrency: maxPersistent, queue: Math.min(maxPersistent, 128) }
  }

  function hasCapacity(target: Publisher, kind: StreamKind): boolean {
    const { concurrency } = serviceLimits(target, kind)
    if (kind === 'http') {
      return activeHttpStreams < maxHttpStreams &&
        (target.httpStreams.size + target.pendingHttpCount) < concurrency
    }
    return activePersistentStreams < maxPersistentStreams &&
      (target.persistentStreams.size + target.pendingPersistentCount) < concurrency
  }

  function notifyWaiters(preferredServiceId?: string) {
    if (closed || drainingGateway) return
    waitQueue.dispatch(undefined, 32)
  }

  function releaseSlotCount(kind: StreamKind, serviceId?: string) {
    if (kind === 'http') activeHttpStreams = Math.max(0, activeHttpStreams - 1)
    else activePersistentStreams = Math.max(0, activePersistentStreams - 1)
    notifyWaiters(serviceId)
    if (drainingGateway) resolveDrainWaiters()
  }

  function stopPublisher(publisher: Publisher) {
    if (publishers.get(publisher.route.id) === publisher) {
      publishers.delete(publisher.route.id)
      lookup.invalidateService?.(publisher.route.id)
      waitQueue.clearService(publisher.route.id, new EdgeOverloadError('Service disconnected.', 503, 1))
    }
    clearTimeout(draining.get(publisher)?.timeout)
    draining.delete(publisher)
    for (const id of [...publisher.pending]) pending.get(id)?.reject(new Error('Service disconnected.'))
    publisher.mux?.destroyAll('Service disconnected.')
    for (const stream of [...publisher.httpStreams]) stream.destroy()
    for (const stream of [...publisher.persistentStreams]) stream.destroy()
    publisher.socket.terminate()
    notifyWaiters()
    if (drainingGateway) resolveDrainWaiters()
  }

  function finishDrain(publisher: Publisher) {
    if (draining.has(publisher) && !publisher.pending.size &&
        !publisher.pendingHttpCount && !publisher.pendingPersistentCount &&
        !publisher.httpStreams.size && !publisher.persistentStreams.size) {
      stopPublisher(publisher)
    }
  }

  function startPublisher(route: EdgeRoute, socket: WebSocket, mode: 'v1' | 'v2' | 'v3') {
    const previous = publishers.get(route.id)
    if (previous && previous.route.revision > route.revision) return socket.close(1008)
    const now = performance.now()
    const publisher: Publisher = {
      route,
      socket,
      httpStreams: new Set(),
      persistentStreams: new Set(),
      privateStreams: new Map(),
      pending: new Set(),
      pendingHttpCount: 0,
      pendingPersistentCount: 0,
      breaker: new ServiceCircuitBreaker(),
      verifiedAt: now,
      lastPongAt: now,
      pingSeq: 0,
    }
    if (mode === 'v3') {
      publisher.mux = new MuxSession(socket, {
        onInvalidFrame: () => stopPublisher(publisher),
        onPong: () => { publisher.lastPongAt = performance.now() },
      })
    } else {
      socket.on('message', () => stopPublisher(publisher))
    }
    publishers.set(route.id, publisher)
    lookup.invalidateService?.(route.id)
    socket.on('error', () => stopPublisher(publisher))
    socket.once('close', () => stopPublisher(publisher))
    if (mode === 'v2' || mode === 'v3') {
      socket.send('ready', error => { if (error) stopPublisher(publisher) })
    }
    if (!previous) return
    if (previous.route.revision === route.revision) return stopPublisher(previous)
    draining.set(previous, {
      revision: route.revision,
      timeout: setTimeout(() => stopPublisher(previous), drainTimeoutMs).unref(),
    })
    finishDrain(previous)
  }

  async function acquireSlot(
    route: EdgeRoute,
    client: Duplex,
    kind: StreamKind,
    clientKey?: string,
  ): Promise<{ publisher: Publisher, kind: StreamKind, id?: string, releaseProbe: () => void }> {
    if (closed || drainingGateway) throw new EdgeOverloadError('Hosted edge is draining.', 503, 2)
    const initial = publishers.get(route.id)
    const eligible = (target: Publisher | undefined): target is Publisher =>
      Boolean(target && publishers.get(route.id) === target && target.route.revision === route.revision &&
        target.socket.readyState === WebSocket.OPEN && !client.destroyed && !closed && !drainingGateway)
    if (initial && initial.route.revision !== route.revision) {
      lookup.invalidateService?.(route.id)
      throw new EdgeOverloadError('Hosted service unavailable.', 503, 1)
    }
    if (!eligible(initial)) {
      throw new EdgeOverloadError('Hosted service unavailable.', 503, 1)
    }

    const tier: ServiceTier = initial.route.tier ?? route.tier ?? 'free'
    const overload = overloadManager.evaluateNow()
    if (overload === 'critical') {
      if (tier === 'free') {
        waitQueue.clearService(route.id, new EdgeOverloadError('Edge under critical load.', 503, 3))
        throw new EdgeOverloadError('Edge under critical load.', 503, 3)
      }
      if (!hasCapacity(initial, kind)) throw new EdgeOverloadError('Edge under critical load.', 503, 2)
    } else if (overload === 'elevated' && tier === 'free' && waitQueue.totalQueued() > 0) {
      throw new EdgeOverloadError('Edge under elevated load.', 503, 2)
    }

    if (clientKey) {
      const limiter = kind === 'http' ? httpIpLimiter : persistentIpLimiter
      const rate = limiter.allow(`${route.id}:${clientKey}`)
      if (!rate.ok) throw new EdgeOverloadError('Too many requests.', 429, rate.retryAfterSeconds)
    }

    // Acquire circuit-breaker permission ONLY after overload/rate-limit checks pass so
    // shed/rate-limited requests never consume a half-open probe slot.
    const probe = initial.breaker.tryAcquire()
    if (!probe.allowed) throw new EdgeOverloadError('Hosted service circuit breaker open.', 503, 3)

    const reserve = (target: Publisher) => {
      if (kind === 'http') activeHttpStreams++
      else activePersistentStreams++
      if (kind === 'http') target.pendingHttpCount++
      else target.pendingPersistentCount++
      if (target.mux) return { publisher: target, kind, releaseProbe: probe.release }
      const id = randomBytes(32).toString('base64url')
      target.pending.add(id)
      return { publisher: target, kind, id, releaseProbe: probe.release }
    }

    if (hasCapacity(initial, kind)) return reserve(initial)

    waitQueue.shedStale()
    const limits = serviceLimits(initial, kind)
    const globalQueueLimit = maxHttpStreams + maxPersistentStreams
    if (waitQueue.sizeOf(route.id) >= limits.queue || waitQueue.totalQueued() >= globalQueueLimit) {
      probe.release()
      throw new EdgeOverloadError('Hosted service queue full.', 503, 1)
    }

    return new Promise<{ publisher: Publisher, kind: StreamKind, id?: string, releaseProbe: () => void }>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timeout)
        waitQueue.remove(waiter)
        client.off('close', cancel)
      }
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        cleanup()
        probe.release()
        reject(error)
      }
      const cancel = () => fail(new Error('Client disconnected.'))
      const waiter: QueuedWaiter = {
        serviceId: route.id,
        tier,
        bucket: clientBucketOf(clientKey),
        enqueuedAt: performance.now(),
        tryDispatch: () => {
          if (settled) return false
          if (!eligible(initial)) {
            fail(new EdgeOverloadError('Hosted service unavailable.', 503, 1))
            return false
          }
          if (!hasCapacity(initial, kind)) return false
          settled = true
          clearTimeout(timeout)
          client.off('close', cancel)
          resolve(reserve(initial))
          return true
        },
        reject: error => {
          if (settled) return
          settled = true
          clearTimeout(timeout)
          client.off('close', cancel)
          probe.release()
          reject(error)
        },
      }
      const timeout = setTimeout(() => fail(new EdgeOverloadError('Hosted service timed out waiting for slot.', 503, 1)), queueTimeoutMs).unref()
      waitQueue.enqueue(waiter)
      client.once('close', cancel)
    })
  }

  function trackStream(publisher: Publisher, stream: Duplex, kind: StreamKind, clientFingerprint?: string) {
    const bucket = kind === 'http' ? publisher.httpStreams : publisher.persistentStreams
    bucket.add(stream)
    if (clientFingerprint) publisher.privateStreams.set(stream, clientFingerprint)
    stream.once('close', () => {
      bucket.delete(stream)
      publisher.privateStreams.delete(stream)
      finishDrain(publisher)
      releaseSlotCount(kind, publisher.route.id)
    })
    return stream
  }

  async function open(
    route: EdgeRoute,
    client: Duplex,
    options: { kind?: StreamKind, clientIp?: string, clientFingerprint?: string } = {},
  ): Promise<{ stream: Duplex, publisher: Publisher, releaseProbe: () => void }> {
    const kind = options.kind ?? 'http'
    const slot = await acquireSlot(route, client, kind, options.clientIp)
    const { publisher, id, releaseProbe } = slot
    if (publisher.mux) {
      let reserved = true
      const transferReservation = () => {
        if (!reserved) return
        reserved = false
        if (kind === 'http') publisher.pendingHttpCount--
        else publisher.pendingPersistentCount--
      }
      try {
        if (client.destroyed || closed || drainingGateway || publishers.get(route.id) !== publisher) {
          throw new EdgeOverloadError('Hosted service unavailable.', 503, 1)
        }
        const stream = publisher.mux.openStream()
        transferReservation()
        trackStream(publisher, stream, kind, options.clientFingerprint)
        return { stream, publisher, releaseProbe }
      } catch (error) {
        releaseProbe()
        transferReservation()
        finishDrain(publisher)
        releaseSlotCount(kind, publisher.route.id)
        throw error
      }
    }
    if (!id) {
      releaseProbe()
      throw new Error('Missing legacy tunnel token.')
    }
    try {
      const stream = await new Promise<Duplex>((resolve, reject) => {
        const timeout = setTimeout(() => {
          publisher.breaker.recordFailure()
          fail(new Error('Hosted service connection timed out.'))
        }, CONNECT_TIMEOUT).unref()
        const clean = () => {
          clearTimeout(timeout)
          pending.delete(id)
          if (publisher.pending.delete(id)) {
            if (kind === 'http') publisher.pendingHttpCount = Math.max(0, publisher.pendingHttpCount - 1)
            else publisher.pendingPersistentCount = Math.max(0, publisher.pendingPersistentCount - 1)
          }
          client.off('close', cancel)
        }
        const fail = (err: Error) => { clean(); reject(err) }
        const cancel = () => { releaseProbe(); fail(new Error('Client disconnected.')) }
        pending.set(id, {
          publisher,
          kind,
          resolve: socket => {
            clean()
            const stream = websocketStream(socket)
            trackStream(publisher, stream, kind, options.clientFingerprint)
            resolve(stream)
          },
          reject: fail,
        })
        client.once('close', cancel)
        publisher.socket.send(id, error => { if (error && pending.has(id)) fail(error) })
      })
      return { stream, publisher, releaseProbe }
    } catch (error) {
      releaseProbe()
      finishDrain(publisher)
      releaseSlotCount(kind, publisher.route.id)
      throw error
    }
  }

  async function publicHttp(req: IncomingMessage, res: ServerResponse) {
    const closeConnection = drainingGateway || overloadManager.state() !== 'normal'
    const host = requestHost(req, connectHost, connectPort)
    const path = requestPath(req)
    if (!host || host === connectHost || !path) return httpError(res, 404, { closeConnection })
    const hops = edgeHopCount(req)
    if (hops >= 2) return httpError(res, 508, { closeConnection: true })

    let stream: Duplex | undefined
    let publisher: Publisher | undefined
    let releaseProbe: (() => void) | undefined
    let responded = false
    let clientAborted = false
    let uploadTimer: NodeJS.Timeout | undefined
    const clearUploadTimer = () => clearTimeout(uploadTimer)
    try {
      const route = await lookup({ kind: 'hostname', value: host })
      if (!route) return httpError(res, 404, { closeConnection })
      const opened = await open(route, req.socket, { kind: 'http', clientIp: clientIpOf(req, req.socket) })
      stream = opened.stream
      publisher = opened.publisher
      releaseProbe = opened.releaseProbe
      const target = http.request({
        path,
        method: req.method,
        headers: requestHeaders(req, false, hops + 1),
        createConnection: () => stream!,
      }, response => {
        responded = true
        clearUploadTimer()
        publisher?.breaker.recordSuccess()
        const status = response.statusCode ?? 502
        const headers = cleanHeaders(response.headers)
        const contentType = String(response.headers['content-type'] ?? '').toLowerCase()
        const isEventStream = contentType.includes('text/event-stream')
        // A tenant app can set its own cookies without setting cookies on sibling apps.
        if (headers['set-cookie']) headers['set-cookie'] = headers['set-cookie'].map(value => value.replace(/;\s*domain\s*=[^;]*/gi, ''))
        headers['cache-control'] = responseCacheControl(status, response.headers)
        if (isEventStream) headers['x-accel-buffering'] = 'no'
        if (drainingGateway || overloadManager.state() !== 'normal') headers.connection = 'close'
        res.writeHead(status, headers)
        if (isEventStream) res.flushHeaders()
        pipeline(response, res, () => stream?.destroy())
      })
      const armUploadTimer = () => {
        clearTimeout(uploadTimer)
        if (req.readableEnded || req.complete) return
        uploadTimer = setTimeout(() => {
          target.destroy(new Error('Upload stalled.'))
          stream?.destroy()
          httpError(res, 408, { closeConnection: true })
        }, uploadIdleMs).unref()
      }
      req.on('data', armUploadTimer)
      req.once('end', clearUploadTimer)
      req.once('close', clearUploadTimer)
      target.on('error', () => {
        clearUploadTimer()
        if (!responded && !clientAborted) publisher?.breaker.recordFailure()
        else if (!responded) releaseProbe?.()
        httpError(res, 502, { closeConnection: drainingGateway || overloadManager.state() !== 'normal' })
      })
      res.once('close', () => {
        clientAborted = true
        clearUploadTimer()
        if (!responded) releaseProbe?.()
        target.destroy()
        stream?.destroy()
      })
      req.on('error', error => {
        clearUploadTimer()
        if (!responded) releaseProbe?.()
        target.destroy(error)
      })
      armUploadTimer()
      req.pipe(target)
    } catch (error) {
      clearUploadTimer()
      if (!responded) releaseProbe?.()
      stream?.destroy()
      if (error instanceof EdgeOverloadError) {
        return httpError(res, error.statusCode, {
          retryAfterSeconds: error.retryAfterSeconds,
          closeConnection: true,
        })
      }
      httpError(res, 503, { retryAfterSeconds: 1, closeConnection: true })
    }
  }

  function accept(req: IncomingMessage, socket: Duplex, head: Buffer, use: (ws: WebSocket) => void) {
    if (socket.destroyed || closed || drainingGateway) return socket.destroy()
    websocket.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => {})
      use(ws)
    })
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const host = requestHost(req, connectHost, connectPort)
    const path = requestPath(req)
    if (!host || !path || req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket') return deny(socket)
    if (host === connectHost) {
      const token = tokenPattern.exec(req.headers.authorization ?? '')?.[1]
      if (!token) return deny(socket)
      if (path === '/v1/data') {
        const match = pending.get(token)
        if (!match || (publishers.get(match.publisher.route.id) !== match.publisher && !draining.has(match.publisher))) return deny(socket)
        return accept(req, socket, head, match.resolve)
      }
      if (path === '/v1/publish' || path === '/v2/publish' || path === '/v3/publish') {
        const preview = await lookup({ kind: 'publisher-preview', value: token })
        if (!preview) return deny(socket)
        if (!publishers.has(preview.id) && publishers.size >= maxPublishers) return deny(socket, 503, 5)
        // ws validates the upgrade before the candidate can change the stored binding.
        let connection: WebSocket | undefined
        accept(req, socket, head, ws => { connection = ws })
        if (!connection) return
        try {
          const route = await lookup({ kind: 'publisher', value: token })
          if (!route) return connection.close(1008)
          const mode = path === '/v3/publish' ? 'v3' : path === '/v2/publish' ? 'v2' : 'v1'
          if (!closed && !drainingGateway && connection.readyState === WebSocket.OPEN) startPublisher(route, connection, mode)
        } catch {
          connection.close(1013)
        }
        return
      }
      if (path !== '/v1/connect') return deny(socket)
      const route = await lookup({ kind: 'client', value: token })
      if (!route) return deny(socket)
      const { stream, publisher, releaseProbe } = await open(route, socket, {
        kind: 'persistent',
        clientIp: clientIpOf(req, socket),
        clientFingerprint: createHash('sha256').update(token).digest('hex'),
      })
      if (socket.destroyed) {
        releaseProbe()
        return stream.destroy()
      }
      publisher.breaker.recordSuccess()
      socket.once('close', () => stream.destroy())
      return accept(req, socket, head, ws => bridge(websocketStream(ws), stream))
    }
    const hops = edgeHopCount(req)
    if (hops >= 2) return deny(socket, 508)
    const route = await lookup({ kind: 'hostname', value: host })
    if (!route) return deny(socket)
    const { stream, publisher, releaseProbe } = await open(route, socket, {
      kind: 'persistent',
      clientIp: clientIpOf(req, socket),
    })
    if (socket.destroyed) {
      releaseProbe()
      return stream.destroy()
    }
    let upgradedUpstream = false
    const target = http.request({
      path,
      method: 'GET',
      headers: requestHeaders(req, true, hops + 1),
      createConnection: () => stream,
    })
    socket.once('close', () => {
      if (!upgradedUpstream) releaseProbe()
      target.destroy()
      stream.destroy()
    })
    target.once('error', () => {
      if (!upgradedUpstream) publisher.breaker.recordFailure()
      deny(socket, 502)
    })
    target.once('response', response => {
      upgradedUpstream = true
      publisher.breaker.recordSuccess()
      response.destroy()
      deny(socket, response.statusCode ?? 502)
    })
    target.once('upgrade', (response, upstream, firstBytes) => {
      upgradedUpstream = true
      publisher.breaker.recordSuccess()
      const headers = cleanHeaders(response.headers, true)
      delete headers['set-cookie']
      const lines = Object.entries(headers).flatMap(([name, value]) => value === undefined ? [] :
        (Array.isArray(value) ? value : [value]).map(item => `${name}: ${item}`))
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`)
      if (head.length) upstream.write(head)
      if (firstBytes.length) socket.write(firstBytes)
      bridge(socket, upstream)
      upstream.resume()
    })
    target.end()
  }

  const server = http.createServer({
    requestTimeout: requestTimeoutMs, headersTimeout: 10_000, keepAliveTimeout: 5000, maxHeaderSize: 16 * 1024,
  }, (req, res) => { void publicHttp(req, res) })
  server.maxConnections = maxConnections
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => {})
  })
  server.on('upgrade', (req, socket, head) => {
    if (upgrading >= maxUpgrading || closed || drainingGateway) return deny(socket, 503, 2)
    upgrading++
    void upgrade(req, socket, head).catch(error => {
      if (error instanceof EdgeOverloadError) deny(socket, error.statusCode, error.retryAfterSeconds)
      else deny(socket, 503, 1)
    }).finally(() => { upgrading-- })
  })
  server.on('connect', (_req, socket) => deny(socket, 405))

  const tcp = (port: number) => {
    const transport = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, socket => {
      if (closed || drainingGateway || upgrading >= maxUpgrading || sockets.size >= maxConnections) return socket.destroy()
      upgrading++
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      socket.on('error', () => {})
      void lookup({ kind: 'port', value: port }).then(async route => {
        if (!route) return socket.destroy()
        const { stream, publisher, releaseProbe } = await open(route, socket, {
          kind: 'persistent',
          clientIp: socket.remoteAddress,
        })
        if (socket.destroyed) {
          releaseProbe()
          return stream.destroy()
        }
        publisher.breaker.recordSuccess()
        bridge(socket, stream)
        socket.resume()
      }).catch(() => socket.destroy()).finally(() => { upgrading-- })
    })
    transport.maxConnections = maxPersistentStreams
    return transport
  }

  let checking = false
  const checkRoutes = setInterval(() => {
    if (checking) return
    checking = true
    const candidates = [...publishers.values(), ...draining.keys()]
    void Promise.all(candidates.map(async publisher => {
      const { id, revision } = publisher.route
      const expected = draining.get(publisher)?.revision ?? revision
      const privateStreams = [...publisher.privateStreams]
      try {
        const route = await lookup({ kind: 'check', value: id, revision: expected })
        // An in-flight check for the former revision may finish after it starts draining.
        if ((draining.get(publisher)?.revision ?? revision) !== expected) return
        if (!route) return stopPublisher(publisher)
        publisher.verifiedAt = performance.now()
        for (const [stream, fingerprint] of privateStreams) {
          if (fingerprint !== route.clientFingerprint) stream.destroy()
        }
      } catch {
        if (performance.now() - publisher.verifiedAt >= MAX_UNVERIFIED) stopPublisher(publisher)
      }
    })).finally(() => { checking = false })
  }, routeCheckIntervalMs).unref()

  const pingPublishers = muxPingIntervalMs > 0
    ? setInterval(() => {
        const now = performance.now()
        const active = new Set<Publisher>([...publishers.values(), ...draining.keys()])
        for (const publisher of active) {
          if (!publisher.mux || publisher.socket.readyState !== WebSocket.OPEN) continue
          if (now - publisher.lastPongAt > muxPongTimeoutMs) {
            stopPublisher(publisher)
            continue
          }
          publisher.pingSeq = publisher.pingSeq >= 0x7fff_fff0 ? 1 : publisher.pingSeq + 1
          publisher.mux.ping(publisher.pingSeq)
        }
      }, muxPingIntervalMs).unref()
    : undefined

  const teardownNow = () => {
    closed = true
    drainingGateway = true
    clearInterval(checkRoutes)
    if (pingPublishers) clearInterval(pingPublishers)
    overloadManager.close()
    waitQueue.clearAll(new EdgeOverloadError('Hosted edge closed.', 503, 1))
    for (const publisher of [...publishers.values()]) stopPublisher(publisher)
    for (const publisher of [...draining.keys()]) stopPublisher(publisher)
    for (const socket of [...sockets]) socket.destroy()
    websocket.close()
    server.close()
    resolveDrainWaiters()
  }

  return {
    server, tcp,
    close(drainMs = 0): Promise<void> {
      if (closed) return Promise.resolve()
      if (drainMs <= 0) {
        teardownNow()
        return Promise.resolve()
      }
      drainingGateway = true
      waitQueue.clearAll(new EdgeOverloadError('Hosted edge is restarting.', 503, 2))
      if (activeHttpStreams === 0 && activePersistentStreams === 0 && pending.size === 0) {
        teardownNow()
        return Promise.resolve()
      }
      return new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          teardownNow()
          resolve()
        }, drainMs).unref()
        drainResolvers.push(() => {
          clearTimeout(timer)
          teardownNow()
          resolve()
        })
      })
    },
  }
}
