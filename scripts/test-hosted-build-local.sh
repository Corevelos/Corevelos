#!/usr/bin/env bash
# Local end-to-end check of the hosted source-build pipeline.
#
# Runs the same Railpack + BuildKit commands as the builder worker
# (packages/control-plane/deploy/corevelos-hosted-build.py) against a privileged
# moby/buildkit container, for four sample apps:
#   node-express (Railpack), vite-static (Railpack), python-fastapi (Railpack),
#   dockerfile-secret (Dockerfile frontend with RUN --mount=type=secret).
#
# For every app it verifies that:
#   * the build succeeds and the exported image runs and answers HTTP;
#   * a build-time secret is available during the build (hash marker in image);
#   * the secret value (and its base64 form) appears nowhere in the exported image
#     archive: layers, config, or history;
#   * the worker's redacted build log never contains the secret, while plain variables stay readable;
#   * `railpack prepare --env NAME=VALUE` applies RAILPACK_* configuration (custom build command) while keeping secrets out of the plan.
#
# Requirements: docker (no buildx needed), curl, python3, sha256sum, network access.
# Secrets are generated randomly per run; nothing sensitive is stored.
#
# Usage: scripts/test-hosted-build-local.sh [app ...]
#   KEEP_WORKDIR=1 keeps the temporary directory for inspection.
#   BUILDKIT_STATE_VOLUME=<name> reuses a named BuildKit state volume (faster reruns).
set -euo pipefail

BUILDKIT_IMAGE="moby/buildkit:v0.35.2"
RAILPACK_VERSION="0.46.1"
RAILPACK_FRONTEND="ghcr.io/railwayapp/railpack-frontend@sha256:b496b103f716c43992c61bb525411f505942136811c336b30329421a038a59ef"
RAILPACK_SHA_X86_64="3430e5a918f53b8a55aa3a9ee7f8265c1438947ecc587bc7491397cf1d372a60"
RAILPACK_SHA_ARM64="caec7d54b001862d87df480fe6b1d27991bc91910c16dfbc4cb4e65179d355ba"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORKER="$REPO_ROOT/packages/control-plane/deploy/corevelos-hosted-build.py"
APPS=("$@")
[ ${#APPS[@]} -gt 0 ] || APPS=(node-express vite-static python-fastapi dockerfile-secret)

for tool in docker curl python3 sha256sum tar; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 2; }
done

RUN_ID="corevelos-e2e-$$"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/corevelos-hosted-build.XXXXXX")"
CONTAINER="$RUN_ID-buildkitd"
# Set BUILDKIT_STATE_VOLUME to reuse (and keep) a BuildKit cache volume across runs.
STATE_VOLUME="${BUILDKIT_STATE_VOLUME:-$RUN_ID-state}"
RUNNING=()

cleanup() {
  for name in "${RUNNING[@]}"; do docker rm -f "$name" >/dev/null 2>&1 || true; done
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  [ -n "${BUILDKIT_STATE_VOLUME:-}" ] || docker volume rm -f "$STATE_VOLUME" >/dev/null 2>&1 || true
  for app in "${APPS[@]}"; do docker image rm -f "corevelos-e2e-$app:local" >/dev/null 2>&1 || true; done
  if [ "${KEEP_WORKDIR:-0}" = 1 ]; then
    echo "Kept work directory: $WORK"
  else
    # BuildKit may create root-owned files in exported outputs.
    docker run --rm -v "$WORK:/work" --entrypoint sh "$BUILDKIT_IMAGE" -c 'rm -rf /work/*' >/dev/null 2>&1 || true
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT

echo "==> Work directory: $WORK"
case "$(uname -m)" in
  x86_64|amd64) railpack_arch=x86_64; railpack_sum=$RAILPACK_SHA_X86_64 ;;
  aarch64|arm64) railpack_arch=arm64; railpack_sum=$RAILPACK_SHA_ARM64 ;;
  *) echo "Unsupported host architecture: $(uname -m)" >&2; exit 2 ;;
