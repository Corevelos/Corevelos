import { stripLeadingTrailingChar } from '../text-normalize.js'
/**
 * PostgreSQL v3 Wire-Protocol SNI & Wake-on-Connect Edge Proxy (`ManagedPgProxy`).
 *
 * Pure Node.js (`node:net` + `node:tls`) — zero external proxy binaries required.
 * Supports:
 *  - Standard PostgreSQL `SSLRequest` (80877103) -> `'S'` -> TLS upgrade with SNI
 *  - PostgreSQL 17 direct TLS (`sslnegotiation=direct`, leading 0x16 ClientHello)
 *  - Plaintext fallback (`sslmode=disable` / `'N'`) with `options=endpoint=<slug>`
 *    or `user=<role>.<slug>` routing for non-SNI clients
 *  - Direct (`<slug>.<domain>`) and PgBouncer pooled (`<slug>-pooler.<domain>`) routing
 *  - Auth-Before-Wake & IP allowlist checks via `ManagedDatabaseService.resolveProxyConnection`
 *  - Single-flight MicroVM resume/rehydrate while holding the client TCP socket cleanly
 *  - Spec-compliant PostgreSQL `'E'` ErrorResponse frames on rejection/timeout
 *  - Accurate active-connection delta reporting for idle auto-pause
 */
import { readFileSync } from 'node:fs'
import net from 'node:net'
import tls from 'node:tls'
import type { Duplex } from 'node:stream'
import type { FastifyBaseLogger } from 'fastify'

import { AppError } from '../errors.js'
import type { BackendTcpEndpoint, ManagedDatabaseService } from './service.js'

const PG_SSL_REQUEST_CODE = 80877103
const PG_GSSENC_REQUEST_CODE = 80877104
const PG_CANCEL_REQUEST_CODE = 80877102
const PG_PROTOCOL_V3 = 196608
const MAX_STARTUP_PACKET_BYTES = 16 * 1024
const MAX_PRECONNECT_BUFFER_BYTES = 64 * 1024
const HANDSHAKE_TIMEOUT_MS = 10_000
const REJECT_DESTROY_GRACE_MS = 1_000

function closeAfterFlush(stream: Duplex, rawSocket: net.Socket, payload?: Buffer): void {
  const forceClose = () => {
    if (!stream.destroyed) stream.destroy()
    if (!rawSocket.destroyed) rawSocket.destroy()
  }
  const timer = setTimeout(forceClose, REJECT_DESTROY_GRACE_MS)
  timer.unref?.()
  rawSocket.once('close', () => clearTimeout(timer))
  try {
    if (!stream.destroyed && stream.writable) {
      if (payload && payload.length > 0) {
        stream.end(payload)
      } else {
        stream.end()
      }
    } else {
      forceClose()
    }
  } catch {
    forceClose()
  }
}

export interface ManagedPgProxyTlsOptions {
  cert: string | Buffer
  key: string | Buffer
}

export interface ManagedPgProxyBackend {
  resolveProxyConnection(options: {
    slug: string
    pooled: boolean
    clientIp?: string
    startupUser?: string
    startupDatabase?: string
  }): Promise<{ databaseId: string; endpoint: BackendTcpEndpoint; wokeMs: number | null }>
  recordProxyConnectionDelta(databaseId: string, delta: 1 | -1): Promise<void>
}

export interface ManagedPgProxyOptions {
  service: ManagedPgProxyBackend
  domain: string
  host?: string
  port?: number
  tls?: ManagedPgProxyTlsOptions
  tlsCertPath?: string
  tlsKeyPath?: string
  requireTls?: boolean
  /** Compute node IP of this edge host; dials `sandboxHost:sandboxPort` directly when `endpoint.host` matches. */
  localNodeIp?: string
  maxConnections?: number
  backendConnectRetryMs?: number
  logger: FastifyBaseLogger
}

export interface ParsedStartupPacket {
  params: Record<string, string>
  rawPacket: Buffer
  remainder: Buffer
}

/** Build a spec-compliant PostgreSQL v3 ErrorResponse ('E') frame. */
export function buildPgErrorResponse(sqlState: string, message: string): Buffer {
  const fields = [
    Buffer.from(`SFATAL\0`, 'utf8'),
    Buffer.from(`VFATAL\0`, 'utf8'),
    Buffer.from(`C${sqlState}\0`, 'utf8'),
    Buffer.from(`M${message}\0`, 'utf8'),
    Buffer.from([0]),
  ]
  const body = Buffer.concat(fields)
  const header = Buffer.alloc(5)
  header[0] = 0x45 // 'E'
  header.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([header, body])
}

