#!/usr/bin/env node
/**
 * Corevelos Desktop Studio & Computer-Use Gateway (port 6080)
 *
 * Single multiplexed HTTP + WebSocket entrypoint behind Corevelos's signed
 * preview proxy (`/api/v1/preview/:sandboxId/6080/?cv_token=...`), serving:
 *   - `/` & `/studio/*`  : Corevelos Desktop Studio UI (noVNC + Mic + Opensky + Approvals + Audit)
 *   - `/vnc.html` & `/*` : Stock noVNC static assets (100% backward-compatible)
 *   - `WS /websockify`   : Low-latency raw RFB TCP bridge to local Xvnc (:5900)
 *   - `WS /ws/mic`       : Browser AudioWorklet PCM -> PulseAudio virtual mic FIFO (with 20ms silence keepalive)
 *   - `WS /ws/events`    : Live approval, audit, mic-level, and Opensky status events
 *   - `/cua/*`           : Fast Computer-Use API (screenshot, mouse/keyboard/scroll/drag, AT-SPI2,
 *                          risky-action approval gate, JSONL audit log, Opensky control, resolution, reset)
 */
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { WebSocketServer, WebSocket } from 'ws'

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)

const LISTEN_HOST = '0.0.0.0'
const LISTEN_PORT = Number(process.env.COREVELOS_GATEWAY_PORT || 6080)
const VNC_HOST = '127.0.0.1'
const VNC_PORT = Number(process.env.COREVELOS_VNC_PORT || 5900)
const DISPLAY = process.env.DISPLAY || ':99'
const NOVNC_DIR = '/usr/share/novnc'
const PORTAL_DIR = '/opt/corevelos/desktop-cua/portal'
const ARTIFACTS_DIR = '/var/log/desktop/artifacts'
const AUDIT_LOG_PATH = '/var/log/desktop/cua-audit.jsonl'
const MIC_FIFO_PATH = '/run/user/1000/corevelos-mic.fifo'
const WHISPER_PORT = Number(process.env.OPENSKY_WHISPER_PORT || 8178)

function readRuntimeEnv() {
  const out = {}
  try {
    const raw = fs.readFileSync('/run/user/1000/corevelos-runtime.env', 'utf8')
    for (const line of raw.split('\n')) {
      const m = /^([A-Z0-9_]+)="?([^"]*)"?$/.exec(line.trim())
      if (m) out[m[1]] = m[2]
    }
  } catch {
    // optional
  }
  return out
}

const runtimeEnv = readRuntimeEnv()
const DESKTOP_MODE = process.env.COREVELOS_DESKTOP_MODE || runtimeEnv.COREVELOS_DESKTOP_MODE || 'standard'

let approvalPolicy = normalizePolicy(
  process.env.COREVELOS_APPROVAL_POLICY || runtimeEnv.COREVELOS_APPROVAL_POLICY || 'off',
)
let auditScreenshots = false

function normalizePolicy(value) {
  if (value === 'risky' || value === 'all' || value === 'off') return value
  return 'off'
}

const X11_ENV = {
  ...process.env,
  DISPLAY,
  XAUTHORITY: process.env.XAUTHORITY || '/home/user/.Xauthority',
  HOME: '/home/user',
  USER: 'user',
  XDG_RUNTIME_DIR: '/run/user/1000',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  PULSE_RUNTIME_PATH: '/run/user/1000/pulse',
  GNOME_KEYRING_CONTROL: '/run/user/1000/keyring',
}

// ── Event Broadcast Hub ──────────────────────────────────────────────────────

const eventClients = new Set()

function broadcastEvent(event) {
  const payload = JSON.stringify({ ...event, ts: event.ts || new Date().toISOString() })
  for (const ws of eventClients) {
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 1024 * 1024) {
      ws.send(payload)
    }
  }
}

// ── Virtual Microphone PCM Feeder (PulseAudio module-pipe-source) ────────────
// Opensky's Electron renderer enforces a 5-second dead-audio watchdog on
// `getUserMedia`. Writing continuous 20ms frames (320 Int16 samples = 640 B @ 16kHz)
// keeps the PulseAudio virtual mic alive 100% of the time, splicing live browser
// AudioWorklet PCM frames whenever the user toggles Mic On in the Studio UI.

const MIC_FRAME_BYTES = 640 // 20ms @ 16kHz mono s16le
const SILENCE_FRAME = Buffer.alloc(MIC_FRAME_BYTES)
const MAX_MIC_QUEUE_FRAMES = 8 // cap latency at ~160ms max
const micQueue = []
let micFd = null
let micClient = null
let micFramesReceived = 0
let micBytesWritten = 0
let lastLevelBroadcast = 0

function tryOpenMicFifo() {
  if (micFd !== null) return true
  try {
    // O_RDWR | O_NONBLOCK opens FIFO without blocking even before PulseAudio attaches.
    micFd = fs.openSync(MIC_FIFO_PATH, fs.constants.O_RDWR | fs.constants.O_NONBLOCK)
    return true
  } catch {
    return false
  }
}

function computeRms(buf) {
  let sum = 0
  const samples = Math.floor(buf.length / 2)
  if (samples === 0) return 0
  for (let i = 0; i < samples; i++) {
    const v = buf.readInt16LE(i * 2) / 32768
    sum += v * v
  }
  return Math.sqrt(sum / samples)
}

setInterval(() => {
  if (!tryOpenMicFifo()) return
  const frame = micQueue.length > 0 ? micQueue.shift() : SILENCE_FRAME
  try {
    fs.writeSync(micFd, frame)
    micBytesWritten += frame.length
  } catch (err) {
    if (err?.code === 'EAGAIN' || err?.code === 'EWOULDBLOCK') {
      // PulseAudio pipe buffer full (no reader actively draining yet) — drop cleanly.
    } else {
      try { fs.closeSync(micFd) } catch { /* ignore */ }
      micFd = null
    }
  }
}, 20).unref()

function enqueueMicPcm(chunk) {
  if (!Buffer.isBuffer(chunk) || chunk.length < 2) return
  micFramesReceived++
  // Slice into 640-byte 20ms frames; drop oldest if client bursts so latency stays low.
  for (let off = 0; off + MIC_FRAME_BYTES <= chunk.length; off += MIC_FRAME_BYTES) {
    if (micQueue.length >= MAX_MIC_QUEUE_FRAMES) micQueue.shift()
    micQueue.push(Buffer.from(chunk.subarray(off, off + MIC_FRAME_BYTES)))
  }
  const remainder = chunk.length % MIC_FRAME_BYTES
  if (remainder >= 2) {
    const padded = Buffer.alloc(MIC_FRAME_BYTES)
    chunk.copy(padded, 0, chunk.length - remainder)
    if (micQueue.length >= MAX_MIC_QUEUE_FRAMES) micQueue.shift()
    micQueue.push(padded)
  }
  const now = Date.now()
  if (now - lastLevelBroadcast >= 80) {
    lastLevelBroadcast = now
    const rms = computeRms(chunk)
    broadcastEvent({ type: 'mic_level', active: true, rms: Number(rms.toFixed(4)) })
  }
}

// ── Audit Trail ──────────────────────────────────────────────────────────────

const auditRing = []
const MAX_AUDIT_RING = 500
let auditCount = 0

function recordAudit(entry) {
  auditCount++
  const full = {
    id: entry.id || crypto.randomUUID(),
    seq: auditCount,
    ts: new Date().toISOString(),
    ...entry,
  }
  auditRing.push(full)
  if (auditRing.length > MAX_AUDIT_RING) auditRing.shift()
  fsp.appendFile(AUDIT_LOG_PATH, JSON.stringify(full) + '\n').catch(() => {})
  broadcastEvent({ type: 'audit', entry: full })
  return full
}

// ── X11 Helpers ──────────────────────────────────────────────────────────────

async function runBin(bin, args, opts = {}) {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    env: { ...X11_ENV, ...(opts.env || {}) },
    encoding: opts.binary ? 'buffer' : 'utf8',
    timeout: opts.timeout ?? 15000,
    maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
  })
  return { stdout, stderr }
}