esac
echo "==> Downloading Railpack v$RAILPACK_VERSION ($railpack_arch)"
curl -fsSL --retry 3 -o "$WORK/railpack.tar.gz" \
  "https://github.com/railwayapp/railpack/releases/download/v$RAILPACK_VERSION/railpack-v$RAILPACK_VERSION-$railpack_arch-unknown-linux-musl.tar.gz"
echo "$railpack_sum  $WORK/railpack.tar.gz" | sha256sum -c - >/dev/null
mkdir -p "$WORK/bin"
tar -xzf "$WORK/railpack.tar.gz" -C "$WORK/bin" railpack
"$WORK/bin/railpack" --version

echo "==> Starting $BUILDKIT_IMAGE"
docker run -d --privileged --name "$CONTAINER" -v "$STATE_VOLUME:/var/lib/buildkit" -v "$WORK:$WORK" \
  "$BUILDKIT_IMAGE" --oci-worker-snapshotter=overlayfs --oci-worker-net=bridge >/dev/null
for _ in $(seq 1 30); do
  docker exec "$CONTAINER" buildctl debug workers >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$CONTAINER" buildctl --version

# ---------------------------------------------------------------- sample apps
mkdir -p "$WORK/apps"

mk_node_express() {
  local dir="$WORK/apps/node-express"; mkdir -p "$dir"
  cat >"$dir/package.json" <<'EOF'
{
  "name": "node-express-e2e",
  "version": "1.0.0",
  "private": true,
  "scripts": { "build": "node build.js", "start": "node server.js" },
  "dependencies": { "express": "4.21.2" }
}
EOF
  cat >"$dir/build.js" <<'EOF'
const { createHash } = require('node:crypto')
const { mkdirSync, writeFileSync } = require('node:fs')
const token = process.env.BUILD_TOKEN
if (!token) { console.error('BUILD_TOKEN missing at build time'); process.exit(1) }
console.log('build sees token', token)
console.log('public greeting', process.env.PUBLIC_GREETING)
mkdirSync('dist', { recursive: true })
writeFileSync('dist/secret-hash', createHash('sha256').update(token).digest('hex'))
writeFileSync('dist/public.txt', process.env.PUBLIC_GREETING || 'missing')
EOF
  cat >"$dir/server.js" <<'EOF'
const express = require('express')
const { readFileSync } = require('node:fs')
const app = express()
app.get('/', (_req, res) => res.send('node ok ' + readFileSync('dist/public.txt', 'utf8')))
app.listen(process.env.PORT || 3000, '0.0.0.0')
EOF
}

mk_vite_static() {
  local dir="$WORK/apps/vite-static"; mkdir -p "$dir/scripts"
  cat >"$dir/package.json" <<'EOF'
{
  "name": "vite-static-e2e",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": { "build": "node scripts/check.js && vite build" },
  "devDependencies": { "vite": "6.3.5" }
}
EOF
  cat >"$dir/index.html" <<'EOF'
<!doctype html>
<html><head><title>vite e2e</title></head>
<body><div id="app"></div><script type="module" src="/main.js"></script></body></html>
EOF
  cat >"$dir/main.js" <<'EOF'
document.getElementById('app').textContent = import.meta.env.VITE_GREETING
EOF
  cat >"$dir/scripts/check.js" <<'EOF'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
const token = process.env.BUILD_TOKEN
if (!token) { console.error('BUILD_TOKEN missing at build time'); process.exit(1) }
console.log('vite build sees token', token)
mkdirSync('public', { recursive: true })
writeFileSync('public/secret-hash', createHash('sha256').update(token).digest('hex'))
EOF
}

