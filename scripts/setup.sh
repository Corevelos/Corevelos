#!/usr/bin/env bash
# Corevelos Open-Source Control Plane — Guided First-Time Setup
#
# Works for both beginners (interactive defaults) and automated provisioning
# (`--non-interactive --yes`). Generates strong URL-safe credentials, detects
# a local Corevelos Runtime installation & CA bundle when present, writes `.env`
# with 0600 permissions, starts PostgreSQL + Corevelos via Docker Compose, and
# verifies end-to-end health with `./scripts/doctor.sh`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT_DIR}"

NON_INTERACTIVE=0
FORCE_BUILD=0
NO_START=0
FORCE_OVERWRITE=0

usage() {
  cat <<'EOF'
Usage: ./scripts/setup.sh [options]

Options:
  --non-interactive, --yes   Accept detected/default values without prompting
  --build                    Build Docker image locally instead of pulling prebuilt image
  --no-start                 Write .env and CA files only; do not run docker compose up
  --force                    Overwrite existing .env (backs up previous .env first)
  -h, --help                 Show this help message

Environment overrides (useful with --non-interactive):
  E2B_API_URL, E2B_API_KEY, CUBEOPS_URL, E2B_DOMAIN, CUBE_SANDBOX_GATEWAY,
  PUBLIC_URL, PORT, COREVELOS_BIND, COREVELOS_AUTH_MODE, COREVELOS_IMAGE
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --non-interactive|--yes|-y) NON_INTERACTIVE=1; shift ;;
    --build) FORCE_BUILD=1; shift ;;
    --no-start) NO_START=1; shift ;;
    --force) FORCE_OVERWRITE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '  • %s\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
fail() { printf '  \033[31m✗\033[0m %s\n' "$*" >&2; }