async function getDisplaySize() {
  try {
    const { stdout } = await runBin('xdotool', ['getdisplaygeometry'], { timeout: 3000 })
    const [w, h] = stdout.trim().split(/\s+/).map(Number)
    if (w > 0 && h > 0) return { width: w, height: h }
  } catch {
    // fallback via xdpyinfo
  }
  try {
    const { stdout } = await runBin('xdpyinfo', ['-display', DISPLAY], { timeout: 3000 })
    const m = /dimensions:\s+(\d+)x(\d+)\s+pixels/.exec(stdout)
    if (m) return { width: Number(m[1]), height: Number(m[2]) }
  } catch {
    // fallback
  }
  return { width: 1920, height: 1080 }
}

async function getActiveWindowInfo() {
  try {
    const { stdout: widRaw } = await runBin('xdotool', ['getactivewindow'], { timeout: 2000 })
    const windowId = widRaw.trim()
    if (!windowId || windowId === '0') return null
    const [{ stdout: title }, { stdout: cls }] = await Promise.all([
      runBin('xdotool', ['getwindowname', windowId], { timeout: 2000 }).catch(() => ({ stdout: '' })),
      runBin('xdotool', ['getwindowclassname', windowId], { timeout: 2000 }).catch(() => ({ stdout: '' })),
    ])
    return {
      id: windowId,
      title: title.trim(),
      wmClass: cls.trim(),
    }
  } catch {
    return null
  }
}