/** Rebuild a PostgreSQL v3 StartupMessage packet from key/value parameters. */
export function encodeStartupPacket(params: Record<string, string>): Buffer {
  const parts: Buffer[] = []
  for (const [k, v] of Object.entries(params)) {
    parts.push(Buffer.from(`${k}\0${v}\0`, 'utf8'))
  }
  parts.push(Buffer.from([0]))
  const body = Buffer.concat(parts)
  const header = Buffer.alloc(8)
  header.writeInt32BE(body.length + 8, 0)
  header.writeInt32BE(PG_PROTOCOL_V3, 4)
  return Buffer.concat([header, body])
}

/** Parse `<slug>.<domain>` or `<slug>-pooler.<domain>` into target slug and pool flag. */
export function parsePgEndpointLabel(
  servername: string | undefined,
  domain: string,
): { slug: string; pooled: boolean } | null {
  if (!servername) return null
  const host = servername.trim().toLowerCase().replace(/\.$/, '')
  const suffix = `.${stripLeadingTrailingChar(domain.trim().toLowerCase(), 46)}`
  if (!host.endsWith(suffix)) return null
  const label = host.slice(0, -suffix.length)
  if (!label || label.includes('.')) return null
  if (label.endsWith('-pooler')) {
    const slug = label.slice(0, -7)
    return slug ? { slug, pooled: true } : null
  }
  return { slug: label, pooled: false }
}

function parseEndpointFromStartup(
  params: Record<string, string>,
  sniTarget?: { slug: string; pooled: boolean } | null,
): { slug: string; pooled: boolean; rewrittenUser?: string; rewrittenOptions?: string | null } | null {
  // 1. Standard libpq/Neon-style `options=endpoint=<slug>`, `options=--endpoint=<slug>`,
  //    `options=-c endpoint=<slug>`, or `options=-cendpoint=<slug>`.
  const options = params.options ?? ''
  const optRegex = /(?:^|\s)(?:(?:-c\s+|-c|--)?[Ee][Nn][Dd][Pp][Oo][Ii][Nn][Tt]=)([a-zA-Z0-9-]+)(?=\s|$)/
  const optMatch = optRegex.exec(options)
  if (optMatch?.[1]) {
    const raw = optMatch[1].toLowerCase()
    const cleanedOptions = options
      .replace(new RegExp(optRegex.source, 'g'), ' ')
      .replace(/\s+/g, ' ')
      .trim()
    const rewrittenOptions = cleanedOptions.length > 0 ? cleanedOptions : null
    if (raw.endsWith('-pooler')) {
      return { slug: raw.slice(0, -7), pooled: true, rewrittenOptions }
    }
    return { slug: raw, pooled: false, rewrittenOptions }
  }

  // 2. Supabase/Supavisor-style `user=<role>.<slug>` or `user=<role>.<slug>-pooler`.
  //    When TLS SNI already identified the endpoint, only treat a dotted username
  //    as an endpoint hint if the suffix matches the SNI slug so legitimate dotted
  //    PostgreSQL role names (e.g. `app.readonly`) never trigger false 3D000 conflicts.
  const user = params.user ?? ''
  const dotIdx = user.indexOf('.')
  if (dotIdx > 0 && dotIdx < user.length - 1) {
    const role = user.slice(0, dotIdx)
    const target = user.slice(dotIdx + 1).toLowerCase()
    if (/^[a-z0-9-]+$/.test(target)) {
      const pooled = target.endsWith('-pooler')
      const slug = pooled ? target.slice(0, -7) : target
      if (!sniTarget || slug === sniTarget.slug) {
        return { slug, pooled, rewrittenUser: role }
      }
    }
  }

  return null
}

