#!/usr/bin/env python3
"""corevelos-t3code — lifecycle and pairing helper for T3 Code inside a Corevelos sandbox.

T3 Code (https://t3.codes) is a self-hosted control plane for coding agents. This
helper owns only the guest-side ergonomics: starting the upstream `t3 serve`
process with a clean workspace, wiring the Corevelos Managed AI Gateway into the
OpenCode provider through process environment variables (the API key is never
written to disk), minting pairing links against a root origin, and reporting or
stopping the server.

The helper never wraps or replaces T3 Code's own API, web client, CLI, or data.
Everything it does can be inspected with `t3`, `opencode`, and standard tools.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import quote, urlparse

T3_VERSION = "0.1.18"
HELPER_USER_AGENT = f"corevelos-t3code/{T3_VERSION}"
DEFAULT_PORT = 3773
DEFAULT_WORKSPACE = "/workspace"
DEFAULT_AI_BASE_URL = "https://api.corevelos.com/api/v1/ai/v1"
AI_KEY_ENV = "COREVELOS_AI_API_KEY"
AI_BASE_ENV = "COREVELOS_AI_BASE_URL"
AI_MODEL_ENV = "COREVELOS_AI_MODEL"
PUBLIC_URL_ENVS = ("COREVELOS_T3_PUBLIC_URL", "T3CODE_PUBLIC_URL")
SETTINGS_SEED = {
    "providerInstances": {
        "opencode": {"driver": "opencode", "enabled": True},
    }
}

_TOKEN_RE = re.compile(r"(token=|credential[\"']?\s*[:=]\s*[\"']?)([A-Za-z0-9._~-]{6,})")
_API_KEY_RE = re.compile(r"\bcv[a-z]?_[A-Za-z0-9_]{8,}")
_BEARER_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE)


def mask(text: str) -> str:
    text = _TOKEN_RE.sub(lambda m: m.group(1) + "***", text)
    text = _BEARER_RE.sub(lambda m: m.group(1) + "***", text)
    return _API_KEY_RE.sub("cv_***", text)


def t3_home() -> str:
    return os.environ.get("T3CODE_HOME") or os.path.expanduser("~/.t3")


def state_dir() -> str:
    return os.environ.get("COREVELOS_T3_STATE_DIR") or "/var/log/t3code"


def log_file() -> str:
    return os.path.join(state_dir(), "server.log")


def ai_summary_file() -> str:
    return os.path.join(t3_home(), "corevelos-ai.json")


def t3_bin() -> str:
    override = os.environ.get("COREVELOS_T3_BIN")
    if override:
        return override
    candidate = os.path.join(t3_home(), "runtime", "versions", T3_VERSION, "t3")
    if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
        return candidate
    found = shutil.which("t3")
    if found:
        return found
    return candidate


def write_json_private(path: str, data: object) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=2)
        handle.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def read_json(path: str) -> object | None:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None


def read_runtime() -> dict | None:
    data = read_json(os.path.join(t3_home(), "userdata", "server-runtime.json"))
    return data if isinstance(data, dict) else None


def pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def pid_cmdline(pid: int) -> str:
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as handle:
            return handle.read().replace(b"\x00", b" ").decode("utf-8", "replace").strip()
    except OSError:
        return ""


def server_pid(runtime: dict | None) -> int | None:
    if not runtime:
        return None
    try:
        pid = int(runtime.get("pid", 0))
    except (TypeError, ValueError):
        return None
    if not pid_alive(pid):
        return None
    cmdline = pid_cmdline(pid)
    if cmdline == "":
        # /proc may be unreadable for a non-child process only when it is gone.
        return None
    argv0 = cmdline.split(" ", 1)[0]
    if os.path.basename(argv0) != "t3":
        return None
    return pid


def http_session(port: int, timeout: float = 2.0) -> dict | None:
    url = f"http://127.0.0.1:{port}/api/auth/session"
    request = urllib.request.Request(url, headers={"Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            if response.status != 200:
                return None
            payload = json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError):
        return None
    if not isinstance(payload, dict) or "auth" not in payload:
        # Unknown JSON (SPA fallback or another service) is not the T3 API.
        return None
    return payload


def server_health(runtime: dict | None) -> tuple[int | None, dict | None]:
    pid = server_pid(runtime)
    if pid is None or runtime is None:
        return None, None
    try:
        port = int(runtime.get("port", 0))
    except (TypeError, ValueError):
        return None, None
    if port <= 0:
        return None, None
    return pid, http_session(port)


def parse_json_output(text: str) -> dict:
    text = text.strip()
    try:
        parsed = json.loads(text)
    except ValueError:
        start = text.find("{")
        if start < 0:
            raise ValueError("no JSON object in output") from None
        parsed, _ = json.JSONDecoder().raw_decode(text[start:])
    if not isinstance(parsed, dict):
        raise ValueError("expected a JSON object")
    return parsed


def validate_base_url(raw: str) -> str:
    """Validate a T3 pairing root origin (no path — T3 clients reject paths)."""
    value = raw.strip().rstrip("/")
    parsed = urlparse(value)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("base URL must be an absolute http(s) origin, e.g. https://3773-<sandbox-id>.sandbox.corevelos.com")
    if parsed.path not in ("", "/") or parsed.params or parsed.query or parsed.fragment:
        raise ValueError("base URL must be a root origin with no path, query, or fragment")
    if parsed.username or parsed.password:
        raise ValueError("base URL must not contain credentials")
    return value


def validate_ai_base_url(raw: str) -> str:
    """Validate an AI gateway base URL (a path such as /api/v1/ai/v1 is expected)."""
    value = raw.strip().rstrip("/")
    parsed = urlparse(value)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("AI base URL must be an absolute http(s) URL ending in /api/v1/ai/v1")
    if parsed.params or parsed.query or parsed.fragment:
        raise ValueError("AI base URL must not contain a query or fragment")
    if parsed.username or parsed.password:
        raise ValueError("AI base URL must not contain credentials")
    return value


def fetch_models(base_url: str, api_key: str, timeout: float = 20.0) -> list[dict]:
    url = base_url.rstrip("/") + "/models"
    # Cloudflare in front of the production gateway rejects Python's default
    # urllib User-Agent with 403 (error 1010); identify the helper explicitly.
    request = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Accept": "application/json",
            "User-Agent": HELPER_USER_AGENT,
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"model catalog request returned HTTP {exc.code}") from None
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", exc)
        raise RuntimeError(f"model catalog request failed: {mask(str(reason))[:160]}") from None
    except (OSError, ValueError) as exc:
        raise RuntimeError(f"model catalog request failed: {type(exc).__name__}") from None
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, list):
        raise RuntimeError("model catalog response did not contain a data list")
    models = [item for item in data if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"]]
    if not models:
        raise RuntimeError("model catalog is empty for this API key")
    return models


def build_opencode_config(base_url: str, models: list[dict], requested_model: str | None = None) -> tuple[dict, str, list[str]]:
    model_map: dict[str, dict] = {}
    for model in models:
        model_id = str(model.get("id"))
        context = model.get("context_length") or model.get("context_tokens") or 128000
        output = model.get("max_output_tokens") or model.get("maxTokens") or 8192
        entry: dict = {
            "name": str(model.get("name") or model_id),
            "limit": {"context": int(context), "output": int(output)},
        }
        model_map[model_id] = entry
    if not model_map:
        raise ValueError("model catalog is empty")
    ids = list(model_map)
    wanted = requested_model.strip() if requested_model else ""
    if wanted.startswith("corevelos/"):
        wanted = wanted.split("/", 1)[1]
    chosen = wanted if wanted in model_map else ids[0]
    if wanted and wanted not in model_map:
        print(
            f"warning: requested model {wanted!r} is not in the catalog; using {chosen!r} (available: {', '.join(ids)})",
            file=sys.stderr,
        )
    config = {
        "$schema": "https://opencode.ai/config.json",
        "autoupdate": False,
        "snapshot": False,
        "share": "disabled",
        "lsp": False,
        "formatter": False,
        "compaction": {"auto": True, "prune": True},
        "enabled_providers": ["corevelos"],
        "model": f"corevelos/{chosen}",
        "small_model": f"corevelos/{chosen}",
        "provider": {
            "corevelos": {
                "npm": "@ai-sdk/openai-compatible",
                "name": "Corevelos Managed AI",
                "options": {
                    "baseURL": base_url.rstrip("/"),
                    "apiKey": "{env:" + AI_KEY_ENV + "}",
                },
                "models": model_map,
            }
        },
    }
    return config, chosen, ids


def mask_log_tail(lines: int = 30) -> str:
    path = log_file()
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            content = handle.readlines()
    except OSError:
        return "(no log file yet)"
    return mask("".join(content[-lines:])).rstrip()


def ensure_settings_seed() -> None:
    path = os.path.join(t3_home(), "userdata", "settings.json")
    if not os.path.exists(path):
        write_json_private(path, SETTINGS_SEED)


def ensure_project(workspace: str) -> str:
    """Register the workspace as a T3 project so `t3 thread start /workspace …` works.

    T3's own T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD did not fire under headless
    `t3 serve` in the sandbox (observed 2026-12-27), so the helper performs the
    documented `t3 project add <path>` once the server is answering. Repeating
    it is safe: an existing project is reported as already registered.
    """
    env = os.environ.copy()
    env["T3CODE_HOME"] = t3_home()
    last = ""
    for _ in range(5):
        try:
            result = subprocess.run(
                [t3_bin(), "project", "add", workspace],
                capture_output=True,
                text=True,
                timeout=30,
                env=env,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            last = mask(str(exc))
            time.sleep(1)
            continue
        combined = (result.stdout or "") + (result.stderr or "")
        if result.returncode == 0:
            return "registered"
        if "already exist" in combined.lower():
            return "already registered"
        last = mask(combined.strip())[:200]
        time.sleep(1)
    return f"warning: could not register workspace project ({last or 'unknown error'})"


def cmd_start(args: argparse.Namespace) -> int:
    home = t3_home()
    port = args.port if args.port is not None else int(os.environ.get("T3CODE_PORT", DEFAULT_PORT))
    workspace = os.path.abspath(args.workspace or os.environ.get("T3CODE_WORKSPACE", DEFAULT_WORKSPACE))
    os.makedirs(workspace, exist_ok=True)
    os.makedirs(state_dir(), mode=0o700, exist_ok=True)
    os.chmod(state_dir(), 0o700)
    os.makedirs(home, mode=0o700, exist_ok=True)
    os.chmod(home, 0o700)

    runtime = read_runtime()
    pid, session = server_health(runtime)
    if pid is not None and session is not None:
        rt_port = int(runtime.get("port", port)) if runtime else port
        print(f"T3 Code is already running (pid {pid}, port {rt_port}).")
        print(f"  Project:   {workspace} ({ensure_project(workspace)})")
        print("Run `corevelos-t3code pair --base-url <root-origin>` to mint a pairing link.")
        return 0
    if pid is not None and session is None:
        # Process exists but the API is not answering: never start a second owner.
        for _ in range(10):
            time.sleep(0.5)
            _, session = server_health(runtime)
            if session is not None:
                print(f"T3 Code is already running (pid {pid}).")
                return 0
        print(
            f"error: T3 Code process {pid} exists but its API is not answering; run `corevelos-t3code stop` first",
            file=sys.stderr,
        )
        return 1

    if not os.path.isfile(t3_bin()) or not os.access(t3_bin(), os.X_OK):
        print(f"error: t3 binary not found at {t3_bin()}", file=sys.stderr)
        return 127

    ensure_settings_seed()

    child_env = os.environ.copy()
    child_env["T3CODE_HOME"] = home
    child_env["T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD"] = "true"
    child_env["T3CODE_SERVER_BROWSER_SANDBOX"] = "0"
    child_env["T3CODE_TELEMETRY_ENABLED"] = "false"
    child_env["DO_NOT_TRACK"] = "1"
    child_env.setdefault("OPENCODE_DISABLE_AUTOUPDATE", "true")
    child_env.setdefault("OPENCODE_DISABLE_LSP_DOWNLOAD", "true")

    summary: dict | None = None
    cfg_content = os.environ.get("OPENCODE_CONFIG_CONTENT", "").strip()
    if cfg_content:
        summary = {"source": "OPENCODE_CONFIG_CONTENT"}
    elif not args.no_ai and os.environ.get(AI_KEY_ENV, "").strip():
        key = os.environ[AI_KEY_ENV].strip()
        base_url = (os.environ.get(AI_BASE_ENV) or DEFAULT_AI_BASE_URL).strip()
        try:
            base_url = validate_ai_base_url(base_url)
            models = fetch_models(base_url, key)
            config, chosen, ids = build_opencode_config(base_url, models, os.environ.get(AI_MODEL_ENV))
            cfg_content = json.dumps(config, separators=(",", ":"))
            summary = {
                "source": "corevelos-managed-ai",
                "baseUrl": base_url,
                "defaultModel": f"corevelos/{chosen}",
                "models": ids,
                "configuredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
        except Exception as exc:  # noqa: BLE001 - report configuration failure, keep T3 usable
            print(f"warning: Corevelos Managed AI configuration failed ({mask(str(exc))}); starting T3 Code without it", file=sys.stderr)
    elif not args.no_ai and os.environ.get(AI_KEY_ENV, "").strip() == "" and os.environ.get(AI_BASE_ENV):
        print(f"warning: {AI_BASE_ENV} is set but {AI_KEY_ENV} is empty; starting without managed AI", file=sys.stderr)

    if cfg_content:
        child_env["OPENCODE_CONFIG_CONTENT"] = cfg_content

    os.makedirs(os.path.join(home, "userdata"), exist_ok=True)
    os.chmod(os.path.join(home, "userdata"), 0o700)
    if summary is not None:
        write_json_private(ai_summary_file(), summary)
    else:
        try:
            os.unlink(ai_summary_file())
        except FileNotFoundError:
            pass

    argv = [
        t3_bin(),
        "serve",
        "--host",
        "0.0.0.0",
        "--port",
        str(port),
        "--base-dir",
        home,
        "--no-browser",
        "--lan",
        workspace,
    ]
    log_path = log_file()
    fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    os.chmod(log_path, 0o600)
    os.write(fd, f"\n--- corevelos-t3code start {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} ---\n".encode())
    try:
        proc = subprocess.Popen(
            argv,
            cwd=workspace,
            env=child_env,
            stdin=subprocess.DEVNULL,
            stdout=fd,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )
    finally:
        os.close(fd)

    deadline = time.time() + 90
    session = None
    while time.time() < deadline:
        if proc.poll() is not None:
            break
        session = http_session(port, timeout=1.5)
        if session is not None:
            break
        time.sleep(0.5)

    if session is None:
        print("error: T3 Code did not become ready within 90s", file=sys.stderr)
        tail = mask_log_tail(40)
        if tail:
            print(tail, file=sys.stderr)
        return 1

    runtime = read_runtime() or {}
    pid_out = runtime.get("pid", proc.pid)
    project_state = ensure_project(workspace)
    print(f"T3 Code {T3_VERSION} is running (pid {pid_out}, port {port}).")
    print(f"  Workspace: {workspace} (project {project_state})")
    print(f"  Data:      {home}")
    print(f"  Log:       {log_path}")
    if summary and summary.get("source") == "corevelos-managed-ai":
        print(
            f"  AI:        {len(summary.get('models', []))} model(s) via Corevelos Managed AI at {summary.get('baseUrl')} "
            f"(default {summary.get('defaultModel')})"
        )
        print("             (the OpenCode provider reads the API key from the process environment; nothing was written to disk)")
    elif summary:
        print("  AI:        OPENCODE_CONFIG_CONTENT supplied by caller")
    else:
        print("  AI:        not auto-configured (set COREVELOS_AI_API_KEY, or authenticate providers with `opencode auth login`)")
    print("  Pairing:   corevelos-t3code pair --base-url https://<port>-<sandbox-id>.<domain>")
    return 0


def cmd_pair(args: argparse.Namespace) -> int:
    base = args.base_url
    if not base:
        for env_name in PUBLIC_URL_ENVS:
            if os.environ.get(env_name, "").strip():
                base = os.environ[env_name].strip()
                break
    if not base:
        print(
            "error: pass --base-url (or set COREVELOS_T3_PUBLIC_URL) to the root origin that reaches this sandbox,\n"
            "       e.g. https://3773-<sandbox-id>.sandbox.corevelos.com\n"
            "       T3 clients require a root origin; path-prefixed preview URLs are not supported.",
            file=sys.stderr,
        )
        return 2
    try:
        base = validate_base_url(base)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    runtime = read_runtime()
    pid, session = server_health(runtime)
    if pid is None or session is None:
        print("error: T3 Code is not running; run `corevelos-t3code start` first", file=sys.stderr)
        return 1

    ttl = args.ttl or "10m"
    label = args.label or "Corevelos sandbox"
    cmd = [
        t3_bin(),
        "auth",
        "pairing",
        "create",
        "--base-dir",
        t3_home(),
        "--base-url",
        base,
        "--ttl",
        ttl,
        "--label",
        label,
        "--json",
    ]
    env = os.environ.copy()
    env["T3CODE_HOME"] = t3_home()
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=45, env=env)
    except (OSError, subprocess.TimeoutExpired) as exc:
        print(f"error: could not run t3 pairing: {mask(str(exc))}", file=sys.stderr)
        return 1
    if result.returncode != 0:
        detail = mask((result.stderr or result.stdout or "").strip())[:500]
        print(f"error: t3 pairing failed (exit {result.returncode}): {detail}", file=sys.stderr)
        return 1
    try:
        payload = parse_json_output(result.stdout)
    except ValueError:
        print("error: could not parse t3 pairing output", file=sys.stderr)
        return 1
    credential = payload.get("credential") or payload.get("token")
    if not isinstance(credential, str) or not credential:
        print("error: t3 pairing output contained no credential", file=sys.stderr)
        return 1
    pair_url = payload.get("pairUrl")
    if not isinstance(pair_url, str) or not pair_url:
        pair_url = f"{base}/pair#token={credential}"
    app_link = "t3code://pair?pairingUrl=" + quote(pair_url, safe="")
    out = {
        "baseUrl": base,
        "webUrl": base + "/",
        "pairUrl": pair_url,
        "appLink": app_link,
        "token": credential,
        "expiresAt": payload.get("expiresAt"),
        "label": payload.get("label", label),
        "scopes": payload.get("scopes"),
    }
    if args.json:
        print(json.dumps(out, indent=2))
        return 0
    print("T3 Code pairing link (single-use; expires " + str(out["expiresAt"]) + "):")
    print(f"  Web UI:       {out['webUrl']}")
    print(f"  Pairing URL:  {pair_url}")
    print(f"  T3 app link:  {app_link}")
    print("")
    print("Open the pairing URL in a browser on the same origin, or paste it into the T3 Code")
    print("desktop/app client under Settings → Environments → Add environment. Mint a new link")
    print("for each device or retry.")
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    runtime = read_runtime()
    pid, session = server_health(runtime)
    ai = read_json(ai_summary_file())
    out = {
        "running": pid is not None and session is not None,
        "pid": pid,
        "port": int(runtime.get("port", 0)) if runtime else None,
        "serverVersion": runtime.get("serverVersion") if runtime else None,
        "dataDir": t3_home(),
        "logFile": log_file(),
        "ai": ai if isinstance(ai, dict) else None,
        "authenticated": bool(session.get("authenticated")) if isinstance(session, dict) else False,
    }
    if args.json:
        print(json.dumps(out, indent=2))
        return 0
    if not out["running"]:
        print("T3 Code is not running.")
        print(f"Start it with `corevelos-t3code start` (data dir: {t3_home()}).")
        return 0
    print(f"T3 Code {out['serverVersion'] or T3_VERSION} is running (pid {pid}, port {out['port']}).")
    print(f"  Data:      {t3_home()}")
    print(f"  Log:       {log_file()}")
    if isinstance(ai, dict):
        if ai.get("source") == "corevelos-managed-ai":
            print(f"  AI:        Corevelos Managed AI at {ai.get('baseUrl')} — {len(ai.get('models', []))} model(s), default {ai.get('defaultModel')}")
        else:
            print(f"  AI:        {ai.get('source')}")
    else:
        print("  AI:        not auto-configured")
    print(f"  Auth:      {'paired session cookie present' if out['authenticated'] else 'no authenticated caller in this probe (normal: each client has its own session)'}")
    return 0


def cmd_stop(args: argparse.Namespace) -> int:
    runtime = read_runtime()
    pid = server_pid(runtime)
    if pid is None:
        print("T3 Code is not running.")
        return 0
    try:
        pgid = os.getpgid(pid)
    except ProcessLookupError:
        pgid = pid
    group = pgid == pid
    try:
        if group:
            os.killpg(pgid, signal.SIGTERM)
        else:
            os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    deadline = time.time() + 15
    while time.time() < deadline and pid_alive(pid):
        time.sleep(0.25)
    if pid_alive(pid):
        try:
            if group:
                os.killpg(pgid, signal.SIGKILL)
            else:
                os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        for _ in range(20):
            if not pid_alive(pid):
                break
            time.sleep(0.25)
    print(f"T3 Code stopped (pid {pid}).")
    return 0


def cmd_logs(args: argparse.Namespace) -> int:
    path = log_file()
    if not os.path.exists(path):
        print(f"No log file at {path} yet.")
        return 0
    if args.follow:
        os.execvp("tail", ["tail", "-n", str(args.lines), "-f", path])
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            content = handle.readlines()
    except OSError as exc:
        print(f"error: {mask(str(exc))}", file=sys.stderr)
        return 1
    sys.stdout.write(mask("".join(content[-args.lines :])))
    return 0


def cmd_render_config(args: argparse.Namespace) -> int:
    with open(args.models_file, "r", encoding="utf-8") as handle:
        raw = json.load(handle)
    if isinstance(raw, dict) and isinstance(raw.get("data"), list):
        models = raw["data"]
    elif isinstance(raw, list):
        models = raw
    else:
        print("error: fixture must be a model list or an OpenAI-style {data:[...]} object", file=sys.stderr)
        return 2
    models = [item for item in models if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"]]
    try:
        base = validate_ai_base_url(args.base_url)
        config, chosen, ids = build_opencode_config(base, models, args.model)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps({"config": config, "defaultModel": f"corevelos/{chosen}", "models": ids}, indent=2))
    else:
        print(json.dumps(config, separators=(",", ":")))
    return 0


def cmd_version(args: argparse.Namespace) -> int:
    print(f"corevelos-t3code helper for T3 Code {T3_VERSION}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="corevelos-t3code",
        description="Start, pair, inspect, and stop T3 Code inside this Corevelos sandbox.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    start = sub.add_parser("start", help="start the T3 Code server in the background")
    start.add_argument("--port", type=int, default=None, help=f"HTTP/WebSocket port (default {DEFAULT_PORT}, env T3CODE_PORT)")
    start.add_argument("--workspace", default=None, help=f"workspace directory (default {DEFAULT_WORKSPACE}, env T3CODE_WORKSPACE)")
    start.add_argument("--no-ai", action="store_true", help="do not build an OpenCode provider config from COREVELOS_AI_API_KEY")
    start.set_defaults(func=cmd_start)

    pair = sub.add_parser("pair", help="mint a single-use pairing URL and T3 app link")
    pair.add_argument("--base-url", default=None, help="root origin that reaches this sandbox (env COREVELOS_T3_PUBLIC_URL)")
    pair.add_argument("--ttl", default="10m", help="pairing credential lifetime (default 10m)")
    pair.add_argument("--label", default="Corevelos sandbox", help="label shown in T3 Code after pairing")
    pair.add_argument("--json", action="store_true", help="print machine-readable JSON")
    pair.set_defaults(func=cmd_pair)

    status = sub.add_parser("status", help="show whether T3 Code is running and how AI is configured")
    status.add_argument("--json", action="store_true", help="print machine-readable JSON")
    status.set_defaults(func=cmd_status)

    stop = sub.add_parser("stop", help="stop the T3 Code server")
    stop.set_defaults(func=cmd_stop)

    logs = sub.add_parser("logs", help="show the T3 Code server log (credential-like values masked)")
    logs.add_argument("-n", "--lines", type=int, default=80, help="number of trailing lines (default 80)")
    logs.add_argument("-f", "--follow", action="store_true", help="follow the log")
    logs.set_defaults(func=cmd_logs)

    render = sub.add_parser("render-config", help="render the OpenCode provider config from a model catalog fixture")
    render.add_argument("models_file", help="path to a models JSON fixture")
    render.add_argument("--base-url", default=DEFAULT_AI_BASE_URL, help="AI gateway base URL")
    render.add_argument("--model", default=None, help="preferred default model id")
    render.add_argument("--json", action="store_true", help="wrap config with metadata")
    render.set_defaults(func=cmd_render_config)

    version = sub.add_parser("version", help="print helper/T3 version")
    version.set_defaults(func=cmd_version)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
