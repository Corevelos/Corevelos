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
const PG_CANCEL_REQUEST_CODE = 80877102
const PG_PROTOCOL_V3 = 196608
const MAX_STARTUP_PACKET_BYTES = 16 * 1024
const HANDSHAKE_TIMEOUT_MS = 10_000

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
  const suffix = `.${domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '')}`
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
): { slug: string; pooled: boolean; rewrittenUser?: string; rewrittenOptions?: string | null } | null {
  // 1. Neon-style `options=endpoint=<slug>` or `options=--endpoint=<slug>`
  const options = params.options ?? ''
  const optRegex = /(?:^|\s)(?:endpoint=|--endpoint=)([a-z0-9-]+)(?=\s|$)/i
  const optMatch = optRegex.exec(options)
  if (optMatch?.[1]) {
    const raw = optMatch[1].toLowerCase()
    const cleanedOptions = options.replace(optRegex, ' ').trim()
    const rewrittenOptions = cleanedOptions.length > 0 ? cleanedOptions : null
    if (raw.endsWith('-pooler')) {
      return { slug: raw.slice(0, -7), pooled: true, rewrittenOptions }
    }
    return { slug: raw, pooled: false, rewrittenOptions }
  }

  // 2. Supabase/Supavisor-style `user=<role>.<slug>` or `user=<role>.<slug>-pooler`
  const user = params.user ?? ''
  const dotIdx = user.indexOf('.')
  if (dotIdx > 0 && dotIdx < user.length - 1) {
    const role = user.slice(0, dotIdx)
    const target = user.slice(dotIdx + 1).toLowerCase()
    if (/^[a-z0-9-]+$/.test(target)) {
      if (target.endsWith('-pooler')) {
        return { slug: target.slice(0, -7), pooled: true, rewrittenUser: role }
      }
      return { slug: target, pooled: false, rewrittenUser: role }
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
      if (buf.length > MAX_STARTUP_PACKET_BYTES) {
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
    } else if (options.tlsCertPath && options.tlsKeyPath) {
      this.tlsCreds = {
        cert: readFileSync(options.tlsCertPath),
        key: readFileSync(options.tlsKeyPath),
      }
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
    this.tlsCreds = { cert, key }
    this.log.info('reloaded managed PostgreSQL proxy TLS certificate from disk')
    return true
  }

  get address(): { host: string; port: number } {
    return { host: this.host, port: this.boundPort || this.port }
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
    if (!this.tlsCreds) {
      throw new AppError(503, 'upstream_unavailable', 'TLS is not configured on this PostgreSQL proxy.')
    }
    let capturedSni: string | undefined
    const tlsSocket = new tls.TLSSocket(rawSocket, {
      isServer: true,
      cert: this.tlsCreds.cert,
      key: this.tlsCreds.key,
      SNICallback: (servername, cb) => {
        capturedSni = servername
        cb(null, tls.createSecureContext({ cert: this.tlsCreds!.cert, key: this.tlsCreds!.key }))
      },
    })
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
      const first = await readAtLeast(rawSocket, 1, Buffer.alloc(0), HANDSHAKE_TIMEOUT_MS)
      let carry: Buffer = first

      if (first[0] === 0x16) {
        // PostgreSQL 17 direct TLS (`sslnegotiation=direct`)
        rawSocket.unshift(first)
        const upgraded = await this.upgradeToTls(rawSocket)
        clientStream = upgraded.stream
        sniHost = upgraded.servername
        carry = Buffer.alloc(0)
      } else {
        const prefix = await readAtLeast(rawSocket, 8, first, HANDSHAKE_TIMEOUT_MS)
        const len = prefix.readInt32BE(0)
        const code = prefix.readInt32BE(4)
        if (len === 16 && code === PG_CANCEL_REQUEST_CODE) {
          rawSocket.end()
          return
        }
        if (len === 8 && code === PG_SSL_REQUEST_CODE) {
          if (this.tlsCreds) {
            rawSocket.write('S')
            if (prefix.length > 8) rawSocket.unshift(prefix.subarray(8))
            const upgraded = await this.upgradeToTls(rawSocket)
            clientStream = upgraded.stream
            sniHost = upgraded.servername
            carry = Buffer.alloc(0)
          } else if (this.requireTls) {
            rawSocket.write('N')
            rawSocket.end()
            return
          } else {
            rawSocket.write('N')
            carry = prefix.subarray(8)
          }
        } else {
          if (this.requireTls) {
            rawSocket.end(buildPgErrorResponse('28000', 'TLS connection is required (set sslmode=require).'))
            return
          }
          carry = prefix
        }
      }

      const startup = await readStartupPacket(clientStream, carry)
      const sniTarget = parsePgEndpointLabel(sniHost, this.domain)
      const paramTarget = sniTarget ? null : parseEndpointFromStartup(startup.params)
      const target = sniTarget ?? paramTarget

      if (!target) {
        clientStream.end(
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

      trackedDatabaseId = resolved.databaseId
      await this.service.recordProxyConnectionDelta(trackedDatabaseId, 1)

      const dialEndpoint: BackendTcpEndpoint =
        this.localNodeIp &&
        resolved.endpoint.host === this.localNodeIp &&
        resolved.endpoint.sandboxHost &&
        resolved.endpoint.sandboxPort
          ? { host: resolved.endpoint.sandboxHost, port: resolved.endpoint.sandboxPort }
          : resolved.endpoint

      backendSocket = await connectBackendWithRetry(dialEndpoint, this.backendConnectRetryMs)
      backendSocket.on('error', () => {})

      const cleanupBoth = () => {
        releaseConnection()
        if (!clientStream.destroyed) clientStream.destroy()
        if (backendSocket && !backendSocket.destroyed) backendSocket.destroy()
      }

      clientStream.once('close', cleanupBoth)
      clientStream.once('error', cleanupBoth)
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
      if (!clientStream.destroyed && clientStream.writable) {
        try {
          clientStream.end(buildPgErrorResponse(code, message))
        } catch {
          clientStream.destroy()
        }
      }
      if (backendSocket && !backendSocket.destroyed) {
        backendSocket.destroy()
      }
    }
  }
}
