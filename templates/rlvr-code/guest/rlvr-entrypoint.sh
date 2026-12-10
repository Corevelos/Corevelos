#!/usr/bin/env bash
set -euo pipefail

if [[ -r /etc/profile.d/corevelos-rlvr.sh ]]; then
  # Ensure all offline/CPU-only toolchain env vars are loaded even if runtime strips OCI ENV
  # shellcheck disable=SC1091
  . /etc/profile.d/corevelos-rlvr.sh
fi

mkdir -p /var/log /tmp /workspace

# CubeSandbox mandatory platform rule: launch envd on :49983 with -isnotfc BEFORE exec
/usr/bin/envd -port 49983 -isnotfc >/var/log/envd.log 2>&1 &
ENVD_PID=$!

for _ in $(seq 1 50); do
  if curl -fsS -o /dev/null http://127.0.0.1:49983/health 2>/dev/null; then
    break
  fi
  if ! kill -0 "${ENVD_PID}" 2>/dev/null; then
    echo "ERROR: envd exited prematurely during startup" >&2
    cat /var/log/envd.log >&2 || true
    exit 1
  fi
  sleep 0.1
done

cd /root/sandbox
export HOST="${HOST:-0.0.0.0}"
export PORT="${PORT:-8080}"
export RLVR_UVICORN_WORKERS="${RLVR_UVICORN_WORKERS:-1}"

exec /opt/sandbox-server/venv/bin/uvicorn sandbox.server.server:app \
  --host "${HOST}" \
  --port "${PORT}" \
  --workers "${RLVR_UVICORN_WORKERS}" \
  --timeout-keep-alive 30 \
  --backlog 256