async function listWindows() {
  try {
    const { stdout } = await runBin('wmctrl', ['-lpG'], { timeout: 3000 })
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const m = /^(\S+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+\S+\s*(.*)$/.exec(line)
        if (!m) return null
        return {
          id: m[1],
          desktop: Number(m[2]),
          pid: Number(m[3]),
          x: Number(m[4]),
          y: Number(m[5]),
          width: Number(m[6]),
          height: Number(m[7]),
          title: m[8] || '',
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

async function captureScreenshot({
  format = 'jpeg',
  quality = 78,
  maxEdge = 0,
  region = null,
} = {}) {
  const started = performance.now()
  const size = await getDisplaySize()
  const fmt = format === 'png' ? 'png' : 'jpeg'
  const q = Math.max(10, Math.min(100, Number(quality) || 78))

  // Fast path: maim streams directly to stdout with zero temp disk writes (~25-50ms).
  if (!maxEdge || Math.max(size.width, size.height) <= maxEdge) {
    const args = ['--hidecursor', `--format=${fmt === 'png' ? 'png' : 'jpg'}`]
    if (fmt === 'jpeg') args.push(`--quality=${Math.max(1, Math.min(10, Math.round(q / 10)))}`)
    if (region) {
      const rx = Math.max(0, Math.min(size.width - 1, Math.round(region.x)))
      const ry = Math.max(0, Math.min(size.height - 1, Math.round(region.y)))
      const rw = Math.max(1, Math.min(size.width - rx, Math.round(region.w)))
      const rh = Math.max(1, Math.min(size.height - ry, Math.round(region.h)))
      args.push('-g', `${rw}x${rh}+${rx}+${ry}`)
    }
    const { stdout } = await runBin('maim', args, { binary: true, timeout: 8000 })
    return {
      buffer: stdout,
      mimeType: fmt === 'png' ? 'image/png' : 'image/jpeg',
      width: region ? Math.round(region.w) : size.width,
      height: region ? Math.round(region.h) : size.height,
      captureMs: Math.round(performance.now() - started),
      sha256: crypto.createHash('sha256').update(stdout).digest('hex'),
    }
  }

  // Scaled capture path via ffmpeg x11grab
  const scale = Math.min(1, maxEdge / Math.max(size.width, size.height))
  const outW = Math.max(2, Math.round((size.width * scale) / 2) * 2)
  const outH = Math.max(2, Math.round((size.height * scale) / 2) * 2)
  const ffArgs = [
    '-loglevel', 'error',
    '-f', 'x11grab',
    '-draw_mouse', '0',
    '-video_size', `${size.width}x${size.height}`,
    '-i', `${DISPLAY}+0,0`,
    '-frames:v', '1',
    '-vf', `scale=${outW}:${outH}`,
  ]
  if (fmt === 'png') {
    ffArgs.push('-c:v', 'png', '-f', 'image2pipe', '-')
  } else {
    const qv = Math.max(2, Math.min(31, Math.round(31 - (q / 100) * 29)))
    ffArgs.push('-q:v', String(qv), '-f', 'mjpeg', '-')
  }
  const { stdout } = await runBin('ffmpeg', ffArgs, { binary: true, timeout: 10000 })
  return {
    buffer: stdout,
    mimeType: fmt === 'png' ? 'image/png' : 'image/jpeg',
    width: outW,
    height: outH,
    captureMs: Math.round(performance.now() - started),
    sha256: crypto.createHash('sha256').update(stdout).digest('hex'),
  }
}

// ── AT-SPI2 Accessibility Tree Helper ────────────────────────────────────────

const A11Y_PY = `
import json, sys
import pyatspi

max_nodes = int(sys.argv[1]) if len(sys.argv) > 1 else 80
desktop = pyatspi.Registry.getDesktop(0)
ROLES = {'push button', 'toggle button', 'menu item', 'link', 'page tab',
         'check box', 'radio button', 'text', 'entry', 'password text',
         'combo box', 'spin button', 'slider', 'label', 'heading', 'list item'}
apps_out = []
controls = []

def walk(node, app_name, depth=0):
    if depth > 14 or len(controls) >= max_nodes:
        return
    try:
        role = node.getRoleName()
        states = node.getState()
        showing = states.contains(pyatspi.STATE_SHOWING)
        visible = states.contains(pyatspi.STATE_VISIBLE)
        if depth > 0 and not (showing and visible):
            return
        name = (node.name or '').strip()
        if role in ROLES and (name or role in ('text', 'entry')):
            try:
                comp = node.queryComponent()
                ext = comp.getExtents(pyatspi.DESKTOP_COORDS)
                if ext.width > 0 and ext.height > 0:
                    controls.append({
                        'app': app_name,
                        'role': role,
                        'name': '' if role == 'password text' else name[:120],
                        'x': ext.x,
                        'y': ext.y,
                        'width': ext.width,
                        'height': ext.height,
                        'cx': ext.x + ext.width // 2,
                        'cy': ext.y + ext.height // 2,
                    })
            except Exception:
                pass
        count = min(node.childCount, 64)
        for i in range(count):
            if len(controls) >= max_nodes:
                break
            child = node.getChildAtIndex(i)
            if child is not None:
                walk(child, app_name, depth + 1)
    except Exception:
        return

for app in desktop:
    if app is None:
        continue
    aname = (app.name or '').strip()
    apps_out.append(aname)
    for i in range(min(app.childCount, 12)):
        win = app.getChildAtIndex(i)
        if win is not None:
            try:
                if win.getState().contains(pyatspi.STATE_ACTIVE) or len(controls) < max_nodes:
                    walk(win, aname, 0)
            except Exception:
                pass

print(json.dumps({'apps': apps_out, 'controls': controls}))
`

async function queryA11yTree(maxNodes = 80) {
  try {
    const { stdout } = await runBin('python3', ['-c', A11Y_PY, String(Math.min(200, Math.max(10, maxNodes)))], {
      timeout: 5000,
    })
    return JSON.parse(stdout)
  } catch (err) {
    return { apps: [], controls: [], error: err.message }
  }
}

async function controlAtPoint(x, y) {
  const tree = await queryA11yTree(100)
  for (const c of tree.controls || []) {
    if (x >= c.x && x <= c.x + c.width && y >= c.y && y <= c.y + c.height) {
      return c
    }
  }
  return null
}

// ── Key Normalization (OpenAI / Anthropic / X11 compat) ──────────────────────

const KEY_MAP = {
  enter: 'Return',
  return: 'Return',
  tab: 'Tab',
  esc: 'Escape',
  escape: 'Escape',
  space: 'space',
  ' ': 'space',
  backspace: 'BackSpace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'Prior',
  page_up: 'Prior',
  pagedown: 'Next',
  page_down: 'Next',
  up: 'Up',
  arrowup: 'Up',
  down: 'Down',
  arrowdown: 'Down',
  left: 'Left',
  arrowleft: 'Left',
  right: 'Right',
  arrowright: 'Right',
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  option: 'alt',
  shift: 'shift',
  meta: 'super',
  super: 'super',
  cmd: 'super',
  command: 'super',
  win: 'super',
  '-': 'minus',
  '=': 'equal',
  ',': 'comma',
  '.': 'period',
  '/': 'slash',
  '[': 'bracketleft',
  ']': 'bracketright',
  ';': 'semicolon',
}

function normalizeXdoKey(raw) {
  const parts = Array.isArray(raw)
    ? raw.map((p) => String(p).trim()).filter(Boolean)
    : String(raw || '').split('+').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) throw new Error('keys is required')
  return parts
    .map((p) => {
      const lower = p.toLowerCase()
      if (KEY_MAP[lower]) return KEY_MAP[lower]
      if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase()
      return p
    })
    .join('+')
}

// ── Back-Office Risky-Action Approval Gate ───────────────────────────────────

const RISKY_CONTROL_RE =
  /\b(send|pay|buy|order|purchase|checkout|delete|remove|erase|trash|submit|transfer|wire|publish|confirm|approve|post|deploy|destroy|drop|terminate|revoke|grant)\b/i
const RISKY_KEY_RE = /^(Delete|shift\+Delete|ctrl\+w|ctrl\+q|alt\+F4|ctrl\+Return)$/i
const RISKY_APP_CLASS_RE = /(terminal|konsole|xterm|thunderbird|slack|discord|mail|chat|telegram|whatsapp)/i

const pendingApprovals = new Map()

async function classifyActionRisk(action, activeWindow, resolvedCoords) {
  if (action.risky === true) {
    return { risky: true, reason: action.reason || 'Caller flagged action as risky', targetControl: null }
  }
  const type = String(action.type || action.action || '')
  if (type === 'press' || type === 'hotkey') {
    const combo = normalizeXdoKey(action.keys || action.key || action.text)
    if (RISKY_KEY_RE.test(combo)) {
      return { risky: true, reason: `Risky shortcut: ${combo}`, targetControl: null }
    }
    if (
      combo === 'Return' &&
      activeWindow &&
      RISKY_APP_CLASS_RE.test(`${activeWindow.wmClass} ${activeWindow.title}`)
    ) {
      return {
        risky: true,
        reason: `Pressing Return in ${activeWindow.wmClass || activeWindow.title}`,
        targetControl: null,
      }
    }
  }
  if (
    (type === 'click' || type === 'double_click' || type === 'right_click') &&
    resolvedCoords
  ) {
    const ctrl = await controlAtPoint(resolvedCoords.x, resolvedCoords.y)
    if (ctrl && RISKY_CONTROL_RE.test(ctrl.name || '')) {
      return {
        risky: true,
        reason: `Clicking risky control "${ctrl.name}" (${ctrl.role})`,
        targetControl: ctrl,
      }
    }
    return { risky: false, reason: null, targetControl: ctrl }
  }
  return { risky: false, reason: null, targetControl: null }
}

async function requestHumanApproval({ action, riskReason, activeWindow, targetControl, resolvedCoords, timeoutMs = 60000 }) {
  const id = crypto.randomUUID()
  const now = Date.now()
  const expiresAt = new Date(now + timeoutMs).toISOString()

  let previewBase64 = null
  try {
    const size = await getDisplaySize()
    const region = resolvedCoords
      ? {
          x: Math.max(0, resolvedCoords.x - 200),
          y: Math.max(0, resolvedCoords.y - 120),
          w: Math.min(400, size.width),
          h: Math.min(240, size.height),
        }
      : null
    const shot = await captureScreenshot({ format: 'jpeg', quality: 72, maxEdge: region ? 0 : 720, region })
    previewBase64 = shot.buffer.toString('base64')
  } catch {
    // non-fatal
  }

  let resolveWait
  const decisionPromise = new Promise((resolve) => {
    resolveWait = resolve
  })

  const timer = setTimeout(() => {
    const entry = pendingApprovals.get(id)
    if (entry && entry.status === 'pending') {
      entry.status = 'expired'
      pendingApprovals.delete(id)
      broadcastEvent({ type: 'approval_resolved', id, status: 'expired', resolvedBy: 'timeout' })
      resolveWait({ approved: false, status: 'expired', resolvedBy: 'timeout' })
    }
  }, timeoutMs)
  timer.unref()

  const record = {
    id,
    status: 'pending',
    createdAt: new Date(now).toISOString(),
    expiresAt,
    action,
    riskReason,
    activeWindow,
    targetControl,
    resolvedCoords,
    previewBase64,
    resolve(decision, resolvedBy = 'human', note = '') {
      clearTimeout(timer)
      const approved = decision === 'approve'
      record.status = approved ? 'approved' : 'denied'
      pendingApprovals.delete(id)
      broadcastEvent({ type: 'approval_resolved', id, status: record.status, resolvedBy, note })
      resolveWait({ approved, status: record.status, resolvedBy, note })
    },
  }

  pendingApprovals.set(id, record)
  broadcastEvent({
    type: 'approval_requested',
    approval: serializeApproval(record),
  })

  return decisionPromise
}

function serializeApproval(r) {
  return {
    id: r.id,
    status: r.status,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    action: r.action,
    riskReason: r.riskReason,
    activeWindow: r.activeWindow,
    targetControl: r.targetControl,
    resolvedCoords: r.resolvedCoords,
    previewBase64: r.previewBase64,
  }
}

// ── Action Executor ──────────────────────────────────────────────────────────

function resolvePoint(x, y, coordSpace, size) {
  if (x == null || y == null) return null
  const nx = Number(x)
  const ny = Number(y)
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
    throw new Error('Invalid coordinates')
  }
  if (coordSpace === 'normalized') {
    return {
      x: Math.max(0, Math.min(size.width - 1, Math.round((nx * size.width) / 1000))),
      y: Math.max(0, Math.min(size.height - 1, Math.round((ny * size.height) / 1000))),
    }
  }
  return {
    x: Math.max(0, Math.min(size.width - 1, Math.round(nx))),
    y: Math.max(0, Math.min(size.height - 1, Math.round(ny))),
  }
}

function buttonCode(button) {
  if (button === 'right' || button === 3) return '3'
  if (button === 'middle' || button === 2) return '2'
  return '1'
}

const APP_SHORTCUTS = {
  chrome: ['/usr/local/bin/chrome-cdp'],
  browser: ['/usr/local/bin/chrome-cdp'],
  code: ['/usr/local/bin/code-cua'],
  vscode: ['/usr/local/bin/code-cua'],
  terminal: ['/usr/bin/xfce4-terminal'],
  calculator: ['/usr/bin/gnome-calculator'],
  editor: ['/usr/bin/mousepad'],
  textedit: ['/usr/bin/mousepad'],
  notepad: ['/usr/bin/mousepad'],
  files: ['/usr/bin/thunar', '/workspace'],
  calc: ['/usr/bin/localc'],
  writer: ['/usr/bin/lowriter'],
  impress: ['/usr/bin/loimpress'],
  gimp: ['/usr/bin/gimp'],
  vlc: ['/usr/bin/vlc'],
  thunderbird: ['/usr/bin/thunderbird'],
  opensky: ['/usr/local/bin/opensky-launch'],
}

async function executeSingleAction(action, opts = {}) {
  const started = performance.now()
  const type = String(action.type || action.action || '').toLowerCase()
  if (!type) throw new Error('Action type is required')

  const coordSpace = action.coordSpace || opts.coordSpace || 'pixels'
  const size = await getDisplaySize()
  const activeWindow = await getActiveWindowInfo()
  const point = resolvePoint(action.x, action.y, coordSpace, size)

  // Risky-Action Approval Gate check
  const mutating = !['screenshot', 'cursor', 'windows', 'clipboard_get', 'wait'].includes(type)
  let approvalStatus = 'not_required'
  let approvedBy = null
  let riskReason = null
  let targetControl = null

  if (mutating && approvalPolicy !== 'off' && !opts.bypassApproval) {
    const risk = await classifyActionRisk(action, activeWindow, point)
    targetControl = risk.targetControl
    if (approvalPolicy === 'all' || risk.risky) {
      riskReason = risk.reason || `Policy "${approvalPolicy}" requires approval for ${type}`
      const decision = await requestHumanApproval({
        action,
        riskReason,
        activeWindow,
        targetControl,
        resolvedCoords: point,
        timeoutMs: Math.min(300000, Math.max(2000, Number(opts.approvalTimeoutMs) || 60000)),
      })
      approvalStatus = decision.status
      approvedBy = decision.resolvedBy
      if (!decision.approved) {
        const audit = recordAudit({
          source: opts.source || 'api',
          action: type,
          params: sanitizeAuditParams(action),
          activeWindow,
          riskReason,
          targetControl,
          approvalStatus,
          approvedBy,
          ok: false,
          error: `Action ${decision.status} by approval gate`,
          durationMs: Math.round(performance.now() - started),
        })
        return {
          ok: false,
          approved: false,
          approvalStatus,
          riskReason,
          auditId: audit.id,
          durationMs: audit.durationMs,
        }
      }
    }
  }

  let result = {}
  try {
    switch (type) {
      case 'move': {
        if (!point) throw new Error('x and y are required for move')
        await runBin('xdotool', ['mousemove', '--sync', String(point.x), String(point.y)])
        result = { x: point.x, y: point.y }
        break
      }
      case 'click':
      case 'double_click':
      case 'right_click':
      case 'middle_click': {
        const btn =
          type === 'right_click' ? '3' : type === 'middle_click' ? '2' : buttonCode(action.button)
        const clicks = type === 'double_click' ? 2 : Math.max(1, Math.min(3, Number(action.clicks) || 1))
        if (point) {
          await runBin('xdotool', ['mousemove', '--sync', String(point.x), String(point.y)])
        }
        await runBin('xdotool', ['click', '--repeat', String(clicks), '--delay', '45', btn])
        result = { ...(point || {}), button: btn, clicks }
        break
      }
      case 'mouse_down': {
        if (point) await runBin('xdotool', ['mousemove', '--sync', String(point.x), String(point.y)])
        await runBin('xdotool', ['mousedown', buttonCode(action.button)])
        result = { ...(point || {}) }
        break
      }
      case 'mouse_up': {
        if (point) await runBin('xdotool', ['mousemove', '--sync', String(point.x), String(point.y)])
        await runBin('xdotool', ['mouseup', buttonCode(action.button)])
        result = { ...(point || {}) }
        break
      }
      case 'drag': {
        const start = resolvePoint(action.startX ?? action.fromX ?? action.x, action.startY ?? action.fromY ?? action.y, coordSpace, size)
        const end = resolvePoint(action.endX ?? action.toX, action.endY ?? action.toY, coordSpace, size)
        if (!start || !end) throw new Error('drag requires startX/startY and endX/endY')
        const btn = buttonCode(action.button)
        const steps = Math.max(2, Math.min(30, Number(action.steps) || 10))
        await runBin('xdotool', ['mousemove', '--sync', String(start.x), String(start.y)])
        await runBin('xdotool', ['mousedown', btn])
        for (let i = 1; i <= steps; i++) {
          const ix = Math.round(start.x + ((end.x - start.x) * i) / steps)
          const iy = Math.round(start.y + ((end.y - start.y) * i) / steps)
          await runBin('xdotool', ['mousemove', '--sync', String(ix), String(iy)])
        }
        await runBin('xdotool', ['mouseup', btn])
        result = { start, end }
        break
      }
      case 'scroll': {
        if (point) {
          await runBin('xdotool', ['mousemove', '--sync', String(point.x), String(point.y)])
        }
        const dy = Number(action.dy ?? action.scrollY ?? 0)
        const dx = Number(action.dx ?? action.scrollX ?? 0)
        if (dy !== 0) {
          const ticks = Math.max(1, Math.min(40, Math.round(Math.abs(dy) >= 20 ? Math.abs(dy) / 40 : Math.abs(dy))))
          await runBin('xdotool', ['click', '--repeat', String(ticks), '--delay', '15', dy > 0 ? '5' : '4'])
        }
        if (dx !== 0) {
          const ticks = Math.max(1, Math.min(40, Math.round(Math.abs(dx) >= 20 ? Math.abs(dx) / 40 : Math.abs(dx))))
          await runBin('xdotool', ['click', '--repeat', String(ticks), '--delay', '15', dx > 0 ? '7' : '6'])
        }
        result = { ...(point || {}), dx, dy }
        break
      }
      case 'type': {
        const text = String(action.text ?? '')
        const delayMs = Math.max(0, Math.min(200, Number(action.delayMs ?? 8)))
        await new Promise((resolve, reject) => {
          const child = execFile(
            'xdotool',
            ['type', '--clearmodifiers', '--delay', String(delayMs), '--file', '-'],
            { env: X11_ENV, timeout: 25000 },
            (err) => (err ? reject(err) : resolve()),
          )
          child.stdin.end(text)
        })
        result = { length: text.length }
        break
      }
      case 'press':
      case 'hotkey': {
        const combo = normalizeXdoKey(action.keys || action.key || action.text)
        await runBin('xdotool', ['key', '--clearmodifiers', combo])
        result = { keys: combo }
        break
      }
      case 'key_down': {
        const key = normalizeXdoKey(action.key || action.keys)
        await runBin('xdotool', ['keydown', key])
        result = { key }
        break
      }
      case 'key_up': {
        const key = normalizeXdoKey(action.key || action.keys)
        await runBin('xdotool', ['keyup', key])
        result = { key }
        break
      }
      case 'wait': {
        const ms = Math.max(0, Math.min(30000, Number(action.ms ?? 500)))
        await new Promise((r) => setTimeout(r, ms))
        result = { ms }
        break
      }
      case 'cursor': {
        const { stdout } = await runBin('xdotool', ['getmouselocation', '--shell'])
        const cx = Number(/^X=(-?\d+)$/m.exec(stdout)?.[1] ?? 0)
        const cy = Number(/^Y=(-?\d+)$/m.exec(stdout)?.[1] ?? 0)
        result = { x: cx, y: cy }
        break
      }
      case 'windows': {
        result = { windows: await listWindows(), active: activeWindow }
        break
      }
      case 'focus_window': {
        if (action.windowId) {
          await runBin('wmctrl', ['-i', '-a', String(action.windowId)])
        } else if (action.title) {
          await runBin('wmctrl', ['-a', String(action.title)])
        } else {
          throw new Error('focus_window requires windowId or title')
        }
        result = { active: await getActiveWindowInfo() }
        break
      }
      case 'clipboard_get': {
        const { stdout } = await runBin('xclip', ['-selection', 'clipboard', '-o'], { timeout: 2000 }).catch(() => ({
          stdout: '',
        }))
        result = { text: stdout }
        break
      }
      case 'clipboard_set': {
        const text = String(action.text ?? '')
        const proc = spawn('xclip', ['-selection', 'clipboard', '-i'], {
          env: X11_ENV,
          stdio: ['pipe', 'ignore', 'ignore'],
          detached: true,
        })
        proc.stdin.end(text)
        proc.unref()
        result = { length: text.length }
        break
      }
      case 'launch': {
        const appKey = String(action.app || '').toLowerCase()
        let cmd, args
        if (appKey && APP_SHORTCUTS[appKey]) {
          ;[cmd, ...args] = APP_SHORTCUTS[appKey]
          if (Array.isArray(action.args)) args = [...args, ...action.args.map(String)]
        } else if (action.command) {
          cmd = String(action.command)
          args = Array.isArray(action.args) ? action.args.map(String) : []
        } else {
          throw new Error(`Unknown app "${action.app}". Provide a known app or command.`)
        }
        const child = spawn(cmd, args, {
          env: X11_ENV,
          cwd: '/workspace',
          stdio: 'ignore',
          detached: true,
        })
        child.unref()
        result = { launched: cmd, args, pid: child.pid }
        break
      }
      case 'screenshot': {
        const shot = await captureScreenshot({
          format: action.format || 'jpeg',
          quality: action.quality || 78,
          maxEdge: action.maxEdge || 0,
        })
        result = {
          width: shot.width,
          height: shot.height,
          mimeType: shot.mimeType,
          captureMs: shot.captureMs,
          sha256: shot.sha256,
          base64: shot.buffer.toString('base64'),
        }
        break
      }
      default:
        throw new Error(`Unsupported desktop action: ${type}`)
    }

    let artifactUrl = null
    if (opts.saveArtifact || auditScreenshots) {
      try {
        const shot = await captureScreenshot({ format: 'jpeg', quality: 72, maxEdge: 1280 })
        const fname = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.jpg`
        await fsp.mkdir(ARTIFACTS_DIR, { recursive: true })
        await fsp.writeFile(path.join(ARTIFACTS_DIR, fname), shot.buffer)
        artifactUrl = `/cua/artifacts/${fname}`
      } catch {
        // non-fatal
      }
    }

    const audit = recordAudit({
      source: opts.source || 'api',
      action: type,
      params: sanitizeAuditParams(action),
      activeWindow,
      riskReason,
      targetControl,
      approvalStatus,
      approvedBy,
      ok: true,
      durationMs: Math.round(performance.now() - started),
      ...(artifactUrl ? { artifactUrl } : {}),
    })

    return {
      ok: true,
      approved: true,
      approvalStatus,
      auditId: audit.id,
      durationMs: audit.durationMs,
      ...(artifactUrl ? { artifactUrl } : {}),
      result,
    }
  } catch (err) {
    const audit = recordAudit({
      source: opts.source || 'api',
      action: type,
      params: sanitizeAuditParams(action),
      activeWindow,
      riskReason,
      targetControl,
      approvalStatus,
      approvedBy,
      ok: false,
      error: err.message,
      durationMs: Math.round(performance.now() - started),
    })
    return {
      ok: false,
      approved: approvalStatus !== 'denied' && approvalStatus !== 'expired',
      approvalStatus,
      auditId: audit.id,
      durationMs: audit.durationMs,
      error: err.message,
    }
  }
}

function sanitizeAuditParams(action) {
  const copy = { ...action }
  if (copy.sensitive && typeof copy.text === 'string') {
    copy.text = `[REDACTED:${copy.text.length} chars]`
  }
  return copy
}

// ── Opensky & Service Management ─────────────────────────────────────────────

async function checkServiceProcess(pattern) {
  try {
    const { stdout } = await runBin('pgrep', ['-f', pattern], { timeout: 2000 })
    const pids = stdout.trim().split('\n').filter(Boolean).map(Number)
    return { running: pids.length > 0, pids }
  } catch {
    return { running: false, pids: [] }
  }
}

async function checkWindowManagerReady() {
  try {
    const { stdout } = await runBin('wmctrl', ['-m'], { timeout: 2500 })
    const wmReady = stdout.includes('Xfwm4')
    const dbusReady = fs.existsSync('/run/user/1000/bus')
    return { running: wmReady && dbusReady }
  } catch {
    return { running: false }
  }
}

async function checkWhisperStatus() {
  try {
    const res = await fetch(`http://127.0.0.1:${WHISPER_PORT}/health`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!res.ok) return { running: false, loaded: false }
    const data = await res.json().catch(() => ({}))
    return { running: data.status === 'ok', loaded: Boolean(data.loaded), model: data.model || 'ggml-base-q5_1.bin' }
  } catch {
    return { running: false, loaded: false }
  }
}

async function checkChromeCdp() {
  try {
    const res = await fetch('http://127.0.0.1:9222/json/version', { signal: AbortSignal.timeout(1000) })
    if (!res.ok) return { running: false }
    const data = await res.json().catch(() => ({}))
    return { running: true, browser: data.Browser || 'chrome' }
  } catch {
    return { running: false }
  }
}

async function supervisorAction(action, program) {
  try {
    const { stdout } = await runBin(
      'supervisorctl',
      ['-c', '/etc/supervisor/supervisord.conf', action, program],
      { timeout: 15000 },
    )
    return { ok: true, output: stdout.trim() }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

const PROVIDER_ENV_FILE = '/run/user/1000/opensky-provider.env'
const OPENSKY_PREFS_FILE = '/home/user/.config/Opensky/preferences.json'

function shellQuote(val) {
  return `'${String(val).replace(/'/g, "'\\''")}'`
}

function normalizeGatewayBaseUrl(raw) {
  const input = String(raw || '').trim()
  let parsed
  try {
    parsed = new URL(input)
  } catch {
    throw new Error('Invalid OpenAI-compatible gateway base URL')
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Gateway base URL must be http(s) without credentials, query, or fragment')
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/+chat\/completions$/, '')
  return `${parsed.origin}${cleanPath}`
}

function readProviderEnvMap() {
  const out = {}
  try {
    const raw = fs.readFileSync(PROVIDER_ENV_FILE, 'utf8')
    for (const line of raw.split('\n')) {
      const m = /^(?:export\s+)?([A-Z0-9_]+)=(.*)$/.exec(line.trim())
      if (!m) continue
      const key = m[1]
      let val = m[2].trim()
      if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
        val = val.slice(1, -1).replace(/'\\''/g, "'")
      } else {
        // Handle bash printf %q escaping for unquoted tokens
        val = val.replace(/\\(.)/g, '$1')
      }
      if (val) out[key] = val
    }
  } catch {
    // file absent -> no launch-injected env
  }
  return out
}

function writeProviderEnvMap(map) {
  const entries = Object.entries(map).filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
  if (entries.length === 0) {
    try { fs.unlinkSync(PROVIDER_ENV_FILE) } catch { /* ignore */ }
    return
  }
  const body = entries.map(([k, v]) => `export ${k}=${shellQuote(v.trim())}\n`).join('')
  const tmp = `${PROVIDER_ENV_FILE}.tmp.${process.pid}`
  fs.writeFileSync(tmp, body, { mode: 0o600 })
  try { fs.chownSync(tmp, 1000, 1000) } catch { /* non-root */ }
  fs.renameSync(tmp, PROVIDER_ENV_FILE)
}

function readOpenskyProviderSummary() {
  const envMap = readProviderEnvMap()
  let prefs = null
  try {
    prefs = JSON.parse(fs.readFileSync(OPENSKY_PREFS_FILE, 'utf8'))
  } catch {
    prefs = null
  }
  const hasGatewayEnv = Boolean(envMap.OPENSKY_CUSTOM_BASE_URL && envMap.OPENSKY_CUSTOM_API_KEY)
  const activeProvider = prefs?.provider || (hasGatewayEnv ? 'custom' : null)
  const customMatchesGateway = Boolean(
    hasGatewayEnv &&
      activeProvider === 'custom' &&
      (!prefs?.customBaseUrl || prefs.customBaseUrl === normalizeGatewayBaseUrl(envMap.OPENSKY_CUSTOM_BASE_URL)),
  )
  const mode = customMatchesGateway ? 'auto_gateway' : activeProvider ? 'byok' : 'unconfigured'
  const activeModel =
    (activeProvider && prefs?.models?.[activeProvider]) ||
    (customMatchesGateway ? envMap.OPENSKY_CUSTOM_MODEL || envMap.OPENSKY_MODEL || '' : '')
  return {
    mode,
    provider: activeProvider,
    model: activeModel || null,
    baseUrl: activeProvider === 'custom' ? prefs?.customBaseUrl || envMap.OPENSKY_CUSTOM_BASE_URL || null : null,
    gatewayConfigured: hasGatewayEnv,
  }
}

async function configureOpenskyProvider(body) {
  const mode = String(body.mode || '').toLowerCase()
  const existingEnv = readProviderEnvMap()
  let existingPrefs = {}
  try {
    existingPrefs = JSON.parse(fs.readFileSync(OPENSKY_PREFS_FILE, 'utf8'))
  } catch {
    existingPrefs = {}
  }

  if (mode === 'gateway' || mode === 'auto') {
    const baseUrl = normalizeGatewayBaseUrl(body.baseUrl || existingEnv.OPENSKY_CUSTOM_BASE_URL || '')
    const apiKey = String(body.apiKey || existingEnv.OPENSKY_CUSTOM_API_KEY || '').trim()
    const model = String(body.model || existingEnv.OPENSKY_CUSTOM_MODEL || existingPrefs?.models?.custom || '').trim()
    if (!apiKey) throw new Error('apiKey is required for gateway mode')
    if (!model) throw new Error('model is required for gateway mode')

    // Preserve any user BYOK env keys while updating custom gateway credentials in RAM tmpfs (0600).
    writeProviderEnvMap({
      ...existingEnv,
      OPENSKY_CUSTOM_BASE_URL: baseUrl,
      OPENSKY_CUSTOM_API_KEY: apiKey,
      OPENSKY_CUSTOM_MODEL: model,
    })

    // Update keyless preferences.json (never writes apiKey to preferences.json; preserves user's saved BYOK keyring slots).
    const nextPrefs = {
      ...existingPrefs,
      provider: 'custom',
      customBaseUrl: baseUrl,
      models: { ...(existingPrefs.models || {}), custom: model },
      reviewMode: existingPrefs.reviewMode || 'matters',
      shareControls: existingPrefs.shareControls ?? true,
      onboarded: true,
    }
    delete nextPrefs.customSecret
    fs.mkdirSync(path.dirname(OPENSKY_PREFS_FILE), { recursive: true })
    fs.writeFileSync(OPENSKY_PREFS_FILE, JSON.stringify(nextPrefs, null, 2) + '\n', { mode: 0o600 })
    try {
      fs.chownSync(path.dirname(OPENSKY_PREFS_FILE), 1000, 1000)
      fs.chownSync(OPENSKY_PREFS_FILE, 1000, 1000)
    } catch { /* non-root */ }

    if (body.restart !== false) {
      const proc = await checkServiceProcess('/opt/opensky/opensky')
      if (proc.running) {
        await supervisorAction('restart', 'opensky')
      }
    }
    const summary = readOpenskyProviderSummary()
    broadcastEvent({ type: 'opensky_provider', provider: summary })
    return { ok: true, ...summary }
  }

  if (mode === 'byok') {
    const nextEnv = { ...existingEnv }
    if (body.clearAutoGateway !== false) {
      delete nextEnv.OPENSKY_CUSTOM_BASE_URL
      delete nextEnv.OPENSKY_CUSTOM_API_KEY
      delete nextEnv.OPENSKY_CUSTOM_MODEL
    }
    writeProviderEnvMap(nextEnv)

    // If preferences currently pointed at the auto-gateway custom URL with no saved customSecret,
    // clear active provider so Opensky prompts cleanly for the user's preferred BYOK provider
    // while keeping any previously saved BYOK keyring slots untouched.
    if (existingPrefs.provider === 'custom' && !existingPrefs.customSecret) {
      const nextPrefs = { ...existingPrefs }
      delete nextPrefs.provider
      delete nextPrefs.customBaseUrl
      nextPrefs.onboarded = false
      fs.mkdirSync(path.dirname(OPENSKY_PREFS_FILE), { recursive: true })
      fs.writeFileSync(OPENSKY_PREFS_FILE, JSON.stringify(nextPrefs, null, 2) + '\n', { mode: 0o600 })
      try { fs.chownSync(OPENSKY_PREFS_FILE, 1000, 1000) } catch { /* non-root */ }
    }

    if (body.restart !== false) {
      const proc = await checkServiceProcess('/opt/opensky/opensky')
      if (proc.running) {
        await supervisorAction('restart', 'opensky')
      }
    }
    if (body.openSettings) {
      const child = spawn('/usr/local/bin/opensky-launch', ['--settings'], { env: X11_ENV, stdio: 'ignore', detached: true })
      child.unref()
    }
    const summary = readOpenskyProviderSummary()
    broadcastEvent({ type: 'opensky_provider', provider: summary })
    return { ok: true, ...summary }
  }

  throw new Error('mode must be "gateway" or "byok"')
}

async function runOpenskyHeadlessTask(body) {
  const prompt = String(body.prompt || body.request || '').trim()
  if (!prompt) throw new Error('prompt is required')

  // Load RAM-only provider env if configured (auto gateway or launch-injected BYOK),
  // letting explicit per-request `body.env` / `body.provider` override cleanly.
  const persistedProviderEnv = readProviderEnvMap()
  const childEnv = { ...X11_ENV, ...persistedProviderEnv }
  const ALLOWED_ENV = [
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'OPENROUTER_API_KEY',
    'AI_GATEWAY_API_KEY',
    'DEEPSEEK_API_KEY',
    'TRUSTEDROUTER_API_KEY',
    'OPENSKY_CUSTOM_BASE_URL',
    'OPENSKY_CUSTOM_API_KEY',
    'OPENSKY_CUSTOM_MODEL',
    'OPENSKY_MODEL',
    'OPENSKY_OLLAMA_PORT',
  ]
  if (body.env && typeof body.env === 'object') {
    for (const k of ALLOWED_ENV) {
      if (typeof body.env[k] === 'string' && body.env[k].trim()) {
        childEnv[k] = body.env[k].trim()
      }
    }
  }

  const args = ['/opt/opensky-cli/bin/opensky-cli.js', '--json']
  const effectiveProvider =
    body.provider ||
    (childEnv.OPENSKY_CUSTOM_BASE_URL && childEnv.OPENSKY_CUSTOM_API_KEY ? 'custom' : '')
  const effectiveModel =
    body.model ||
    (effectiveProvider === 'custom' ? childEnv.OPENSKY_CUSTOM_MODEL || childEnv.OPENSKY_MODEL || '' : '')
  if (effectiveProvider) args.push('--provider', String(effectiveProvider))
  if (effectiveModel) args.push('--model', String(effectiveModel))
  if (body.slow) args.push('--slow')
  args.push(prompt)

  const started = performance.now()
  const timeoutMs = Math.min(180000, Math.max(5000, Number(body.timeoutMs) || 60000))

  return new Promise((resolve) => {
    const child = spawn('/usr/local/bin/node', args, {
      env: childEnv,
      cwd: '/workspace',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const events = []
    let stdoutBuf = ''
    let stderrBuf = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8')
      let idx
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx).trim()
        stdoutBuf = stdoutBuf.slice(idx + 1)
        if (!line) continue
        try {
          const ev = JSON.parse(line)
          events.push(ev)
          broadcastEvent({ type: 'opensky_event', event: ev })
        } catch {
          events.push({ type: 'raw', text: line })
        }
      }
    })
    child.stderr.on('data', (chunk) => {
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-4000)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const doneEv = [...events].reverse().find((e) => e.type === 'done' || e.type === 'error')
      recordAudit({
        source: 'opensky-cli',
        action: 'opensky_task',
        params: { prompt: prompt.slice(0, 200), provider: body.provider || 'auto' },
        approvalStatus: 'opensky_managed',
        ok: code === 0,
        durationMs: Math.round(performance.now() - started),
      })
      resolve({
        ok: code === 0,
        exitCode: code,
        durationMs: Math.round(performance.now() - started),
        answer: doneEv?.text || doneEv?.message || '',
        events,
        stderr: stderrBuf.trim(),
      })
    })
  })
}

async function softResetDesktop() {
  const started = performance.now()
  // Stop user-opened apps cleanly without disturbing core desktop services (Xvnc, XFCE, PulseAudio, Gateway).
  const procsToStop = ['google-chrome', 'chrome', 'soffice.bin', 'code', 'gimp', 'vlc', 'thunderbird', 'gnome-calculator', 'mousepad', 'thunar', 'xfce4-terminal']
  for (const p of procsToStop) {
    await runBin('pkill', ['-u', 'user', '-f', p], { timeout: 2000 }).catch(() => {})
  }
  await runBin('supervisorctl', ['-c', '/etc/supervisor/supervisord.conf', 'stop', 'chrome-cdp'], { timeout: 5000 }).catch(() => {})

  // Clear pending approvals
  for (const [, pending] of pendingApprovals) {
    pending.resolve('deny', 'desktop_reset', 'Desktop reset triggered')
  }
  pendingApprovals.clear()

  // Clear clipboard & temporary browser profile
  await fsp.rm('/home/user/.config/google-chrome-cua', { recursive: true, force: true }).catch(() => {})
  await runBin('xclip', ['-selection', 'clipboard', '-i'], { timeout: 1000 }).catch(() => {})

  const audit = recordAudit({
    source: 'system',
    action: 'desktop_reset',
    params: {},
    approvalStatus: 'not_required',
    ok: true,
    durationMs: Math.round(performance.now() - started),
  })
  return { ok: true, durationMs: audit.durationMs }
}

async function setResolution(width, height) {
  const w = Math.max(640, Math.min(3840, Number(width)))
  const h = Math.max(480, Math.min(2160, Number(height)))
  if (!Number.isFinite(w) || !Number.isFinite(h)) throw new Error('Invalid resolution')
  const modeName = `${w}x${h}`
  // TigerVNC Xvnc supports built-in standard RANDR modes or dynamically added cvt modes.
  try {
    await runBin('xrandr', ['--display', DISPLAY, '-s', modeName], { timeout: 4000 })
  } catch {
    const { stdout: cvt } = await runBin('cvt', [String(w), String(h), '60'], { timeout: 3000 })
    const modeline = cvt.split('\n').find((l) => l.includes('Modeline'))
    if (modeline) {
      const args = modeline.replace(/^Modeline\s+/, '').replace(/"/g, '').trim().split(/\s+/)
      const createdName = args[0]
      await runBin('xrandr', ['--display', DISPLAY, '--newmode', ...args], { timeout: 3000 }).catch(() => {})
      await runBin('xrandr', ['--display', DISPLAY, '--addmode', 'VNC-0', createdName], { timeout: 3000 }).catch(() => {})
      await runBin('xrandr', ['--display', DISPLAY, '--output', 'VNC-0', '--mode', createdName], { timeout: 3000 })
    }
  }
  const actual = await getDisplaySize()
  broadcastEvent({ type: 'resolution_changed', resolution: actual })
  return actual
}

// ── HTTP Server & Routing ────────────────────────────────────────────────────

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readJsonBody(req, limitBytes = 4 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limitBytes) throw new Error('Request body too large')
    chunks.push(chunk)
  }
  if (total === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function serveStatic(res, baseDir, relPath) {
  const clean = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '')
  const target = path.resolve(baseDir, clean)
  if (!target.startsWith(path.resolve(baseDir))) {
    res.writeHead(403)
    res.end('Forbidden')
    return true
  }
  try {
    const st = await fsp.stat(target)
    if (!st.isFile()) return false
    const ext = path.extname(target).toLowerCase()
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    })
    fs.createReadStream(target).pipe(res)
    return true
  } catch {
    return false
  }
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url || '/', `http://127.0.0.1:${LISTEN_PORT}`)
  const pathname = parsed.pathname

  try {
    // ── CUA API ──────────────────────────────────────────────────────────
    if (pathname === '/cua/health' && req.method === 'GET') {
      const [size, xvnc, xfce, pa, keyring, opensky, whisper, cdp] = await Promise.all([
        getDisplaySize(),
        checkServiceProcess('Xvnc :99'),
        checkWindowManagerReady(),
        checkServiceProcess('pulseaudio'),
        checkServiceProcess('gnome-keyring-daemon'),
        checkServiceProcess('/opt/opensky/opensky'),
        checkWhisperStatus(),
        checkChromeCdp(),
      ])
      return sendJson(res, 200, {
        ok: xvnc.running && xfce.running,
        version: '2.0.0',
        mode: DESKTOP_MODE,
        display: DISPLAY,
        resolution: size,
        approvalPolicy,
        auditScreenshots,
        pendingApprovals: pendingApprovals.size,
        auditCount,
        mic: {
          connected: Boolean(micClient),
          fifoReady: micFd !== null,
          framesReceived: micFramesReceived,
          bytesWritten: micBytesWritten,
        },
        services: {
          xvnc: xvnc.running,
          xfce: xfce.running,
          pulseaudio: pa.running,
          keyring: keyring.running,
          opensky: opensky.running,
          whisper,
          chromeCdp: cdp,
        },
        openskyProvider: readOpenskyProviderSummary(),
      })
    }

    if (pathname === '/cua/screenshot' && req.method === 'GET') {
      const format = parsed.searchParams.get('format') || 'jpeg'
      const quality = Number(parsed.searchParams.get('quality') || 78)
      const maxEdge = Number(parsed.searchParams.get('maxEdge') || 0)
      let region = null
      const rawRegion = parsed.searchParams.get('region')
      if (rawRegion) {
        const [x, y, w, h] = rawRegion.split(',').map(Number)
        if ([x, y, w, h].every(Number.isFinite)) region = { x, y, w, h }
      }
      const shot = await captureScreenshot({
        format: format === 'png' ? 'png' : 'jpeg',
        quality,
        maxEdge,
        region,
      })
      if (format === 'json') {
        return sendJson(res, 200, {
          width: shot.width,
          height: shot.height,
          mimeType: shot.mimeType,
          captureMs: shot.captureMs,
          sha256: shot.sha256,
          capturedAt: new Date().toISOString(),
          base64: shot.buffer.toString('base64'),
        })
      }
      res.writeHead(200, {
        'content-type': shot.mimeType,
        'cache-control': 'no-store',
        'x-corevelos-width': String(shot.width),
        'x-corevelos-height': String(shot.height),
        'x-corevelos-capture-ms': String(shot.captureMs),
        'x-corevelos-sha256': shot.sha256,
      })
      res.end(shot.buffer)
      return
    }

    if (pathname === '/cua/action' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const opts = {
        coordSpace: body.coordSpace || 'pixels',
        source: body.source || 'api',
        approvalTimeoutMs: body.approvalTimeoutMs,
        saveArtifact: Boolean(body.saveArtifact),
        bypassApproval: Boolean(body.bypassApproval && approvalPolicy === 'off'),
      }
      if (Array.isArray(body.actions)) {
        const results = []
        for (const step of body.actions) {
          const out = await executeSingleAction(step, opts)
          results.push(out)
          if (!out.ok) break
        }
        let afterShot = null
        if (body.captureAfter) {
          const shot = await captureScreenshot({ format: 'jpeg', quality: 78, maxEdge: body.maxEdge || 0 })
          afterShot = {
            width: shot.width,
            height: shot.height,
            mimeType: shot.mimeType,
            captureMs: shot.captureMs,
            base64: shot.buffer.toString('base64'),
          }
        }
        return sendJson(res, 200, {
          ok: results.every((r) => r.ok),
          results,
          ...(afterShot ? { screenshot: afterShot } : {}),
        })
      }
      const out = await executeSingleAction(body, opts)
      let afterShot = null
      if (body.captureAfter && out.ok) {
        const shot = await captureScreenshot({ format: 'jpeg', quality: 78, maxEdge: body.maxEdge || 0 })
        afterShot = {
          width: shot.width,
          height: shot.height,
          mimeType: shot.mimeType,
          captureMs: shot.captureMs,
          base64: shot.buffer.toString('base64'),
        }
      }
      return sendJson(res, out.ok ? 200 : out.approved === false ? 409 : 400, {
        ...out,
        ...(afterShot ? { screenshot: afterShot } : {}),
      })
    }

    if (pathname === '/cua/a11y' && req.method === 'GET') {
      const maxNodes = Number(parsed.searchParams.get('maxNodes') || 80)
      const [tree, windows, active, size] = await Promise.all([
        queryA11yTree(maxNodes),
        listWindows(),
        getActiveWindowInfo(),
        getDisplaySize(),
      ])
      return sendJson(res, 200, { resolution: size, active, windows, ...tree })
    }

    if (pathname === '/cua/policy') {
      if (req.method === 'GET') {
        return sendJson(res, 200, { approvalPolicy, auditScreenshots })
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        if (body.approvalPolicy !== undefined) {
          approvalPolicy = normalizePolicy(body.approvalPolicy)
        }
        if (typeof body.auditScreenshots === 'boolean') {
          auditScreenshots = body.auditScreenshots
        }
        broadcastEvent({ type: 'policy_changed', approvalPolicy, auditScreenshots })
        return sendJson(res, 200, { ok: true, approvalPolicy, auditScreenshots })
      }
    }

    if (pathname === '/cua/approvals' && req.method === 'GET') {
      return sendJson(res, 200, {
        approvalPolicy,
        items: [...pendingApprovals.values()].map(serializeApproval),
      })
    }

    const resolveMatch = /^\/cua\/approvals\/([^/]+)\/resolve$/.exec(pathname)
    if (resolveMatch && req.method === 'POST') {
      const id = decodeURIComponent(resolveMatch[1])
      const record = pendingApprovals.get(id)
      if (!record) return sendJson(res, 404, { ok: false, error: 'Approval request not found or already resolved' })
      const body = await readJsonBody(req)
      const decision = body.decision === 'approve' ? 'approve' : 'deny'
      record.resolve(decision, String(body.resolvedBy || 'human'), String(body.note || ''))
      return sendJson(res, 200, { ok: true, id, status: record.status })
    }

    if (pathname === '/cua/audit' && req.method === 'GET') {
      const limit = Math.max(1, Math.min(500, Number(parsed.searchParams.get('limit') || 100)))
      const format = parsed.searchParams.get('format') || 'json'
      const items = auditRing.slice(-limit)
      if (format === 'jsonl') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' })
        res.end(items.map((x) => JSON.stringify(x)).join('\n') + (items.length ? '\n' : ''))
        return
      }
      return sendJson(res, 200, { total: auditCount, items })
    }

    const artifactMatch = /^\/cua\/artifacts\/([A-Za-z0-9._-]+)$/.exec(pathname)
    if (artifactMatch && req.method === 'GET') {
      const served = await serveStatic(res, ARTIFACTS_DIR, artifactMatch[1])
      if (!served) sendJson(res, 404, { error: 'Artifact not found' })
      return
    }

    if (pathname === '/cua/resolution' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const actual = await setResolution(body.width, body.height)
      return sendJson(res, 200, { ok: true, resolution: actual })
    }

    if (pathname === '/cua/reset' && req.method === 'POST') {
      const out = await softResetDesktop()
      return sendJson(res, 200, out)
    }

    // ── Opensky Controls ─────────────────────────────────────────────────
    if (pathname === '/cua/opensky/status' && req.method === 'GET') {
      const [proc, whisper] = await Promise.all([
        checkServiceProcess('/opt/opensky/opensky'),
        checkWhisperStatus(),
      ])
      return sendJson(res, 200, {
        running: proc.running,
        pids: proc.pids,
        whisper,
        provider: readOpenskyProviderSummary(),
        cliAvailable: fs.existsSync('/opt/opensky-cli/bin/opensky-cli.js'),
        binaryAvailable: fs.existsSync('/opt/opensky/opensky'),
      })
    }

    if (pathname === '/cua/opensky/provider') {
      if (req.method === 'GET') {
        return sendJson(res, 200, readOpenskyProviderSummary())
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        const out = await configureOpenskyProvider(body)
        return sendJson(res, 200, out)
      }
    }

    if (pathname === '/cua/opensky/start' && req.method === 'POST') {
      const out = await supervisorAction('start', 'opensky')
      // Warm Whisper in background so voice is instant as soon as user clicks Mic.
      fetch(`http://127.0.0.1:${WHISPER_PORT}/warm`, { method: 'POST' }).catch(() => {})
      broadcastEvent({ type: 'opensky_status', running: true })
      return sendJson(res, 200, out)
    }

    if (pathname === '/cua/opensky/stop' && req.method === 'POST') {
      const body = await readJsonBody(req)
      // Signal active Opensky session to stop immediately
      await runBin('/usr/local/bin/opensky-launch', ['--stop'], { timeout: 4000 }).catch(() => {})
      if (body.quit) {
        await supervisorAction('stop', 'opensky')
      }
      broadcastEvent({ type: 'opensky_status', running: !body.quit })
      return sendJson(res, 200, { ok: true, quit: Boolean(body.quit) })
    }

    if (pathname === '/cua/opensky/show' && req.method === 'POST') {
      const proc = await checkServiceProcess('/opt/opensky/opensky')
      if (!proc.running) {
        await supervisorAction('start', 'opensky')
      } else {
        const child = spawn('/usr/local/bin/opensky-launch', [], { env: X11_ENV, stdio: 'ignore', detached: true })
        child.unref()
      }
      return sendJson(res, 200, { ok: true })
    }

    if (pathname === '/cua/opensky/settings' && req.method === 'POST') {
      const child = spawn('/usr/local/bin/opensky-launch', ['--settings'], { env: X11_ENV, stdio: 'ignore', detached: true })
      child.unref()
      return sendJson(res, 200, { ok: true })
    }

    if (pathname === '/cua/opensky/task' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const out = await runOpenskyHeadlessTask(body)
      return sendJson(res, out.ok ? 200 : 400, out)
    }

    // ── Browser Studio UI & noVNC Static Files ───────────────────────────
    if (pathname === '/' || pathname === '/index.html') {
      const served = await serveStatic(res, PORTAL_DIR, 'index.html')
      if (served) return
    }
    if (pathname.startsWith('/studio/')) {
      const served = await serveStatic(res, PORTAL_DIR, pathname.slice('/studio/'.length))
      if (served) return
    }

    const novncServed = await serveStatic(res, NOVNC_DIR, pathname.replace(/^\/+/, '') || 'vnc.html')
    if (novncServed) return

    sendJson(res, 404, { error: 'Not found' })
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err?.message || 'Internal error' })
  }
})

