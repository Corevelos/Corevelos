# Corevelos Linux Desktop Computer-Use Template (`corevelos-desktop-cua`)

Non-GPU, x86_64 Linux desktop MicroVM built on `ghcr.io/tencentcloud/cubesandbox-base:2026.16`
(Ubuntu 22.04, `envd 0.5.13`) for OSWorld-compatible GUI / computer-use agents without nested QEMU/KVM.

## Ports & Services

| Port | Service | Notes |
| --- | --- | --- |
| `49983` | `envd` | CubeSandbox process & file API (`/health` -> `204`), launched natively by `cube-entrypoint.sh` with `-isnotfc`. |
| `5900` | `x11vnc` | Raw VNC server attached to `DISPLAY=:99` (`1920x1080x24`). |
| `6080` | `noVNC` / `websockify` | Browser VNC client (`/` redirects to `vnc.html?autoconnect=true&resize=scale`). |
| `9222` | Google Chrome CDP | Start on demand via `chrome-cdp` or `supervisorctl start chrome-cdp`. |

## Environment & Automation

- Desktop user: `user` (UID `1000`, `NOPASSWD` sudo), workspace `/workspace`.
- Virtual display: `DISPLAY=:99` (`1920x1080x24`), `LIBGL_ALWAYS_SOFTWARE=1`, XFCE4 (compositor & screensaver disabled).
- Accessibility: D-Bus session bus (`unix:path=/run/user/1000/bus`) + AT-SPI2 (`GTK_MODULES=gail:atk-bridge`, `QT_ACCESSIBILITY=1`, `pyatspi`).
- Automation tools: `xdotool`, `scrot`, `maim`, `wmctrl`, `xclip`, `pyautogui`.
- Preinstalled apps: Google Chrome Stable (`chrome-cdp` / `chromium`), LibreOffice (Calc, Writer, Impress), VS Code (`code-cua`), GIMP, VLC, Thunderbird.

## Quick Checks

```bash
supervisorctl status
python3 /opt/corevelos/desktop-cua/verify-desktop.py
```
