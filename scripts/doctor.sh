#!/usr/bin/env bash
# Corevelos Open-Source Control Plane — 8-Layer Cross-OS Health & Self-Test Doctor
#
# Checks:
#   1. Docker Compose / PostgreSQL status (honors COMPOSE_FILE overlays like compose.host.yaml)
#   2. Control Plane /health (liveness) & /ready (authenticated DB + Cube readiness)
#   3. Corevelos Runtime CubeAPI reachability & auth (/v2/sandboxes?limit=1 + /templates)
#   4. Corevelos Runtime CubeOps reachability
#   5. CubeProxy TLS, domain SAN match, and CA trust (*.<E2B_DOMAIN>)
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

host_url() {
  printf '%s' "$1" | sed 's|://host\.docker\.internal|://127.0.0.1|g'
}

extract_url_host() {
  local url="$1"
  local rest="${url#*://}"
  rest="${rest%%/*}"
  rest="${rest##*@}"
  if [[ "${rest}" == \[*\]:* ]]; then
    rest="${rest#\[}"
    printf '%s' "${rest%%\]*}"
  elif [[ "${rest}" == \[*\] ]]; then
    rest="${rest#\[}"
    printf '%s' "${rest%\]}"
  else
    printf '%s' "${rest%%:*}"
  fi
}

detect_proxy_domain() {
  local target_host="$1"
  command -v openssl >/dev/null 2>&1 || return 1
  local cert_out=""
  if command -v timeout >/dev/null 2>&1; then
    cert_out="$(timeout 4 openssl s_client -connect "${target_host}:443" -servername "49983-probe.cube.app" </dev/null 2>/dev/null \
      | openssl x509 -noout -ext subjectAltName 2>/dev/null || true)"
  else
    cert_out="$(openssl s_client -connect "${target_host}:443" -servername "49983-probe.cube.app" </dev/null 2>/dev/null \
      | openssl x509 -noout -ext subjectAltName 2>/dev/null || true)"
  fi
  [[ -n "${cert_out}" ]] || return 1
  printf '%s\n' "${cert_out}" \
    | tr ',' '\n' \
    | sed -n 's/.*DNS:\*\.\([A-Za-z0-9.-][A-Za-z0-9.-]*\).*/\1/p' \
    | head -n 1 || true
}

run_compose() {
  (
    cd "${ROOT_DIR}"
    if [[ -n "${COMPOSE_PATH_SEPARATOR:-}" ]]; then
      export COMPOSE_PATH_SEPARATOR
    fi
    if [[ -n "${COMPOSE_FILE:-}" ]]; then
      export COMPOSE_FILE
    fi
    if [[ -f "${ENV_FILE}" ]]; then
      docker compose --env-file "${ENV_FILE}" "$@"
    else
      docker compose "$@"
    fi
  )
}

HOST_E2B_API_URL="$(host_url "${E2B_API_URL}")"
HOST_CUBEOPS_URL="$(host_url "${CUBEOPS_URL}")"

bold "Corevelos Self-Host Doctor"
echo ""

# 1. Docker / Compose status (informational when running standalone)
COMPOSE_ACTIVE=0
if command -v docker >/dev/null 2>&1 && run_compose ps --format '{{.Service}} {{.Status}}' 2>/dev/null | grep "corevelos" >/dev/null; then
  COMPOSE_ACTIVE=1
  PG_STATE="$(run_compose ps --format '{{.Service}}={{.Status}}' 2>/dev/null | grep '^postgres=' || true)"
  CV_STATE="$(run_compose ps --format '{{.Service}}={{.Status}}' 2>/dev/null | grep '^corevelos=' || true)"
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

# 2. Control Plane /health (liveness) & /ready (authenticated dependency readiness)
HEALTH_JSON="$(curl -sS --max-time 5 "${API_URL}/health" 2>/dev/null || true)"
CP_CUBE_REACHABLE=0
if [[ -n "${HEALTH_JSON}" ]] && printf '%s' "${HEALTH_JSON}" | grep -q '"service"'; then
  if printf '%s' "${HEALTH_JSON}" | grep -q '"reachable":true'; then
    CP_CUBE_REACHABLE=1
    LAT="$(printf '%s' "${HEALTH_JSON}" | sed -n 's/.*"latencyMs":\([0-9.]*\).*/\1/p')"
    pass "Control Plane ${API_URL}/health is OK (Cube reachable${LAT:+, ${LAT}ms})."
  else
    fail "Control Plane ${API_URL}/health is up, but cannot reach Corevelos Runtime."
    note "Check E2B_API_URL (${E2B_API_URL}) and container-to-host networking."
  fi
