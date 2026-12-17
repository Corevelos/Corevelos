/**
 * Corevelos Desktop Studio Controller
 *
 * Works identically at `http://localhost:6080/` and behind Corevelos's signed
 * preview proxy (`/api/v1/preview/:sandboxId/6080/?cv_token=...`) by resolving
 * all HTTP and WebSocket paths relative to `location.href`.
 */

const $ = (id) => document.getElementById(id)

// Normalize base directory URL (always ends with `/`).
const baseDirUrl = new URL('./', location.href)
const basePathNoSlash = baseDirUrl.pathname.replace(/^\/+/, '')

// Scrub `?cv_token=` from the address bar after the proxy exchanges it into an HttpOnly cookie
// so users never accidentally leak a signed URL token in screenshots or copy/paste.
if (location.search.includes('cv_token=')) {
  try {
    const clean = new URL(location.href)
    clean.searchParams.delete('cv_token')
    history.replaceState(null, '', clean.pathname + (clean.search || '') + (clean.hash || ''))
  } catch {
    // ignore history restrictions in sandboxed iframes
  }
}

function apiUrl(rel) {
  return new URL(rel, baseDirUrl).toString()
}

function wsUrl(rel) {
  const u = new URL(rel, baseDirUrl)
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  return u.toString()
}

// ── Live Status Banner ───────────────────────────────────────────────────────

let statusTimer = null
function showStatus(message, isError = false, autoHideMs = 4500) {
  const el = $('live-status')
  el.textContent = message
  el.classList.toggle('error', isError)
  el.hidden = false
  clearTimeout(statusTimer)
  if (autoHideMs > 0) {
    statusTimer = setTimeout(() => {
      el.hidden = true
    }, autoHideMs)
  }
}

// ── Roving-tabindex fallback when native `focusgroup` is unsupported ─────────

;(function installToolbarFallback() {
  if ('focusGroup' in HTMLElement.prototype) return
  const bar = document.querySelector('[role="toolbar"]')
  if (!bar) return
  const items = () => [...bar.querySelectorAll('button, select')]
  const init = items()
  init.forEach((el, i) => {
    el.tabIndex = i === 0 ? 0 : -1
  })
  bar.addEventListener('focusin', (e) => {
    const list = items()
    if (list.includes(e.target)) {
      list.forEach((el) => {
        el.tabIndex = el === e.target ? 0 : -1
      })
    }
  })
  bar.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'SELECT') return
    const list = items()
    const idx = list.indexOf(e.target)
    if (idx < 0) return
    let next = -1
    if (e.key === 'ArrowRight') next = (idx + 1) % list.length
    else if (e.key === 'ArrowLeft') next = (idx - 1 + list.length) % list.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = list.length - 1
    if (next >= 0) {
      e.preventDefault()
      list[next].focus()
    }
  })
})()

// ── Mount noVNC with exact proxy-aware WebSocket path ────────────────────────

const vncPath = `${basePathNoSlash}websockify`
const vncParams = new URLSearchParams({
  autoconnect: 'true',
  resize: 'scale',
  reconnect: 'true',
  reconnect_delay: '1500',
  path: vncPath,
})
$('vnc-frame').src = apiUrl(`vnc.html?${vncParams.toString()}`)

// ── Health Polling & Live Event Stream ───────────────────────────────────────

let pendingApprovals = []
let recentAudit = []

async function refreshHealth() {
  try {
    const res = await fetch(apiUrl('cua/health'), { cache: 'no-store' })
    const data = await res.json()
    const dot = $('conn-dot')
    dot.classList.toggle('online', Boolean(data.ok))
    dot.classList.toggle('error', !data.ok)
    $('mode-badge').textContent = data.services?.opensky ? `${data.mode} · opensky` : data.mode
    if (data.resolution?.width && data.resolution?.height) {
      const val = `${data.resolution.width}x${data.resolution.height}`
      const sel = $('res-select')
      if ([...sel.options].some((o) => o.value === val)) sel.value = val
    }
    if (data.approvalPolicy) $('policy-select').value = data.approvalPolicy
    if (data.openskyProvider) {
      const p = data.openskyProvider
      const el = $('task-provider-status')
      if (el) {
        if (p.mode === 'auto_gateway') {
          el.textContent = `Active AI Provider: Auto Gateway (${p.model || 'configured'}) — or open Opensky Settings to switch to any BYOK key (OpenAI, Gemini, OpenRouter, ChatGPT, Ollama).`
        } else if (p.mode === 'byok') {
          el.textContent = `Active AI Provider: BYOK (${p.provider}${p.model ? ' · ' + p.model : ''}). Built-in commands also run locally without a model.`
        }
      }
    }
  } catch {
    $('conn-dot').classList.remove('online')
    $('conn-dot').classList.add('error')
  }
}

