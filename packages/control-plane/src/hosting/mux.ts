import { Duplex } from 'node:stream'
import { WebSocket } from 'ws'

export const MUX_FRAME_SYN = 1
export const MUX_FRAME_DATA = 2
export const MUX_FRAME_FIN = 3
export const MUX_FRAME_RST = 4
export const MUX_FRAME_WIN = 5
export const MUX_FRAME_PING = 6
export const MUX_FRAME_PONG = 7

export const MUX_HEADER_BYTES = 9
export const MUX_MAX_CHUNK = 64 * 1024 - 16
export const MUX_WS_MAX_PAYLOAD = 64 * 1024 + 1024
export const MUX_INITIAL_WINDOW = 256 * 1024
export const MUX_ACK_THRESHOLD = 128 * 1024
const MUX_HIGH_WATER_MARK = 64 * 1024
const DEFAULT_IDLE_MS = 5 * 60_000

export interface MuxFrame {
  type: number
  streamId: number
  arg: number
  payload: Buffer
}

export function encodeMuxFrame(type: number, streamId: number, arg: number, payload?: Buffer): Buffer {
  const payloadLength = payload?.length ?? 0
  const frame = Buffer.allocUnsafe(MUX_HEADER_BYTES + payloadLength)
  frame[0] = type
  frame.writeUInt32BE(streamId >>> 0, 1)
  frame.writeUInt32BE(arg >>> 0, 5)
  if (payloadLength > 0 && payload) payload.copy(frame, MUX_HEADER_BYTES)
  return frame
}

export function decodeMuxFrame(data: Buffer): MuxFrame | null {
  if (data.length < MUX_HEADER_BYTES) return null
  const frame = {
    type: data[0]!,
    streamId: data.readUInt32BE(1),
    arg: data.readUInt32BE(5),
    payload: data.subarray(MUX_HEADER_BYTES),
  }
  if (frame.type < MUX_FRAME_SYN || frame.type > MUX_FRAME_PONG) return null
  if (frame.type === MUX_FRAME_PING || frame.type === MUX_FRAME_PONG) {
    return frame.streamId === 0 && frame.payload.length === 0 ? frame : null
  }
  if (frame.streamId === 0 || frame.streamId % 2 !== 1) return null
  if (frame.type === MUX_FRAME_DATA) {
    return frame.arg === 0 && frame.payload.length > 0 && frame.payload.length <= MUX_MAX_CHUNK ? frame : null
  }
  if (frame.payload.length !== 0) return null
  if (frame.type === MUX_FRAME_SYN && frame.arg !== MUX_INITIAL_WINDOW) return null
  if (frame.type === MUX_FRAME_FIN && frame.arg !== 0) return null
  if (frame.type === MUX_FRAME_WIN && (frame.arg === 0 || frame.arg > MUX_INITIAL_WINDOW)) return null
  return frame
}

type FrameSender = (type: number, streamId: number, arg: number, payload?: Buffer, callback?: (error?: Error) => void) => void

/** Bidirectional windowed stream carried over a persistent /v3/publish WebSocket. */
export class MuxStream extends Duplex {
  private sendWindow = MUX_INITIAL_WINDOW
  private receiveWindow = MUX_INITIAL_WINDOW
  private totalReceived = 0
  private totalAcked = 0
  private peerEnded = false
  private sentEnd = false
  private suppressRst = false
  private sendingFrame = false
  private pendingWrite: { chunk: Buffer, offset: number, callback: (error?: Error | null) => void } | null = null
  private idleTimer: NodeJS.Timeout | undefined

  constructor(
    readonly id: number,
    private readonly sendFrame: FrameSender,
    private readonly onDispose: (streamId: number) => void,
    private readonly idleMs = DEFAULT_IDLE_MS,
  ) {
    super({
      allowHalfOpen: true,
      autoDestroy: true,
      readableHighWaterMark: MUX_HIGH_WATER_MARK,
      writableHighWaterMark: MUX_HIGH_WATER_MARK,
    })
    this.on('error', () => {})
    this.touch()
  }