/** Read at least `minBytes` from a Duplex stream with a strict deadline. */
function readAtLeast(
  stream: Duplex,
  minBytes: number,
  initial: Buffer,
  timeoutMs: number,
): Promise<Buffer> {
  if (initial.length >= minBytes) return Promise.resolve(initial)
  return new Promise((resolve, reject) => {
    let buf = initial
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('PostgreSQL handshake timed out.'))
    }, timeoutMs)
    timer.unref?.()

    const onData = (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
      if (buf.length > MAX_PRECONNECT_BUFFER_BYTES) {
        cleanup()
        reject(new Error('PostgreSQL startup packet exceeded maximum size.'))
        return
      }
      if (buf.length >= minBytes) {
        cleanup()
        stream.pause()
        resolve(buf)
      }
    }
    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }
    const onEnd = () => {
      cleanup()
      reject(new Error('Client closed connection during PostgreSQL handshake.'))
    }
    const cleanup = () => {
      clearTimeout(timer)
      stream.off('data', onData)
      stream.off('error', onError)
      stream.off('end', onEnd)
      stream.off('close', onEnd)
    }

    stream.on('data', onData)
    stream.once('error', onError)
    stream.once('end', onEnd)
    stream.once('close', onEnd)
    stream.resume()
  })
}

async function readStartupPacket(stream: Duplex, initial: Buffer): Promise<ParsedStartupPacket> {
  const headerBuf = await readAtLeast(stream, 8, initial, HANDSHAKE_TIMEOUT_MS)
  const packetLen = headerBuf.readInt32BE(0)
  if (packetLen < 8 || packetLen > MAX_STARTUP_PACKET_BYTES) {
    throw new Error(`Invalid PostgreSQL startup packet length (${packetLen}).`)
  }
  const fullBuf = await readAtLeast(stream, packetLen, headerBuf, HANDSHAKE_TIMEOUT_MS)
  const protocolCode = fullBuf.readInt32BE(4)
  if (protocolCode !== PG_PROTOCOL_V3) {
    throw new Error(`Unsupported PostgreSQL protocol version (${protocolCode}).`)
  }
  const rawPacket = fullBuf.subarray(0, packetLen)
  const remainder = fullBuf.subarray(packetLen)
  const params: Record<string, string> = {}
  const body = rawPacket.subarray(8)
  let offset = 0
  while (offset < body.length) {
    const keyEnd = body.indexOf(0, offset)
    if (keyEnd === -1 || keyEnd === offset) break
    const key = body.subarray(offset, keyEnd).toString('utf8')
    offset = keyEnd + 1
    const valEnd = body.indexOf(0, offset)
    if (valEnd === -1) break
    const val = body.subarray(offset, valEnd).toString('utf8')
    offset = valEnd + 1
    params[key] = val
  }
  return { params, rawPacket, remainder }
}

function sqlStateForError(error: unknown): { code: string; message: string } {
  if (error instanceof AppError) {
    if (error.code === 'forbidden' || error.code === 'unauthorized') {
      return { code: '28000', message: error.message }
    }
    if (error.code === 'not_found') {
      return { code: '3D000', message: error.message }
    }
    if (error.code === 'quota_exceeded' || error.code === 'rate_limited') {
      return { code: '53300', message: error.message }
    }
    if (error.code === 'conflict') {
      return { code: '57P03', message: error.message }
    }
    return { code: '08006', message: error.message }
  }
  const msg = error instanceof Error ? error.message : 'Database connection failed.'
  return { code: '08006', message: msg }
}

async function connectBackendWithRetry(
  endpoint: BackendTcpEndpoint,
  retryBudgetMs: number,
): Promise<net.Socket> {
  const deadline = Date.now() + retryBudgetMs
  let lastError: Error = new Error('Backend TCP connection failed.')
  while (true) {
    try {
      const socket = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.createConnection({ host: endpoint.host, port: endpoint.port })
        const timer = setTimeout(() => {
          s.destroy(new Error('Backend connect attempt timed out.'))
        }, 3_000)
        timer.unref?.()
        s.once('connect', () => {
          clearTimeout(timer)
          resolve(s)
        })
        s.once('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
      })
      return socket
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
      if (Date.now() >= deadline) throw lastError
      await new Promise((r) => setTimeout(r, 150))
    }
  }
}

export class ManagedPgProxy {
  private readonly service: ManagedPgProxyBackend
  private readonly domain: string
  private readonly host: string
  private readonly port: number
  private tlsCreds?: ManagedPgProxyTlsOptions
  private tlsContext?: tls.SecureContext
  private readonly tlsCertPath?: string
  private readonly tlsKeyPath?: string
  private readonly requireTls: boolean
  private readonly localNodeIp?: string
  private readonly maxConnections: number
  private readonly backendConnectRetryMs: number
  private readonly log: FastifyBaseLogger
  private readonly server: net.Server
  private readonly activeSockets = new Set<net.Socket>()
  private boundPort = 0

