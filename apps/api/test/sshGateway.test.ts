import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer as createTcpServer, type Server as NetServer, type Socket } from 'node:net'
import { test } from 'node:test'
import ssh2 from 'ssh2'
import type { Client as SshClient, ClientChannel } from 'ssh2'

import { SshGateway, type SshGatewayOptions } from '@corevelos/control-plane/ssh/gateway.js'
import {
  SSH_GATEWAY_HOST_KEY_LABEL,
  deriveSshEd25519Key,
  parseSshPublicKey,
  sshSandboxKeyLabel,
} from '@corevelos/control-plane/ssh/keys.js'
import {
  SSH_ACCESS_TOKEN_PREFIX,
  type SshGatewayLogger,
  type SshGrant,
  type SshSessionEvent,
} from '@corevelos/control-plane/ssh/types.js'
import { startMockSshd } from './helpers/mockSshd.js'

const { Client: SshClientCtor, utils: sshUtils } = ssh2

const SECRET = 'corevelos-test-ssh-secret-material-0123456789'
const SANDBOX_ID = 'sbx_ssh_gateway_test'
const TOKEN = `${SSH_ACCESS_TOKEN_PREFIX}gateway-test-token`

const silentLog: SshGatewayLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface EchoServer {
  port: number
  close(): Promise<void>
}

async function startEchoServer(): Promise<EchoServer> {
  const sockets = new Set<Socket>()
  const server: NetServer = createTcpServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.pipe(socket)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('echo server did not bind a TCP port')
  }
  return {
    port: address.port,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

interface OpenClientOptions {
  port: number
  username: string
  authHandler: Array<'none' | 'publickey'>
  privateKey?: string
  onHostKey?: (key: Buffer) => void
}

async function openClient(options: OpenClientOptions): Promise<SshClient> {
  const client = new SshClientCtor()
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      client.off('ready', onReady)
      reject(error)
    }
    const onReady = () => {
      client.off('error', onError)
      resolve()
    }
    client.once('error', onError)
    client.once('ready', onReady)
    client.connect({
      host: '127.0.0.1',
      port: options.port,
      username: options.username,
      authHandler: options.authHandler,
      ...(options.privateKey === undefined ? {} : { privateKey: options.privateKey }),
      hostVerifier: (key: Buffer) => {
        options.onHostKey?.(key)
        return true
      },
      readyTimeout: 5_000,
    })
  })
  // Later channel/client failures should surface through the individual test
  // promises rather than becoming an uncaught EventEmitter error.
  client.on('error', () => {})
  return client
}

async function closeClient(client: SshClient): Promise<void> {
  const closed = once(client, 'close')
  client.end()
  await closed
  await sleep(20)
}

function runExec(
  client: SshClient,
  command: string,
  options?: { pty?: boolean },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const onChannel = (error: Error | undefined, stream: ClientChannel) => {
      if (error !== undefined) {
        reject(error)
        return
      }
      let code: number | null = null
      let stdout = ''
      let stderr = ''
      stream.on('data', (data: Buffer) => {
        stdout += data.toString('utf8')
      })
      stream.stderr.on('data', (data: Buffer) => {
        stderr += data.toString('utf8')
      })
      stream.once('error', reject)
      stream.once('exit', (exitCode: number) => {
        code = exitCode
      })
      stream.once('close', () => resolve({ code, stdout, stderr }))
    }
    if (options?.pty === true) client.exec(command, { pty: true }, onChannel)
    else client.exec(command, onChannel)
  })
}

function runShell(client: SshClient, input: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    client.shell(false, (error, stream) => {
      if (error !== undefined) {
        reject(error)
        return
      }
      let code: number | null = null
      let stdout = ''
      stream.on('data', (data: Buffer) => {
        stdout += data.toString('utf8')
      })
      stream.once('error', reject)
      stream.once('exit', (exitCode: number) => {
        code = exitCode
      })
      stream.once('close', () => resolve({ code, stdout }))
      stream.write(input)
    })
  })
}

