#!/usr/bin/env python3
"""
Comprehensive guest-side verification for `corevelos-desktop-cua`.

Verifies:
  1. envd running on :49983 with -isnotfc and /health -> 204
  2. Xvfb DISPLAY=:99 at 1920x1080x24 with software rendering env
  3. XFCE desktop session running as non-root `user`
  4. x11vnc (:5900 RFB banner) and noVNC/websockify (:6080 HTTP 200)
  5. GUI automation tools: scrot, maim, pyautogui, xdotool, wmctrl, xclip
  6. D-Bus session bus + AT-SPI2 accessibility tree enumeration via pyatspi
  7. Core OSWorld apps installed & invocable: Chrome (+ live CDP :9222 test),
     LibreOffice (Calc, Writer, Impress), VS Code, GIMP, VLC, Thunderbird
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

os.environ.setdefault("DISPLAY", ":99")
os.environ.setdefault("XDG_RUNTIME_DIR", "/run/user/1000")
os.environ.setdefault("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus")
os.environ.setdefault("LIBGL_ALWAYS_SOFTWARE", "1")
os.environ.setdefault("GTK_MODULES", "gail:atk-bridge")
os.environ.setdefault("QT_ACCESSIBILITY", "1")
os.environ.setdefault("ACCESSIBILITY_ENABLED", "1")


def run(cmd: list[str], *, check: bool = True, timeout: int = 30, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    merged = os.environ.copy()
    if env:
        merged.update(env)
    return subprocess.run(cmd, capture_output=True, text=True, check=check, timeout=timeout, env=merged)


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

    wait_for("Xvfb 1920x1080 on :99", _dpy_ok, timeout_sec=30)

    def _xfce_ok():
        p = run(["wmctrl", "-m"], check=False)
        return p.returncode == 0 and "Xfwm4" in p.stdout

    wait_for("Xfwm4 window manager", _xfce_ok, timeout_sec=30)
    print("OK  Xvfb DISPLAY=:99 1920x1080x24 + Xfwm4 desktop running")


def check_vnc_and_novnc() -> None:
    def _vnc_banner():
        with socket.create_connection(("127.0.0.1", 5900), timeout=3) as s:
            s.settimeout(3)
            banner = s.recv(12)
            return banner.startswith(b"RFB ")

    wait_for("x11vnc RFB banner on :5900", _vnc_banner, timeout_sec=20)

    def _novnc_http():
        with urllib.request.urlopen("http://127.0.0.1:6080/vnc.html", timeout=5) as resp:
            body = resp.read(2048).decode("utf-8", errors="ignore")
            return resp.status == 200 and ("noVNC" in body or "RFB" in body or "<html" in body.lower())

    wait_for("noVNC HTTP 200 on :6080", _novnc_http, timeout_sec=20)
    print("OK  x11vnc :5900 (RFB) + noVNC :6080 (HTTP 200)")


def check_automation_tools() -> None:
    for tool in ("xdotool", "scrot", "maim", "wmctrl", "xclip"):
        assert shutil.which(tool), f"Missing required automation binary: {tool}"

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

    run(["xdotool", "mousemove", "500", "350"])
    loc = run(["xdotool", "getmouselocation"]).stdout
    assert "x:500 y:350" in loc, f"Unexpected xdotool location: {loc}"

    # Clipboard round-trip test (xclip stays alive to serve X11 selection; run detached)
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
    print("OK  scrot + maim + pyautogui (1920x1080) + xdotool + wmctrl + xclip")


def check_atspi() -> None:
    # Run as non-root `user` (desktop session owner) so pyatspi walks the live desktop tree.
    py_code = (
        "import pyatspi; "
        "d = pyatspi.Registry.getDesktop(0); "
        "apps = [a.name for a in d if a is not None]; "
        "print('ATSPI_APPS=' + ','.join(apps)); "
        "assert len(apps) >= 1, f'No AT-SPI2 apps found: {apps}'"
    )

    def _atspi_ok():
        cmd = [
            "su", "-s", "/bin/bash", "user", "-c",
            "export DISPLAY=:99 XDG_RUNTIME_DIR=/run/user/1000 "
            "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus "
            "GTK_MODULES=gail:atk-bridge ACCESSIBILITY_ENABLED=1; "
            f"python3 -c {json.dumps(py_code)}",
        ]
        if os.geteuid() != 0:
            cmd = ["python3", "-c", py_code]
        p = run(cmd, check=False)
        if p.returncode == 0 and "ATSPI_APPS=" in p.stdout:
            return p.stdout.strip()
        return ""

    out = wait_for("AT-SPI2 accessibility tree via pyatspi", _atspi_ok, timeout_sec=25)
    print(f"OK  AT-SPI2 accessibility tree ({out})")


def check_apps_and_chrome_cdp() -> None:
    app_checks = {
        "google-chrome-stable": ["/usr/bin/google-chrome-stable", "--version"],
        "libreoffice": ["soffice", "--version"],
        "vscode": ["su", "-s", "/bin/bash", "user", "-c", "/usr/bin/code --version --no-sandbox"],
        "gimp": ["gimp", "--version"],
        "vlc": ["su", "-s", "/bin/bash", "user", "-c", "vlc --version"],
        "thunderbird": ["thunderbird", "--version"],
    }
    if os.geteuid() != 0:
        app_checks["vscode"] = ["/usr/bin/code", "--version", "--no-sandbox"]
        app_checks["vlc"] = ["vlc", "--version"]

    for name, cmd in app_checks.items():
        p = run(cmd, timeout=30)
        first_line = (p.stdout or p.stderr).strip().splitlines()[0] if (p.stdout or p.stderr).strip() else ""
        assert first_line, f"{name} returned empty version output"
        print(f"OK  app {name}: {first_line}")

    # Verify LibreOffice Calc, Writer, Impress packages are installed
    for bin_name in ("localc", "lowriter", "loimpress"):
        assert shutil.which(bin_name), f"Missing LibreOffice launcher: {bin_name}"

    # Smoke-test Chrome remote debugging on port 9222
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
    check_vnc_and_novnc()
    check_automation_tools()
    check_atspi()
    check_apps_and_chrome_cdp()
    print("DESKTOP_CUA_VERIFY_OK")


if __name__ == "__main__":
    main()