  private touch(): void {
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.destroy(new Error('Idle multiplexed stream.'))
    }, this.idleMs).unref()
  }

  private maybeAck(): void {
    if (this.destroyed || this.peerEnded) return
    const consumed = this.totalReceived - this.totalAcked - this.readableLength
    if (consumed >= MUX_ACK_THRESHOLD) {
      this.totalAcked += consumed
      this.receiveWindow += consumed
      this.sendFrame(MUX_FRAME_WIN, this.id, consumed)
    }
  }

  override _read(_size: number): void {
    this.maybeAck()
  }

  override read(size?: number): ReturnType<Duplex['read']> {
    const value = super.read(size)
    // _read runs before buffered bytes are consumed. Grant credit after the
    // consumer has removed them, including the last chunk of a full window.
    this.maybeAck()
    return value
  }

  onData(payload: Buffer): boolean {
    if (this.destroyed) return true
    if (this.peerEnded || payload.length > this.receiveWindow) return false
    this.touch()
    this.receiveWindow -= payload.length
    this.totalReceived += payload.length
    this.push(payload)
    this.maybeAck()
    return true
  }

  onFin(): void {
    if (this.destroyed || this.peerEnded) return
    this.touch()
    this.peerEnded = true
    this.push(null)
  }

  onWin(delta: number): boolean {
    if (this.destroyed) return true
    if (delta <= 0 || delta > MUX_INITIAL_WINDOW - this.sendWindow) return false
    this.touch()
    this.sendWindow += delta
    this.flushPendingWrite()
    return true
  }

  onRst(reasonCode: number): void {
    if (this.destroyed) return
    this.suppressRst = true
    const message = reasonCode === 1 ? 'Upstream connection refused.' : 'Multiplexed stream reset by peer.'
    this.destroy(new Error(message))
  }

  private flushPendingWrite(): void {
    if (!this.pendingWrite || this.destroyed || this.sendingFrame || this.sendWindow <= 0) return
    const current = this.pendingWrite
    const remaining = current.chunk.length - current.offset
    if (remaining <= 0) {
      this.pendingWrite = null
      current.callback()
      return
    }
    const size = Math.min(remaining, MUX_MAX_CHUNK, this.sendWindow)
    this.sendWindow -= size
    this.sendingFrame = true
    this.touch()
    const slice = current.chunk.subarray(current.offset, current.offset + size)
    this.sendFrame(MUX_FRAME_DATA, this.id, 0, slice, error => {
      this.sendingFrame = false
      if (error) {
        const failed = this.pendingWrite
        this.pendingWrite = null
        failed?.callback(error)
        return
      }
      if (!this.pendingWrite) return
      this.pendingWrite.offset += size
      if (this.pendingWrite.offset >= this.pendingWrite.chunk.length) {
        const done = this.pendingWrite.callback
        this.pendingWrite = null
        done()
      } else {
        this.flushPendingWrite()
      }
    })
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.destroyed) return callback(new Error('Stream destroyed.'))
    if (chunk.length === 0) return callback()
    this.pendingWrite = { chunk, offset: 0, callback }
    this.flushPendingWrite()
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.sentEnd = true
    this.touch()
    this.sendFrame(MUX_FRAME_FIN, this.id, 0, undefined, error => callback(error))
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    clearTimeout(this.idleTimer)
    if (this.pendingWrite) {
      const failed = this.pendingWrite
      this.pendingWrite = null
      failed.callback(error ?? new Error('Multiplexed stream closed.'))
    }
    if (!this.suppressRst && !(this.sentEnd && this.peerEnded)) {
      this.sendFrame(MUX_FRAME_RST, this.id, 0)
    }
    this.onDispose(this.id)
    callback(error)
  }
}

/** Multiplexes many concurrent Duplex streams over one persistent publisher WebSocket. */
export class MuxSession {
  private readonly streams = new Map<number, MuxStream>()
  private nextStreamId = 1
  private closed = false

  constructor(
    private readonly ws: WebSocket,
    private readonly hooks: {
      onInvalidFrame?: () => void
      onPong?: (arg: number) => void
      idleMs?: number
    } = {},
  ) {
    ws.on('message', (data, isBinary) => {
      if (!isBinary || !Buffer.isBuffer(data)) {
        this.invalidFrame()
        return
      }
      const frame = decodeMuxFrame(data)
      if (!frame) {
        this.invalidFrame()
        return
      }
      this.handleFrame(frame)
    })
  }

  private invalidFrame(): void {
    this.destroyAll('Publisher violated multiplexing flow control.')
    this.hooks.onInvalidFrame?.()
    this.ws.terminate()
  }

  get activeCount(): number {
    return this.streams.size
  }

  openStream(onClose?: () => void): MuxStream {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Publisher tunnel is unavailable.')
    }
    const id = this.nextStreamId
    this.nextStreamId = this.nextStreamId >= 0x7fff_fff0 ? 1 : this.nextStreamId + 2
    const stream = new MuxStream(
      id,
      this.sendFrame,
      streamId => {
        if (this.streams.delete(streamId)) onClose?.()
      },
      this.hooks.idleMs,
    )
    this.streams.set(id, stream)
    this.sendFrame(MUX_FRAME_SYN, id, MUX_INITIAL_WINDOW, undefined, error => {
      if (error && !stream.destroyed) stream.destroy(error)
    })
    return stream
  }

  ping(arg = 1): void {
    this.sendFrame(MUX_FRAME_PING, 0, arg)
  }

  destroyAll(reason = 'Publisher disconnected.'): void {
    this.closed = true
    const error = new Error(reason)
    for (const stream of [...this.streams.values()]) stream.destroy(error)
    this.streams.clear()
  }

  private readonly sendFrame: FrameSender = (type, streamId, arg, payload, callback) => {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      callback?.(new Error('Publisher tunnel closed.'))
      return
    }
    const encoded = encodeMuxFrame(type, streamId, arg, payload)
    this.ws.send(encoded, { binary: true }, error => callback?.(error))
  }

  private handleFrame(frame: MuxFrame): void {
    if (frame.type === MUX_FRAME_PING) {
      this.sendFrame(MUX_FRAME_PONG, 0, frame.arg)
      return
    }
    if (frame.type === MUX_FRAME_PONG) {
      this.hooks.onPong?.(frame.arg)
      return
    }
    if (frame.type === MUX_FRAME_SYN) {
      this.sendFrame(MUX_FRAME_RST, frame.streamId, 0)
      return
    }
    const stream = this.streams.get(frame.streamId)
    if (!stream) return
    switch (frame.type) {
      case MUX_FRAME_DATA:
        if (!stream.onData(frame.payload)) this.invalidFrame()
        break
      case MUX_FRAME_FIN:
        stream.onFin()
        break
      case MUX_FRAME_RST:
        stream.onRst(frame.arg)
        break
      case MUX_FRAME_WIN:
        if (!stream.onWin(frame.arg)) this.invalidFrame()
        break
      default:
        this.invalidFrame()
    }
  }
}
