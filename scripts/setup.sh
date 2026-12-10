#!/usr/bin/env bash
# Corevelos Open-Source Control Plane — Guided Cross-OS Setup
#
# Works on Linux, macOS, and Windows (WSL2 / Git Bash) for both interactive
# first-time setup and automated provisioning (`--non-interactive --yes`).
#
# Capabilities:
# - Detects local Corevelos Runtime (CubeAPI :3000, CubeOps :3010, CubeProxy :443)
# - Live-verifies CubeAPI authentication (`E2B_API_KEY`) before starting
# - Auto-detects the live CubeProxy wildcard sandbox domain (`E2B_DOMAIN`) from TLS SAN
# - Tests standard system CA trust first (skips extra CA for Let's Encrypt / public CAs),
#   and only copies/configures `./certs/cube-ca.pem` when a self-signed / mkcert CA is
#   actually needed and verified against CubeProxy
# - On native Linux Engine, automatically enables `compose.host.yaml` when CubeAPI binds
#   loopback (`127.0.0.1:3000`) or Docker bridge cannot reach it, avoiding ECONNREFUSED
# - Supports `--dev` mode to generate a ready-to-run local source development `.env`
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT_DIR}"

NON_INTERACTIVE=0
FORCE_BUILD=0
NO_START=0
FORCE_OVERWRITE=0
DEV_MODE=0
HOST_NETWORK_PREF="auto" # auto | host | bridge
SKIP_RUNTIME_CHECK=0
ENV_OUTPUT="${ROOT_DIR}/.env"

usage() {
  cat <<'EOF'
Usage: ./scripts/setup.sh [options]

Options:
  --non-interactive, --yes   Accept detected/default values without prompting
  --build                    Build Docker image locally instead of pulling prebuilt image
  --no-start                 Write .env and CA files only; do not run docker compose up
  --force                    Overwrite existing .env (backs up previous .env first)
  --dev                      Write a Track 3 local source-dev .env (127.0.0.1 URLs, Vite :5174)
  --host-network             Force Linux host-network overlay (compose.host.yaml)
  --bridge-network           Force standard Docker bridge mode (compose.yaml only)
  --env <path>               Write configuration to a custom env file path (default: ./.env)
  --skip-runtime-check       Allow continuing in --non-interactive mode if CubeAPI auth fails
  -h, --help                 Show this help message

Environment overrides (useful with --non-interactive):
  E2B_API_URL, E2B_API_KEY, CUBEOPS_URL, E2B_DOMAIN, CUBE_SANDBOX_GATEWAY,
  PUBLIC_URL, PORT, COREVELOS_BIND, COREVELOS_AUTH_MODE, COREVELOS_IMAGE,
  DATABASE_URL, POSTGRES_HOST_PORT
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --non-interactive|--yes|-y) NON_INTERACTIVE=1; shift ;;
    --build) FORCE_BUILD=1; shift ;;
    --no-start) NO_START=1; shift ;;
    --force) FORCE_OVERWRITE=1; shift ;;
    --dev) DEV_MODE=1; NO_START=1; shift ;;
    --host-network) HOST_NETWORK_PREF="host"; shift ;;
    --bridge-network) HOST_NETWORK_PREF="bridge"; shift ;;
    --env) ENV_OUTPUT="$2"; shift 2 ;;
    --skip-runtime-check) SKIP_RUNTIME_CHECK=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '  • %s\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
fail() { printf '  \033[31m✗\033[0m %s\n' "$*" >&2; }

HOST_OS="$(uname -s 2>/dev/null || echo unknown)"
IS_LINUX=0
IS_MACOS=0
IS_WSL=0
IS_DOCKER_DESKTOP=0
case "${HOST_OS}" in
  Linux)  IS_LINUX=1 ;;
  Darwin) IS_MACOS=1 ;;
esac
if [[ "${IS_LINUX}" -eq 1 ]] && grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then
  IS_WSL=1
fi

prompt_val() {
  local label="$1" default="$2" var_name="$3" secret="${4:-0}"
  if [[ "${NON_INTERACTIVE}" -eq 1 ]]; then
    printf -v "${var_name}" '%s' "${default}"
    return
  fi
  local input=""
  if [[ "${secret}" -eq 1 ]]; then
    read -r -s -p "  ${label} [press Enter to keep current]: " input || true
    printf '\n'
  else
    read -r -p "  ${label} [${default}]: " input || true
  fi
  if [[ -z "${input}" ]]; then
    printf -v "${var_name}" '%s' "${default}"
  else
    printf -v "${var_name}" '%s' "${input}"
  fi
}

generate_url_safe_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import secrets; print(secrets.token_hex(24))'
  else
    od -An -tx1 -N24 /dev/urandom | tr -d ' \n'
  fi
}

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

