/**
 * Shared, token-authenticated SSH gateway.
 *
 * The gateway owns the client-facing SSH endpoint (`ssh.corevelos.com:2222` by
 * default). It authenticates a per-sandbox token used as the SSH username, or
 * a customer public key registered for the sandbox (username = sandbox id),
 * then opens a separate, platform-key-authenticated SSH connection to the
 * sandbox's sshd and proxies session, SFTP, exec and local-forwarding channels.
 *
 * No sandbox address is exposed to the customer. Every connection resolves the
 * sandbox's current internal target, so pause/resume, a restart, or a move to
 * another node does not change the customer-facing endpoint.
 */
import ssh2 from 'ssh2'
import type {
  AuthContext,
  AuthenticationType,
  Client as SshClient,
  ClientChannel,
  Connection,
  PseudoTtyInfo,
  ServerChannel,
  Session,
} from 'ssh2'
import { sshFingerprint } from './keys.js'
import {
  SSH_ACCESS_TOKEN_PREFIX,
  type SshGatewayLogger,
  type SshGrant,
  type SshSessionEvent,
  type SshTarget,
} from './types.js'

const { Client: SshClientCtor, Server: SshServer, utils: sshUtils } = ssh2

export interface SshGatewayOptions {
  host: string
  port: number
  /** OpenSSH private host key presented to clients. */
  hostKey: string
  resolveToken(token: string): Promise<SshGrant | null>
  resolvePublicKey(sandboxId: string, fingerprint: string): Promise<SshGrant | null>
  /** Wake/provision the sandbox and return the internal destination + gateway key. */
  prepareTarget(grant: SshGrant): Promise<SshTarget>
  /** Marks SSH activity on the sandbox (idle tracking / activity accounting). */
  touchActivity(sandboxId: string): void
  /** Called after auth (`open`) and connection teardown (`close`); used for audit/logging. */
  onSession?(grant: SshGrant, event: SshSessionEvent): void
  log: SshGatewayLogger
  /** Default 20 failed authentication attempts per IP per 60 seconds. */
  authFailureLimit?: number
  authFailureWindowMs?: number
  /** While a client SSH connection is open, touch sandbox activity at this interval. Default 30s. */
  activityIntervalMs?: number
  upstreamReadyTimeoutMs?: number
  upstreamKeepaliveIntervalMs?: number
}

/** Lightweight process-local counters for operator diagnostics and tests. */
export interface SshGatewayStats {
  activeConnections: number
  activeUpstreams: number
  connectionsTotal: number
  authAcceptedTotal: number
  authRejectedTotal: number
  rateLimitedTotal: number
  channelsProxiedTotal: number
}

class AuthFailureLimiter {
  private readonly failures = new Map<string, number[]>()

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  private prune(key: string, now: number): number[] {
    const cutoff = now - this.windowMs
    const entries = this.failures.get(key)?.filter((at) => at > cutoff) ?? []
    if (entries.length === 0) this.failures.delete(key)
    else this.failures.set(key, entries)
    return entries
  }

  allowed(key: string, now = Date.now()): boolean {
    return this.prune(key, now).length < this.limit
  }

  fail(key: string, now = Date.now()): void {
    const entries = this.prune(key, now)
    entries.push(now)
    this.failures.set(key, entries)
    if (this.failures.size > 4096) {
      for (const candidate of this.failures.keys()) this.prune(candidate, now)
    }
  }

  clear(key: string): void {
    this.failures.delete(key)
  }
}

function ptyOptions(info: PseudoTtyInfo) {
  return {
    term: info.term,
    cols: info.cols,
    rows: info.rows,
    width: info.width,
    height: info.height,
    modes: info.modes,
  }
}

export class SshGateway {
  private readonly options: SshGatewayOptions
  private readonly limiter: AuthFailureLimiter
  private readonly server: InstanceType<typeof SshServer>
  private readonly connections = new Set<Connection>()
  private readonly upstreams = new Set<SshClient>()
  private readonly counters = {
    connections: 0,
    authAccepted: 0,
    authRejected: 0,
    rateLimited: 0,
    channels: 0,
  }
  private started = false