prompt_val() {
  local label="$1" default="$2" var_name="$3" secret="${4:-0}"
  if [[ "${NON_INTERACTIVE}" -eq 1 ]]; then
    printf -v "${var_name}" '%s' "${default}"
    return
  fi
  local input=""
  if [[ "${secret}" -eq 1 ]]; then
    read -r -s -p "  ${label} [press Enter to keep default]: " input || true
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

bold "Corevelos Self-Hosted Setup"
echo ""

# 1. Verify Docker & Compose v2
if ! command -v docker >/dev/null 2>&1; then
  fail "Docker Engine is not installed. Install Docker first: https://docs.docker.com/engine/install/"
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  fail "Docker Compose v2 plugin is required (docker compose version failed)."
  exit 1
fi
ok "Docker Engine and Docker Compose v2 detected."

# 2. Protect existing .env
if [[ -f ".env" ]]; then
  if [[ "${FORCE_OVERWRITE}" -eq 0 && "${NON_INTERACTIVE}" -eq 0 ]]; then
    read -r -p "  An existing .env file was found. Back it up and reconfigure? [y/N]: " ans || true
    if [[ ! "${ans}" =~ ^[Yy]$ ]]; then
      info "Keeping existing .env. Starting services..."
      if [[ "${NO_START}" -eq 0 ]]; then
        docker compose up -d $([[ "${FORCE_BUILD}" -eq 1 ]] && echo "--build" || true)
        "${SCRIPT_DIR}/doctor.sh" || true
      fi
      exit 0
    fi
  elif [[ "${FORCE_OVERWRITE}" -eq 0 && "${NON_INTERACTIVE}" -eq 1 ]]; then
    info "Existing .env preserved (pass --force to regenerate)."
    if [[ "${NO_START}" -eq 0 ]]; then
      docker compose up -d $([[ "${FORCE_BUILD}" -eq 1 ]] && echo "--build" || true)
      "${SCRIPT_DIR}/doctor.sh" || true
    fi
    exit 0
  fi
  backup=".env.bak.$(date +%Y%m%d%H%M%S)"
  cp ".env" "${backup}"
  chmod 600 "${backup}"
  info "Backed up previous .env to ${backup}"
fi

# 3. Auto-detect local Corevelos Runtime (CubeAPI / CubeOps / mkcert CA)
DETECTED_LOCAL_RUNTIME=0
DEFAULT_E2B_API_URL="${E2B_API_URL:-http://host.docker.internal:3000}"
DEFAULT_CUBEOPS_URL="${CUBEOPS_URL:-http://host.docker.internal:3010}"
DEFAULT_E2B_DOMAIN="${E2B_DOMAIN:-cube.app}"
DEFAULT_E2B_API_KEY="${E2B_API_KEY:-local-cube-token}"

if curl -fsS --max-time 2 http://127.0.0.1:3000/health >/dev/null 2>&1 || \
   curl -sS --max-time 2 -o /dev/null http://127.0.0.1:3000/templates 2>/dev/null; then
  DETECTED_LOCAL_RUNTIME=1
  ok "Detected local Corevelos Runtime (CubeAPI on port 3000)."
  if command -v ss >/dev/null 2>&1; then
    if ss -tln 2>/dev/null | grep -qE '127\.0\.0\.1:3000\b' && ! ss -tln 2>/dev/null | grep -qE '(0\.0\.0\.0|\*|::):3000\b'; then
      warn "Local CubeAPI appears bound to 127.0.0.1:3000 only."
      warn "Docker containers reach the host via host.docker.internal (bridge IP), which requires CubeAPI on 0.0.0.0:3000."
      warn "If doctor reports CubeAPI unreachable from Docker, set CUBE_API_BIND=0.0.0.0:3000 on the runtime host (or run in source dev mode)."
    fi
  fi
else
  info "No local runtime detected on 127.0.0.1:3000 — you can point Corevelos at a remote runtime node now or later in .env."
fi

# Detect readable custom / mkcert root CA for *.cube.app
DETECTED_CA_SOURCE=""
for candidate in \
  "${SSL_CERT_FILE:-}" \
  "/usr/local/share/ca-certificates/mkcert_development_CA.crt" \
  "/usr/local/share/ca-certificates/cube-rootCA.crt" \
  "/etc/pki/ca-trust/source/anchors/mkcert_development_CA.pem" \
  "/root/.local/share/mkcert/rootCA.pem" \
  "${HOME}/.local/share/mkcert/rootCA.pem"; do
  if [[ -n "${candidate}" && -r "${candidate}" && -s "${candidate}" ]]; then
    DETECTED_CA_SOURCE="${candidate}"
    break
  fi
done
# Also scan standard anchor directories for any mkcert/cube root CA
if [[ -z "${DETECTED_CA_SOURCE}" ]]; then
  for dir in /usr/local/share/ca-certificates /etc/pki/ca-trust/source/anchors; do
    if [[ -d "${dir}" ]]; then
      found="$(find "${dir}" -maxdepth 1 -type f \( -iname '*mkcert*' -o -iname '*cube*' \) -readable 2>/dev/null | head -n 1 || true)"
      if [[ -n "${found}" && -s "${found}" ]]; then
        DETECTED_CA_SOURCE="${found}"
        break
      fi
    fi
  done
fi

NODE_EXTRA_CA_CERTS_VALUE=""
mkdir -p "${ROOT_DIR}/certs"
if [[ -n "${DETECTED_CA_SOURCE}" ]]; then
  cp "${DETECTED_CA_SOURCE}" "${ROOT_DIR}/certs/cube-ca.pem"
  chmod 644 "${ROOT_DIR}/certs/cube-ca.pem"
  NODE_EXTRA_CA_CERTS_VALUE="/certs/cube-ca.pem"
  ok "Copied runtime root CA (${DETECTED_CA_SOURCE}) -> ./certs/cube-ca.pem (mounted at /certs/cube-ca.pem)."
elif [[ "${DETECTED_LOCAL_RUNTIME}" -eq 1 && "${DEFAULT_E2B_DOMAIN}" == "cube.app" ]]; then
  warn "Local runtime uses *.cube.app TLS (mkcert), but no readable rootCA.pem was found by this user."
  warn "Copy it so the container can reach guest envd/Jupyter over HTTPS:"
  warn "  sudo cp /root/.local/share/mkcert/rootCA.pem ./certs/cube-ca.pem && sudo chmod 644 ./certs/cube-ca.pem"
  warn "  Then uncomment NODE_EXTRA_CA_CERTS=/certs/cube-ca.pem in .env and run: docker compose up -d"
fi

echo ""
bold "Configuration"
prompt_val "Corevelos Runtime CubeAPI URL" "${DEFAULT_E2B_API_URL}" CFG_E2B_API_URL
prompt_val "Corevelos Runtime API Key" "${DEFAULT_E2B_API_KEY}" CFG_E2B_API_KEY 1
prompt_val "Corevelos Runtime CubeOps URL" "${DEFAULT_CUBEOPS_URL}" CFG_CUBEOPS_URL
prompt_val "Sandbox domain (e.g. cube.app or sandbox.example.com)" "${DEFAULT_E2B_DOMAIN}" CFG_E2B_DOMAIN
prompt_val "Public Dashboard URL (e.g. http://localhost:8787 or https://sandboxes.example.com)" "${PUBLIC_URL:-http://localhost:8787}" CFG_PUBLIC_URL
prompt_val "Auth mode (local | api-key | none)" "${COREVELOS_AUTH_MODE:-local}" CFG_AUTH_MODE

CFG_PORT="${PORT:-8787}"
CFG_BIND="${COREVELOS_BIND:-127.0.0.1}"
CFG_TRUST_PROXY="false"
CFG_COOKIE_SECURE="false"
if [[ "${CFG_PUBLIC_URL}" == https://* ]]; then
  CFG_TRUST_PROXY="true"
  CFG_COOKIE_SECURE="true"
fi
if [[ "${CFG_PUBLIC_URL}" =~ ^http://([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+):([0-9]+) ]]; then
  if [[ "${BASH_REMATCH[1]}" != "127.0.0.1" ]]; then
    CFG_BIND="0.0.0.0"
  fi
  CFG_PORT="${BASH_REMATCH[2]}"
elif [[ "${CFG_PUBLIC_URL}" =~ ^http://localhost:([0-9]+) ]]; then
  CFG_PORT="${BASH_REMATCH[1]}"
fi

CFG_PG_PASSWORD="$(generate_url_safe_secret)"
CFG_IMAGE="${COREVELOS_IMAGE:-ghcr.io/corevelos/corevelos:latest}"
CFG_SANDBOX_GATEWAY="${CUBE_SANDBOX_GATEWAY:-}"

# 4. Write .env (mode 0600, never print secrets)
umask 077
cat > "${ROOT_DIR}/.env" <<EOF
# Generated by ./scripts/setup.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ)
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

E2B_API_URL=${CFG_E2B_API_URL}
E2B_API_KEY=${CFG_E2B_API_KEY}
CUBEOPS_URL=${CFG_CUBEOPS_URL}
E2B_DOMAIN=${CFG_E2B_DOMAIN}
CUBE_SANDBOX_GATEWAY=${CFG_SANDBOX_GATEWAY}
${NODE_EXTRA_CA_CERTS_VALUE:+NODE_EXTRA_CA_CERTS=${NODE_EXTRA_CA_CERTS_VALUE}}
${NODE_EXTRA_CA_CERTS_VALUE:+# }${NODE_EXTRA_CA_CERTS_VALUE:-# NODE_EXTRA_CA_CERTS=/certs/cube-ca.pem}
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
chmod 600 "${ROOT_DIR}/.env"
ok "Wrote .env (0600) with a generated strong PostgreSQL password."

if [[ "${NO_START}" -eq 1 ]]; then
  info "--no-start specified. Start anytime with: docker compose up -d"
  exit 0
fi

# 5. Pull prebuilt image when available; fall back cleanly to local Dockerfile build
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

# shellcheck disable=SC2086
docker compose up -d ${BUILD_FLAG}

# 6. Wait for /health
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
"${SCRIPT_DIR}/doctor.sh" || true

echo ""
bold "Next Steps"
info "Open the Console : ${CFG_PUBLIC_URL}"
if [[ "${CFG_AUTH_MODE}" == "local" ]]; then
  info "First visit      : Create your local admin email & password on the welcome screen."
fi
info "Bootstrap key    : docker compose exec corevelos cat /data/bootstrap-api-key.txt"
info "Live MicroVM test: ./scripts/doctor.sh --live"
echo ""