extract_url_port() {
  local url="$1"
  local rest="${url#*://}"
  rest="${rest%%/*}"
  rest="${rest##*@}"
  if [[ "${rest}" == \[*\]:* ]]; then
    printf '%s' "${rest##*\]:}"
  elif [[ "${rest}" == *:* ]]; then
    printf '%s' "${rest##*:}"
  elif [[ "${url}" == https://* ]]; then
    printf '443'
  else
    printf '80'
  fi
}

is_local_host() {
  case "$1" in
    127.0.0.1|localhost|::1|host.docker.internal) return 0 ;;
    *) return 1 ;;
  esac
}

port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -tln 2>/dev/null | grep -E "(127\.0\.0\.1|0\.0\.0\.0|\*|::1|::):${port}([^0-9]|$)" >/dev/null
    return $?
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"${port}" -sTCP:LISTEN >/dev/null 2>&1
    return $?
  elif command -v nc >/dev/null 2>&1; then
    nc -z 127.0.0.1 "${port}" >/dev/null 2>&1
    return $?
  fi
  return 1
}

pick_free_port() {
  local candidate="$1"
  local limit=$((candidate + 50))
  while [[ "${candidate}" -le "${limit}" ]]; do
    if ! port_in_use "${candidate}"; then
      printf '%s' "${candidate}"
      return 0
    fi
    candidate=$((candidate + 1))
  done
  printf '%s' "$1"
}

# Probes authenticated CubeAPI endpoint (same path /ready and /api/v1/sandboxes use).
# Never echoes the key; prints HTTP status code (000 on network error).
probe_cube_auth() {
  local base_url="${1%/}"
  local api_key="$2"
  local code
  code="$(curl -sS --max-time 4 -o /dev/null -w '%{http_code}' \
    -H "X-API-Key: ${api_key}" "${base_url}/v2/sandboxes?limit=1" 2>/dev/null || true)"
  if [[ "${code}" == "404" ]]; then
    code="$(curl -sS --max-time 4 -o /dev/null -w '%{http_code}' \
      -H "X-API-Key: ${api_key}" "${base_url}/templates" 2>/dev/null || true)"
  fi
  printf '%s' "${code:-000}"
}

# Inspects live CubeProxy :443 TLS certificate SAN to extract wildcard sandbox domain.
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
  local domain=""
  domain="$(printf '%s\n' "${cert_out}" \
    | tr ',' '\n' \
    | sed -n 's/.*DNS:\*\.\([A-Za-z0-9.-][A-Za-z0-9.-]*\).*/\1/p' \
    | head -n 1 || true)"
  [[ -n "${domain}" ]] || return 1
  printf '%s' "${domain}"
}

