#!/usr/bin/env python3
"""Rigorous headless acceptance test for the Corevelos Velos (OpenCode) MicroVM.

Modes:
  --prepare   Run during `docker build` to initialize clean SQLite storage,
              verify baked assets/config/auth/skills, and compact the DB.
  (default)   Run in CI/runtime verification: toolchain, SHA-256 asset checks,
              plugin lock checks, clean cold-start server + auth + config +
              skill discovery + live isolated mock-LLM end-to-end turn + RSS cap.
  --airgapped Same full verification under `--network=none --cpus=1 --memory=2g`,
              also checking `envd` (:49983/health -> 204).
"""
import base64
import hashlib
import http.server
import json
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

PREPARE = '--prepare' in sys.argv
AIRGAPPED = '--airgapped' in sys.argv

ROOT = Path('/opt/corevelos/velos')
MANIFEST = json.loads((ROOT / 'manifest.json').read_text(encoding='utf-8'))
OPENCODE_VERSION = MANIFEST['opencode']
SERVER_ENV = MANIFEST.get('serverEnv', {
    'HOME': '/root',
    'OPENCODE_DISABLE_AUTOUPDATE': 'true',
    'OPENCODE_DISABLE_MODELS_FETCH': 'true',
})


def read_peak_rss_mib(pid: int) -> float:
    try:
        for line in Path(f'/proc/{pid}/status').read_text(encoding='utf-8').splitlines():
            if line.startswith('VmHWM:'):
                kb = int(line.split()[1])
                return round(kb / 1024.0, 1)
    except OSError:
        pass
    return 0.0


def verify_static_layout() -> None:
    # 1. Pinned OpenCode binary & essential developer/control-plane toolchain
    ver = subprocess.check_output(['opencode', '--version'], timeout=20).decode().strip()
    assert ver == OPENCODE_VERSION, f'Expected opencode {OPENCODE_VERSION}, got {ver}'

    required_bins = (
        'opencode', 'python3', 'uv', 'uvx', 'node', 'npm', 'pnpm',
        'git', 'rg', 'fd', 'jq', 'curl', 'pgrep', 'pkill', 'sqlite3', 'bwrap', 'tmux',
    )
    for binary in required_bins:
        assert shutil.which(binary) is not None, f'Missing required binary: {binary}'

    node_ver = subprocess.check_output(['node', '--version'], timeout=10).decode().strip()
    assert node_ver.startswith('v24.'), f'Expected Node 24 LTS, got {node_ver}'

    # 2. Exact SHA-256 verification of every baked Velos skill, reference, script & AGENTS.md
    for item in MANIFEST['files']:
        path = Path(item['path'])
        assert path.is_file(), f'Missing baked file: {path}'
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        assert actual == item['sha256'], f'SHA-256 mismatch for {path}'

    expected_skills = sorted(
        item['path']
        for item in MANIFEST['files']
        if item['path'].startswith('/workspace/.opencode/skills/') and item['path'].endswith('/SKILL.md')
    )
    skill_files = sorted(str(p) for p in Path('/workspace/.opencode/skills').glob('*/SKILL.md'))
    assert len(expected_skills) >= 7 and skill_files == expected_skills, (
        f'Expected {len(expected_skills)} baked corevelos skills ({expected_skills}), got {skill_files}'
    )

    # 3. Clean-image security invariants: zero runtime configs or credentials baked
    assert not Path('/workspace/opencode.json').exists(), 'Runtime config must not be baked into /workspace'
    assert not Path('/root/.local/share/opencode/auth.json').exists(), 'Provider auth must not be baked'

    # 4. Pre-installed locked @opencode-ai/plugin in both discovery directories
    for directory in (Path('/root/.config/opencode'), Path('/workspace/.opencode')):
        for name in ('package.json', 'package-lock.json'):
            assert (directory / name).read_bytes() == (ROOT / 'dependencies' / name).read_bytes(), (
                f'Dependency manifest mismatch in {directory}/{name}'
            )
        plugin_pkg = json.loads((directory / 'node_modules/@opencode-ai/plugin/package.json').read_text())
        assert plugin_pkg['version'] == OPENCODE_VERSION, (
            f'Expected @opencode-ai/plugin {OPENCODE_VERSION} in {directory}, got {plugin_pkg["version"]}'
        )