  constructor(options: SshGatewayOptions) {
    this.options = options
    this.limiter = new AuthFailureLimiter(
      Math.max(1, options.authFailureLimit ?? 20),
      Math.max(1_000, options.authFailureWindowMs ?? 60_000),
    )
    this.server = new SshServer({ hostKeys: [options.hostKey] }, (client, info) => {
      this.handleClient(client, info.ip)
    })
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: unknown) => {
          this.server.off('listening', onListening)
          reject(error instanceof Error ? error : new Error(String(error)))
        }
        const onListening = () => {
          this.server.off('error', onError)
          resolve()
        }
        this.server.once('error', onError)
        this.server.once('listening', onListening)
        this.server.listen(this.options.port, this.options.host)
      })
      this.server.on('error', (error: Error) => {
        this.options.log.error({ err: error }, 'SSH gateway server error')
      })
    } catch (error) {
      this.started = false
      throw error
    }
  }

  /** Actual bound port (useful when constructed with `port: 0` in tests). */
  get port(): number {
    const address = this.server.address()
    return address !== null && typeof address !== 'string' ? address.port : this.options.port
  }

  /** Process-local snapshot; safe to log or scrape from the owning API process. */
  getStats(): SshGatewayStats {
    return {
      activeConnections: this.connections.size,
      activeUpstreams: this.upstreams.size,
      connectionsTotal: this.counters.connections,
      authAcceptedTotal: this.counters.authAccepted,
      authRejectedTotal: this.counters.authRejected,
      rateLimitedTotal: this.counters.rateLimited,
      channelsProxiedTotal: this.counters.channels,
    }
  }

  async close(): Promise<void> {
    if (!this.started) return
    this.started = false
    for (const client of this.connections) client.end()
    for (const upstream of this.upstreams) upstream.end()
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve())
    })
  }

  private handleClient(client: Connection, remoteAddress: string): void {
    this.connections.add(client)
    this.counters.connections += 1
    let grant: SshGrant | undefined
    let upstream: SshClient | undefined
    let closed = false
    let openedAt: number | undefined
    let activityTimer: ReturnType<typeof setInterval> | undefined

    const stopActivity = () => {
      if (activityTimer !== undefined) clearInterval(activityTimer)
      activityTimer = undefined
    }
    const finish = () => {
      if (closed) return
      closed = true
      stopActivity()
      if (grant !== undefined && openedAt !== undefined) {
        const durationMs = Date.now() - openedAt
        this.options.onSession?.(grant, {
          phase: 'close',
          remoteAddress,
          durationMs,
        })
        this.options.log.info(
          {
            event: 'ssh.session.close',
            grantId: grant.id,
            sandboxId: grant.sandboxId,
            kind: grant.kind,
            remoteAddress,
            durationMs,
          },
          'SSH session closed',
        )
      }
      this.connections.delete(client)
      if (upstream !== undefined) {
        this.upstreams.delete(upstream)
        upstream.end()
      }
      client.end()
    }

    client.on('error', (error) => {
      this.options.log.warn({ err: error, event: 'ssh.client.error' }, 'SSH client connection error')
      finish()
    })
    client.on('close', finish)
    client.on('end', finish)

    const establish = async (candidate: SshGrant): Promise<boolean> => {
      try {
        const target = await this.options.prepareTarget(candidate)
        const connection = await this.connectUpstream(target, finish)
        grant = candidate
        upstream = connection
        return true
      } catch (error) {
        this.options.log.warn(
          { err: error, event: 'ssh.target.unavailable', grantId: candidate.id, sandboxId: candidate.sandboxId },
          'SSH target is not available',
        )
        return false
      }
    }

    client.on('authentication', (ctx) => {
      void this.authenticate(ctx, remoteAddress, client, establish, () => closed)
    })

    client.on('ready', () => {
      if (closed || grant === undefined || upstream === undefined) {
        client.end()
        return
      }
      openedAt = Date.now()
      this.options.log.info(
        {
          event: 'ssh.session.open',
          grantId: grant.id,
          sandboxId: grant.sandboxId,
          kind: grant.kind,
          remoteAddress,
        },
        'SSH session opened',
      )
      this.options.touchActivity(grant.sandboxId)
      try {
        this.options.onSession?.(grant, { phase: 'open', remoteAddress })
      } catch (error) {
        this.options.log.warn({ err: error, event: 'ssh.session.audit' }, 'SSH session audit callback failed')
      }
      activityTimer = setInterval(() => {
        if (closed || grant === undefined) return
        this.options.touchActivity(grant.sandboxId)
      }, Math.max(1_000, this.options.activityIntervalMs ?? 30_000))
      activityTimer.unref?.()
      this.installHandlers(client, upstream, remoteAddress)
    })
  }

  private async authenticate(
    ctx: AuthContext,
    remoteAddress: string,
    client: Connection,
    establish: (grant: SshGrant) => Promise<boolean>,
    isClosed: () => boolean,
  ): Promise<void> {
    if (isClosed()) return
    try {
      if (!this.limiter.allowed(remoteAddress)) {
        this.counters.rateLimited += 1
        this.options.log.warn({ event: 'ssh.auth.rate_limited', remoteAddress }, 'SSH authentication rate limited')
        ctx.reject([])
        return
      }
      if (ctx.method === 'none') {
        if (!ctx.username.startsWith(SSH_ACCESS_TOKEN_PREFIX)) {
          // A public-key login starts with a `none` probe too. Let it proceed to
          // the method we actually support; do not count this as a failure.
          ctx.reject(['publickey'])
          return
        }
        const grant = await this.options.resolveToken(ctx.username)
        if (grant === null) {
          this.rejectAuth(ctx, remoteAddress, [], 'unknown_token')
          return
        }
        if (!(await establish(grant))) {
          this.rejectAuth(ctx, remoteAddress, [], 'target_unavailable', false)
          return
        }
        if (isClosed()) return
        this.noteAuthAccepted(ctx.method, remoteAddress, grant)
        ctx.accept()
        return
      }
      if (ctx.method === 'publickey') {
        if (ctx.username.startsWith(SSH_ACCESS_TOKEN_PREFIX)) {
          this.rejectAuth(ctx, remoteAddress, [], 'token_username_requires_none')
          return
        }
        const fingerprint = sshFingerprint(ctx.key.data)
        const grant = await this.options.resolvePublicKey(ctx.username, fingerprint)
        if (grant === null || grant.publicKey === undefined) {
          this.rejectAuth(ctx, remoteAddress, ['publickey'], 'unknown_key')
          return
        }
        const parsed = sshUtils.parseKey(grant.publicKey)
        if (parsed instanceof Error || Array.isArray(parsed)) {
          this.rejectAuth(ctx, remoteAddress, ['publickey'], 'stored_key_invalid')
          return
        }
        if (
          parsed.type !== ctx.key.algo ||
          !Buffer.from(ctx.key.data).equals(parsed.getPublicSSH())
        ) {
          this.rejectAuth(ctx, remoteAddress, ['publickey'], 'key_mismatch')
          return
        }
        if (ctx.signature !== undefined) {
          const blob = ctx.blob
          if (blob === undefined || parsed.verify(blob, ctx.signature, ctx.hashAlgo) !== true) {
            this.rejectAuth(ctx, remoteAddress, ['publickey'], 'signature_invalid')
            return
          }
        }
        if (ctx.signature === undefined) {
          // OpenSSH first asks whether the key is acceptable, then sends the
          // signature. Do not open the sandbox connection until the signature.
          ctx.accept()
          return
        }
        if (!(await establish(grant))) {
          this.rejectAuth(ctx, remoteAddress, ['publickey'], 'target_unavailable', false)
          return
        }
        if (isClosed()) return
        this.noteAuthAccepted(ctx.method, remoteAddress, grant)
        ctx.accept()
        return
      }

      // Password / keyboard-interactive / hostbased are not the gateway's
      // authentication model. A token is not a guest Linux password.
      this.rejectAuth(
        ctx,
        remoteAddress,
        [],
        ctx.method === 'password' ? 'password_auth_disabled' : 'unsupported_auth_method',
      )
    } catch (error) {
      this.counters.authRejected += 1
      this.options.log.warn({ err: error, event: 'ssh.auth.error', remoteAddress }, 'SSH authentication failed')
      if (!isClosed()) {
        try {
          ctx.reject([])
        } catch {
          client.end()
        }
      }
    }
  }

  private noteAuthAccepted(method: string, remoteAddress: string, grant: SshGrant): void {
    this.limiter.clear(remoteAddress)
    this.counters.authAccepted += 1
    this.options.log.info(
      {
        event: 'ssh.auth.accepted',
        method,
        remoteAddress,
        grantId: grant.id,
        sandboxId: grant.sandboxId,
        kind: grant.kind,
      },
      'SSH authentication accepted',
    )
  }

  /** Reject without logging usernames/tokens; count only credential failures. */
  private rejectAuth(
    ctx: AuthContext,
    remoteAddress: string,
    methods: AuthenticationType[],
    reason: string,
    countFailure = true,
  ): void {
    if (countFailure) this.limiter.fail(remoteAddress)
    this.counters.authRejected += 1
    this.options.log.warn(
      { event: 'ssh.auth.rejected', method: ctx.method, reason, remoteAddress },
      'SSH authentication rejected',
    )
    try {
      ctx.reject(methods)
    } catch {
      // The peer may already have closed the transport while credentials were checked.
    }
  }

  private connectUpstream(target: SshTarget, finish: () => void): Promise<SshClient> {
    return new Promise<SshClient>((resolve, reject) => {
      const upstream = new SshClientCtor()
      this.upstreams.add(upstream)
      let ready = false
      let settled = false
      const rejectOnce = (error: Error) => {
        if (settled) return
        settled = true
        this.upstreams.delete(upstream)
        reject(error)
      }
      upstream.on('error', (error) => {
        if (!ready) rejectOnce(error)
        else {
          this.options.log.warn({ err: error, event: 'ssh.upstream.error' }, 'SSH upstream connection error')
          finish()
        }
      })
      upstream.on('ready', () => {
        if (settled) return
        ready = true
        settled = true
        resolve(upstream)
      })
      upstream.on('close', () => {
        this.upstreams.delete(upstream)
        if (!ready) rejectOnce(new Error('SSH upstream closed before it became ready'))
        else finish()
      })
      upstream.connect({
        host: target.host,
        port: target.port,
        username: target.username,
        privateKey: target.privateKey,
        readyTimeout: this.options.upstreamReadyTimeoutMs ?? 10_000,
        keepaliveInterval: this.options.upstreamKeepaliveIntervalMs ?? 30_000,
        keepaliveCountMax: 3,
        // The gateway reaches the guest sshd over the sandbox fabric. The
        // platform owns both ends and authenticates with a derived key, so
        // host-key pinning here would protect against a party that already
        // controls that fabric. The customer-facing host key is the gateway's.
        hostVerifier: () => true,
      })
    })
  }

  private installHandlers(client: Connection, upstream: SshClient, remoteAddress: string): void {
    client.on('session', (accept) => {
      let session: Session
      try {
        session = accept()
      } catch (error) {
        this.options.log.warn({ err: error, event: 'ssh.session.reject' }, 'SSH session request rejected')
        return
      }
      this.handleSession(session, upstream, remoteAddress)
    })

    client.on('tcpip', (accept, reject, info) => {
      upstream.forwardOut(info.srcIP, info.srcPort, info.destIP, info.destPort, (error, upstreamChannel) => {
        if (error) {
          this.options.log.warn(
            { err: error, event: 'ssh.forward.reject', destIP: info.destIP, destPort: info.destPort },
            'SSH local forwarding rejected',
          )
          reject()
          return
        }
        let serverChannel: ServerChannel
        try {
          serverChannel = accept()
        } catch {
          upstreamChannel.close()
          return
        }
        this.proxyChannel(serverChannel, upstreamChannel, false)
      })
    })

    client.on('openssh.streamlocal', (_accept, reject) => {
      reject()
    })

    // Remote port forwarding (`ssh -R`) would ask the gateway to listen on its
    // own network. `LocalForward` (direct-tcpip) is the supported direction.
    client.on('request', (...args: unknown[]) => {
      const reject = args[1]
      if (typeof reject === 'function') (reject as () => void)()
    })
  }

  private handleSession(session: Session, upstream: SshClient, _remoteAddress: string): void {
    let pty: PseudoTtyInfo | undefined
    const env: Record<string, string> = {}
    let channelStarted = false
    let upstreamChannel: ClientChannel | undefined

    const acceptRequest = (accept: unknown) => {
      if (typeof accept === 'function') (accept as () => void)()
    }
    const rejectRequest = (reject: unknown) => {
      if (typeof reject === 'function') (reject as () => void)()
    }

    session.on('pty', (accept, reject, info) => {
      if (pty !== undefined) {
        rejectRequest(reject)
        return
      }
      pty = info
      acceptRequest(accept)
    })
    session.on('env', (accept, reject, info) => {
      if (Object.keys(env).length >= 64) {
        rejectRequest(reject)
        return
      }
      env[info.key] = info.val
      acceptRequest(accept)
    })
    session.on('window-change', (accept, reject, info) => {
      if (upstreamChannel === undefined) {
        rejectRequest(reject)
        return
      }
      acceptRequest(accept)
      upstreamChannel.setWindow(info.rows, info.cols, info.height, info.width)
    })
    session.on('signal', (accept, reject, info) => {
      acceptRequest(accept)
      upstreamChannel?.signal(info.name)
    })
    session.on('auth-agent', (_accept, reject) => rejectRequest(reject))
    session.on('x11', (_accept, reject) => rejectRequest(reject))
    session.on('close', () => {
      upstreamChannel?.close()
    })

    const start = (
      accept: () => ServerChannel,
      reject: () => void,
      open: (callback: (error: Error | undefined, channel: ClientChannel) => void) => void,
    ) => {
      if (channelStarted) {
        rejectRequest(reject)
        return
      }
      channelStarted = true
      open((error, channel) => {
        if (error) {
          channelStarted = false
          rejectRequest(reject)
          this.options.log.warn({ err: error, event: 'ssh.channel.reject' }, 'SSH channel could not be opened')
          return
        }
        let serverChannel: ServerChannel
        try {
          serverChannel = accept()
        } catch {
          channel.close()
          return
        }
        upstreamChannel = channel
        this.proxyChannel(serverChannel, channel, true)
      })
    }

    session.on('exec', (accept, reject, info) => {
      const options = {
        ...(Object.keys(env).length === 0 ? {} : { env }),
        ...(pty === undefined ? {} : { pty: ptyOptions(pty) }),
      }
      start(accept, reject, (callback) => {
        upstream.exec(info.command, options, callback)
      })
    })

    session.on('shell', (accept, reject) => {
      const options = Object.keys(env).length === 0 ? {} : { env }
      start(accept, reject, (callback) => {
        upstream.shell(pty === undefined ? false : ptyOptions(pty), options, callback)
      })
    })

    // Deliberately do not listen to `session`'s `sftp` event: ssh2 only emits
    // the raw `subsystem` channel when no `sftp` listener exists, which is what
    // lets the gateway proxy the SFTP protocol without parsing it.
    session.on('subsystem', (accept, reject, info) => {
      start(accept, reject, (callback) => {
        upstream.subsys(info.name, callback)
      })
    })
  }

  private proxyChannel(
    serverChannel: ServerChannel,
    upstreamChannel: ClientChannel,
    forwardExit: boolean,
  ): void {
    this.counters.channels += 1
    let exitCode: number | undefined
    let upstreamClosed = false
    let serverClosed = false

    upstreamChannel.on('exit', (code: number | null) => {
      exitCode = typeof code === 'number' ? code : 1
      // Forward the exit status as soon as the upstream process reports it,
      // before stream piping ends the server channel. Sending it on `close` is
      // too late: the SSH channel has already carried EOF and is going away.
      if (forwardExit && !serverChannel.destroyed) serverChannel.exit(exitCode)
    })
    upstreamChannel.on('error', () => serverChannel.destroy())
    serverChannel.on('error', () => upstreamChannel.destroy())

    upstreamChannel.stderr.pipe(serverChannel.stderr)
    upstreamChannel.pipe(serverChannel)
    serverChannel.pipe(upstreamChannel)

    upstreamChannel.on('close', () => {
      if (upstreamClosed) return
      upstreamClosed = true
      if (!serverChannel.destroyed) {
        serverChannel.end()
      }
    })
    serverChannel.on('close', () => {
      if (serverClosed) return
      serverClosed = true
      if (!upstreamClosed) upstreamChannel.close()
    })
  }
}
