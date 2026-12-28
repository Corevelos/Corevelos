# Corevelos Unified Linux Desktop Template (`corevelos-desktop-cua`)

Non-GPU, x86_64 Linux desktop MicroVM built on `ghcr.io/tencentcloud/cubesandbox-base:2026.16`
(Ubuntu 22.04, `envd 0.5.13`) serving computer-use evals/RL, external
agents (OpenAI/Anthropic/Google CUA & MCP), multi-tenant embedded desktops, back-office
automation with human approvals + audit logging, and parallel GUI testing from one template.

## Ports & Services

| Port | Service | Notes |
| --- | --- | --- |
| `49983` | `envd` | CubeSandbox process & file API (`/health` -> `204`), launched natively by `cube-entrypoint.sh` with `-isnotfc`. |
| `5900` | `Xvnc` (TigerVNC) | Native X11 + RFB server on `DISPLAY=:99` (configurable resolution, dynamic `xrandr` resize, `COMPOSITE` + `RENDER` + `GLX`). |
| `6080` | Desktop Studio & CUA Gateway | Serves `/` (Browser Studio UI with Mic, Approvals & Audit), `/vnc.html` (noVNC), `WS /websockify`, `WS /ws/mic` (Browser Mic -> PulseAudio), `WS /ws/events`, and `/cua/*` fast Computer-Use API. |
| `9222` | Google Chrome CDP | Start on demand via `chrome-cdp` or `supervisorctl start chrome-cdp`. |
| `8081` | Direct SSH bridge | Loopback OpenSSH (`:22`) exposed through `websocat` over CubeProxy, with per-sandbox host keys. |

## Modes & Runtime Env Variables

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `COREVELOS_DESKTOP_MODE` | `standard`, `eval`, `headless` | `standard` | Recorded mode returned by `/cua/health` and the Studio UI. |
| `COREVELOS_RESOLUTION` | e.g. `1280x720`, `1600x900`, `1920x1080` | `1920x1080` | Initial `Xvnc` display geometry (also resizable live via `POST /cua/resolution`). |
| `COREVELOS_APPROVAL_POLICY` | `off`, `risky`, `all` | `off` | `risky` pauses `/cua/action` before destructive/send/pay/submit actions for human review in Browser Studio or `POST /cua/approvals/:id/resolve`. |

## Privacy & Credentials

- Zero user credentials, API keys, or ChatGPT tokens are baked into the image.
- An ephemeral, empty `gnome-keyring-daemon` Secret Service keyring runs per session under `/run/user/1000/keyrings` so desktop apps use the Secret Service instead of `basic_text`.

## Quick Checks

```bash
supervisorctl status
curl -sS http://127.0.0.1:6080/cua/health | jq .
python3 /opt/corevelos/desktop-cua/verify-desktop.py
```