function runSubsystem(client: SshClient, name: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    client.subsys(name, (error, stream) => {
      if (error !== undefined) {
        reject(error)
        return
      }
      let output = ''
      stream.on('data', (data: Buffer) => {
        output += data.toString('utf8')
        if (output.includes('sftp-echo:')) {
          stream.end()
          resolve(output)
        }
      })
      stream.once('error', reject)
      stream.write(input)
    })
  })
}

function runForward(client: SshClient, destinationPort: number): Promise<string> {
  return new Promise((resolve, reject) => {
    client.forwardOut('127.0.0.1', 0, '127.0.0.1', destinationPort, (error, stream) => {
      if (error !== undefined) {
        reject(error)
        return
      }
      let output = ''
      let done = false
      stream.on('data', (data: Buffer) => {
        output += data.toString('utf8')
        if (!done) {
          done = true
          stream.end()
          resolve(output)
        }
      })
      stream.once('error', reject)
      stream.write('forward-ping')
    })
  })
}

function tryRemoteForward(client: SshClient, destinationPort: number): Promise<boolean> {
  return new Promise((resolve) => {
    client.forwardIn('127.0.0.1', destinationPort, (error: Error | undefined) => {
      resolve(error === undefined)
    })
  })
}

test('SSH Ed25519 derivation is deterministic, labeled, and emits parseable OpenSSH keys', () => {
  const first = deriveSshEd25519Key(SECRET, SSH_GATEWAY_HOST_KEY_LABEL, 'test-host')
  const same = deriveSshEd25519Key(SECRET, SSH_GATEWAY_HOST_KEY_LABEL, 'test-host')
  const otherLabel = deriveSshEd25519Key(SECRET, sshSandboxKeyLabel(SANDBOX_ID), 'test-sandbox')
  const otherSecret = deriveSshEd25519Key(`${SECRET}-different`, SSH_GATEWAY_HOST_KEY_LABEL, 'test-host')

  assert.equal(first.privateKey, same.privateKey)
  assert.equal(first.publicKey, same.publicKey)
  assert.equal(first.fingerprint, same.fingerprint)
  assert.notDeepEqual(first.publicKeyBlob, otherLabel.publicKeyBlob)
  assert.notDeepEqual(first.publicKeyBlob, otherSecret.publicKeyBlob)
  assert.match(first.privateKey, /^-----BEGIN OPENSSH PRIVATE KEY-----\n/)
  assert.match(first.publicKey, /^ssh-ed25519 /)
  assert.match(first.fingerprint, /^SHA256:[A-Za-z0-9+/]+$/)
  assert.equal(first.fingerprint.includes('='), false)

  const parsedPrivate = sshUtils.parseKey(first.privateKey)
  assert.equal(parsedPrivate instanceof Error, false)
  assert.equal(Array.isArray(parsedPrivate), false)
  if (!(parsedPrivate instanceof Error) && !Array.isArray(parsedPrivate)) {
    assert.equal(parsedPrivate.type, 'ssh-ed25519')
    assert.deepEqual(parsedPrivate.getPublicSSH(), first.publicKeyBlob)
  }

  const parsedPublic = parseSshPublicKey(first.publicKey)
  assert.ok(parsedPublic !== null)
  assert.equal(parsedPublic?.fingerprint, first.fingerprint)
  assert.equal(parsedPublic?.publicKey, `ssh-ed25519 ${first.publicKeyBlob.toString('base64')}`)
  assert.equal(parseSshPublicKey(first.privateKey), null)
  assert.equal(parseSshPublicKey('not-a-key'), null)
  assert.throws(() => deriveSshEd25519Key('too-short', 'label'))
})