else
  fail "Control Plane did not respond at ${API_URL}/health."
  note "Fix: Run ./scripts/setup.sh (or pnpm run dev:api for local development)."
fi

READY_TMP="$(mktemp)"
TPL_TMP="$(mktemp)"
TLS_ERR="$(mktemp)"
LIVE_TMP="$(mktemp)"
cleanup_files() {
  rm -f "${READY_TMP}" "${TPL_TMP}" "${TLS_ERR}" "${LIVE_TMP}"
}
trap cleanup_files EXIT

READY_CODE="$(curl -sS --max-time 5 -o "${READY_TMP}" -w '%{http_code}' "${API_URL}/ready" 2>/dev/null || true)"
READY_CODE="${READY_CODE:-000}"
READY_BODY="$(cat "${READY_TMP}" 2>/dev/null || true)"
if [[ "${READY_CODE}" == "200" ]]; then
  pass "Control Plane ${API_URL}/ready is READY (PostgreSQL + authenticated CubeAPI OK)."
elif [[ "${READY_CODE}" == "503" ]]; then
  CUBE_REASON="$(printf '%s' "${READY_BODY}" | sed -n 's/.*"reasons"[[:space:]]*:[[:space:]]*{[^}]*"cube"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  if printf '%s' "${READY_BODY}" | grep -q '"database":false'; then
    fail "Control Plane ${API_URL}/ready reports PostgreSQL is NOT ready (HTTP 503)."
    note "Fix: Check DATABASE_URL and ensure PostgreSQL is running and migrated."
  fi
  if printf '%s' "${READY_BODY}" | grep -q '"cube":false'; then
    case "${CUBE_REASON}" in
      unauthorized)
        fail "Control Plane ${API_URL}/ready reports CubeAPI rejected E2B_API_KEY (HTTP 401/403)."
        note "Fix: Update E2B_API_KEY in ${ENV_FILE} to match CubeAPI's CUBE_API_KEY / AUTH_CALLBACK_URL and restart."
        ;;
      unreachable)
        fail "Control Plane ${API_URL}/ready reports CubeAPI is unreachable from the control plane."
        note "Fix: Verify E2B_API_URL (${E2B_API_URL}) is reachable from inside the control plane process/container."
        ;;
      rate_limited)
        fail "Control Plane ${API_URL}/ready reports CubeAPI rate-limited readiness checks (HTTP 429)."
        note "Fix: Check CubeAPI rate-limiter settings or restart CubeAPI."
        ;;
      *)
        fail "Control Plane ${API_URL}/ready reports CubeAPI readiness check failed (HTTP 503)."
        note "Fix: Check CubeAPI / CubeMaster logs and verify E2B_API_KEY in ${ENV_FILE}."
        ;;
    esac
  elif ! printf '%s' "${READY_BODY}" | grep -q '"database":false'; then
    fail "Control Plane ${API_URL}/ready returned HTTP 503: $(printf '%s' "${READY_BODY}" | head -c 180)"
  fi
elif [[ -n "${HEALTH_JSON}" ]]; then
  warn "Control Plane ${API_URL}/ready returned HTTP ${READY_CODE}."
fi

# 3. Direct Runtime CubeAPI reachability & auth (/v2/sandboxes?limit=1 + /templates)
SBX_AUTH_CODE="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' \
  -H "X-API-Key: ${E2B_API_KEY}" "${HOST_E2B_API_URL%/}/v2/sandboxes?limit=1" 2>/dev/null || true)"
SBX_AUTH_CODE="${SBX_AUTH_CODE:-000}"

CUBE_CODE="$(curl -sS --max-time 5 -o "${TPL_TMP}" -w '%{http_code}' \
  -H "X-API-Key: ${E2B_API_KEY}" "${HOST_E2B_API_URL%/}/templates" 2>/dev/null || true)"
CUBE_CODE="${CUBE_CODE:-000}"

