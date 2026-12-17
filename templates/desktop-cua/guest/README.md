# Corevelos Unified Linux Desktop Template (`corevelos-desktop-cua`)

Non-GPU, x86_64 Linux desktop MicroVM built on `ghcr.io/tencentcloud/cubesandbox-base:2026.16`
(Ubuntu 22.04, `envd 0.5.13`) serving **Opensky v0.9.0**, computer-use evals/RL, external
agents (OpenAI/Anthropic/Google CUA & MCP), multi-tenant embedded desktops, back-office
automation with human approvals + audit logging, and parallel GUI testing from one template.

## Ports & Services

| Port | Service | Notes |
| --- | --- | --- |
| `49983` | `envd` | CubeSandbox process & file API (`/health` -> `204`), launched natively by `cube-entrypoint.sh` with `-isnotfc`. |
| `5900` | `Xvnc` (TigerVNC) | Native X11 + RFB server on `DISPLAY=:99` (configurable resolution, dynamic `xrandr` resize, `COMPOSITE` + `RENDER` + `GLX`). |
| `6080` | Desktop Studio & CUA Gateway | Serves `/` (Browser Studio UI with Mic, Opensky, Approvals & Audit), `/vnc.html` (noVNC), `WS /websockify`, `WS /ws/mic` (Browser Mic -> PulseAudio), `WS /ws/events`, and `/cua/*` fast Computer-Use API. |
| `9222` | Google Chrome CDP | Start on demand via `chrome-cdp` or `supervisorctl start chrome-cdp`. |
| `8178` *(loopback)* | Local Whisper (`whisper-lazy`) | On-demand/eager `whisper.cpp` v1.9.6 (`ggml-base-q5_1.bin`) for Opensky local speech-to-text. |

## Modes & Runtime Env Variables

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `COREVELOS_DESKTOP_MODE` | `standard`, `opensky`, `eval`, `headless` | `standard` | `opensky` auto-starts Opensky + eagerly warms local Whisper; `standard`/`eval` keep Electron & Whisper unloaded until requested. |
| `COREVELOS_RESOLUTION` | e.g. `1280x720`, `1600x900`, `1920x1080` | `1920x1080` | Initial `Xvnc` display geometry (also resizable live via `POST /cua/resolution`). |
| `COREVELOS_APPROVAL_POLICY` | `off`, `risky`, `all` | `off` | `risky` pauses `/cua/action` before destructive/send/pay/submit actions for human review in Browser Studio or `POST /cua/approvals/:id/resolve`. |
| `COREVELOS_AUTOSTART_OPENSKY` | `0`, `1` | `0` | Force auto-launching Opensky Electron UI on boot in any mode. |

## Privacy & Credentials

- Zero user credentials, API keys, or ChatGPT tokens are baked into the image.
- An ephemeral, empty `gnome-keyring-daemon` Secret Service keyring runs per session under `/run/user/1000/keyrings` so users can paste BYO keys directly inside Opensky's Setup UI without falling back to `basic_text`.
- Runtime provider env vars (`OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `OPENSKY_CUSTOM_BASE_URL`/`OPENSKY_CUSTOM_API_KEY`, etc.) are scrubbed by Opensky before spawning child apps.

## Quick Checks

```bash
supervisorctl status
curl -sS http://127.0.0.1:6080/cua/health | jq .
python3 /opt/corevelos/desktop-cua/verify-desktop.py
```
