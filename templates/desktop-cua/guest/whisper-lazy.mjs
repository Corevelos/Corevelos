#!/usr/bin/env node
/**
 * Corevelos Lazy Local Whisper Server Manager (127.0.0.1:8178)
 *
 * Bridges Opensky's local speech-to-text endpoint (`GET /health`, `POST /inference`)
 * to pinned `whisper.cpp` (`whisper-server` + `ggml-base-q5_1.bin`).
 *
 * - In `COREVELOS_DESKTOP_MODE=opensky`: starts `whisper-server` eagerly at boot
 *   so first-utterance voice commands run with zero cold-start delay.
 * - In `standard` / `eval` / `headless` modes: holds only a tiny Node HTTP proxy
 *   (~15 MiB RSS) and spawns `whisper-server` lazily on the first `/inference`
 *   or explicit `/warm` request (and unloads after idle timeout), keeping parallel
 *   eval/RL desktops ultra-lean while still giving Opensky instant voice on demand!
 */
import http from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'

const LISTEN_HOST = '127.0.0.1'
const LISTEN_PORT = Number(process.env.OPENSKY_WHISPER_PORT || 8178)
const BACKEND_PORT = Number(process.env.COREVELOS_WHISPER_BACKEND_PORT || 8179)
const WHISPER_DIR = process.env.COREVELOS_WHISPER_DIR || '/opt/opensky-whisper'
const WHISPER_BIN = `${WHISPER_DIR}/whisper-server`
const WHISPER_MODEL = `${WHISPER_DIR}/ggml-base-q5_1.bin`

function readRuntimeEnv() {
  const out = {}
  try {
    const raw = readFileSync('/run/user/1000/corevelos-runtime.env', 'utf8')
    for (const line of raw.split('\n')) {
      const m = /^([A-Z0-9_]+)="?([^"]*)"?$/.exec(line.trim())
      if (m) out[m[1]] = m[2]
    }
  } catch {
    // ignore
  }
  return out
}

const runtimeEnv = readRuntimeEnv()
const MODE = process.env.COREVELOS_DESKTOP_MODE || runtimeEnv.COREVELOS_DESKTOP_MODE || 'standard'
const IDLE_MS = Number(process.env.COREVELOS_WHISPER_IDLE_SECONDS || runtimeEnv.COREVELOS_WHISPER_IDLE_SECONDS || 900) * 1000
const THREADS = Math.max(1, Math.min(4, os.cpus().length))

let child = null
let starting = null
let ready = false
let lastUsedAt = Date.now()
let idleTimer = null

function available() {
  return existsSync(WHISPER_BIN) && existsSync(WHISPER_MODEL)
}

function scheduleIdleUnload() {
  if (idleTimer) clearTimeout(idleTimer)
  if (MODE === 'opensky' || IDLE_MS <= 0) return
  idleTimer = setTimeout(() => {
    if (child && Date.now() - lastUsedAt >= IDLE_MS - 1000) {
      stopBackend()
    }
  }, IDLE_MS)
  idleTimer.unref()
}

function stopBackend() {
  ready = false
  if (child) {
    try { child.kill('SIGTERM') } catch { /* ignore */ }
    child = null
  }
}

async function waitBackendHealth(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!child) throw new Error('whisper-server exited before becoming ready')
    try {
      const res = await fetch(`http://127.0.0.1:${BACKEND_PORT}/health`, {
        signal: AbortSignal.timeout(1500),
      })
      if (res.ok) {
        const data = await res.json().catch(() => null)
        if (data?.status === 'ok') {
          ready = true
          return
        }
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error('Timed out waiting for whisper-server health')
}

async function ensureBackend() {
  lastUsedAt = Date.now()
  scheduleIdleUnload()
  if (ready && child) return
  if (starting) return starting
  if (!available()) {
    throw new Error(`Whisper binary or model missing in ${WHISPER_DIR}`)
  }
  starting = (async () => {
    const proc = spawn(
      WHISPER_BIN,
      [
        '--host', '127.0.0.1',
        '--port', String(BACKEND_PORT),
        '--model', WHISPER_MODEL,
        '--threads', String(THREADS),
      ],
      {
        cwd: WHISPER_DIR,
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    )
    child = proc
    let stderrTail = ''
    proc.stderr?.on('data', (buf) => {
      stderrTail = (stderrTail + buf.toString('utf8')).slice(-2000)
    })
    proc.once('exit', () => {
      if (child === proc) {
        child = null
        ready = false
      }
    })
    try {
      await waitBackendHealth(30000)
    } catch (err) {
      stopBackend()
      throw new Error(`${err.message}${stderrTail ? `: ${stderrTail.trim().slice(-300)}` : ''}`)
    }
  })().finally(() => {
    starting = null
  })
  return starting
}

function proxyRequest(req, res) {
  const targetReq = http.request(
    {
      hostname: '127.0.0.1',
      port: BACKEND_PORT,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${BACKEND_PORT}` },
    },
    (targetRes) => {
      res.writeHead(targetRes.statusCode || 502, targetRes.headers)
      targetRes.pipe(res)
    },
  )
  targetReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: err.message }))
    }
  })
  req.pipe(targetReq)
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0]
  if (req.method === 'GET' && urlPath === '/health') {
    if (!available()) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'unavailable' }))
      return
    }
    // Report ready immediately so Opensky detects local Whisper without burning RAM on eval VMs,
    // and warm eagerly in background only if ?warm=1 or already starting.
    const wantWarm = (req.url || '').includes('warm=1')
    if (wantWarm) {
      try {
        await ensureBackend()
      } catch (err) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'error', error: err.message }))
        return
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok', loaded: ready, mode: MODE, model: 'ggml-base-q5_1.bin' }))
    return
  }

  if (req.method === 'POST' && urlPath === '/warm') {
    try {
      await ensureBackend()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', loaded: true }))
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'error', error: err.message }))
    }
    return
  }

  if (req.method === 'POST' && urlPath === '/unload') {
    stopBackend()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok', loaded: false }))
    return
  }

  try {
    await ensureBackend()
    proxyRequest(req, res)
  } catch (err) {
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: err.message }))
  }
})

process.on('SIGTERM', () => {
  stopBackend()
  server.close(() => process.exit(0))
})
process.on('SIGINT', () => {
  stopBackend()
  server.close(() => process.exit(0))
})

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`[whisper-lazy] listening on http://${LISTEN_HOST}:${LISTEN_PORT} (mode=${MODE}, threads=${THREADS})`)
  if (MODE === 'opensky' && available()) {
    ensureBackend().catch((err) => {
      console.error(`[whisper-lazy] eager warm failed: ${err.message}`)
    })
  }
})