mk_python_fastapi() {
  local dir="$WORK/apps/python-fastapi"; mkdir -p "$dir"
  cat >"$dir/requirements.txt" <<'EOF'
fastapi==0.115.12
uvicorn==0.34.2
EOF
  cat >"$dir/main.py" <<'EOF'
import os
from fastapi import FastAPI
import uvicorn

app = FastAPI()


@app.get('/')
def root():
    return {'ok': 'python'}


if __name__ == '__main__':
    uvicorn.run(app, host='0.0.0.0', port=int(os.environ.get('PORT', '8000')))
EOF
  cat >"$dir/build_step.py" <<'EOF'
import hashlib, os
token = os.environ['BUILD_TOKEN']
print('build sees token', token)
with open('secret-hash', 'w') as handle:
    handle.write(hashlib.sha256(token.encode()).hexdigest())
EOF
}

mk_dockerfile_secret() {
  local dir="$WORK/apps/dockerfile-secret"; mkdir -p "$dir"
  cat >"$dir/Dockerfile" <<'EOF'
FROM python:3.13-alpine
WORKDIR /app
RUN --mount=type=secret,id=BUILD_TOKEN,required=true \
    echo "build sees token $(cat /run/secrets/BUILD_TOKEN)" && \
    sha256sum /run/secrets/BUILD_TOKEN | cut -d' ' -f1 > /app/secret-hash
RUN --mount=type=secret,id=BUILD_TOKEN,env=BUILD_TOKEN \
    test -n "$BUILD_TOKEN" && echo "secret available as env"
COPY server.py .
EXPOSE 8080
CMD ["python3", "server.py"]
EOF
  cat >"$dir/server.py" <<'EOF'
from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'dockerfile ok')


HTTPServer(('0.0.0.0', 8080), Handler).serve_forever()
EOF
}

# ---------------------------------------------------------------- driver
cat >"$WORK/driver.py" <<'PYEOF'
"""Build one app exactly like the worker and verify the exported image."""
import base64, gzip, hashlib, importlib.util, io, json, os, subprocess, sys, tarfile
from pathlib import Path

worker_path, work, container, frontend, app, builder, secrets_file = sys.argv[1:8]
spec = importlib.util.spec_from_file_location('worker', worker_path)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

work = Path(work)
context = work / 'apps' / app
out = work / 'out' / app
out.mkdir(parents=True, exist_ok=True)
raw_entries = json.loads(Path(secrets_file).read_text())
build_cmd = None
if app == 'python-fastapi':
    # Railpack configuration passed via `--env RAILPACK_BUILD_CMD=...` configures the generated plan.
    build_cmd = 'python build_step.py'
    raw_entries.append({'name': 'RAILPACK_BUILD_CMD', 'kind': 'variable', 'value': build_cmd})
entries, skipped, secret_values = worker.validate_build_env(raw_entries)
secret = dict(entries)['BUILD_TOKEN']
assert secret_values == [secret], 'only secret-kind values are redacted'
public_values = {name: value for name, value in entries if name in ('PUBLIC_GREETING', 'VITE_GREETING')}
assert skipped == ['PATH'], skipped

log = worker.BuildLog(out / 'build.log')
log.set_secrets(secret_values)
worker.log = log
worker.deadline = float('inf')
worker.env = {**{k: v for k, v in worker.env.items() if k != 'DOCKER_CONFIG'}, 'HOME': os.environ.get('HOME', str(work)),
              **({'DOCKER_HOST': os.environ['DOCKER_HOST']} if 'DOCKER_HOST' in os.environ else {})}