function renderApprovals() {
  const countEl = $('approval-count')
  countEl.textContent = String(pendingApprovals.length)
  countEl.hidden = pendingApprovals.length === 0

  const container = $('approvals-list')
  if (pendingApprovals.length === 0) {
    container.innerHTML = '<p class="muted">No pending actions waiting for review.</p>'
    return
  }

  container.replaceChildren(
    ...pendingApprovals.map((item) => {
      const card = document.createElement('div')
      card.className = 'approval-card'

      const title = document.createElement('strong')
      title.textContent = item.riskReason || `Action: ${item.action?.type || 'unknown'}`
      card.append(title)

      const detail = document.createElement('div')
      detail.className = 'audit-meta'
      detail.textContent = JSON.stringify(item.action)
      card.append(detail)

      if (item.previewBase64) {
        const img = document.createElement('img')
        img.alt = 'Target context preview'
        img.src = `data:image/jpeg;base64,${item.previewBase64}`
        card.append(img)
      }

      const actions = document.createElement('div')
      actions.className = 'approval-actions'

      const denyBtn = document.createElement('button')
      denyBtn.type = 'button'
      denyBtn.className = 'btn btn-sm btn-danger-ghost'
      denyBtn.textContent = 'Deny'
      denyBtn.onclick = () => resolveApproval(item.id, 'deny')

      const allowBtn = document.createElement('button')
      allowBtn.type = 'button'
      allowBtn.className = 'btn btn-sm btn-primary'
      allowBtn.textContent = 'Approve'
      allowBtn.onclick = () => resolveApproval(item.id, 'approve')

      actions.append(denyBtn, allowBtn)
      card.append(actions)
      return card
    }),
  )
}

function renderAudit() {
  const container = $('audit-list')
  if (recentAudit.length === 0) {
    container.innerHTML = '<p class="muted">No actions recorded yet.</p>'
    return
  }
  const items = [...recentAudit].reverse().slice(0, 40)
  container.replaceChildren(
    ...items.map((entry) => {
      const row = document.createElement('div')
      row.className = `audit-row${entry.ok === false ? ' fail' : ''}`
      const head = document.createElement('div')
      head.textContent = `${entry.action} · ${entry.ok ? 'ok' : 'failed'}${entry.approvalStatus && entry.approvalStatus !== 'not_required' ? ` (${entry.approvalStatus})` : ''}`
      const meta = document.createElement('div')
      meta.className = 'audit-meta'
      meta.textContent = `${entry.ts?.slice(11, 19) || ''} · ${entry.durationMs ?? 0}ms · ${entry.source || 'api'}`
      row.append(head, meta)
      return row
    }),
  )
}

async function resolveApproval(id, decision) {
  try {
    await fetch(apiUrl(`cua/approvals/${encodeURIComponent(id)}/resolve`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision, resolvedBy: 'browser-studio' }),
    })
    showStatus(`Action ${decision === 'approve' ? 'approved' : 'denied'}.`)
  } catch (err) {
    showStatus(`Failed to resolve approval: ${err.message}`, true)
  }
}