test('SSH gateway authenticates tokens and keys and proxies exec, shell, subsystem, and forwarding', { timeout: 30_000 }, async () => {
  const sandboxId = SANDBOX_ID
  const targetKey = deriveSshEd25519Key(SECRET, sshSandboxKeyLabel(sandboxId), 'mock-target')
  const clientKey = deriveSshEd25519Key(SECRET, 'test-client-key', 'mock-client')
  const parsedClientKey = parseSshPublicKey(clientKey.publicKey)
  assert.ok(parsedClientKey !== null)
  const clientPublicKey = clientKey.publicKey
  const clientFingerprint = parsedClientKey?.fingerprint ?? ''

  const echoServer = await startEchoServer()
  const upstream = await startMockSshd({
    hostKey: deriveSshEd25519Key(SECRET, 'mock-upstream-host-key', 'mock-upstream').privateKey,
    expectedPublicKey: targetKey.publicKey,
  })

  const tokenGrant: SshGrant = {
    id: 'ssh_grant_token',
    sandboxId,
    kind: 'token',
    ownerSub: 'user_gateway_test',
    organizationId: null,
    projectId: null,
    label: 'gateway-test',
  }
  const keyGrant: SshGrant = {
    id: 'ssh_grant_key',
    sandboxId,
    kind: 'key',
    ownerSub: 'user_gateway_test',
    organizationId: null,
    projectId: null,
    label: 'gateway-test-key',
    publicKey: clientPublicKey,
  }

  let prepareCalls = 0
  let touchCalls = 0
  const preparedGrants: string[] = []
  const sessionEvents: Array<{ id: string; phase: SshSessionEvent['phase']; durationMs?: number }> = []

  const gatewayOptions: SshGatewayOptions = {
    host: '127.0.0.1',
    port: 0,
    hostKey: deriveSshEd25519Key(SECRET, SSH_GATEWAY_HOST_KEY_LABEL, 'mock-gateway-host').privateKey,
    resolveToken: async (token) => (token === TOKEN ? tokenGrant : null),
    resolvePublicKey: async (candidateSandboxId, fingerprint) =>
      candidateSandboxId === sandboxId && fingerprint === clientFingerprint ? keyGrant : null,
    prepareTarget: async (grant) => {
      prepareCalls += 1
      preparedGrants.push(grant.id)
      return {
        sandboxId: grant.sandboxId,
        host: upstream.host,
        port: upstream.port,
        username: 'root',
        privateKey: targetKey.privateKey,
      }
    },
    touchActivity: () => {
      touchCalls += 1
    },
    onSession: (grant, event) => {
      sessionEvents.push({
        id: grant.id,
        phase: event.phase,
        ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
      })
    },
    log: silentLog,
    authFailureLimit: 3,
    authFailureWindowMs: 60_000,
    activityIntervalMs: 1_000,
  }

  const gateway = new SshGateway(gatewayOptions)
  const gatewayReplica = new SshGateway(gatewayOptions)
  await gateway.start()
  await gatewayReplica.start()

  try {
    let hostKeyFromPrimary: Buffer | undefined
    let hostKeyFromReplica: Buffer | undefined

    // 1. Token auth (none) + exec output/exit status + activity timer.
    const tokenClient = await openClient({
      port: gateway.port,
      username: TOKEN,
      authHandler: ['none'],
      onHostKey: (key) => {
        hostKeyFromPrimary = key
      },
    })
    const hello = await runExec(tokenClient, 'echo hello')
    assert.equal(hello.code, 0)
    assert.equal(hello.stdout, 'exec:echo hello\n')
    assert.equal(hello.stderr, '')

    const seven = await runExec(tokenClient, 'exit 7')
    assert.equal(seven.code, 7)
    assert.equal(seven.stdout, 'exec:exit 7\n')

    const stderr = await runExec(tokenClient, 'stderr-command')
    assert.equal(stderr.code, 0)
    assert.equal(stderr.stderr, 'exec-stderr\n')

    assert.equal(prepareCalls, 1)
    assert.equal(touchCalls >= 1, true)
    await sleep(1_150)
    assert.equal(touchCalls >= 2, true, 'open connection should keep touching activity')
    await closeClient(tokenClient)

    // 2. Shell channel.
    const shellClient = await openClient({
      port: gateway.port,
      username: TOKEN,
      authHandler: ['none'],
    })
    const shell = await runShell(shellClient, 'hello shell\nexit\n')
    assert.equal(shell.code, 0)
    assert.match(shell.stdout, /mock-shell-ready/)
    assert.match(shell.stdout, /shell-echo:hello shell/)
    await closeClient(shellClient)

    // 3. Subsystem channel (raw SFTP stream proxy).
    const subsystemClient = await openClient({
      port: gateway.port,
      username: TOKEN,
      authHandler: ['none'],
    })
    const subsystemOutput = await runSubsystem(subsystemClient, 'sftp', 'ping\n')
    assert.match(subsystemOutput, /sftp-ready/)
    assert.match(subsystemOutput, /sftp-echo:ping/)
    assert.equal(upstream.subsystemNames.includes('sftp'), true)
    await closeClient(subsystemClient)

    // 4. Local forwarding (direct-tcpip through the gateway and upstream sshd).
    const forwardClient = await openClient({
      port: gateway.port,
      username: TOKEN,
      authHandler: ['none'],
    })
    const forwarded = await runForward(forwardClient, echoServer.port)
    assert.equal(forwarded, 'forward-ping')
    assert.equal(await tryRemoteForward(forwardClient, 29998), false)
    await closeClient(forwardClient)

    // 5. Customer public-key auth, username = sandbox id.
    const keyClient = await openClient({
      port: gateway.port,
      username: sandboxId,
      authHandler: ['publickey'],
      privateKey: clientKey.privateKey,
    })
    const keyExec = await runExec(keyClient, 'echo key')
    assert.equal(keyExec.code, 0)
    assert.equal(keyExec.stdout, 'exec:echo key\n')
    assert.equal(preparedGrants.filter((id) => id === 'ssh_grant_key').length, 1)
    await closeClient(keyClient)

    // 6. A second gateway instance with the same configuration serves the
    // same token and presents the same host key (stateless HA behavior).
    const replicaClient = await openClient({
      port: gatewayReplica.port,
      username: TOKEN,
      authHandler: ['none'],
      onHostKey: (key) => {
        hostKeyFromReplica = key
      },
    })
    const replicaExec = await runExec(replicaClient, 'echo replica')
    assert.equal(replicaExec.code, 0)
    assert.equal(replicaExec.stdout, 'exec:echo replica\n')
    await closeClient(replicaClient)
    assert.ok(hostKeyFromPrimary !== undefined)
    assert.ok(hostKeyFromReplica !== undefined)
    assert.deepEqual(hostKeyFromReplica, hostKeyFromPrimary)

    // 7. Session hooks and activity.
    assert.equal(sessionEvents.filter((event) => event.phase === 'open').length >= 5, true)
    assert.equal(sessionEvents.filter((event) => event.phase === 'close').length >= 5, true)
    assert.equal(
      preparedGrants.filter((id) => id === 'ssh_grant_token').length >= 4,
      true,
    )
    const primaryStats = gateway.getStats()
    assert.equal(primaryStats.authAcceptedTotal, 5)
    assert.equal(primaryStats.channelsProxiedTotal >= 7, true)

    // 8. Unsupported auth methods and failed token auth are rejected.
    await assert.rejects(
      openClient({
        port: gateway.port,
        username: `UNKNOWN${SSH_ACCESS_TOKEN_PREFIX}token`,
        authHandler: ['publickey'],
        privateKey: clientKey.privateKey,
      }),
    )

    // 9. Per-IP failed-auth limit (3 failures). After the limit is reached the
    // valid token must be rejected until the window clears.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(
        openClient({
        port: gatewayReplica.port,
        username: `${SSH_ACCESS_TOKEN_PREFIX}not-a-real-token`,
          authHandler: ['none'],
        }),
      )
    }
    await assert.rejects(
      openClient({
        port: gatewayReplica.port,
        username: TOKEN,
        authHandler: ['none'],
      }),
    )
    const replicaStats = gatewayReplica.getStats()
    assert.equal(replicaStats.authAcceptedTotal, 1)
    assert.equal(replicaStats.rateLimitedTotal >= 1, true)
  } finally {
    await gateway.close()
    await gatewayReplica.close()
    await upstream.close()
    await echoServer.close()
  }
})