# Tests HTTPS handshake against CubeProxy :443 for *.<domain> (optionally with a custom CA).
# Returns 0 if TLS handshake verified (any HTTP status != 000), else 1 with error in LAST_TLS_ERR.
LAST_TLS_ERR=""
test_proxy_tls() {
  local target_host="$1"
  local domain="$2"
  local ca_file="${3:-}"
  local probe_host="49983-setup-probe.${domain}"
  local ca_args=()
  local resolve_args=()
  if [[ -n "${ca_file}" ]]; then
    ca_args=(--cacert "${ca_file}")
  fi
  if [[ "${target_host}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    resolve_args=(--resolve "${probe_host}:443:${target_host}")
  fi
  local err_file
  err_file="$(mktemp)"
  local code
  code="$(curl -sS --max-time 4 -o /dev/null -w '%{http_code}' \
    ${ca_args[@]+"${ca_args[@]}"} \
    ${resolve_args[@]+"${resolve_args[@]}"} \
    "https://${probe_host}/" 2>"${err_file}" || true)"
  LAST_TLS_ERR="$(tr '\n' ' ' < "${err_file}" | head -c 240)"
  rm -f "${err_file}"
  [[ -n "${code}" && "${code}" != "000" ]]
}

# Collects readable PEM CA files across Linux, macOS, and WSL2 without GNU-only `find -readable`.
collect_ca_candidates() {
  local seen="|"
  emit_candidate() {
    local f="$1"
    [[ -n "${f}" && -f "${f}" && -r "${f}" && -s "${f}" ]] || return 0
    case "${seen}" in
      *"|${f}|"*) return 0 ;;
    esac
    if grep -q "BEGIN CERTIFICATE" "${f}" 2>/dev/null; then
      seen="${seen}${f}|"
      printf '%s\n' "${f}"
    fi
  }

  local mkcert_caroot=""
  if command -v mkcert >/dev/null 2>&1; then
    mkcert_caroot="$(mkcert -CAROOT 2>/dev/null || true)"
  fi

  local direct
  for direct in \
    "${SSL_CERT_FILE:-}" \
    "${CAROOT:+${CAROOT}/rootCA.pem}" \
    "${mkcert_caroot:+${mkcert_caroot}/rootCA.pem}" \
    "/etc/cube/ca/cube-root-ca.crt" \
    "/etc/cube/ca/rootCA.pem" \
    "${HOME}/Library/Application Support/mkcert/rootCA.pem" \
    "${HOME}/.local/share/mkcert/rootCA.pem" \
    "/root/.local/share/mkcert/rootCA.pem" \
    "/usr/local/share/ca-certificates/mkcert_development_CA.crt" \
    "/usr/local/share/ca-certificates/cube-rootCA.crt" \
    "/etc/pki/ca-trust/source/anchors/mkcert_development_CA.pem"; do
    emit_candidate "${direct}"
  done

  local dir entry base lower
  for dir in \
    /etc/cube/ca \
    /usr/local/share/ca-certificates \
    /etc/pki/ca-trust/source/anchors \
    /etc/ca-certificates/trust-source/anchors; do
    [[ -d "${dir}" ]] || continue
    for entry in "${dir}"/*; do
      [[ -f "${entry}" && -r "${entry}" && -s "${entry}" ]] || continue
      base="$(basename "${entry}")"
      lower="$(printf '%s' "${base}" | tr '[:upper:]' '[:lower:]')"
      case "${lower}" in
        *mkcert*|*cube*|*rootca*) emit_candidate "${entry}" ;;
      esac
    done
  done

  if [[ "${IS_WSL}" -eq 1 && -d /mnt/c/Users ]]; then
    for entry in /mnt/c/Users/*/AppData/Local/mkcert/rootCA.pem; do
      emit_candidate "${entry}"
    done
  fi
}

# On native Linux Engine, checks whether Docker bridge (`host-gateway`) can reach a local port.
linux_bridge_can_reach_port() {
  local port="$1"
  # Fast check: if ss confirms strictly loopback-only bind, bridge cannot reach it.
  if command -v ss >/dev/null 2>&1; then
    if ss -tln 2>/dev/null | grep -E "127\.0\.0\.1:${port}([^0-9]|$)" >/dev/null && \
       ! ss -tln 2>/dev/null | grep -E "(0\.0\.0\.0|\*|::):${port}([^0-9]|$)" >/dev/null; then
      return 1
    fi
  fi
  # Also probe the actual Docker bridge gateway IP directly from host (zero image pull).
  local gw=""
  if command -v docker >/dev/null 2>&1; then
    gw="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)"
  fi
  if [[ -n "${gw}" && "${gw}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    local code
    code="$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' "http://${gw}:${port}/health" 2>/dev/null || true)"
    if [[ -n "${code}" && "${code}" != "000" ]]; then
      return 0
    fi
    return 1
  fi
  return 0
}

if [[ "${DEV_MODE}" -eq 1 ]]; then
  bold "Corevelos Local Source Development Setup (--dev)"
else
  bold "Corevelos Self-Hosted Setup"
fi
echo ""

# 1. Verify Docker & Compose v2 (required for Docker deployment; optional check in --dev)
if [[ "${DEV_MODE}" -eq 0 ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    fail "Docker Engine is not installed. Install Docker first: https://docs.docker.com/engine/install/"
    exit 1
  fi
  if ! docker compose version >/dev/null 2>&1; then
    fail "Docker Compose v2 plugin is required (docker compose version failed)."
    exit 1
  fi
  if docker info --format '{{.OperatingSystem}}' 2>/dev/null | grep -i 'Docker Desktop' >/dev/null; then
    IS_DOCKER_DESKTOP=1
  fi
  ok "Docker Engine and Docker Compose v2 detected (${HOST_OS}$([[ "${IS_DOCKER_DESKTOP}" -eq 1 ]] && echo ', Docker Desktop' || true))."
else
  info "Generating Track 3 source-dev configuration (${ENV_OUTPUT})."
fi

# 2. Protect existing env file
if [[ -f "${ENV_OUTPUT}" ]]; then
  if [[ "${FORCE_OVERWRITE}" -eq 0 && "${NON_INTERACTIVE}" -eq 0 ]]; then
    read -r -p "  An existing ${ENV_OUTPUT} file was found. Back it up and reconfigure? [y/N]: " ans || true
    if [[ ! "${ans}" =~ ^[Yy]$ ]]; then
      info "Keeping existing ${ENV_OUTPUT}."
      if [[ "${NO_START}" -eq 0 && "${DEV_MODE}" -eq 0 ]]; then
        info "Starting services..."
        docker compose --env-file "${ENV_OUTPUT}" up -d $([[ "${FORCE_BUILD}" -eq 1 ]] && echo "--build" || true)
        "${SCRIPT_DIR}/doctor.sh" --env "${ENV_OUTPUT}" || true
      fi
      exit 0
    fi
  elif [[ "${FORCE_OVERWRITE}" -eq 0 && "${NON_INTERACTIVE}" -eq 1 ]]; then
    info "Existing ${ENV_OUTPUT} preserved (pass --force to regenerate)."
    if [[ "${NO_START}" -eq 0 && "${DEV_MODE}" -eq 0 ]]; then
      docker compose --env-file "${ENV_OUTPUT}" up -d $([[ "${FORCE_BUILD}" -eq 1 ]] && echo "--build" || true)
      "${SCRIPT_DIR}/doctor.sh" --env "${ENV_OUTPUT}" || true
    fi
    exit 0
  fi
  backup="${ENV_OUTPUT}.bak.$(date +%Y%m%d%H%M%S)"
  cp "${ENV_OUTPUT}" "${backup}"
  chmod 600 "${backup}"
  info "Backed up previous ${ENV_OUTPUT} to ${backup}"
fi

# 3. Auto-detect local Corevelos Runtime (CubeAPI / CubeOps / CubeProxy TLS domain)
DETECTED_LOCAL_RUNTIME=0
DEFAULT_API_HOST="host.docker.internal"
if [[ "${DEV_MODE}" -eq 1 ]]; then
  DEFAULT_API_HOST="127.0.0.1"
fi

DEFAULT_E2B_API_URL="${E2B_API_URL:-http://${DEFAULT_API_HOST}:3000}"
DEFAULT_CUBEOPS_URL="${CUBEOPS_URL:-http://${DEFAULT_API_HOST}:3010}"
DEFAULT_E2B_DOMAIN="${E2B_DOMAIN:-}"
DEFAULT_E2B_API_KEY="${E2B_API_KEY:-local-cube-token}"

if curl -fsS --max-time 2 http://127.0.0.1:3000/health >/dev/null 2>&1; then
  DETECTED_LOCAL_RUNTIME=1
  ok "Detected local Corevelos Runtime (CubeAPI on port 3000)."
else
  info "No local runtime detected on 127.0.0.1:3000 — you can point Corevelos at a remote runtime node now or later in ${ENV_OUTPUT}."
fi

# Auto-detect live wildcard sandbox domain from CubeProxy :443 when E2B_DOMAIN was not pinned
if [[ -z "${DEFAULT_E2B_DOMAIN}" ]]; then
  INITIAL_PROXY_HOST="$(extract_url_host "$(host_url "${DEFAULT_E2B_API_URL}")")"
  DETECTED_DOMAIN="$(detect_proxy_domain "${INITIAL_PROXY_HOST}" || true)"
  if [[ -n "${DETECTED_DOMAIN}" ]]; then
    DEFAULT_E2B_DOMAIN="${DETECTED_DOMAIN}"
    ok "Detected sandbox domain from live CubeProxy certificate: *.${DEFAULT_E2B_DOMAIN}"
  else
    DEFAULT_E2B_DOMAIN="cube.app"
  fi
fi

# 4. Configuration prompts & live runtime validation
echo ""
bold "Configuration"
prompt_val "Corevelos Runtime CubeAPI URL" "${DEFAULT_E2B_API_URL}" CFG_E2B_API_URL

# Re-detect sandbox domain if the user entered a different remote runtime host and didn't pin E2B_DOMAIN
USER_PROBE_URL="$(host_url "${CFG_E2B_API_URL}")"
USER_PROBE_HOST="$(extract_url_host "${USER_PROBE_URL}")"
USER_PROBE_PORT="$(extract_url_port "${USER_PROBE_URL}")"
if [[ -z "${E2B_DOMAIN:-}" ]]; then
  REMOTE_DETECTED_DOMAIN="$(detect_proxy_domain "${USER_PROBE_HOST}" || true)"
  if [[ -n "${REMOTE_DETECTED_DOMAIN}" && "${REMOTE_DETECTED_DOMAIN}" != "${DEFAULT_E2B_DOMAIN}" ]]; then
    DEFAULT_E2B_DOMAIN="${REMOTE_DETECTED_DOMAIN}"
    ok "Detected sandbox domain from ${USER_PROBE_HOST}:443 certificate: *.${DEFAULT_E2B_DOMAIN}"
  fi
fi

# Pre-check whether CubeAPI requires authentication before prompting for API key
PRE_AUTH_CODE="$(probe_cube_auth "${USER_PROBE_URL}" "${DEFAULT_E2B_API_KEY}")"
if [[ "${PRE_AUTH_CODE}" == "401" || "${PRE_AUTH_CODE}" == "403" ]]; then
  warn "CubeAPI at ${USER_PROBE_URL} requires authentication (HTTP ${PRE_AUTH_CODE} with current default key)."
  info "Provide the CUBE_API_KEY (or AUTH_CALLBACK_URL token) configured on your runtime host."
  info "Tip: On Corevelos Runtime one-click installs, check /usr/local/services/cubetoolbox/.one-click.env."
fi

prompt_val "Corevelos Runtime API Key" "${DEFAULT_E2B_API_KEY}" CFG_E2B_API_KEY 1

# Validate CubeAPI authentication live so users never silently land on 502 Bad Gateway
AUTH_CODE="$(probe_cube_auth "${USER_PROBE_URL}" "${CFG_E2B_API_KEY}")"
if [[ "${AUTH_CODE}" == "200" ]]; then
  ok "Verified CubeAPI authentication (${USER_PROBE_URL} -> HTTP 200)."
elif [[ "${AUTH_CODE}" == "401" || "${AUTH_CODE}" == "403" ]]; then
  if [[ "${NON_INTERACTIVE}" -eq 0 ]]; then
    while [[ "${AUTH_CODE}" == "401" || "${AUTH_CODE}" == "403" ]]; do
      warn "CubeAPI rejected that API key (HTTP ${AUTH_CODE}). Without a valid key, every sandbox/template call will return 502."
      retry_key=""
      read -r -s -p "  Enter valid E2B_API_KEY (or press Enter to keep current anyway): " retry_key || true
      printf '\n'
      if [[ -z "${retry_key}" ]]; then
        warn "Continuing with unverified E2B_API_KEY — update ${ENV_OUTPUT} before creating VMs."
        break
      fi
      CFG_E2B_API_KEY="${retry_key}"
      AUTH_CODE="$(probe_cube_auth "${USER_PROBE_URL}" "${CFG_E2B_API_KEY}")"
      if [[ "${AUTH_CODE}" == "200" ]]; then
        ok "Verified CubeAPI authentication (${USER_PROBE_URL} -> HTTP 200)."
      fi
    done
  else
    if [[ "${SKIP_RUNTIME_CHECK}" -eq 1 ]]; then
      warn "CubeAPI at ${USER_PROBE_URL} rejected E2B_API_KEY (HTTP ${AUTH_CODE}); continuing because --skip-runtime-check was passed."
    else
      fail "CubeAPI at ${USER_PROBE_URL} rejected E2B_API_KEY (HTTP ${AUTH_CODE})."
      fail "Re-run with the runtime's API key: E2B_API_KEY=<your-key> ./scripts/setup.sh --non-interactive --force"
      fail "(Or pass --skip-runtime-check to write ${ENV_OUTPUT} before configuring CubeAPI auth.)"
      exit 1
    fi
  fi
elif [[ "${AUTH_CODE}" == "429" ]]; then
  warn "CubeAPI at ${USER_PROBE_URL} answered HTTP 429 (rate limited) during auth check."
elif [[ "${AUTH_CODE}" != "000" ]]; then
  warn "CubeAPI at ${USER_PROBE_URL} answered HTTP ${AUTH_CODE} during auth check."
fi

DEFAULT_OPS_FOR_HOST="${DEFAULT_CUBEOPS_URL}"
if [[ -z "${CUBEOPS_URL:-}" ]] && ! is_local_host "${USER_PROBE_HOST}"; then
  DEFAULT_OPS_FOR_HOST="http://${USER_PROBE_HOST}:3010"
fi
prompt_val "Corevelos Runtime CubeOps URL" "${DEFAULT_OPS_FOR_HOST}" CFG_CUBEOPS_URL
prompt_val "Sandbox domain (e.g. cube.app or sandbox.example.com)" "${DEFAULT_E2B_DOMAIN}" CFG_E2B_DOMAIN

DEFAULT_PUBLIC_URL="${PUBLIC_URL:-http://localhost:8787}"
DEFAULT_AUTH_MODE="${COREVELOS_AUTH_MODE:-local}"
if [[ "${DEV_MODE}" -eq 1 ]]; then
  DEFAULT_PUBLIC_URL="${PUBLIC_URL:-http://localhost:5174}"
  DEFAULT_AUTH_MODE="${COREVELOS_AUTH_MODE:-none}"
fi

prompt_val "Public Dashboard URL (e.g. http://localhost:8787 or https://sandboxes.example.com)" "${DEFAULT_PUBLIC_URL}" CFG_PUBLIC_URL
prompt_val "Auth mode (local | api-key | none)" "${DEFAULT_AUTH_MODE}" CFG_AUTH_MODE

# 5. Smart Linux host-network detection (avoids ECONNREFUSED on 127.0.0.1-bound CubeAPI)
USE_HOST_NETWORK=0
CFG_PG_HOST_PORT="${POSTGRES_HOST_PORT:-}"
CFG_API_HOST="$(extract_url_host "${CFG_E2B_API_URL}")"

if [[ "${DEV_MODE}" -eq 0 ]]; then
  if [[ "${HOST_NETWORK_PREF}" == "host" ]]; then
    if [[ "${IS_LINUX}" -eq 1 && "${IS_DOCKER_DESKTOP}" -eq 0 ]]; then
      USE_HOST_NETWORK=1
    else
      warn "--host-network is only supported on native Linux Docker Engine; using bridge networking on ${HOST_OS}."
    fi
  elif [[ "${HOST_NETWORK_PREF}" == "auto" && "${IS_LINUX}" -eq 1 && "${IS_DOCKER_DESKTOP}" -eq 0 ]]; then
    if is_local_host "${CFG_API_HOST}" && [[ "${DETECTED_LOCAL_RUNTIME}" -eq 1 ]]; then
      if ! linux_bridge_can_reach_port "${USER_PROBE_PORT}"; then
        USE_HOST_NETWORK=1
        ok "Local CubeAPI on port ${USER_PROBE_PORT} is loopback-only or unreachable from Docker bridge — enabling compose.host.yaml."
      fi
    fi
  fi

  if [[ "${USE_HOST_NETWORK}" -eq 1 ]]; then
    # Host network shares 127.0.0.1 directly with the Linux host
    CFG_E2B_API_URL="$(host_url "${CFG_E2B_API_URL}")"
    CFG_CUBEOPS_URL="$(host_url "${CFG_CUBEOPS_URL}")"
    if [[ -z "${CFG_PG_HOST_PORT}" ]]; then
      CFG_PG_HOST_PORT="$(pick_free_port 5432)"
    fi
    info "Host-network mode active: Corevelos reaches local runtime via 127.0.0.1; Docker Postgres bound to 127.0.0.1:${CFG_PG_HOST_PORT}."
  elif is_local_host "${CFG_API_HOST}" && [[ "${CFG_API_HOST}" != "host.docker.internal" ]]; then
    # Bridge mode cannot reach container-local 127.0.0.1 -> rewrite to host.docker.internal
    CFG_E2B_API_URL="$(printf '%s' "${CFG_E2B_API_URL}" | sed -E 's|://(127\.0\.0\.1|localhost)|://host.docker.internal|g')"
    CFG_CUBEOPS_URL="$(printf '%s' "${CFG_CUBEOPS_URL}" | sed -E 's|://(127\.0\.0\.1|localhost)|://host.docker.internal|g')"
  fi
fi

# 6. Verify CubeProxy TLS & select the exact CA certificate ONLY when needed
NODE_EXTRA_CA_CERTS_VALUE=""
mkdir -p "${ROOT_DIR}/certs"
PROXY_PROBE_HOST="$(extract_url_host "$(host_url "${CFG_E2B_API_URL}")")"
if test_proxy_tls "${PROXY_PROBE_HOST}" "${CFG_E2B_DOMAIN}"; then
  ok "CubeProxy TLS for *.${CFG_E2B_DOMAIN} verified with standard system CAs (no custom NODE_EXTRA_CA_CERTS needed)."
else
  if printf '%s' "${LAST_TLS_ERR}" | grep -qiE 'no alternative certificate subject name|subject name|does not match'; then
    ACTUAL_SAN="$(detect_proxy_domain "${PROXY_PROBE_HOST}" || true)"
    warn "CubeProxy certificate on ${PROXY_PROBE_HOST}:443 does not match *.${CFG_E2B_DOMAIN}${ACTUAL_SAN:+ (live cert covers *.${ACTUAL_SAN})}."
    warn "Set E2B_DOMAIN=${ACTUAL_SAN:-<your-domain>} in ${ENV_OUTPUT} so guest exec/files/PTY pass TLS verification."
  elif printf '%s' "${LAST_TLS_ERR}" | grep -qiE 'certificate|SSL|TLS|self-signed|issuer|verify'; then
    VERIFIED_CA=""
    while IFS= read -r candidate; do
      [[ -n "${candidate}" ]] || continue
      if test_proxy_tls "${PROXY_PROBE_HOST}" "${CFG_E2B_DOMAIN}" "${candidate}"; then
        VERIFIED_CA="${candidate}"
        break
      fi
    done < <(collect_ca_candidates)

    if [[ -n "${VERIFIED_CA}" ]]; then
      if [[ "${DEV_MODE}" -eq 1 ]]; then
        NODE_EXTRA_CA_CERTS_VALUE="${VERIFIED_CA}"
        ok "Verified CubeProxy custom CA (${VERIFIED_CA}) for *.${CFG_E2B_DOMAIN}."
      else
        cp "${VERIFIED_CA}" "${ROOT_DIR}/certs/cube-ca.pem"
        chmod 644 "${ROOT_DIR}/certs/cube-ca.pem"
        NODE_EXTRA_CA_CERTS_VALUE="/certs/cube-ca.pem"
        ok "Verified & copied runtime root CA (${VERIFIED_CA}) -> ./certs/cube-ca.pem."
      fi
    else
      warn "CubeProxy (*.${CFG_E2B_DOMAIN}) uses a private/self-signed CA that no readable local CA file verified."
      warn "Copy your runtime CA (for example, mkcert rootCA.pem) into ./certs/cube-ca.pem (chmod 644) and set NODE_EXTRA_CA_CERTS=/certs/cube-ca.pem."
    fi
  else
    # CubeProxy not reachable right now; keep offline fallback only for local *.cube.app
    if [[ "${CFG_E2B_DOMAIN}" == "cube.app" ]]; then
      FIRST_CA="$(collect_ca_candidates | head -n 1 || true)"
      if [[ -n "${FIRST_CA}" ]]; then
        if [[ "${DEV_MODE}" -eq 1 ]]; then
          NODE_EXTRA_CA_CERTS_VALUE="${FIRST_CA}"
          info "CubeProxy not reachable yet; pre-configured local CA (${FIRST_CA}) for *.cube.app."
        else
          cp "${FIRST_CA}" "${ROOT_DIR}/certs/cube-ca.pem"
          chmod 644 "${ROOT_DIR}/certs/cube-ca.pem"
          NODE_EXTRA_CA_CERTS_VALUE="/certs/cube-ca.pem"
          info "CubeProxy not reachable yet; copied local CA (${FIRST_CA}) -> ./certs/cube-ca.pem."
        fi
      fi
    fi
  fi
fi

CFG_PORT="${PORT:-8787}"
CFG_BIND="${COREVELOS_BIND:-127.0.0.1}"
CFG_TRUST_PROXY="false"
CFG_COOKIE_SECURE="false"
if [[ "${CFG_PUBLIC_URL}" == https://* ]]; then
  CFG_TRUST_PROXY="true"
  CFG_COOKIE_SECURE="true"
fi
if [[ "${DEV_MODE}" -eq 0 ]]; then
  if [[ "${CFG_PUBLIC_URL}" =~ ^http://([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+):([0-9]+) ]]; then
    if [[ "${BASH_REMATCH[1]}" != "127.0.0.1" ]]; then
      CFG_BIND="0.0.0.0"
    fi
    CFG_PORT="${BASH_REMATCH[2]}"
  elif [[ "${CFG_PUBLIC_URL}" =~ ^http://localhost:([0-9]+) ]]; then
    CFG_PORT="${BASH_REMATCH[1]}"
  fi
fi

CFG_PG_PASSWORD="$(generate_url_safe_secret)"
CFG_IMAGE="${COREVELOS_IMAGE:-ghcr.io/corevelos/corevelos:latest}"
CFG_SANDBOX_GATEWAY="${CUBE_SANDBOX_GATEWAY:-}"
CFG_DEV_DB_URL="${DATABASE_URL:-postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev}"

# 7. Write env file (mode 0600, never print secrets)
umask 077
mkdir -p "$(dirname "${ENV_OUTPUT}")"
{
  printf '# Generated by ./scripts/setup.sh on %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  if [[ "${DEV_MODE}" -eq 1 ]]; then
    cat <<EOF
# Mode: Local Source Development (Track 3 — pnpm run dev:api + pnpm run dev:console)
HOST=${CFG_BIND}
PORT=${CFG_PORT}
PUBLIC_URL=${CFG_PUBLIC_URL}
PUBLIC_API_URL=${CFG_PUBLIC_URL}
CORS_ORIGIN=${CFG_PUBLIC_URL}
TRUST_PROXY=${CFG_TRUST_PROXY}
AUTH_COOKIE_SECURE=${CFG_COOKIE_SECURE}
LOG_LEVEL=info
DATABASE_URL=${CFG_DEV_DB_URL}
DATABASE_POOL_MAX=16
EOF
  else
    if [[ "${USE_HOST_NETWORK}" -eq 1 ]]; then
      cat <<EOF
COMPOSE_PATH_SEPARATOR=,
COMPOSE_FILE=compose.yaml,compose.host.yaml
POSTGRES_HOST_PORT=${CFG_PG_HOST_PORT}
EOF
    fi
    cat <<EOF
COREVELOS_IMAGE=${CFG_IMAGE}
PORT=${CFG_PORT}
COREVELOS_BIND=${CFG_BIND}
PUBLIC_URL=${CFG_PUBLIC_URL}
PUBLIC_API_URL=${CFG_PUBLIC_URL}
CORS_ORIGIN=${CFG_PUBLIC_URL}
TRUST_PROXY=${CFG_TRUST_PROXY}
AUTH_COOKIE_SECURE=${CFG_COOKIE_SECURE}
LOG_LEVEL=info
DATABASE_POOL_MAX=20

POSTGRES_USER=corevelos
POSTGRES_PASSWORD=${CFG_PG_PASSWORD}
POSTGRES_DB=corevelos
EOF
  fi

  cat <<EOF

E2B_API_URL=${CFG_E2B_API_URL}
E2B_API_KEY=${CFG_E2B_API_KEY}
CUBEOPS_URL=${CFG_CUBEOPS_URL}
E2B_DOMAIN=${CFG_E2B_DOMAIN}
CUBE_SANDBOX_GATEWAY=${CFG_SANDBOX_GATEWAY}
EOF
  if [[ -n "${NODE_EXTRA_CA_CERTS_VALUE}" ]]; then
    printf 'NODE_EXTRA_CA_CERTS=%s\n' "${NODE_EXTRA_CA_CERTS_VALUE}"
  else
    printf '# NODE_EXTRA_CA_CERTS=/certs/cube-ca.pem\n'
  fi
  cat <<EOF
COREVELOS_AUTO_SYNC_TEMPLATES=true

COREVELOS_AUTH_MODE=${CFG_AUTH_MODE}
SANDBOX_START_ADMISSION=false
SANDBOX_START_CONCURRENCY=16
SANDBOX_START_QUEUE_MAX=256
DEFAULT_PAUSED_SANDBOX_TTL_SECONDS=604800
IDLE_REAPER_INTERVAL_MS=30000
HOSTING_ENABLED=false
HOSTING_DNS_MODE=wildcard
HOSTING_DOMAIN=127.0.0.1.nip.io
HOSTING_CONNECT_HOST=connect.127.0.0.1.nip.io
HOSTING_CONNECT_PORT=${CFG_PORT}
MCP_ENABLED=true
EOF
} > "${ENV_OUTPUT}"
chmod 600 "${ENV_OUTPUT}"

if [[ "${DEV_MODE}" -eq 1 ]]; then
  ok "Wrote local source-dev config to ${ENV_OUTPUT} (0600)."
  echo ""
  bold "Next Steps (Local Source Development)"
  info "1. Start Postgres : docker compose -f compose.dev.yaml up -d"
  info "2. Start API      : pnpm run dev:api"
  info "3. Start Console  : pnpm run dev:console  (${CFG_PUBLIC_URL})"
  info "4. Verify stack   : ./scripts/doctor.sh --env ${ENV_OUTPUT}"
  echo ""
  exit 0
fi

ok "Wrote ${ENV_OUTPUT} (0600) with a generated strong PostgreSQL password."

if [[ "${NO_START}" -eq 1 ]]; then
  info "--no-start specified. Start anytime with: docker compose up -d"
  exit 0
fi

# 8. Pull prebuilt image when available; fall back cleanly to local Dockerfile build
echo ""
bold "Starting Corevelos"
BUILD_FLAG=""
if [[ "${FORCE_BUILD}" -eq 1 ]]; then
  info "Building control plane image locally (--build)..."
  BUILD_FLAG="--build"
else
  info "Checking for prebuilt image (${CFG_IMAGE})..."
  if docker pull "${CFG_IMAGE}" >/dev/null 2>&1; then
    ok "Pulled prebuilt image ${CFG_IMAGE}."
  else
    warn "Prebuilt image not reachable locally (or not yet published) — building from ./Dockerfile (first build takes ~2–4 min)..."
    BUILD_FLAG="--build"
  fi
fi

COMPOSE_ARGS=()
if [[ "${USE_HOST_NETWORK}" -eq 1 ]]; then
  COMPOSE_ARGS=(-f compose.yaml -f compose.host.yaml)
else
  COMPOSE_ARGS=(-f compose.yaml)
fi

# shellcheck disable=SC2086
docker compose "${COMPOSE_ARGS[@]}" --env-file "${ENV_OUTPUT}" up -d ${BUILD_FLAG}

# 9. Wait for /health
HEALTH_URL="http://127.0.0.1:${CFG_PORT}/health"
info "Waiting for control plane health at ${HEALTH_URL}..."
READY=0
for _ in $(seq 1 45); do
  if curl -fsS --max-time 3 "${HEALTH_URL}" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 2
done

echo ""
if [[ "${READY}" -eq 1 ]]; then
  ok "Corevelos Control Plane is up!"
else
  warn "Control plane did not answer ${HEALTH_URL} within 90s. Check logs with: docker compose logs -f corevelos"
fi

echo ""
"${SCRIPT_DIR}/doctor.sh" --env "${ENV_OUTPUT}" || true

echo ""
bold "Next Steps"
info "Open the Console : ${CFG_PUBLIC_URL}"
if [[ "${CFG_AUTH_MODE}" == "local" ]]; then
  info "First visit      : Create your local admin email & password on the welcome screen."
fi
info "Bootstrap key    : docker compose exec corevelos cat /data/bootstrap-api-key.txt"
info "Live MicroVM test: ./scripts/doctor.sh --live"
echo ""