def make_clean_env(password: str, home_override: str | None = None) -> dict[str, str]:
    env = dict(os.environ)
    for k, v in SERVER_ENV.items():
        env[k] = str(v)
    if home_override is not None:
        env['HOME'] = home_override
        env['XDG_CONFIG_HOME'] = os.path.join(home_override, '.config')
        env['XDG_DATA_HOME'] = os.path.join(home_override, '.local', 'share')
        env['XDG_CACHE_HOME'] = os.path.join(home_override, '.cache')
    env['OPENCODE_SERVER_PASSWORD'] = password
    for name in ('COREVELOS_AI_TOKEN', 'COREVELOS_MCP_TOKEN', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_CONFIG'):
        env.pop(name, None)
    return env


def http_json(port: int, path: str, auth: str | None, method: str = 'GET', body=None, timeout: float = 10):
    headers = {}
    if auth is not None:
        headers['Authorization'] = auth
    data = None
    if body is not None:
        headers['Content-Type'] = 'application/json'
        data = json.dumps(body).encode('utf-8')
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read(4 * 1024 * 1024 + 1)
        assert len(raw) <= 4 * 1024 * 1024, f'Oversized response on {path}'
        if resp.status == 204 or not raw:
            return None
        return json.loads(raw)


def wait_for_health(proc: subprocess.Popen, port: int, auth: str, deadline_s: float = 45.0) -> int:
    started = time.monotonic()
    deadline = started + deadline_s
    while True:
        try:
            health = http_json(port, '/global/health', auth, timeout=5)
            assert health and health.get('healthy') is True and health.get('version') == OPENCODE_VERSION, (
                f'Unexpected health payload: {health}'
            )
            return round((time.monotonic() - started) * 1000)
        except (OSError, urllib.error.URLError):
            if proc.poll() is not None or time.monotonic() >= deadline:
                raise RuntimeError(f'OpenCode health readiness failed (exit={proc.poll()})')
            time.sleep(0.1)


def verify_baked_server() -> dict:
    password = secrets.token_urlsafe(32)
    auth = 'Basic ' + base64.b64encode(('opencode:' + password).encode()).decode()
    env = make_clean_env(password)
    port = 4096
    started = time.monotonic()
    log_path = Path('/tmp/opencode-template-verify.log')
    peak_rss_mib = 0.0

    with log_path.open('w', encoding='utf-8') as log:
        proc = subprocess.Popen(
            ['opencode', 'serve', '--port', str(port), '--hostname', '127.0.0.1'],
            cwd='/workspace',
            env=env,
            stdout=log,
            stderr=log,
        )
        try:
            healthy_ms = wait_for_health(proc, port, auth)

            # Unauthenticated request MUST fail with 401
            try:
                http_json(port, '/global/health', None, timeout=5)
                raise AssertionError('Unauthenticated /global/health succeeded')
            except urllib.error.HTTPError as err:
                assert err.code == 401, f'Expected 401 unauthenticated, got {err.code}'

            config = http_json(port, '/config', auth, timeout=60 if PREPARE else 15)
            assert config['permission'] in ('allow', {'*': 'allow'}), f'Bad permission: {config.get("permission")}'
            assert config['agent']['velos']['permission'] in ('allow', {'*': 'allow'}), 'Bad velos permission'
            assert config['default_agent'] == 'velos', f'Bad default_agent: {config.get("default_agent")}'
            assert config['share'] == 'disabled', f'Bad share: {config.get("share")}'
            assert config['autoupdate'] is False and config['snapshot'] is False, 'Bad autoupdate/snapshot'
            assert config.get('lsp') is False, f'Expected lsp=False for 1vCPU/2GiB efficiency, got {config.get("lsp")}'
            assert config.get('formatter') is False, f'Expected formatter=False, got {config.get("formatter")}'
            compaction = config.get('compaction') or {}
            assert compaction.get('auto') is True and compaction.get('prune') is True, (
                f'Expected compaction auto+prune, got {compaction}'
            )
            assert not config.get('mcp'), 'Live MCP config must not be baked'
            assert http_json(port, '/session', auth, timeout=10) == [], 'Template contains stale sessions'

            skills = http_json(port, '/skill', auth, timeout=15)
            expected = {p.parent.name for p in Path('/workspace/.opencode/skills').glob('*/SKILL.md')} | {'customize-opencode'}
            discovered = {item['name'] for item in skills}
            assert len(skills) == len(expected) and discovered == expected, (
                f'Skill discovery mismatch: expected={sorted(expected)} got={sorted(discovered)}'
            )
            ready_ms = round((time.monotonic() - started) * 1000)
            peak_rss_mib = read_peak_rss_mib(proc.pid)
        except Exception:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            sys.stderr.write('--- opencode verify log ---\n')
            sys.stderr.write(log_path.read_text(encoding='utf-8', errors='replace')[-4000:] + '\n')
            raise
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)

    # Verify clean SQLite database integrity & zero persisted user rows
    db = Path('/root/.local/share/opencode/opencode.db')
    assert db.exists(), 'OpenCode SQLite database was not initialized'
    if PREPARE:
        with sqlite3.connect(str(db)) as conn:
            conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
            conn.execute('VACUUM')
        for suffix in ('-wal', '-shm'):
            Path(str(db) + suffix).unlink(missing_ok=True)
        log_path.unlink(missing_ok=True)

    with sqlite3.connect('file:' + str(db) + '?mode=ro', uri=True) as conn:
        assert conn.execute('PRAGMA quick_check').fetchone()[0] == 'ok', 'SQLite quick_check failed'
        for table in ('session', 'message', 'part'):
            count = conn.execute(f'SELECT count(*) FROM "{table}"').fetchone()[0]
            assert count == 0, f'Expected 0 rows in {table}, found {count}'

    return {'healthMs': healthy_ms, 'readyMs': ready_ms, 'skills': len(skills), 'peakRssMib': peak_rss_mib}


