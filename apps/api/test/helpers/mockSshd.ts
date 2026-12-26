import { connect, createServer, type Socket } from 'node:net'
import ssh2 from 'ssh2'
import type { Connection, PseudoTtyInfo, ServerChannel, Session } from 'ssh2'

const { Server: SshServer, utils: sshUtils } = ssh2

/**
 * Minimal in-process sshd used by gateway/API tests.
 *
 * It verifies the gateway's derived key, then exposes enough session behavior
 * to exercise exec, shell, subsystem (SFTP-style raw channel) and direct-tcpip
 * forwarding without requiring a guest VM or an OpenSSH server in CI.
 */
export interface MockSshd {
  readonly host: string
  readonly port: number
  readonly execCommands: string[]
  readonly shellInputs: string[]
  readonly subsystemNames: string[]
  setExpectedPublicKey(publicKey: string): void
  close(): Promise<void>
}

export async function startMockSshd(options: {
  hostKey: string
  expectedPublicKey?: string
}): Promise<MockSshd> {
  let expected: ReturnType<typeof sshUtils.parseKey> | null = null
  const execCommands: string[] = []
  const shellInputs: string[] = []
  const subsystemNames: string[] = []
  const clients = new Set<Connection>()
  const outboundSockets = new Set<Socket>()

  const setExpectedPublicKey = (publicKey: string) => {
    const parsed = sshUtils.parseKey(publicKey)
    if (parsed instanceof Error || Array.isArray(parsed)) {
      throw new Error('Mock sshd expected public key is invalid')
    }
    expected = parsed
  }
  if (options.expectedPublicKey !== undefined) setExpectedPublicKey(options.expectedPublicKey)

  const handleSession = (session: Session) => {
    let pty: PseudoTtyInfo | undefined
    session.on('pty', (accept, _reject, info) => {
      pty = info
      accept?.()
    })
    session.on('env', (accept) => accept?.())
    session.on('window-change', (accept) => accept?.())
    session.on('signal', (accept) => accept?.())
    session.on('auth-agent', (_accept, reject) => reject?.())
    session.on('x11', (_accept, reject) => reject?.())

    session.on('exec', (accept, reject, info) => {
      execCommands.push(info.command)
      let channel: ServerChannel
      try {
        channel = accept()
      } catch {
        reject?.()
        return
      }
      const exit = /^exit (\d+)$/.exec(info.command)
      if (info.command.includes('stderr')) channel.stderr.write('exec-stderr\n')
      channel.write(`exec:${info.command}${pty === undefined ? '' : ':pty'}\n`, () => {
        channel.exit(exit === null ? 0 : Number(exit[1]))
        channel.end()
      })
    })

    session.on('shell', (accept, reject) => {
      let channel: ServerChannel
      try {
        channel = accept()
      } catch {
        reject?.()
        return
      }
      channel.write('mock-shell-ready\n')
      channel.on('data', (data: Buffer) => {
        const text = data.toString('utf8')
        shellInputs.push(text)
        channel.write(`shell-echo:${text}`)
        if (text.includes('exit')) {
          channel.exit(0)
          channel.end()
        }
      })
    })

    session.on('subsystem', (accept, reject, info) => {
      subsystemNames.push(info.name)
      if (info.name !== 'sftp') {
        reject?.()
        return
      }
      let channel: ServerChannel
      try {
        channel = accept()
      } catch {
        reject?.()
        return
      }
      channel.write('sftp-ready\n')
      channel.on('data', (data: Buffer) => {
        channel.write(`sftp-echo:${data.toString('utf8')}`)
      })
    })
  }

  const server = new SshServer({ hostKeys: [options.hostKey] }, (client) => {
    clients.add(client)
    client.on('error', () => {})
    client.on('close', () => clients.delete(client))
    client.on('authentication', (ctx) => {
      if (ctx.method === 'none') {
        ctx.reject(['publickey'])
        return
      }
      if (
        ctx.method !== 'publickey' ||
        ctx.username !== 'root' ||
        expected === null ||
        expected instanceof Error
      ) {
        ctx.reject([])
        return
      }
      if (
        ctx.key.algo !== expected.type ||
        !Buffer.from(ctx.key.data).equals(expected.getPublicSSH())
      ) {
        ctx.reject(['publickey'])
        return
      }
      if (ctx.signature !== undefined) {
        const blob = ctx.blob
        if (blob === undefined || expected.verify(blob, ctx.signature, ctx.hashAlgo) !== true) {
          ctx.reject(['publickey'])
          return
        }
      }
      ctx.accept()
    })
    client.on('session', (accept) => {
      let session: Session
      try {
        session = accept()
      } catch {
        return
      }
      handleSession(session)
    })
    client.on('tcpip', (accept, reject, info) => {
      const socket = connect({ host: info.destIP, port: info.destPort })
      outboundSockets.add(socket)
      socket.once('error', () => {
        outboundSockets.delete(socket)
        reject?.()
      })
      socket.once('connect', () => {
        let channel: ServerChannel
        try {
          channel = accept()
        } catch {
          socket.destroy()
          return
        }
        channel.on('error', () => socket.destroy())
        channel.on('close', () => socket.end())
        socket.on('close', () => {
          outboundSockets.delete(socket)
          channel.end()
        })
        channel.pipe(socket)
        socket.pipe(channel)
      })
    })
  })
  server.on('error', () => {})

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error)
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    throw new Error('Mock sshd did not receive an address')
  }

  return {
    host: '127.0.0.1',
    port: address.port,
    execCommands,
    shellInputs,
    subsystemNames,
    setExpectedPublicKey,
    close: async () => {
      for (const client of clients) client.end()
      for (const socket of outboundSockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
