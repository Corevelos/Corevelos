#!/usr/bin/env bash
# Offline capability verification for the Corevelos T3 Code template.
# Runs in a fresh sandbox restored from the committed template. No network,
# no credentials, no model calls: proves the baked binaries, the credential-free
# seed state, the helper's config/URL logic, and the booted SSH overlay.
set -euo pipefail

export HOME=/root
export T3CODE_HOME=/root/.t3

fail() { echo "FAIL: $*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1 || fail "missing binary: $1"; }

for binary in t3 opencode codex node npm pnpm git rg fdfind fd jq tmux bwrap sqlite3 python3 curl websocat sshd ssh scp sftp; do
  have "${binary}"
done

[ "$(t3 --version)" = "t3 v0.1.18" ] || fail "unexpected t3 version: $(t3 --version)"
[ "$(opencode --version)" = "1.19.6" ] || fail "unexpected opencode version: $(opencode --version)"
[ "$(node --version)" = "v24.20.0" ] || fail "unexpected node version: $(node --version)"
[ "$(pnpm --version)" = "10.28.0" ] || fail "unexpected pnpm version: $(pnpm --version)"
[ "$(websocat --version | head -n 1)" = "websocat 1.14.2" ] || fail "unexpected websocat version"
codex --version >/dev/null || fail "codex --version failed"
git --version >/dev/null

# The upstream release bundle must sit in T3's own runtime layout with the
# install-complete marker the official installer writes.
t3_dir=/root/.t3/runtime/versions/0.1.18
test -x "${t3_dir}/t3" || fail "t3 runtime binary missing"
test -d "${t3_dir}/client" || fail "t3 web client assets missing"
[ "$(cat "${t3_dir}/.install-complete")" = "0.1.18" ] || fail "install-complete marker wrong"
[ -x /usr/local/bin/corevelos-t3code ] || fail "corevelos-t3code helper missing"
# Cloudflare in front of the production gateway rejects Python's default
# urllib User-Agent with 403 (error 1010); the helper must identify itself.
grep -q 'User-Agent' /usr/local/bin/corevelos-t3code || fail "helper lacks explicit gateway User-Agent"

# Seed settings: OpenCode provider enabled, no credentials, no runtime state.
python3 - <<'PY' || fail "settings seed invalid"
import json
with open('/root/.t3/userdata/settings.json') as handle:
    settings = json.load(handle)
assert settings['providerInstances']['opencode'] == {'driver': 'opencode', 'enabled': True}
PY
test ! -e /root/.local/share/opencode/auth.json || fail "opencode auth state baked"
test ! -e /root/.t3/userdata/server-runtime.json || fail "T3 server runtime state baked"
test ! -e /root/.t3/corevelos-ai.json || fail "AI summary baked"
test ! -e /opt/corevelos/t3code/corevelos-ai.json
test ! -e /opt/corevelos/t3code/.git
# Workspace contains only the locked OpenCode discovery directory.
[ -z "$(find /workspace -mindepth 1 -maxdepth 1 ! -name .opencode -print -quit)" ] || fail "workspace is not clean"

# Helper version + credential-free config render from a fixture.
corevelos-t3code version | grep -q "0.1.18" || fail "helper version output"
fixture="$(mktemp /tmp/t3code-verify-models.XXXXXX.json)"
printf '%s\n' '{"object":"list","data":[{"id":"model-a","name":"Model A","context_length":131072,"max_output_tokens":8192},{"id":"model-b","name":"Model B","context_length":64000,"max_output_tokens":4096}]}' > "${fixture}"
rendered="$(corevelos-t3code render-config "${fixture}" --base-url https://api.corevelos.com/api/v1/ai/v1 --model model-b)"
rm -f "${fixture}"
python3 - "${rendered}" <<'PY' || fail "render-config output invalid"
import json, sys
config = json.loads(sys.argv[1])
provider = config['provider']['corevelos']
assert provider['npm'] == '@ai-sdk/openai-compatible'
assert provider['options']['baseURL'] == 'https://api.corevelos.com/api/v1/ai/v1'
assert provider['options']['apiKey'] == '{env:COREVELOS_AI_API_KEY}'
assert 'cv_' not in json.dumps(config)
assert config['enabled_providers'] == ['corevelos']
assert config['model'] == 'corevelos/model-b'
assert config['small_model'] == 'corevelos/model-b'
assert set(provider['models']) == {'model-a', 'model-b'}
assert provider['models']['model-a']['limit'] == {'context': 131072, 'output': 8192}
assert provider['models']['model-b']['name'] == 'Model B'
assert config['compaction'] == {'auto': True, 'prune': True}
assert config['lsp'] is False and config['formatter'] is False
PY

# Pairing rejects path-prefixed origins before touching the server.
if corevelos-t3code pair --base-url https://example.invalid/api/v1/preview/sbx/3773 >/dev/null 2>&1; then
  fail "pair accepted a path-prefixed base URL"
fi
if corevelos-t3code pair --base-url https://example.invalid >/dev/null 2>&1; then
  fail "pair succeeded while the server is not running"
fi
status_json="$(corevelos-t3code status --json)"
python3 - "${status_json}" <<'PY' || fail "status --json invalid"
import json, sys
status = json.loads(sys.argv[1])
assert status['running'] is False
assert status['dataDir'] == '/root/.t3'
PY

# OpenCode plugin dependencies are present in both discovery directories.
test -d /root/.config/opencode/node_modules || fail "opencode global dependencies missing"
test -d /workspace/.opencode/node_modules || fail "workspace opencode dependencies missing"

# Booted SSH overlay (sshd :22 loopback, websocat :8081) from the entrypoint wrapper.
bash /opt/corevelos/ssh/verify.sh

echo "T3CODE_TEMPLATE_OK"
