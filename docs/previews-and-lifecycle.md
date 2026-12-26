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

- **Activity tracking:** Real workspace operations (commands, code execution, PTY I/O, file reads/writes, active file-watch streams, authorized preview requests, and authenticated SSH sessions) reset the idle timer. Passive metadata polls never reset it.
- **Auth-Before-Wake:** Unauthenticated or unauthorized requests to a paused sandbox fail immediately (`401` / `403`) without waking the MicroVM.
- **Single-flight resume:** Concurrent incoming preview or SDK requests coalesce into a single MicroVM resume call and expose measured wake time in `lastWakeLatencyMs` and `X-Corevelos-Wake-Ms`.
- **Abandoned-paused reclaim:** `IdleLifecycleReaper` automatically reclaims paused sandboxes older than `pausedTtlSeconds` (default `DEFAULT_PAUSED_SANDBOX_TTL_SECONDS=604800`, `0` disables).

SSH sessions follow the same lifecycle. Opening an SSH connection touches activity, and while the client connection is open the gateway refreshes it every `SSH_GATEWAY_ACTIVITY_INTERVAL_MS`. If a sandbox is paused and was created with `autoResume: true`, SSH authentication wakes it before opening the guest connection; without `autoResume`, authentication fails until the sandbox is resumed. See [SSH Access](./ssh.md).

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