let eventsWs = null
function connectEvents() {
  try {
    eventsWs = new WebSocket(wsUrl('ws/events'))
    eventsWs.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data)
        if (msg.type === 'snapshot') {
          pendingApprovals = msg.pendingApprovals || []
          recentAudit = msg.recentAudit || []
          if (msg.approvalPolicy) $('policy-select').value = msg.approvalPolicy
          renderApprovals()
          renderAudit()
        } else if (msg.type === 'approval_requested' && msg.approval) {
          pendingApprovals = [...pendingApprovals.filter((a) => a.id !== msg.approval.id), msg.approval]
          renderApprovals()
          // Automatically open safety drawer when an action needs human review
          $('safety-drawer').hidden = false
          $('btn-drawer').setAttribute('aria-pressed', 'true')
          showStatus(`Approval needed: ${msg.approval.riskReason}`, false, 8000)
        } else if (msg.type === 'approval_resolved') {
          pendingApprovals = pendingApprovals.filter((a) => a.id !== msg.id)
          renderApprovals()
        } else if (msg.type === 'audit' && msg.entry) {
          recentAudit.push(msg.entry)
          if (recentAudit.length > 100) recentAudit.shift()
          renderAudit()
        } else if (msg.type === 'mic_level') {
          const pct = Math.min(100, Math.round((msg.rms || 0) * 320))
          $('mic-vu').style.width = `${pct}%`
        } else if (msg.type === 'opensky_status' || msg.type === 'opensky_provider') {
          refreshHealth()
        }
      } catch {
        // ignore malformed event
      }
    }
    eventsWs.onclose = () => {
      setTimeout(connectEvents, 2500)
    }
  } catch {
    setTimeout(connectEvents, 3000)
  }
}

// ── Live Browser Microphone Bridge (Web Audio Worklet -> WS /ws/mic) ─────────

let micActive = false
let micStream = null
let micCtx = null
let micNode = null
let micWs = null

async function stopMic(silent = false) {
  micActive = false
  $('btn-mic').setAttribute('aria-pressed', 'false')
  $('mic-label').textContent = 'Mic'
  $('mic-vu').style.width = '0%'
  try { micNode?.disconnect() } catch { /* ignore */ }
  try { await micCtx?.close() } catch { /* ignore */ }
  micStream?.getTracks().forEach((t) => t.stop())
  if (micWs && micWs.readyState === WebSocket.OPEN) micWs.close(1000)
  micNode = null
  micCtx = null
  micStream = null
  micWs = null
  if (!silent) showStatus('Microphone disconnected.')
}

async function startMic() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    showStatus(
      'Microphone access requires HTTPS or localhost. Open this preview over HTTPS to enable live voice.',
      true,
      8000,
    )
    return
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
    const ctx = new AudioContext()
    await ctx.audioWorklet.addModule(apiUrl('studio/mic-worklet.js'))
    const ws = new WebSocket(wsUrl('ws/mic'))
    ws.binaryType = 'arraybuffer'

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Mic WebSocket timed out')), 8000)
      ws.onopen = () => {
        clearTimeout(timer)
        resolve()
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error('Could not connect microphone WebSocket'))
      }
    })

    const source = ctx.createMediaStreamSource(stream)
    const worklet = new AudioWorkletNode(ctx, 'corevelos-mic-resampler')
    const muteSink = ctx.createGain()
    muteSink.gain.value = 0
    worklet.port.onmessage = ({ data }) => {
      if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 65536) {
        ws.send(data)
      }
    }
    source.connect(worklet)
    worklet.connect(muteSink)
    muteSink.connect(ctx.destination)
    await ctx.resume()

    micStream = stream
    micCtx = ctx
    micNode = worklet
    micWs = ws
    micActive = true
    $('btn-mic').setAttribute('aria-pressed', 'true')
    $('mic-label').textContent = 'Mic Live'
    showStatus('Microphone live — Opensky can hear you inside the desktop.')

    ws.onclose = () => {
      if (micActive) void stopMic(true)
    }
  } catch (err) {
    await stopMic(true)
    const name = err?.name || ''
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      showStatus('Microphone permission was denied in your browser. Allow mic access in the address bar and try again.', true, 8000)
    } else if (name === 'NotFoundError') {
      showStatus('No microphone device was found on your computer.', true, 6000)
    } else {
      showStatus(`Microphone error: ${err?.message || err}`, true, 6000)
    }
  }
}

$('btn-mic').addEventListener('click', () => {
  if (micActive) void stopMic()
  else void startMic()
})

// ── Opensky & Desktop Toolbar Actions ────────────────────────────────────────

$('btn-opensky').addEventListener('click', async () => {
  try {
    await fetch(apiUrl('cua/opensky/show'), { method: 'POST' })
    showStatus('Opensky launched / summoned on the desktop.')
    setTimeout(refreshHealth, 1200)
  } catch (err) {
    showStatus(`Could not open Opensky: ${err.message}`, true)
  }
})

$('btn-opensky-stop').addEventListener('click', async () => {
  try {
    await fetch(apiUrl('cua/opensky/stop'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quit: false }),
    })
    showStatus('Sent Stop signal to Opensky.')
  } catch (err) {
    showStatus(`Failed to stop Opensky: ${err.message}`, true)
  }
})

