#!/usr/bin/env bash
# Corevelos Open-Source Control Plane — 7-Layer Health & Self-Test Doctor
#
# Checks:
#   1. Docker Compose / PostgreSQL status (when running in Compose)
#   2. Control Plane /health & runtime latency
#   3. Corevelos Runtime CubeAPI reachability & auth
#   4. Corevelos Runtime CubeOps reachability
#   5. CubeProxy TLS & CA trust (*.<E2B_DOMAIN>)
#   6. READY template inventory (with starter build command if 0 exist)
#   7. Optional (--live) real MicroVM boot -> exec -> cleanup verification
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

ENV_FILE="${ROOT_DIR}/.env"
API_URL=""
API_KEY="${COREVELOS_API_KEY:-}"
RUN_LIVE=0

usage() {
  cat <<'EOF'
Usage: ./scripts/doctor.sh [options]

Options:
  --env <path>         Path to .env file (default: ./.env)
  --api-url <url>      Control plane base URL (default: http://127.0.0.1:${PORT:-8787})
  --api-key <cv_...>   Corevelos API key for authenticated / --live checks
  --live               Boot a real MicroVM, run a command, and delete it
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env) ENV_FILE="$2"; shift 2 ;;
    --api-url) API_URL="$2"; shift 2 ;;
    --api-key) API_KEY="$2"; shift 2 ;;
    --live) RUN_LIVE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
pass() { PASS_COUNT=$((PASS_COUNT + 1)); printf '  \033[32m[PASS]\033[0m %s\n' "$*"; }
warn() { WARN_COUNT=$((WARN_COUNT + 1)); printf '  \033[33m[WARN]\033[0m %s\n' "$*"; }
fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); printf '  \033[31m[FAIL]\033[0m %s\n' "$*"; }
note() { printf '         %s\n' "$*"; }

