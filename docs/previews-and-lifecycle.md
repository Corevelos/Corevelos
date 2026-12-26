# Idle Auto-Pause, Private Previews & Scoped Browser Tokens

Corevelos supports long-lived interactive workspaces that pause automatically when idle, wake transparently on authorized requests, and expose guest HTTP/WebSocket ports safely to browsers.

## Idle Auto-Pause & Auto-Wake

Configure lifecycle behavior when creating a sandbox:

```json
{
  "autoPause": true,
  "autoResume": true,
  "idleTimeoutSeconds": 300,
  "pausedTtlSeconds": 604800
}
```

- **Activity tracking:** Real workspace operations (commands, code execution, PTY I/O, file reads/writes, active file-watch streams, and authorized preview requests) reset the idle timer. Passive metadata polls never reset it.
- **Auth-Before-Wake:** Unauthenticated or unauthorized requests to a paused sandbox fail immediately (`401` / `403`) without waking the MicroVM.
- **Single-flight resume:** Concurrent incoming preview or SDK requests coalesce into a single MicroVM resume call and expose measured wake time in `lastWakeLatencyMs` and `X-Corevelos-Wake-Ms`.
- **Abandoned-paused reclaim:** `IdleLifecycleReaper` automatically reclaims paused sandboxes older than `pausedTtlSeconds` (default `DEFAULT_PAUSED_SANDBOX_TTL_SECONDS=604800`, `0` disables).

SSH sessions are direct WebSocket connections to the guest `sshd` through
CubeProxy; the API does not proxy or count them as activity. Pausing the
sandbox drops active SSH connections. Resume the sandbox to reconnect, or
enable `autoResume` so an authorized CubeProxy connection can wake it; grant
creation also wakes an `autoResume` sandbox before writing the guest key. See
[SSH Access](./ssh.md).

## Live CPU & Memory Resize

A running sandbox can scale CPU and/or memory up in place without rebooting. The
root disk is not resized. Send at least one target:

```bash
curl -X POST http://localhost:8787/api/v1/sandboxes/<id>/resize \
  -H "Authorization: Bearer cv_..." \
  -H "Content-Type: application/json" \
  -d '{"cpu": 4000, "memory": 8192}'
```

- `cpu` is the target in **millicores**, a whole-vCPU multiple from `1000` to
  `64000` (`4000` = 4 vCPUs).
- `memory` is the target in **MiB**, a `128` MiB multiple from `128` to
  `262144`.
- Omit either target to keep that dimension unchanged. Resize is **scale-up
  only**: the runtime enforces the template's resize ceiling and node capacity.
- The machine must be running. A paused, busy, capacity-exhausted or
  incapable sandbox returns `409`; invalid targets or values above the
  template ceiling return `400`.

The response reports the effective allocation as whole vCPUs and MiB:

```json
{ "sandboxId": "sbx_...", "cpuCount": 4, "memoryMB": 8192 }
```

Runtimes that do not expose the resize route return `503
upstream_unavailable`; upgrade the runtime to enable live resize.

The same operation is available from every client:

```ts
const resized = await sandbox.resize({ cpu: 4000, memory: 8192 })
console.log(resized.cpuCount, resized.memoryMB)
```

```python
resized = sandbox.resize(cpu=4000, memory=8192)
print(resized["cpuCount"], resized["memoryMB"])
```

```bash
corevelos sandbox resize <id> --cpu 4000 --memory 8192
corevelos sandbox resize <id> --memory 8192 --json
```

The built-in and standalone MCP servers expose `resize_sandbox`, and the
Console offers **Resize CPU / memory…** in a running machine's actions menu.

## Private-by-Default Signed Preview URLs

Sandboxes default to `exposure: "restricted"`. Mint an expiring HMAC-SHA256 preview URL bound to one `(sandboxId, port)`:

```bash
curl -X POST http://localhost:8787/api/v1/sandboxes/<id>/preview-token \
  -H "Authorization: Bearer cv_..." \
  -H "Content-Type: application/json" \
  -d '{"port": 3000, "ttlSeconds": 900}'
```

Opening the returned `/api/v1/preview/:sandboxId/:port/?cv_token=...` URL validates the token, wakes the sandbox if paused, and sets a port-scoped `HttpOnly` preview cookie so relative assets and WebSocket/HMR upgrades work automatically. Internal control ports (`49983`, `49999`) are unconditionally blocked.

- Over plain HTTP (`http://localhost:8787` or LAN IP), cookies automatically use `SameSite=Lax; Secure=false`.
- Over HTTPS (`PUBLIC_API_URL=https://...` or `TRUST_PROXY=true` behind TLS), cookies use `SameSite=None; Secure`.

## Single-Sandbox Scoped Browser Tokens (`cvs_...`)

When embedding terminals, file trees, or preview iframes in a client-side application, never expose a master `cv_...` API key. Mint an expiring single-sandbox token instead:

```bash
curl -X POST http://localhost:8787/api/v1/sandboxes/<id>/tokens \
  -H "Authorization: Bearer cv_..." \
  -H "Content-Type: application/json" \
  -d '{"scopes": ["files", "pty", "ports"], "allowedPorts": [3000], "ttlSeconds": 900}'
```

Every route outside the single bound `sandboxId` or outside its granted scopes (`exec`, `pty`, `files`, `ports`) fails closed with `403 scope_denied`.