if [[ "${SBX_AUTH_CODE}" == "200" && "${CUBE_CODE}" == "200" ]]; then
  pass "Corevelos Runtime CubeAPI (${HOST_E2B_API_URL}) authenticated cleanly (HTTP 200)."
  # Detect the classic Linux Docker bridge -> host 127.0.0.1 mismatch!
  if [[ "${COMPOSE_ACTIVE}" -eq 1 && "${CP_CUBE_REACHABLE}" -eq 0 && "${E2B_API_URL}" == *host.docker.internal* ]]; then
    warn "Host reaches CubeAPI at ${HOST_E2B_API_URL}, but the Docker container cannot reach ${E2B_API_URL}."
    note "Cause: On Linux, CubeAPI bound to 127.0.0.1 or a host firewall blocks Docker bridge traffic."
    note "Fix (Linux single-host): Re-run ./scripts/setup.sh --host-network --force (uses compose.host.yaml)."
    note "Fix (Bridge mode): Set CUBE_API_BIND=0.0.0.0:3000 and allow Docker bridge on ports 3000/3010/443."
  fi
elif [[ "${SBX_AUTH_CODE}" == "401" || "${SBX_AUTH_CODE}" == "403" || "${CUBE_CODE}" == "401" || "${CUBE_CODE}" == "403" ]]; then
  REJECT_CODE="${SBX_AUTH_CODE}"
  [[ "${REJECT_CODE}" == "200" ]] && REJECT_CODE="${CUBE_CODE}"
  fail "CubeAPI (${HOST_E2B_API_URL}) rejected E2B_API_KEY (HTTP ${REJECT_CODE})."
  note "Fix: Update E2B_API_KEY in ${ENV_FILE} to match CubeAPI's CUBE_API_KEY (or AUTH_CALLBACK_URL token) and restart."
elif [[ "${SBX_AUTH_CODE}" == "429" || "${CUBE_CODE}" == "429" ]]; then
  fail "CubeAPI (${HOST_E2B_API_URL}) returned HTTP 429 (rate limited)."
  note "Fix: Check CubeAPI rate-limiter configuration or restart the CubeAPI service."
else
  fail "Could not reach CubeAPI at ${HOST_E2B_API_URL} (sandboxes HTTP ${SBX_AUTH_CODE}, templates HTTP ${CUBE_CODE})."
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

# 5. CubeProxy TLS, domain SAN match & CA trust check
CA_ARGS=()
HOST_CA_PATH=""
if [[ -n "${NODE_EXTRA_CA_CERTS:-}" && -r "${NODE_EXTRA_CA_CERTS}" ]]; then
  HOST_CA_PATH="${NODE_EXTRA_CA_CERTS}"