  constructor(options: ManagedPgProxyOptions) {
    this.service = options.service
    this.domain = options.domain
    this.host = options.host ?? '0.0.0.0'
    this.port = options.port ?? 5432
    this.tlsCertPath = options.tlsCertPath
    this.tlsKeyPath = options.tlsKeyPath
    this.requireTls = options.requireTls ?? false
    this.localNodeIp = options.localNodeIp?.trim() || undefined
    this.maxConnections = options.maxConnections ?? 2048
    this.backendConnectRetryMs = options.backendConnectRetryMs ?? 5_000
    this.log = options.logger

    if (options.tls) {
      this.tlsCreds = options.tls
      this.tlsContext = tls.createSecureContext({
        cert: options.tls.cert,
        key: options.tls.key,
        minVersion: 'TLSv1.2',
      })
    } else if (options.tlsCertPath && options.tlsKeyPath) {
      const cert = readFileSync(options.tlsCertPath)
      const key = readFileSync(options.tlsKeyPath)
      this.tlsCreds = { cert, key }
      this.tlsContext = tls.createSecureContext({ cert, key, minVersion: 'TLSv1.2' })
    }

    this.server = net.createServer({ allowHalfOpen: false }, (socket) => {
      void this.handleClient(socket)
    })
    this.server.maxConnections = this.maxConnections
  }

  /** Reload TLS certificate and key from disk without dropping active connections. */
  reloadTls(): boolean {
    if (!this.tlsCertPath || !this.tlsKeyPath) return false
    const cert = readFileSync(this.tlsCertPath)
    const key = readFileSync(this.tlsKeyPath)
    const nextContext = tls.createSecureContext({ cert, key, minVersion: 'TLSv1.2' })
    this.tlsCreds = { cert, key }
    this.tlsContext = nextContext
    this.log.info('reloaded managed PostgreSQL proxy TLS certificate from disk')
    return true
  }

  get address(): { host: string; port: number } {
    return { host: this.host, port: this.boundPort || this.port }
  }

  get activeConnectionCount(): number {
    return this.activeSockets.size
  }