previous = worker.validate_previous([{'name': 'node', 'version': '22.11.0'}]) if app == 'node-express' else []
if builder == 'railpack':
    plan = out / 'plan'
    plan.mkdir(exist_ok=True)
    command = worker.railpack_prepare_command(context, plan, entries, previous, False)
    command[0] = str(work / 'bin' / 'railpack')
    safe_cmd = [arg.split('=', 1)[0] + '=[redacted]' if secret in arg else arg for arg in command]
    print('$', ' '.join(safe_cmd))
    code = worker.run(command, check=False)
    if code:
        print(log.rendered().decode(errors='replace'))
        raise SystemExit(f'railpack prepare failed with {code}')
    info = worker.railpack_info(plan / 'railpack-info.json')
    print('railpack info:', json.dumps(info))
    planned = json.loads((plan / 'railpack-plan.json').read_text())
    assert secret not in json.dumps(planned), 'secret value leaked into railpack plan'
    assert sorted(planned.get('secrets', [])) == sorted(name for name, _ in entries), planned.get('secrets')
    if build_cmd:
        step_cmds = [c.get('customName') or c.get('cmd', '') for s in planned.get('steps', []) for c in s.get('commands', [])]
        assert build_cmd in step_cmds, f'RAILPACK_BUILD_CMD did not reach the plan: {step_cmds}'
        print('railpack prepare applied RAILPACK_BUILD_CMD (--env NAME=VALUE): plan uses the custom build command')
    if previous:
        versions = {item['name']: item['version'] for item in info['packages']}
        assert versions.get('node') == '22.11.0', f'--previous was not honoured: {versions}'
    frontend_args = ['--frontend', 'gateway.v0', '--local', 'dockerfile=' + str(plan), '--opt', 'source=' + frontend,
                     '--opt', 'build-arg:cache-key=' + worker.railpack_cache_key('e2e/' + app)]
    secrets_hash = worker.railpack_secrets_hash(entries, 'e2e/' + app)
    if secrets_hash:
        frontend_args += ['--opt', 'build-arg:secrets-hash=' + secrets_hash]
else:
    frontend_args = ['--frontend', 'dockerfile.v0', '--local', 'dockerfile=' + str(context), '--opt', 'filename=Dockerfile']

secret_args, secret_env = worker.buildctl_secret_args(entries)
archive = out / 'image.tar'
build = ['buildctl', 'build', '--progress=plain', '--local', 'context=' + str(context), *frontend_args, *secret_args,
         '--output', f'type=docker,name=corevelos-e2e-{app}:local,dest={archive}']
# Values reach buildctl only via the exec environment (`-e NAME` copies from this process).
docker = ['docker', 'exec', *[arg for name in secret_env for arg in ('-e', name)], container, *build]
assert not any(secret in arg for arg in docker), 'secret value in argv'
print('$', ' '.join(build))
code = worker.run(docker, secret_env, check=False)
subprocess.run(['docker', 'exec', container, 'chown', '-R', f'{os.getuid()}:{os.getgid()}', str(out)], check=True)
rendered = (out / 'build.log').read_bytes()
if code:
    print(rendered.decode(errors='replace')[-6000:])
    raise SystemExit(f'buildctl failed with {code}')
needles = [secret.encode(), base64.b64encode(secret.encode()), base64.b64encode(secret.encode()).rstrip(b'=')]
assert not any(n in rendered for n in needles), 'secret leaked into redacted build log'
assert b'[redacted]' in rendered, 'build did not print the secret, so redaction was not exercised'
print('build log: secret printed by the build was redacted')
if app == 'node-express':
    assert b'public greeting hello-public' in rendered, 'plain variable values must stay readable in the log'
    print('build log: plain variable value stayed readable')


def blobs(path):
    with tarfile.open(path) as outer:
        for member in outer.getmembers():
            if not member.isfile():
                continue
            data = outer.extractfile(member).read()
            yield member.name, data
            if data[:2] == b'\x1f\x8b':
                data = gzip.decompress(data)
                yield member.name + ' (gunzip)', data
            if len(data) > 512 and data[257:262] == b'ustar':
                with tarfile.open(fileobj=io.BytesIO(data)) as layer:
                    for item in layer.getmembers():
                        if item.isfile():
                            yield f'{member.name}:{item.name}', layer.extractfile(item).read()


found_hash = None
expected_hash = hashlib.sha256(secret.encode()).hexdigest()
public_seen = {name: False for name in public_values}
for name, data in blobs(archive):
    for needle in needles:
        if needle in data:
            raise SystemExit(f'SECRET LEAK: {needle[:6]!r}... found in {name}')
    if name.endswith('secret-hash'):
        found_hash = data.decode().strip()
    for key, value in public_values.items():
        if value.encode() in data:
            public_seen[key] = True