# Load non-empty KEY=VALUE pairs from ENV_FILE without executing arbitrary shell
read_env_file() {
  local file="$1"
  [[ -f "${file}" ]] || return 0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line%$'\r'}"
    [[ -z "${line}" || "${line}" =~ ^[[:space:]]*# ]] && continue
    if [[ "${line}" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      local key="${BASH_REMATCH[1]}"
      local val="${BASH_REMATCH[2]}"
      val="${val#\"}" ; val="${val%\"}"
      val="${val#\'}" ; val="${val%\'}"
      if [[ -z "${!key:-}" ]]; then
        printf -v "${key}" '%s' "${val}"
      fi
    fi
  done < "${file}"
}

read_env_file "${ENV_FILE}"

PORT="${PORT:-8787}"
API_URL="${API_URL:-http://127.0.0.1:${PORT}}"
API_URL="${API_URL%/}"
E2B_API_URL="${E2B_API_URL:-http://127.0.0.1:3000}"
E2B_API_KEY="${E2B_API_KEY:-local-cube-token}"
CUBEOPS_URL="${CUBEOPS_URL:-http://127.0.0.1:3010}"
E2B_DOMAIN="${E2B_DOMAIN:-cube.app}"

# Translate host.docker.internal -> 127.0.0.1 when doctor runs on the Docker host
host_url() {
  printf '%s' "$1" | sed 's|://host\.docker\.internal|://127.0.0.1|g'
}

HOST_E2B_API_URL="$(host_url "${E2B_API_URL}")"
HOST_CUBEOPS_URL="$(host_url "${CUBEOPS_URL}")"

bold "Corevelos Self-Host Doctor"
echo ""

# 1. Docker / Compose status (informational when running standalone)
if command -v docker >/dev/null 2>&1 && docker compose -f "${ROOT_DIR}/compose.yaml" ps --format '{{.Service}} {{.Status}}' 2>/dev/null | grep -q "corevelos"; then
  PG_STATE="$(docker compose -f "${ROOT_DIR}/compose.yaml" ps --format '{{.Service}}={{.Status}}' 2>/dev/null | grep '^postgres=' || true)"
  CV_STATE="$(docker compose -f "${ROOT_DIR}/compose.yaml" ps --format '{{.Service}}={{.Status}}' 2>/dev/null | grep '^corevelos=' || true)"
  if [[ "${PG_STATE}" == *healthy* ]]; then
    pass "Docker PostgreSQL 17 is healthy."
  else
    fail "Docker PostgreSQL 17 is not healthy (${PG_STATE:-stopped})."
    note "Fix: docker compose logs postgres"
  fi
  if [[ "${CV_STATE}" == *Up* ]]; then
    pass "Docker Corevelos container is running (${CV_STATE#corevelos=})."
  else
    fail "Docker Corevelos container is not running (${CV_STATE:-stopped})."
    note "Fix: docker compose up -d && docker compose logs -f corevelos"
  fi
else
  note "Docker Compose stack not detected in ${ROOT_DIR} — checking direct endpoint ${API_URL}."
fi

# 2. Control Plane /health
HEALTH_JSON="$(curl -sS --max-time 5 "${API_URL}/health" 2>/dev/null || true)"
if [[ -n "${HEALTH_JSON}" ]] && echo "${HEALTH_JSON}" | grep -q '"service"'; then
  if echo "${HEALTH_JSON}" | grep -q '"reachable":true'; then
    LAT="$(echo "${HEALTH_JSON}" | sed -n 's/.*"latencyMs":\([0-9.]*\).*/\1/p')"
    pass "Control Plane ${API_URL}/health is OK (Cube reachable${LAT:+, ${LAT}ms})."
  else
    fail "Control Plane ${API_URL}/health is up, but cannot reach Corevelos Runtime."
    note "Check E2B_API_URL (${E2B_API_URL}) and host firewall / bind address."
  fi
else
  fail "Control Plane did not respond at ${API_URL}/health."
  note "Fix: Run ./scripts/setup.sh (or pnpm run dev:api for local development)."
fi

# 3. Direct Runtime CubeAPI reachability & auth
TPL_TMP="$(mktemp)"
trap 'rm -f "${TPL_TMP}"' EXIT
CUBE_CODE="$(curl -sS --max-time 5 -o "${TPL_TMP}" -w '%{http_code}' \
  -H "X-API-Key: ${E2B_API_KEY}" "${HOST_E2B_API_URL%/}/templates" 2>/dev/null || true)"
CUBE_CODE="${CUBE_CODE:-000}"

if [[ "${CUBE_CODE}" == "200" ]]; then
  pass "Corevelos Runtime CubeAPI (${HOST_E2B_API_URL}) answered HTTP 200."
elif [[ "${CUBE_CODE}" == "401" || "${CUBE_CODE}" == "403" ]]; then
  fail "CubeAPI (${HOST_E2B_API_URL}) rejected E2B_API_KEY (HTTP ${CUBE_CODE})."
  note "Fix: Update E2B_API_KEY in ${ENV_FILE} to match your runtime's API key."
elif [[ "${CUBE_CODE}" == "429" ]]; then
  fail "CubeAPI (${HOST_E2B_API_URL}) returned HTTP 429 (rate limited)."
  note "Fix: Check CubeAPI rate-limiter configuration or restart the CubeAPI service."
else
  fail "Could not reach CubeAPI at ${HOST_E2B_API_URL} (HTTP ${CUBE_CODE})."
  note "Fix: Install Corevelos Runtime (https://github.com/Corevelos/Corevelos-runtime) and set E2B_API_URL in ${ENV_FILE}."
fi

# 4. CubeOps reachability
OPS_CODE="$(curl -sS --max-time 3 -o /dev/null -w '%{http_code}' "${HOST_CUBEOPS_URL%/}/health" 2>/dev/null || true)"
OPS_CODE="${OPS_CODE:-000}"
if [[ "${OPS_CODE}" != "000" && "${OPS_CODE}" -lt 500 ]]; then
  pass "Corevelos Runtime CubeOps (${HOST_CUBEOPS_URL}) is reachable (HTTP ${OPS_CODE})."
else
  warn "CubeOps (${HOST_CUBEOPS_URL}) did not respond (HTTP ${OPS_CODE})."
  note "Optional for basic VMs, required for node placement/capacity diagnostics."
fi

# 5. CubeProxy TLS & CA trust check
CA_ARGS=()
HOST_CA_PATH=""
if [[ -n "${NODE_EXTRA_CA_CERTS:-}" && -r "${NODE_EXTRA_CA_CERTS}" ]]; then
  HOST_CA_PATH="${NODE_EXTRA_CA_CERTS}"
elif [[ -r "${ROOT_DIR}/certs/cube-ca.pem" ]]; then
  HOST_CA_PATH="${ROOT_DIR}/certs/cube-ca.pem"
fi
if [[ -n "${HOST_CA_PATH}" ]]; then
  CA_ARGS=(--cacert "${HOST_CA_PATH}")
fi

PROXY_HOST="49983-doctor-probe.${E2B_DOMAIN}"
PROXY_TARGET="127.0.0.1"
if [[ "${HOST_E2B_API_URL}" =~ ^https?://([^:/]+) ]]; then
  PROXY_TARGET="${BASH_REMATCH[1]}"
fi
RESOLVE_ARGS=()
if [[ "${CUBE_SANDBOX_GATEWAY:-}" != "dns" && "${PROXY_TARGET}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  RESOLVE_ARGS=(--resolve "${PROXY_HOST}:443:${PROXY_TARGET}")
fi

TLS_ERR="$(mktemp)"
PROXY_CODE="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' \
  ${CA_ARGS[@]+"${CA_ARGS[@]}"} ${RESOLVE_ARGS[@]+"${RESOLVE_ARGS[@]}"} "https://${PROXY_HOST}/" 2>"${TLS_ERR}" || true)"
PROXY_CODE="${PROXY_CODE:-000}"
if [[ "${PROXY_CODE}" != "000" ]]; then
  pass "CubeProxy TLS verified for *.${E2B_DOMAIN} (HTTP ${PROXY_CODE}${HOST_CA_PATH:+, via ${HOST_CA_PATH}})."
else
  ERR_MSG="$(tr '\n' ' ' < "${TLS_ERR}" | head -c 160)"
  if echo "${ERR_MSG}" | grep -qiE 'certificate|SSL|TLS|self-signed|issuer'; then
    fail "CubeProxy TLS verification failed for *.${E2B_DOMAIN}: ${ERR_MSG}"
    note "Fix: Copy your runtime mkcert rootCA.pem to ./certs/cube-ca.pem (chmod 644) and set NODE_EXTRA_CA_CERTS=/certs/cube-ca.pem."
  else
    warn "CubeProxy probe https://${PROXY_HOST}/ did not connect (${ERR_MSG:-connection failed})."
    note "Check that CubeProxy is listening on :443 and reachable from the control plane."
  fi
fi
rm -f "${TLS_ERR}"

# 6. READY template inventory
READY_TEMPLATES=0
if [[ "${CUBE_CODE}" == "200" ]]; then
  READY_TEMPLATES="$(grep -o '"status"[[:space:]]*:[[:space:]]*"READY"' "${TPL_TMP}" | wc -l | tr -d ' ')"
  if [[ "${READY_TEMPLATES}" -gt 0 ]]; then
    pass "Runtime has ${READY_TEMPLATES} READY template(s) available."
  else
    warn "Runtime is connected, but has 0 READY templates yet (Machines cannot boot until 1 template is built)."
    note "Build a resizable starter template (supports S through XXL) on your runtime host:"
    note "  cubemastercli tpl create-from-image --image cube-sandbox-int.tencentcloudcr.com/cube-sandbox/sandbox-code:latest --cpu 1000 --memory 2048 --max-cpu 16000 --max-memory 32768 --writable-layer-size 2G --expose-port 49999 --expose-port 49983 --probe 49999 --allow-internet-access"
    note "  # Or use: ./scripts/build-resizable-template.sh --alias corevelos-base"
    note "Then click 'Sync from runtime' in the Console or run: POST ${API_URL}/api/v1/templates/sync"
  fi
fi

# 7. Optional --live end-to-end MicroVM smoke test
if [[ "${RUN_LIVE}" -eq 1 ]]; then
  echo ""
  bold "Live MicroVM Smoke Test (--live)"
  AUTH_HDR=()
  if [[ -z "${API_KEY}" && -r "${ROOT_DIR}/data/bootstrap-api-key.txt" ]]; then
    API_KEY="$(tr -d '[:space:]' < "${ROOT_DIR}/data/bootstrap-api-key.txt")"
  fi
  if [[ -z "${API_KEY}" ]] && command -v docker >/dev/null 2>&1; then
    API_KEY="$(docker compose -f "${ROOT_DIR}/compose.yaml" exec -T corevelos cat /data/bootstrap-api-key.txt 2>/dev/null | tr -d '[:space:]' || true)"
  fi
  if [[ -n "${API_KEY}" ]]; then
    AUTH_HDR=(-H "Authorization: Bearer ${API_KEY}")
  fi

  CREATED_SBX=""
  cleanup_live() {
    rm -f "${TPL_TMP}"
    if [[ -n "${CREATED_SBX}" ]]; then
      curl -sS --max-time 15 -X DELETE ${AUTH_HDR[@]+"${AUTH_HDR[@]}"} "${API_URL}/api/v1/sandboxes/${CREATED_SBX}" >/dev/null 2>&1 || true
    fi
  }
  trap cleanup_live EXIT

  CREATE_RES="$(curl -sS --max-time 45 -w '\n%{http_code}' -X POST \
    -H "Content-Type: application/json" ${AUTH_HDR[@]+"${AUTH_HDR[@]}"} \
    -d '{"timeoutSeconds":120,"metadata":{"name":"corevelos-doctor-smoke"}}' \
    "${API_URL}/api/v1/sandboxes" 2>/dev/null || printf '\n000')"
  CREATE_CODE="$(echo "${CREATE_RES}" | tail -n 1)"
  CREATE_BODY="$(echo "${CREATE_RES}" | sed '$d')"

  if [[ "${CREATE_CODE}" == "201" ]]; then
    CREATED_SBX="$(echo "${CREATE_BODY}" | sed -n 's/.*"sandboxId":"\([^"]*\)".*/\1/p')"
    pass "Created live MicroVM (${CREATED_SBX})."

    CMD_RES="$(curl -sS --max-time 30 -w '\n%{http_code}' -X POST \
      -H "Content-Type: application/json" ${AUTH_HDR[@]+"${AUTH_HDR[@]}"} \
      -d '{"command":"echo corevelos-doctor-ok && uname -s","timeoutMs":15000}' \
      "${API_URL}/api/v1/sandboxes/${CREATED_SBX}/commands" 2>/dev/null || printf '\n000')"
    CMD_CODE="$(echo "${CMD_RES}" | tail -n 1)"
    CMD_BODY="$(echo "${CMD_RES}" | sed '$d')"
    if [[ "${CMD_CODE}" == "200" ]] && echo "${CMD_BODY}" | grep -q "corevelos-doctor-ok"; then
      pass "Executed guest command inside MicroVM via envd (output verified)."
    else
      fail "Guest command failed inside MicroVM (HTTP ${CMD_CODE}): $(echo "${CMD_BODY}" | head -c 200)"
    fi

    DEL_CODE="$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' -X DELETE \
      ${AUTH_HDR[@]+"${AUTH_HDR[@]}"} "${API_URL}/api/v1/sandboxes/${CREATED_SBX}" 2>/dev/null || true)"
    DEL_CODE="${DEL_CODE:-000}"
    if [[ "${DEL_CODE}" == "200" || "${DEL_CODE}" == "204" ]]; then
      CREATED_SBX=""
      pass "Cleaned up smoke-test MicroVM (HTTP ${DEL_CODE})."
    else
      warn "Cleanup DELETE returned HTTP ${DEL_CODE} for ${CREATED_SBX}."
    fi
  elif [[ "${CREATE_CODE}" == "401" ]]; then
    fail "Live test requires authentication (HTTP 401)."
    note "Fix: Pass --api-key cv_... or export COREVELOS_API_KEY=cv_... (find it in Console -> API Keys)."
  else
    fail "Live MicroVM creation failed (HTTP ${CREATE_CODE}): $(echo "${CREATE_BODY}" | head -c 220)"
  fi
fi

echo ""
bold "Summary: ${PASS_COUNT} passed, ${WARN_COUNT} warning(s), ${FAIL_COUNT} failed"
if [[ "${FAIL_COUNT}" -gt 0 ]]; then
  exit 1
fi