def verify_isolated_e2e_turn() -> dict:
    """Exercise the full Velos OpencodeClient HTTP + SSE wire protocol against a
    local mock OpenAI-compatible server in an isolated temp HOME/workspace so the
    baked template filesystem and SQLite DB remain completely clean."""
    mock_calls = []

    class MockOpenAiHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_POST(self):
            length = int(self.headers.get('Content-Length', '0'))
            raw = self.rfile.read(length) if length > 0 else b'{}'
            payload = json.loads(raw.decode('utf-8'))
            mock_calls.append({'path': self.path, 'auth': self.headers.get('Authorization'), 'model': payload.get('model')})
            if payload.get('stream'):
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.send_header('Cache-Control', 'no-cache')
                self.end_headers()
                chunks = [
                    {
                        'id': 'chatcmpl-velos-verify',
                        'object': 'chat.completion.chunk',
                        'created': int(time.time()),
                        'model': payload.get('model', 'muse-ember-1.1'),
                        'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': 'VELOS_E2E_OK'}, 'finish_reason': None}],
                    },
                    {
                        'id': 'chatcmpl-velos-verify',
                        'object': 'chat.completion.chunk',
                        'created': int(time.time()),
                        'model': payload.get('model', 'muse-ember-1.1'),
                        'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}],
                        'usage': {'prompt_tokens': 32, 'completion_tokens': 4, 'total_tokens': 36},
                    },
                ]
                for chunk in chunks:
                    self.wfile.write(f'data: {json.dumps(chunk)}\n\n'.encode('utf-8'))
                self.wfile.write(b'data: [DONE]\n\n')
                self.wfile.flush()
            else:
                body = json.dumps({
                    'id': 'chatcmpl-velos-verify',
                    'object': 'chat.completion',
                    'created': int(time.time()),
                    'model': payload.get('model', 'muse-ember-1.1'),
                    'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': 'VELOS_E2E_OK'}, 'finish_reason': 'stop'}],
                    'usage': {'prompt_tokens': 32, 'completion_tokens': 4, 'total_tokens': 36},
                }).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

    mock_server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), MockOpenAiHandler)
    mock_port = mock_server.server_address[1]
    mock_thread = threading.Thread(target=mock_server.serve_forever, daemon=True)
    mock_thread.start()

    with tempfile.TemporaryDirectory(prefix='velos-e2e-') as tmp:
        tmp_path = Path(tmp)
        tmp_home = tmp_path / 'home'
        tmp_ws = tmp_path / 'workspace'
        shutil.copytree('/root/.config/opencode', tmp_home / '.config/opencode', symlinks=True)
        shutil.copytree('/root/.local/share/opencode', tmp_home / '.local/share/opencode', symlinks=True)
        shutil.copytree('/workspace', tmp_ws, symlinks=True)

        runtime_defaults = MANIFEST['runtimeDefaults']
        ai_token = 'velos-e2e-token-' + secrets.token_hex(8)
        opencode_cfg = {
            '$schema': 'https://opencode.ai/config.json',
            **runtime_defaults,
            'enabled_providers': ['corevelos'],
            'model': 'corevelos/muse-ember-1.1',
            'small_model': 'corevelos/muse-ember-1.1',
            'agent': {
                'velos': {
                    **runtime_defaults['agent']['velos'],
                    'description': 'Velos Agent',
                    'mode': 'primary',
                    'model': 'corevelos/muse-ember-1.1',
                    'prompt': 'You are Velos Agent. Reply concisely.',
                }
            },
            'provider': {
                'corevelos': {
                    'npm': '@ai-sdk/openai-compatible',
                    'name': 'Corevelos',
                    'options': {
                        'baseURL': f'http://127.0.0.1:{mock_port}/v1',
                        'apiKey': '{env:COREVELOS_AI_TOKEN}',
                    },
                    'models': {
                        'muse-ember-1.1': {
                            'name': 'Muse Ember 1.1',
                            'reasoning': True,
                            'options': {'reasoning_effort': 'max'},
                            'limit': {'context': 1000000, 'output': 16384},
                        }
                    },
                }
            },
        }
        (tmp_ws / 'opencode.json').write_text(json.dumps(opencode_cfg), encoding='utf-8')

        password = secrets.token_urlsafe(32)
        auth = 'Basic ' + base64.b64encode(('opencode:' + password).encode()).decode()
        env = make_clean_env(password, home_override=str(tmp_home))
        env['COREVELOS_AI_TOKEN'] = ai_token
        env['OPENCODE_CONFIG_CONTENT'] = json.dumps({**runtime_defaults, 'enabled_providers': ['corevelos']})

        port = 14097
        log_path = tmp_path / 'e2e.log'
        started = time.monotonic()
        with log_path.open('w', encoding='utf-8') as log:
            proc = subprocess.Popen(
                ['opencode', 'serve', '--port', str(port), '--hostname', '127.0.0.1'],
                cwd=str(tmp_ws),
                env=env,
                stdout=log,
                stderr=log,
            )
            try:
                wait_for_health(proc, port, auth)

                # Mirror OpencodeClient.prepareRuntime()
                providers = http_json(port, '/provider', auth, timeout=20)
                assert any(
                    p.get('id') == 'corevelos' and 'muse-ember-1.1' in (p.get('models') or {})
                    for p in providers.get('all', [])
                ), f'corevelos/muse-ember-1.1 missing from /provider: {providers.get("all", [])[:3]}'

                q = urllib.parse.urlencode({'provider': 'corevelos', 'model': 'muse-ember-1.1'})
                tools = http_json(port, f'/experimental/tool?{q}', auth, timeout=20)
                assert isinstance(tools, list) and len(tools) > 0, 'Expected initialized tool schemas'

                # Mirror OpencodeClient.openEventStream() — verify authenticated SSE endpoint
                sse_req = urllib.request.Request(
                    f'http://127.0.0.1:{port}/event',
                    headers={'Authorization': auth, 'Accept': 'text/event-stream'},
                )
                with urllib.request.urlopen(sse_req, timeout=10) as sse_resp:
                    assert sse_resp.status == 200, f'Expected 200 on /event, got {sse_resp.status}'
                    ctype = sse_resp.headers.get('Content-Type', '')
                    assert 'text/event-stream' in ctype, f'Unexpected /event Content-Type: {ctype}'

                # Mirror OpencodeClient.createSession() + ensureSessionPermissions()
                session = http_json(
                    port,
                    '/session',
                    auth,
                    method='POST',
                    body={'title': 'velos-e2e', 'permission': [{'permission': '*', 'pattern': '*', 'action': 'allow'}]},
                    timeout=15,
                )
                sid = session['id']
                fetched = http_json(port, f'/session/{urllib.parse.quote(sid, safe="")}', auth, timeout=10)
                assert fetched['id'] == sid

                # Mirror OpencodeClient.promptAsync() + inspectRuntime()
                http_json(
                    port,
                    f'/session/{urllib.parse.quote(sid, safe="")}/prompt_async',
                    auth,
                    method='POST',
                    body={
                        'agent': 'velos',
                        'model': {'providerID': 'corevelos', 'modelID': 'muse-ember-1.1'},
                        'parts': [{'type': 'text', 'text': 'Say VELOS_E2E_OK'}],
                    },
                    timeout=15,
                )

                # Wait for turn completion via /session/status & /session/:id/message?limit=2
                deadline = time.monotonic() + 30.0
                assistant_text = ''
                while time.monotonic() < deadline:
                    statuses = http_json(port, '/session/status', auth, timeout=10)
                    msgs = http_json(port, f'/session/{urllib.parse.quote(sid, safe="")}/message?limit=2', auth, timeout=10)
                    perms = http_json(port, '/permission', auth, timeout=10)
                    questions = http_json(port, '/question', auth, timeout=10)
                    assert isinstance(perms, list) and isinstance(questions, list)
                    for m in msgs:
                        if m.get('info', {}).get('role') == 'assistant':
                            for part in m.get('parts', []):
                                if part.get('type') == 'text' and part.get('text'):
                                    assistant_text += part['text']
                    if 'VELOS_E2E_OK' in assistant_text and statuses.get(sid, {}).get('type', 'idle') == 'idle':
                        break
                    time.sleep(0.2)

                assert 'VELOS_E2E_OK' in assistant_text, (
                    f'Expected VELOS_E2E_OK reply from mock LLM, got {assistant_text!r} (mockCalls={mock_calls})'
                )
                assert len(mock_calls) >= 1 and mock_calls[0]['auth'] == f'Bearer {ai_token}', (
                    f'Mock LLM did not receive substituted COREVELOS_AI_TOKEN: {mock_calls}'
                )
                e2e_rss_mib = read_peak_rss_mib(proc.pid)
                e2e_ms = round((time.monotonic() - started) * 1000)
                assert e2e_rss_mib < 700, f'Peak E2E RSS too high for 2 GiB MicroVM: {e2e_rss_mib} MiB'
                return {'e2eTurnMs': e2e_ms, 'e2ePeakRssMib': e2e_rss_mib}
            except Exception:
                sys.stderr.write('--- opencode e2e log ---\n')
                sys.stderr.write(log_path.read_text(encoding='utf-8', errors='replace')[-4000:] + '\n')
                raise
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=5)
                mock_server.shutdown()
                mock_server.server_close()


def verify_envd_health() -> None:
    deadline = time.monotonic() + 15.0
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen('http://127.0.0.1:49983/health', timeout=2) as resp:
                if resp.status == 204:
                    return
        except (OSError, urllib.error.URLError):
            time.sleep(0.25)
    raise RuntimeError('CubeSandbox envd :49983/health did not return 204')


verify_static_layout()
if AIRGAPPED:
    verify_envd_health()
baked = verify_baked_server()
result = {
    'version': OPENCODE_VERSION,
    'mode': 'prepare' if PREPARE else ('airgapped' if AIRGAPPED else 'verify'),
    **baked,
    'sessions': 0,
    'authenticated': True,
}
if not PREPARE:
    result.update(verify_isolated_e2e_turn())

print('OPENCODE_TEMPLATE_OK ' + json.dumps(result))