elif [[ "${NODE_EXTRA_CA_CERTS:-}" == /certs/* && -r "${ROOT_DIR}/certs/${NODE_EXTRA_CA_CERTS#/certs/}" ]]; then
  HOST_CA_PATH="${ROOT_DIR}/certs/${NODE_EXTRA_CA_CERTS#/certs/}"
fi
if [[ -n "${HOST_CA_PATH}" ]]; then
  CA_ARGS=(--cacert "${HOST_CA_PATH}")
fi

PROXY_HOST="49983-doctor-probe.${E2B_DOMAIN}"
PROXY_TARGET="$(extract_url_host "${HOST_E2B_API_URL}")"
PROXY_TARGET="${PROXY_TARGET:-127.0.0.1}"
RESOLVE_ARGS=()
if [[ "${CUBE_SANDBOX_GATEWAY:-}" != "dns" && "${PROXY_TARGET}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  RESOLVE_ARGS=(--resolve "${PROXY_HOST}:443:${PROXY_TARGET}")
fi

PROXY_CODE="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' \
  ${CA_ARGS[@]+"${CA_ARGS[@]}"} ${RESOLVE_ARGS[@]+"${RESOLVE_ARGS[@]}"} "https://${PROXY_HOST}/" 2>"${TLS_ERR}" || true)"
PROXY_CODE="${PROXY_CODE:-000}"
if [[ "${PROXY_CODE}" != "000" ]]; then
  pass "CubeProxy TLS verified for *.${E2B_DOMAIN} (HTTP ${PROXY_CODE}${HOST_CA_PATH:+, via ${HOST_CA_PATH}})."
else
  ERR_MSG="$(tr '\n' ' ' < "${TLS_ERR}" | head -c 180)"
  if printf '%s' "${ERR_MSG}" | grep -qiE 'no alternative certificate subject name|subject name|does not match'; then
    LIVE_DOMAIN="$(detect_proxy_domain "${PROXY_TARGET}" || true)"
    fail "CubeProxy TLS certificate does not cover *.${E2B_DOMAIN}${LIVE_DOMAIN:+ (live cert covers *.${LIVE_DOMAIN})}."
    if [[ -n "${LIVE_DOMAIN}" ]]; then
      note "Fix: Set E2B_DOMAIN=${LIVE_DOMAIN} in ${ENV_FILE} and restart the control plane."
    else
      note "Fix: Set E2B_DOMAIN in ${ENV_FILE} to match CubeProxy's wildcard TLS certificate."
    fi
  elif printf '%s' "${ERR_MSG}" | grep -qiE 'certificate|SSL|TLS|self-signed|issuer|verify'; then
    fail "CubeProxy TLS CA verification failed for *.${E2B_DOMAIN}: ${ERR_MSG}"
    note "Fix: Copy your runtime root CA (e.g. mkcert rootCA.pem) to ./certs/cube-ca.pem (chmod 644) and set NODE_EXTRA_CA_CERTS=/certs/cube-ca.pem."
  else
    warn "CubeProxy probe https://${PROXY_HOST}/ did not connect (${ERR_MSG:-connection failed})."
    note "Check that CubeProxy is listening on :443 and reachable from the control plane."
  fi
fi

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
  if [[ -z "${API_KEY}" && "${COMPOSE_ACTIVE}" -eq 1 ]]; then
    API_KEY="$(run_compose exec -T corevelos cat /data/bootstrap-api-key.txt 2>/dev/null | tr -d '[:space:]' || true)"
  fi
  if [[ -n "${API_KEY}" ]]; then
    AUTH_HDR=(-H "Authorization: Bearer ${API_KEY}")
  fi

  CREATED_SBX=""
  cleanup_live() {
    cleanup_files
    if [[ -n "${CREATED_SBX}" ]]; then
      curl -sS --max-time 15 -X DELETE ${AUTH_HDR[@]+"${AUTH_HDR[@]}"} "${API_URL}/api/v1/sandboxes/${CREATED_SBX}" >/dev/null 2>&1 || true
    fi
  }
  trap cleanup_live EXIT

  CREATE_CODE="$(curl -sS --max-time 45 -o "${LIVE_TMP}" -w '%{http_code}' -X POST \
    -H "Content-Type: application/json" ${AUTH_HDR[@]+"${AUTH_HDR[@]}"} \
    -d '{"timeoutSeconds":120,"metadata":{"name":"corevelos-doctor-smoke"}}' \
    "${API_URL}/api/v1/sandboxes" 2>/dev/null || true)"
  CREATE_CODE="${CREATE_CODE:-000}"
  CREATE_BODY="$(cat "${LIVE_TMP}" 2>/dev/null || true)"

  if [[ "${CREATE_CODE}" == "201" ]]; then
    CREATED_SBX="$(printf '%s' "${CREATE_BODY}" | sed -n 's/.*"sandboxId":"\([^"]*\)".*/\1/p')"
    pass "Created live MicroVM (${CREATED_SBX})."

    CMD_CODE="$(curl -sS --max-time 30 -o "${LIVE_TMP}" -w '%{http_code}' -X POST \
      -H "Content-Type: application/json" ${AUTH_HDR[@]+"${AUTH_HDR[@]}"} \
      -d '{"command":"echo corevelos-doctor-ok && uname -s","timeoutMs":15000}' \
      "${API_URL}/api/v1/sandboxes/${CREATED_SBX}/commands" 2>/dev/null || true)"
    CMD_CODE="${CMD_CODE:-000}"
    CMD_BODY="$(cat "${LIVE_TMP}" 2>/dev/null || true)"
    if [[ "${CMD_CODE}" == "200" ]] && printf '%s' "${CMD_BODY}" | grep -q "corevelos-doctor-ok"; then
      pass "Executed guest command inside MicroVM via envd (output verified)."
    else
      fail "Guest command failed inside MicroVM (HTTP ${CMD_CODE}): $(printf '%s' "${CMD_BODY}" | head -c 200)"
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
    fail "Live MicroVM creation failed (HTTP ${CREATE_CODE}): $(printf '%s' "${CREATE_BODY}" | head -c 220)"
  fi
fi

echo ""
bold "Summary: ${PASS_COUNT} passed, ${WARN_COUNT} warning(s), ${FAIL_COUNT} failed"
if [[ "${FAIL_COUNT}" -gt 0 ]]; then
  exit 1
fi
