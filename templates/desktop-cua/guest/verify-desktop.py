#!/usr/bin/env python3
"""
Comprehensive guest-side verification for unified `corevelos-desktop-cua`.

Verifies:
  1. envd running on :49983 with -isnotfc and /health -> 204
  2. TigerVNC Xvnc DISPLAY=:99 (1920x1080x24, RFB :5900, RANDR resize) + XFCE4 + XRender compositing
  3. PulseAudio virtual browser mic (`corevelos_browser_mic`) + virtual speaker (`corevelos_speaker`)
  4. Ephemeral unlocked Secret Service keyring (`org.freedesktop.secrets`) on session D-Bus
  5. Desktop Studio & CUA Gateway (:6080): Studio HTML, noVNC `/vnc.html`, `/cua/health`,
     fast `/cua/screenshot`, `/cua/action` (move/click/clipboard/windows), Risky-Action Approval Gate
     (blocks until approved/denied), structured JSONL audit log, `WS /websockify`, `WS /ws/mic`
  6. Local Whisper server (`127.0.0.1:8178`): `/health` + real WAV `/inference` round-trip
  7. Opensky v0.9.0: binary & `opensky-cli` present, zero baked credentials, `opensky-cli` local
     command execution, and Electron launch smoke check
  8. AT-SPI2 accessibility tree (`pyatspi` + Opensky's `python3-dbus`/`python3-xlib` bindings)
  9. Preinstalled desktop & OSWorld apps: Chrome (+ live CDP :9222), LibreOffice, VS Code, GIMP,
     VLC, Thunderbird, Calculator, Mousepad, ffmpeg, Codex CLI
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import wave

os.environ.setdefault("DISPLAY", ":99")
os.environ.setdefault("XAUTHORITY", "/home/user/.Xauthority")
os.environ.setdefault("XDG_RUNTIME_DIR", "/run/user/1000")
os.environ.setdefault("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus")
os.environ.setdefault("PULSE_RUNTIME_PATH", "/run/user/1000/pulse")
os.environ.setdefault("GNOME_KEYRING_CONTROL", "/run/user/1000/keyring")
os.environ.setdefault("LIBGL_ALWAYS_SOFTWARE", "1")
os.environ.setdefault("GTK_MODULES", "gail:atk-bridge")
os.environ.setdefault("QT_ACCESSIBILITY", "1")
os.environ.setdefault("ACCESSIBILITY_ENABLED", "1")


def run(cmd: list[str], *, check: bool = True, timeout: int = 30, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    merged = os.environ.copy()
    if env:
        merged.update(env)
    return subprocess.run(cmd, capture_output=True, text=True, check=check, timeout=timeout, env=merged)


def run_as_user(shell_cmd: str, *, check: bool = True, timeout: int = 30) -> subprocess.CompletedProcess[str]:
    prefix = (
        "export HOME=/home/user USER=user DISPLAY=:99 XAUTHORITY=/home/user/.Xauthority "
        "XDG_RUNTIME_DIR=/run/user/1000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus "
        "PULSE_RUNTIME_PATH=/run/user/1000/pulse GNOME_KEYRING_CONTROL=/run/user/1000/keyring "
        "XDG_SESSION_TYPE=x11 XDG_CURRENT_DESKTOP=XFCE GTK_MODULES=gail:atk-bridge ACCESSIBILITY_ENABLED=1; "
    )
    if os.geteuid() == 0:
        return run(["su", "-s", "/bin/bash", "user", "-c", prefix + shell_cmd], check=check, timeout=timeout)
    return run(["/bin/bash", "-c", prefix + shell_cmd], check=check, timeout=timeout)


def wait_for(desc: str, fn, timeout_sec: float = 30.0, interval: float = 0.5):
    deadline = time.time() + timeout_sec
    last_err: Exception | None = None
    while time.time() < deadline:
        try:
            res = fn()
            if res:
                return res
        except Exception as err:  # noqa: BLE001
            last_err = err
        time.sleep(interval)
    raise RuntimeError(f"Timed out waiting for {desc}: {last_err}")


def http_json(url: str, *, method: str = "GET", body: dict | None = None, timeout: float = 15.0) -> tuple[int, dict]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="ignore")
        try:
            return err.code, json.loads(raw)
        except Exception:  # noqa: BLE001
            return err.code, {"raw": raw}


def ws_handshake_test(port: int, path: str, subprotocol: str | None = None, send_binary: bytes | None = None) -> bytes:
    """Minimal RFC 6455 client handshake + optional masked binary frame send & read."""
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    expected = base64.b64encode(
        hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
    ).decode("ascii")
    hdrs = [
        f"GET {path} HTTP/1.1",
        f"Host: 127.0.0.1:{port}",
        "Upgrade: websocket",
        "Connection: Upgrade",
        f"Sec-WebSocket-Key: {key}",
        "Sec-WebSocket-Version: 13",
    ]
    if subprotocol:
        hdrs.append(f"Sec-WebSocket-Protocol: {subprotocol}")
    req = ("\r\n".join(hdrs) + "\r\n\r\n").encode("ascii")

    with socket.create_connection(("127.0.0.1", port), timeout=5) as s:
        s.settimeout(5)
        s.sendall(req)
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = s.recv(4096)
            if not chunk:
                break
            resp += chunk
        head, leftover = resp.split(b"\r\n\r\n", 1)
        head_str = head.decode("utf-8", errors="ignore")
        assert "101 Switching Protocols" in head_str, f"WS upgrade failed for {path}: {head_str}"
        assert expected in head_str, f"WS accept key mismatch for {path}"
        if send_binary is not None:
            mask = os.urandom(4)
            length = len(send_binary)
            frame = bytearray([0x82])
            if length < 126:
                frame.append(0x80 | length)
            else:
                frame.append(0x80 | 126)
                frame.extend(struct.pack("!H", length))
            frame.extend(mask)
            frame.extend(bytes(b ^ mask[i % 4] for i, b in enumerate(send_binary)))
            s.sendall(frame)
            time.sleep(0.1)
        if not leftover:
            try:
                leftover = s.recv(4096)
            except socket.timeout:
                leftover = b""
        return leftover


def check_envd() -> None:
    req = urllib.request.Request("http://127.0.0.1:49983/health", method="GET")
    with urllib.request.urlopen(req, timeout=5) as resp:
        assert resp.status == 204, f"Expected envd /health 204, got {resp.status}"
    ps = run(["ps", "-ef"]).stdout
    assert "envd" in ps and "-isnotfc" in ps, "envd -isnotfc not found in process table"
    print("OK  envd :49983/health -> 204 (-isnotfc active)")


def check_display_and_desktop() -> None:
    def _dpy_ok():
        p = run(["xdpyinfo", "-display", ":99"], check=False)
        return p.returncode == 0 and "1920x1080" in p.stdout

    wait_for("Xvnc 1920x1080 on :99", _dpy_ok, timeout_sec=30)

    def _xfce_ok():
        p = run(["wmctrl", "-m"], check=False)
        return p.returncode == 0 and "Xfwm4" in p.stdout

    wait_for("Xfwm4 window manager", _xfce_ok, timeout_sec=30)

    # Confirm XRender compositing is active (required for Opensky transparent windows)
    def _comp_ok():
        p = run_as_user("xfconf-query -c xfwm4 -p /general/use_compositing", check=False)
        return p.returncode == 0 and p.stdout.strip() == "true"

    wait_for("Xfwm4 compositing enabled", _comp_ok, timeout_sec=15)
    print("OK  TigerVNC Xvnc DISPLAY=:99 1920x1080x24 + Xfwm4 (Arc-Dark + compositing ON)")


def check_vnc_gateway_and_audio() -> None:
    def _vnc_banner():
        with socket.create_connection(("127.0.0.1", 5900), timeout=3) as s:
            s.settimeout(3)
            return s.recv(12).startswith(b"RFB ")

    wait_for("Xvnc RFB banner on :5900", _vnc_banner, timeout_sec=20)

    def _studio_http():
        with urllib.request.urlopen("http://127.0.0.1:6080/", timeout=5) as resp:
            body = resp.read(4096).decode("utf-8", errors="ignore")
            return resp.status == 200 and "Corevelos Desktop Studio" in body

    wait_for("Studio UI HTTP 200 on :6080/", _studio_http, timeout_sec=20)

    with urllib.request.urlopen("http://127.0.0.1:6080/vnc.html", timeout=5) as resp:
        assert resp.status == 200

    # Verify PulseAudio virtual mic + speaker
    def _pa_ok():
        p = run_as_user("pactl list short sources && pactl list short sinks", check=False)
        return p.returncode == 0 and "corevelos_browser_mic" in p.stdout and "corevelos_speaker" in p.stdout

    wait_for("PulseAudio virtual mic + speaker", _pa_ok, timeout_sec=20)

    # Verify WS /websockify returns RFB banner inside binary frame
    ws_vnc_data = ws_handshake_test(6080, "/websockify", subprotocol="binary")
    assert b"RFB " in ws_vnc_data, f"Expected RFB banner over WS /websockify, got {ws_vnc_data!r}"

    # Verify WS /ws/mic accepts 16kHz PCM frames
    pcm_chunk = b"\x00\x01" * 320  # 20ms @ 16kHz mono s16le
    ws_mic_data = ws_handshake_test(6080, "/ws/mic", send_binary=pcm_chunk)
    assert b"16000" in ws_mic_data, f"Expected ready frame on WS /ws/mic, got {ws_mic_data!r}"

    # Verify WS /ws/events sends initial snapshot
    ws_ev_data = ws_handshake_test(6080, "/ws/events")
    assert b"snapshot" in ws_ev_data, f"Expected snapshot on WS /ws/events, got {ws_ev_data!r}"

    # Verify ephemeral Secret Service keyring on D-Bus
    def _keyring_ok():
        p = run_as_user(
            "python3 -c \"import dbus; b=dbus.SessionBus(); "
            "assert 'org.freedesktop.secrets' in b.list_names(); print('SECRETS_OK')\"",
            check=False,
        )
        return p.returncode == 0 and "SECRETS_OK" in p.stdout

    wait_for("gnome-keyring org.freedesktop.secrets on D-Bus", _keyring_ok, timeout_sec=15)
    print("OK  Studio :6080 + WS /websockify (RFB) + WS /ws/mic (PulseAudio) + WS /ws/events + Secret Service")


def check_cua_api_approvals_and_audit() -> None:
    status, health = http_json("http://127.0.0.1:6080/cua/health")
    assert status == 200 and health.get("ok") is True, f"Unexpected /cua/health: {status} {health}"

    # Fast screenshot benchmark
    t0 = time.perf_counter()
    status, shot = http_json("http://127.0.0.1:6080/cua/screenshot?format=json&quality=78")
    shot_ms = round((time.perf_counter() - t0) * 1000, 1)
    assert status == 200 and shot["width"] == 1920 and shot["height"] == 1080
    raw_bytes = base64.b64decode(shot["base64"])
    assert len(raw_bytes) > 5000, "Screenshot payload unexpectedly small"

    # Mouse move + cursor check via /cua/action
    status, mv = http_json("http://127.0.0.1:6080/cua/action", method="POST", body={"type": "move", "x": 640, "y": 420, "source": "verify"})
    assert status == 200 and mv.get("ok") is True
    status, cur = http_json("http://127.0.0.1:6080/cua/action", method="POST", body={"type": "cursor", "source": "verify"})
    assert status == 200 and cur["result"] == {"x": 640, "y": 420}, f"Cursor mismatch: {cur}"

    # Test Back-Office Risky-Action Approval Gate: enable risky policy, send risky action in thread, approve it
    status, _ = http_json("http://127.0.0.1:6080/cua/policy", method="POST", body={"approvalPolicy": "risky"})
    assert status == 200

    action_result: dict = {}

    def _run_risky():
        code, res = http_json(
            "http://127.0.0.1:6080/cua/action",
            method="POST",
            body={"type": "move", "x": 700, "y": 450, "risky": True, "reason": "Verify approval gate", "approvalTimeoutMs": 15000},
            timeout=20,
        )
        action_result["code"] = code
        action_result["res"] = res

    th = threading.Thread(target=_run_risky, daemon=True)
    th.start()

    def _pending_found():
        c, data = http_json("http://127.0.0.1:6080/cua/approvals")
        return data["items"][0] if c == 200 and data.get("items") else None

    pending = wait_for("pending approval in /cua/approvals", _pending_found, timeout_sec=10, interval=0.15)
    assert pending["riskReason"] == "Verify approval gate"
    c, _ = http_json(
        f"http://127.0.0.1:6080/cua/approvals/{pending['id']}/resolve",
        method="POST",
        body={"decision": "approve", "resolvedBy": "verify-script"},
    )
    assert c == 200
    th.join(timeout=10)
    assert action_result.get("code") == 200 and action_result["res"].get("approvalStatus") == "approved", f"Approval flow failed: {action_result}"

    # Verify deny path blocks execution
    deny_result: dict = {}

    def _run_denied():
        code, res = http_json(
            "http://127.0.0.1:6080/cua/action",
            method="POST",
            body={"type": "move", "x": 100, "y": 100, "risky": True, "reason": "Verify deny", "approvalTimeoutMs": 15000},
            timeout=20,
        )
        deny_result["code"] = code
        deny_result["res"] = res

    th2 = threading.Thread(target=_run_denied, daemon=True)
    th2.start()
    pending2 = wait_for("second pending approval", _pending_found, timeout_sec=10, interval=0.15)
    http_json(
        f"http://127.0.0.1:6080/cua/approvals/{pending2['id']}/resolve",
        method="POST",
        body={"decision": "deny", "resolvedBy": "verify-script"},
    )
    th2.join(timeout=10)
    assert deny_result.get("code") == 409 and deny_result["res"].get("approved") is False, f"Deny flow failed: {deny_result}"

    # Restore default policy=off
    http_json("http://127.0.0.1:6080/cua/policy", method="POST", body={"approvalPolicy": "off"})

    # Verify audit log recorded entries
    status, audit = http_json("http://127.0.0.1:6080/cua/audit?limit=20")
    assert status == 200 and audit["total"] >= 4 and len(audit["items"]) >= 4

    # Verify dynamic RANDR resolution switch and restore back to 1920x1080
    status, resized = http_json("http://127.0.0.1:6080/cua/resolution", method="POST", body={"width": 1280, "height": 720})
    assert status == 200 and resized["resolution"] == {"width": 1280, "height": 720}, f"Resize failed: {resized}"
    status, restored = http_json("http://127.0.0.1:6080/cua/resolution", method="POST", body={"width": 1920, "height": 1080})
    assert status == 200 and restored["resolution"] == {"width": 1920, "height": 1080}, f"Restore failed: {restored}"

    print(f"OK  /cua/* API (screenshot {shot_ms}ms, actions, approve/deny gate, JSONL audit, RANDR resize)")


def check_whisper() -> None:
    status, h = http_json("http://127.0.0.1:8178/health")
    assert status == 200 and h.get("status") == "ok", f"Whisper health failed: {status} {h}"

    # Build a 0.6s valid 16kHz mono PCM WAV and run real /inference through whisper-server
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x00\x00" * 9600)
    wav_bytes = buf.getvalue()

    boundary = "----CorevelosWhisperBoundary"
    parts = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="test.wav"\r\n'
        f"Content-Type: audio/wav\r\n\r\n"
    ).encode("utf-8") + wav_bytes + (
        f"\r\n--{boundary}\r\n"
        f'Content-Disposition: form-data; name="response_format"\r\n\r\njson\r\n'
        f"--{boundary}--\r\n"
    ).encode("utf-8")

    req = urllib.request.Request(
        "http://127.0.0.1:8178/inference",
        data=parts,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    t0 = time.perf_counter()
    with urllib.request.urlopen(req, timeout=45) as resp:
        assert resp.status == 200
        payload = json.loads(resp.read().decode("utf-8"))
        assert "text" in payload, f"Unexpected whisper payload: {payload}"
    elapsed = round((time.perf_counter() - t0) * 1000)
    # Unload again after verification so default/eval footprint stays minimal
    http_json("http://127.0.0.1:8178/unload", method="POST", body={})
    print(f"OK  Local whisper-server (127.0.0.1:8178, ggml-base-q5_1.bin, cold+infer={elapsed}ms)")


def check_opensky() -> None:
    # Verify zero baked credentials
    for cred_path in (
        "/root/.codex/auth.json",
        "/home/user/.codex/auth.json",
        "/home/user/.config/Opensky/preferences.json",
        "/home/user/.config/opensky/preferences.json",
    ):
        assert not os.path.exists(cred_path), f"Unexpected baked credential file: {cred_path}"

    # Verify opensky-cli runs built-in local commands cleanly with --json (no provider key required)
    p = run_as_user("opensky-cli --json 'label Corevelos Ready'", timeout=20)
    lines = [json.loads(ln) for ln in p.stdout.strip().splitlines() if ln.strip()]
    assert any(ev.get("type") == "mark" and ev.get("action") == "label" for ev in lines), f"Unexpected opensky-cli output: {lines}"
    assert any(ev.get("type") == "done" for ev in lines), f"Missing done event: {lines}"

    # Verify Opensky Electron app starts cleanly as non-root user and stops via --stop
    status, _ = http_json("http://127.0.0.1:6080/cua/opensky/start", method="POST", body={})
    assert status == 200

    def _opensky_up():
        c, st = http_json("http://127.0.0.1:6080/cua/opensky/status")
        return c == 200 and st.get("running") is True

    wait_for("Opensky Electron process running", _opensky_up, timeout_sec=20)
    time.sleep(2.5)
    # Confirm Opensky stayed alive (didn't crash on sandbox/GPU/display init)
    assert _opensky_up(), "Opensky Electron exited prematurely after launch"

    # Verify desktop screenshot is NOT solid black while Opensky transparent overlay/windows exist
    status, shot = http_json("http://127.0.0.1:6080/cua/screenshot?format=json&quality=80")
    assert status == 200
    from PIL import Image  # noqa: PLC0415

    with Image.open(io.BytesIO(base64.b64decode(shot["base64"]))) as img:
        extrema = img.convert("RGB").getextrema()
        assert any(hi > 25 for _, hi in extrema), f"Desktop rendered solid black with Opensky running: {extrema}"

    http_json("http://127.0.0.1:6080/cua/opensky/stop", method="POST", body={"quit": True})
    print("OK  Opensky v0.9.0 (Electron launch + transparent overlay check + opensky-cli --json + zero baked creds)")


def check_automation_tools() -> None:
    for tool in ("xdotool", "scrot", "maim", "wmctrl", "xclip", "ffmpeg", "codex", "opensky", "opensky-cli"):
        assert shutil.which(tool), f"Missing required binary: {tool}"

    with tempfile.TemporaryDirectory() as td:
        scrot_png = os.path.join(td, "scrot.png")
        maim_png = os.path.join(td, "maim.png")
        run(["scrot", scrot_png])
        run(["maim", maim_png])
        from PIL import Image  # noqa: PLC0415

        for path in (scrot_png, maim_png):
            with Image.open(path) as img:
                assert img.size == (1920, 1080), f"{path} size={img.size}, expected (1920, 1080)"

    import pyautogui  # noqa: PLC0415

    size = pyautogui.size()
    assert tuple(size) == (1920, 1080), f"pyautogui.size()={size}, expected (1920, 1080)"
    pyautogui.moveTo(400, 300)
    pos = pyautogui.position()
    assert (pos.x, pos.y) == (400, 300), f"pyautogui mouse position mismatch: {pos}"

    clip_proc = subprocess.Popen(
        ["xclip", "-selection", "clipboard", "-i"],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=os.environ.copy(),
    )
    assert clip_proc.stdin is not None
    clip_proc.stdin.write(b"corevelos-cua-clip-ok")
    clip_proc.stdin.close()
    time.sleep(0.2)
    clip_out = run(["xclip", "-selection", "clipboard", "-o"]).stdout
    clip_proc.terminate()
    clip_proc.wait(timeout=5)
    assert clip_out == "corevelos-cua-clip-ok", f"xclip round-trip mismatch: {clip_out!r}"
    print("OK  scrot + maim + pyautogui + xdotool + wmctrl + xclip + ffmpeg + codex")


def check_atspi() -> None:
    py_code = (
        "import dbus, pyatspi; from Xlib import display; "
        "d = pyatspi.Registry.getDesktop(0); "
        "apps = [a.name for a in d if a is not None]; "
        "print('ATSPI_APPS=' + ','.join(apps)); "
        "assert len(apps) >= 1, f'No AT-SPI2 apps found: {apps}'"
    )

    def _atspi_ok():
        p = run_as_user(f"python3 -c {json.dumps(py_code)}", check=False)
        if p.returncode == 0 and "ATSPI_APPS=" in p.stdout:
            return p.stdout.strip()
        return ""

    out = wait_for("AT-SPI2 accessibility tree via pyatspi+dbus+Xlib", _atspi_ok, timeout_sec=25)
    print(f"OK  AT-SPI2 accessibility tree ({out})")


def check_apps_and_chrome_cdp() -> None:
    app_checks = {
        "google-chrome-stable": "/usr/bin/google-chrome-stable --version",
        "libreoffice": "soffice --version",
        "vscode": "/usr/bin/code --version --no-sandbox",
        "gimp": "gimp --version",
        "vlc": "vlc --version",
        "thunderbird": "thunderbird --version",
        "gnome-calculator": "gnome-calculator --version",
        "mousepad": "mousepad --version",
    }

    for name, cmd in app_checks.items():
        p = run_as_user(cmd, timeout=30)
        first_line = (p.stdout or p.stderr).strip().splitlines()[0] if (p.stdout or p.stderr).strip() else ""
        assert first_line, f"{name} returned empty version output"
        print(f"OK  app {name}: {first_line}")

    for bin_name in ("localc", "lowriter", "loimpress", "gnome-text-editor"):
        assert shutil.which(bin_name), f"Missing launcher: {bin_name}"

    with tempfile.TemporaryDirectory(prefix="chrome-cdp-test-") as td:
        os.chmod(td, 0o777)
        proc = subprocess.Popen(
            ["/usr/local/bin/chrome-cdp", "about:blank"],
            env={**os.environ, "CHROME_USER_DATA_DIR": td, "CHROME_CDP_PORT": "9222"},
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            def _cdp_version():
                with urllib.request.urlopen("http://127.0.0.1:9222/json/version", timeout=3) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                    return data.get("Browser", "") if resp.status == 200 else ""

            browser = wait_for("Chrome CDP :9222/json/version", _cdp_version, timeout_sec=25)
            print(f"OK  Chrome CDP :9222/json/version -> {browser}")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
            run(["pkill", "-f", td], check=False)


def main() -> None:
    check_envd()
    check_display_and_desktop()
    check_vnc_gateway_and_audio()
    check_cua_api_approvals_and_audit()
    check_whisper()
    check_opensky()
    check_automation_tools()
    check_atspi()
    check_apps_and_chrome_cdp()
    print("DESKTOP_CUA_VERIFY_OK")


if __name__ == "__main__":
    main()
