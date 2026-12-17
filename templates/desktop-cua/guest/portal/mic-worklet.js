/**
 * Corevelos Browser Mic -> 16 kHz mono Int16 PCM AudioWorkletProcessor.
 *
 * Resamples cleanly from the browser AudioContext's native hardware rate
 * (typically 48 kHz or 44.1 kHz) to 16,000 Hz mono s16le in 20 ms (320-sample)
 * frames so PulseAudio's `module-pipe-source` and Opensky's Whisper/Realtime
 * pipelines receive crisp, low-latency audio without deprecated ScriptProcessorNode.
 */
class CorevelosMicResampler extends AudioWorkletProcessor {
  constructor() {
    super()
    this.targetRate = 16000
    this.ratio = sampleRate / this.targetRate
    this.phase = 0
    this.prevSample = 0
    this.frameSamples = 320 // 20 ms @ 16 kHz
    this.out = new Int16Array(this.frameSamples)
    this.offset = 0
  }

  process(inputs) {
    const channel = inputs[0]?.[0]
    if (!channel || channel.length === 0) return true

    let pos = this.phase
    while (pos < channel.length) {
      const idx = Math.floor(pos)
      const frac = pos - idx
      const s0 = idx === 0 ? this.prevSample : channel[idx - 1]
      const s1 = channel[idx]
      const sample = s0 + (s1 - s0) * frac
      const clamped = Math.max(-1, Math.min(1, sample))
      this.out[this.offset++] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767)

      if (this.offset === this.frameSamples) {
        const copy = this.out.slice()
        this.port.postMessage(copy.buffer, [copy.buffer])
        this.offset = 0
      }
      pos += this.ratio
    }
    this.prevSample = channel[channel.length - 1]
    this.phase = pos - channel.length
    return true
  }
}

registerProcessor('corevelos-mic-resampler', CorevelosMicResampler)