// ── WebSocket Upgrade Multiplexer ────────────────────────────────────────────

const wssVnc = new WebSocketServer({
  noServer: true,
  handleProtocols(protocols) {
    if (protocols.has('binary')) return 'binary'
    return [...protocols][0] || false
  },
})

const wssMic = new WebSocketServer({ noServer: true })
const wssEvents = new WebSocketServer({ noServer: true })

wssVnc.on('connection', (ws) => {
  const tcp = net.createConnection({ host: VNC_HOST, port: VNC_PORT })
  tcp.setNoDelay(true)

  tcp.on('data', (chunk) => {
    if (ws.readyState !== WebSocket.OPEN) {
      tcp.destroy()
      return
    }
    if (ws.bufferedAmount > 4 * 1024 * 1024) {
      tcp.pause()
      const resumeCheck = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) {
          clearInterval(resumeCheck)
          tcp.destroy()
        } else if (ws.bufferedAmount < 1024 * 1024) {
          clearInterval(resumeCheck)
          tcp.resume()
        }
      }, 25)
      resumeCheck.unref()
    }
    ws.send(chunk, { binary: true })
  })

  tcp.on('close', () => {
    if (ws.readyState === WebSocket.OPEN) ws.close(1000)
  })
  tcp.on('error', () => {
    if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'VNC backend error')
  })

  ws.on('message', (data) => {
    if (!tcp.destroyed) {
      tcp.write(Buffer.isBuffer(data) ? data : Buffer.from(data))
    }
  })
  ws.on('close', () => tcp.destroy())
  ws.on('error', () => tcp.destroy())
})