$('btn-opensky-task').addEventListener('click', () => {
  $('task-output').hidden = true
  refreshHealth()
  $('task-dialog').showModal()
})

$('btn-opensky-settings').addEventListener('click', async () => {
  $('task-dialog').close()
  try {
    await fetch(apiUrl('cua/opensky/settings'), { method: 'POST' })
    showStatus('Opened Opensky Settings inside the desktop (BYOK & model configuration).')
  } catch (err) {
    showStatus(`Could not open Opensky Settings: ${err.message}`, true)
  }
})

$('task-dialog').addEventListener('close', () => {
  $('task-dialog').returnValue = ''
})

$('btn-task-run').addEventListener('click', async () => {
  const prompt = $('task-input').value.trim()
  if (!prompt) return
  const out = $('task-output')
  out.hidden = false
  out.textContent = 'Running…'
  try {
    const res = await fetch(apiUrl('cua/opensky/task'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt }),
    })
    const data = await res.json()
    out.textContent = JSON.stringify(data, null, 2)
  } catch (err) {
    out.textContent = `Error: ${err.message}`
  }
})

$('res-select').addEventListener('change', async (e) => {
  const [w, h] = e.target.value.split('x').map(Number)
  try {
    const res = await fetch(apiUrl('cua/resolution'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ width: w, height: h }),
    })
    const data = await res.json()
    showStatus(`Resolution set to ${data.resolution?.width}×${data.resolution?.height}.`)
  } catch (err) {
    showStatus(`Could not change resolution: ${err.message}`, true)
  }
})

$('btn-clipboard').addEventListener('click', async () => {
  $('clipboard-dialog').showModal()
  try {
    const res = await fetch(apiUrl('cua/action'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'clipboard_get', source: 'studio' }),
    })
    const data = await res.json()
    $('clipboard-text').value = data.result?.text || ''
  } catch {
    // ignore
  }
})

$('clipboard-dialog').addEventListener('close', () => {
  $('clipboard-dialog').returnValue = ''
})

$('btn-clip-pull').addEventListener('click', async () => {
  const res = await fetch(apiUrl('cua/action'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'clipboard_get', source: 'studio' }),
  })
  const data = await res.json()
  $('clipboard-text').value = data.result?.text || ''
  try {
    await navigator.clipboard.writeText($('clipboard-text').value)
    showStatus('Pulled VM clipboard and copied locally.')
  } catch {
    showStatus('Pulled VM clipboard.')
  }
})

$('btn-clip-push').addEventListener('click', async () => {
  const text = $('clipboard-text').value
  await fetch(apiUrl('cua/action'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'clipboard_set', text, source: 'studio' }),
  })
  $('clipboard-dialog').close()
  showStatus('Pushed text to Linux desktop clipboard.')
})

$('btn-screenshot').addEventListener('click', () => {
  const a = document.createElement('a')
  a.href = apiUrl('cua/screenshot?format=png')
  a.download = `corevelos-desktop-${Date.now()}.png`
  a.click()
  showStatus('Screenshot download started.')
})

$('btn-drawer').addEventListener('click', () => {
  const drawer = $('safety-drawer')
  const open = drawer.hidden
  drawer.hidden = !open
  $('btn-drawer').setAttribute('aria-pressed', String(open))
})

$('btn-drawer-close').addEventListener('click', () => {
  $('safety-drawer').hidden = true
  $('btn-drawer').setAttribute('aria-pressed', 'false')
})

$('policy-select').addEventListener('change', async (e) => {
  const policy = e.target.value
  await fetch(apiUrl('cua/policy'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ approvalPolicy: policy }),
  })
  showStatus(`Approval policy set to "${policy}".`)
})

$('btn-reset').addEventListener('click', async () => {
  try {
    await fetch(apiUrl('cua/reset'), { method: 'POST' })
    showStatus('Desktop apps closed and workspace soft-reset.')
  } catch (err) {
    showStatus(`Reset failed: ${err.message}`, true)
  }
})

$('btn-fullscreen').addEventListener('click', () => {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {})
  } else {
    document.exitFullscreen?.().catch(() => {})
  }
})

// Boot
refreshHealth()
connectEvents()
setInterval(refreshHealth, 10000)