  async listen(): Promise<{ host: string; port: number }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject)
        const addr = this.server.address()
        if (addr && typeof addr === 'object') {
          this.boundPort = addr.port
        }
        resolve()
      })
    })
    this.log.info(
      { host: this.host, port: this.boundPort, domain: this.domain, tls: Boolean(this.tlsCreds) },
      'managed PostgreSQL SNI/wake proxy listening',
    )
    return this.address
  }

  async close(): Promise<void> {
    for (const socket of this.activeSockets) {
      socket.destroy()
    }
    this.activeSockets.clear()
    await new Promise<void>((resolve) => {
      if (!this.server.listening) return resolve()
      this.server.close(() => resolve())
    })
  }

  private async upgradeToTls(rawSocket: net.Socket): Promise<{ stream: tls.TLSSocket; servername?: string }> {
    const creds = this.tlsCreds
    const secureContext = this.tlsContext
    if (!creds || !secureContext) {
      throw new AppError(503, 'upstream_unavailable', 'TLS is not configured on this PostgreSQL proxy.')
    }
    let capturedSni: string | undefined
    const tlsSocket = new tls.TLSSocket(rawSocket, {
      isServer: true,
      secureContext,
      minVersion: 'TLSv1.2',
      SNICallback: (servername, cb) => {
        capturedSni = servername
        cb(null, this.tlsContext ?? secureContext)
      },
    })
    // Permanent no-op error listener prevents uncaught 'error' exceptions in the
    // microtask gap between `secure` resolving and handleClient attaching cleanup.
    tlsSocket.on('error', () => {})
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error('TLS handshake timed out.'))
      }, HANDSHAKE_TIMEOUT_MS)
      timer.unref?.()
      const onSecure = () => {
        cleanup()
        resolve()
      }
      const onError = (err: Error) => {
        cleanup()
        reject(err)
      }
      const onClose = () => onError(new Error('TLS socket closed during handshake.'))
      const cleanup = () => {
        clearTimeout(timer)
        tlsSocket.off('secure', onSecure)
        tlsSocket.off('error', onError)
        tlsSocket.off('close', onClose)
      }
      tlsSocket.once('secure', onSecure)
      tlsSocket.once('error', onError)
      tlsSocket.once('close', onClose)
    })
    const sni = capturedSni ?? (tlsSocket as unknown as { servername?: string }).servername
    return { stream: tlsSocket, servername: sni }
  }

  private async handleClient(rawSocket: net.Socket): Promise<void> {
    this.activeSockets.add(rawSocket)
    rawSocket.on('error', () => {})
    rawSocket.once('close', () => this.activeSockets.delete(rawSocket))

    let clientStream: Duplex = rawSocket
    let sniHost: string | undefined
    let backendSocket: net.Socket | undefined
    let trackedDatabaseId: string | undefined
    let released = false

    const releaseConnection = () => {
      if (released || !trackedDatabaseId) return
      released = true
      void this.service.recordProxyConnectionDelta(trackedDatabaseId, -1)
    }

    try {
      let carry: Buffer = Buffer.alloc(0)
      let tlsNegotiated = false

      // Pre-startup wire negotiation loop (handles PostgreSQL 12-17 GSSENCRequest
      // `80877104` -> 'N', SSLRequest `80877103` -> 'S'/'N', CancelRequest `80877102`,
      // and PostgreSQL 17 direct TLS ClientHello leading byte `0x16`).
      let sawGssEnc = false
      for (let step = 0; step < 3; step++) {
        const first = await readAtLeast(rawSocket, 1, carry, HANDSHAKE_TIMEOUT_MS)
        if (first[0] === 0x16) {
          // PostgreSQL 17 direct TLS (`sslnegotiation=direct`)
          if (!this.tlsCreds || !this.tlsContext) {
            rawSocket.destroy()
            return
          }
          rawSocket.unshift(first)
          const upgraded = await this.upgradeToTls(rawSocket)
          clientStream = upgraded.stream
          clientStream.on('error', () => {})
          sniHost = upgraded.servername
          carry = Buffer.alloc(0)
          tlsNegotiated = true
          break
        }

        const prefix = await readAtLeast(rawSocket, 8, first, HANDSHAKE_TIMEOUT_MS)
        const len = prefix.readInt32BE(0)
        const code = prefix.readInt32BE(4)

        if (len === 16 && code === PG_CANCEL_REQUEST_CODE) {
          closeAfterFlush(rawSocket, rawSocket)
          return
        }
        if (len === 8 && code === PG_GSSENC_REQUEST_CODE && !sawGssEnc) {
          // Decline GSSAPI encryption once per connection per PostgreSQL v3 spec, then
          // continue waiting for SSLRequest, direct TLS, or StartupMessage.
          sawGssEnc = true
          rawSocket.write('N')
          carry = prefix.subarray(8)
          continue
        }
        if (len === 8 && code === PG_SSL_REQUEST_CODE) {
          if (this.tlsCreds && this.tlsContext) {
            rawSocket.write('S')
            if (prefix.length > 8) rawSocket.unshift(prefix.subarray(8))
            const upgraded = await this.upgradeToTls(rawSocket)
            clientStream = upgraded.stream
            clientStream.on('error', () => {})
            sniHost = upgraded.servername
            carry = Buffer.alloc(0)
            tlsNegotiated = true
          } else if (this.requireTls) {
            closeAfterFlush(rawSocket, rawSocket, Buffer.from('N'))
            return
          } else {
            rawSocket.write('N')
            carry = prefix.subarray(8)
          }
          break
        }

        carry = prefix
        break
      }

      if (this.requireTls && !tlsNegotiated) {
        closeAfterFlush(
          rawSocket,
          rawSocket,
          buildPgErrorResponse('28000', 'TLS connection is required (set sslmode=require).'),
        )
        return
      }

      const startup = await readStartupPacket(clientStream, carry)
      const sniTarget = parsePgEndpointLabel(sniHost, this.domain)
      // Always inspect startup endpoint hints so `options=endpoint=<slug>` and
      // `user=<role>.<slug>` are stripped even when TLS SNI is present (otherwise
      // PostgreSQL 17 rejects `endpoint` as an unrecognized configuration parameter).
      const paramTarget = parseEndpointFromStartup(startup.params, sniTarget)
      if (
        sniTarget &&
        paramTarget &&
        (sniTarget.slug !== paramTarget.slug || sniTarget.pooled !== paramTarget.pooled)
      ) {
        closeAfterFlush(
          clientStream,
          rawSocket,
          buildPgErrorResponse(
            '3D000',
            `Conflicting database endpoint between TLS SNI ('${sniTarget.slug}${sniTarget.pooled ? '-pooler' : ''}') and startup parameters ('${paramTarget.slug}${paramTarget.pooled ? '-pooler' : ''}').`,
          ),
        )
        return
      }
      const target = sniTarget ?? paramTarget

      if (!target) {
        closeAfterFlush(
          clientStream,
          rawSocket,
          buildPgErrorResponse(
            '3D000',
            `Could not identify target database. Connect using TLS SNI (<slug>.${this.domain}) or options=endpoint=<slug>.`,
          ),
        )
        return
      }

      let forwardStartupPacket = startup.rawPacket
      let startupUser = startup.params.user
      if (paramTarget?.rewrittenUser !== undefined || paramTarget?.rewrittenOptions !== undefined) {
        const rewrittenParams: Record<string, string> = { ...startup.params }
        if (paramTarget.rewrittenUser !== undefined) {
          rewrittenParams.user = paramTarget.rewrittenUser
          startupUser = paramTarget.rewrittenUser
        }
        if (paramTarget.rewrittenOptions !== undefined) {
          if (paramTarget.rewrittenOptions === null) {
            delete rewrittenParams.options
          } else {
            rewrittenParams.options = paramTarget.rewrittenOptions
          }
        }
        forwardStartupPacket = encodeStartupPacket(rewrittenParams)
      }

      const resolved = await this.service.resolveProxyConnection({
        slug: target.slug,
        pooled: target.pooled,
        clientIp: rawSocket.remoteAddress,
        startupUser,
        startupDatabase: startup.params.database,
      })

      // Client may have disconnected while waiting for VM wake/rehydration; do not leak
      // active_connections (+1) or dial an orphaned backend socket.
      if (rawSocket.destroyed || clientStream.destroyed) {
        return
      }

      const cleanupBoth = () => {
        releaseConnection()
        if (!clientStream.destroyed) clientStream.destroy()
        if (!rawSocket.destroyed) rawSocket.destroy()
        if (backendSocket && !backendSocket.destroyed) backendSocket.destroy()
      }

      await this.service.recordProxyConnectionDelta(resolved.databaseId, 1)
      trackedDatabaseId = resolved.databaseId
      clientStream.once('close', cleanupBoth)
      clientStream.once('error', cleanupBoth)
      rawSocket.once('close', cleanupBoth)

      if (rawSocket.destroyed || clientStream.destroyed) {
        cleanupBoth()
        return
      }

      const dialEndpoint: BackendTcpEndpoint =
        this.localNodeIp &&
        resolved.endpoint.host === this.localNodeIp &&
        resolved.endpoint.sandboxHost &&
        resolved.endpoint.sandboxPort
          ? { host: resolved.endpoint.sandboxHost, port: resolved.endpoint.sandboxPort }
          : resolved.endpoint

      backendSocket = await connectBackendWithRetry(dialEndpoint, this.backendConnectRetryMs)
      backendSocket.on('error', () => {})

      if (rawSocket.destroyed || clientStream.destroyed) {
        cleanupBoth()
        return
      }

      backendSocket.once('close', cleanupBoth)
      backendSocket.once('error', cleanupBoth)

      // Replay buffered StartupMessage and any pipelined bytes into backend PostgreSQL/PgBouncer
      backendSocket.write(forwardStartupPacket)
      if (startup.remainder.length > 0) {
        backendSocket.write(startup.remainder)
      }

      clientStream.pipe(backendSocket)
      backendSocket.pipe(clientStream)
      clientStream.resume()
    } catch (error) {
      releaseConnection()
      const { code, message } = sqlStateForError(error)
      this.log.debug({ sniHost, err: message }, 'managed PG proxy rejected or closed connection')
      closeAfterFlush(clientStream, rawSocket, buildPgErrorResponse(code, message))
      if (backendSocket && !backendSocket.destroyed) {
        backendSocket.destroy()
      }
    }
  }
}