wssMic.on('connection', (ws) => {
  if (micClient && micClient.readyState === WebSocket.OPEN) {
    micClient.close(1000, 'Replaced by newer microphone stream')
  }
  micClient = ws
  micQueue.length = 0
  broadcastEvent({ type: 'mic_state', active: true })
  ws.send(JSON.stringify({ type: 'ready', sampleRate: 16000, channels: 1, format: 's16le' }))

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      enqueueMicPcm(Buffer.isBuffer(data) ? data : Buffer.from(data))
    } else {
      try {
        const msg = JSON.parse(data.toString('utf8'))
        if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }))
      } catch {
        // ignore
      }
    }
  })

  const cleanup = () => {
    if (micClient === ws) {
      micClient = null
      micQueue.length = 0
      broadcastEvent({ type: 'mic_state', active: false, rms: 0 })
    }
  }
  ws.on('close', cleanup)
  ws.on('error', cleanup)
})

wssEvents.on('connection', (ws) => {
  eventClients.add(ws)
  ws.send(
    JSON.stringify({
      type: 'snapshot',
      mode: DESKTOP_MODE,
      approvalPolicy,
      micActive: Boolean(micClient),
      pendingApprovals: [...pendingApprovals.values()].map(serializeApproval),
      recentAudit: auditRing.slice(-30),
    }),
  )
  ws.on('close', () => eventClients.delete(ws))
  ws.on('error', () => eventClients.delete(ws))
})

server.on('upgrade', (req, socket, head) => {
  const pathname = (req.url || '/').split('?')[0]
  if (pathname === '/websockify' || pathname === '/websockify/') {
    wssVnc.handleUpgrade(req, socket, head, (ws) => wssVnc.emit('connection', ws, req))
    return
  }
  if (pathname === '/ws/mic') {
    wssMic.handleUpgrade(req, socket, head, (ws) => wssMic.emit('connection', ws, req))
    return
  }
  if (pathname === '/ws/events') {
    wssEvents.handleUpgrade(req, socket, head, (ws) => wssEvents.emit('connection', ws, req))
    return
  }
  socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
  socket.destroy()
})

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`[desktop-gateway] listening on http://${LISTEN_HOST}:${LISTEN_PORT} (mode=${DESKTOP_MODE}, approvalPolicy=${approvalPolicy})`)
})