print('image archive: no secret value or base64 form in any layer, config, manifest or history')
assert found_hash == expected_hash, f'secret hash marker mismatch: {found_hash}'
print('build-time secret was available during the build (hash marker matches)')
if app == 'vite-static':
    assert public_seen['VITE_GREETING'], 'VITE_GREETING was not baked into the static bundle'
    print('VITE_GREETING reached the Vite build')
if app == 'node-express':
    assert public_seen['PUBLIC_GREETING'], 'PUBLIC_GREETING was not visible at build time'
print('OK', app)
PYEOF

port_for() {
  case "$1" in
    node-express) echo 3000 ;; vite-static) echo 80 ;; python-fastapi) echo 8000 ;; dockerfile-secret) echo 8080 ;;
  esac
}

expect_for() {
  case "$1" in
    node-express) echo "node ok hello-public" ;; vite-static) echo "vite e2e" ;;
    python-fastapi) echo '"ok":"python"' ;; dockerfile-secret) echo "dockerfile ok" ;;
  esac
}

SECRET_VALUE="cvb_$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')"
python3 - "$WORK/secrets.json" "$SECRET_VALUE" <<'EOF'
import json, sys
json.dump([
    {'name': 'BUILD_TOKEN', 'kind': 'secret', 'value': sys.argv[2]},
    {'name': 'PUBLIC_GREETING', 'kind': 'variable', 'value': 'hello-public'},
    {'name': 'VITE_GREETING', 'kind': 'variable', 'value': 'hello-vite-e2e'},
    {'name': 'PATH', 'kind': 'variable', 'value': '/should/be/skipped'},
], open(sys.argv[1], 'w'))
EOF
chmod 0600 "$WORK/secrets.json"

FAILED=()
for app in "${APPS[@]}"; do
  echo
  echo "==================== $app ===================="
  builder=railpack
  case "$app" in
    node-express) mk_node_express ;; vite-static) mk_vite_static ;; python-fastapi) mk_python_fastapi ;;
    dockerfile-secret) mk_dockerfile_secret; builder=dockerfile ;;
    *) echo "Unknown app: $app" >&2; exit 2 ;;
  esac
  if ! python3 "$WORK/driver.py" "$WORKER" "$WORK" "$CONTAINER" "$RAILPACK_FRONTEND" "$app" "$builder" "$WORK/secrets.json"; then
    FAILED+=("$app"); continue
  fi
  docker load -i "$WORK/out/$app/image.tar" >/dev/null
  name="$RUN_ID-$app"
  port="$(port_for "$app")"
  docker run -d --name "$name" -e PORT="$port" -p "127.0.0.1::$port" "corevelos-e2e-$app:local" >/dev/null
  RUNNING+=("$name")
  host_port="$(docker port "$name" "$port/tcp" | head -1 | sed 's/.*://')"
  body=""
  for _ in $(seq 1 30); do
    body="$(curl -fsS --max-time 2 "http://127.0.0.1:$host_port/" 2>/dev/null || true)"
    [ -n "$body" ] && break
    sleep 1
  done
  if printf '%s' "$body" | grep -q "$(expect_for "$app")"; then
    echo "runtime: HTTP 200 from $app -> $(printf '%s' "$body" | head -c 80)"
  else
    echo "runtime: unexpected response from $app: $body" >&2
    docker logs "$name" 2>&1 | tail -20 >&2
    FAILED+=("$app")
  fi
  if docker exec "$name" env 2>/dev/null | grep -q "$SECRET_VALUE"; then
    echo "SECRET LEAK: runtime environment of $app contains the build secret" >&2
    FAILED+=("$app")
  fi
done

echo
if [ ${#FAILED[@]} -gt 0 ]; then
  echo "FAILED: ${FAILED[*]}" >&2
  exit 1
fi
echo "All hosted build checks passed: ${APPS[*]}"
