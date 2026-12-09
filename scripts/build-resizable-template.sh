#!/usr/bin/env bash
# Build an OCI-backed Corevelos Runtime template with dynamic CPU/memory hotplug
# ceilings (default: baseline 1 vCPU / 2048 MiB -> ceiling 16 vCPU / 32768 MiB)
# so one template serves S, M, L, XL, and XXL machine sizes on x86_64 hosts.
set -euo pipefail

IMAGE="cube-sandbox-int.tencentcloudcr.com/cube-sandbox/sandbox-code:latest"
ALIAS=""
CPU="1000"
MEMORY="2048"
MAX_CPU="16000"
MAX_MEMORY="32768"
DISK="2G"
PROBE_PORT="49999"
PROBE_PATH="/health"
EXPOSE_PORTS=("49983" "49999")
INJECT_ENVD=0
ALLOW_INTERNET=1
WITH_CUBE_CA=1
CLI_BIN="${CUBE_TEMPLATE_CLI:-cubemastercli}"

usage() {
  cat <<'EOF'
Usage: ./scripts/build-resizable-template.sh [options]

Builds a Corevelos Runtime template with v0.9+ dynamic hotplug bounds so one
template cleanly supports S (1 vCPU / 2 GB) through XXL (16 vCPU / 32 GB).

Options:
  --image <ref>           Source OCI image (default: sandbox-code:latest)
  --alias <name>          Optional alias to assign once READY (e.g. corevelos-base)
  --cpu <mcpu>            Baseline CPU in millicores (default: 1000)
  --memory <mib>          Baseline memory in MiB (default: 2048)
  --max-cpu <mcpu>        Hotplug CPU ceiling in millicores (default: 16000)
  --max-memory <mib>      Hotplug memory ceiling in MiB, 128 MiB step (default: 32768)
  --disk <size>           Writable layer size (default: 2G)
  --probe <port>          HTTP readiness probe port, or 0 to disable (default: 49999)
  --probe-path <path>     HTTP readiness probe path (default: /health)
  --expose-port <port>    Additional port to expose (repeatable; 49983 & 49999 included by default)
  --inject-envd           Inject guest envd into a standard Docker/OCI image
  --no-internet           Disable default internet egress on the template
  --no-cube-ca            Skip baking the CubeEgress root CA into the template rootfs
  -h, --help              Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --image) IMAGE="$2"; shift 2 ;;
    --alias) ALIAS="$2"; shift 2 ;;
    --cpu) CPU="$2"; shift 2 ;;
    --memory) MEMORY="$2"; shift 2 ;;
    --max-cpu) MAX_CPU="$2"; shift 2 ;;
    --max-memory) MAX_MEMORY="$2"; shift 2 ;;
    --disk) DISK="$2"; shift 2 ;;
    --probe) PROBE_PORT="$2"; shift 2 ;;
    --probe-path) PROBE_PATH="$2"; shift 2 ;;
    --expose-port) EXPOSE_PORTS+=("$2"); shift 2 ;;
    --inject-envd) INJECT_ENVD=1; shift ;;
    --no-internet) ALLOW_INTERNET=0; shift ;;
    --no-cube-ca) WITH_CUBE_CA=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

command -v "${CLI_BIN}" >/dev/null 2>&1 || {
  echo "Error: ${CLI_BIN} not found in PATH. Run this script on your Corevelos Runtime host." >&2
  exit 1
}

if (( MAX_CPU < CPU || MAX_CPU % 1000 != 0 )); then
  echo "Error: --max-cpu (${MAX_CPU}) must be a whole-vCPU multiple >= --cpu (${CPU})." >&2
  exit 1
fi

if (( MAX_MEMORY < MEMORY || (MAX_MEMORY - MEMORY) % 128 != 0 )); then
  echo "Error: --max-memory (${MAX_MEMORY}) must be >= --memory (${MEMORY}) in 128 MiB steps." >&2
  exit 1
fi

CMD=(
  "${CLI_BIN}" tpl create-from-image
  --image "${IMAGE}"
  --cpu "${CPU}"
  --memory "${MEMORY}"
  --max-cpu "${MAX_CPU}"
  --max-memory "${MAX_MEMORY}"
  --writable-layer-size "${DISK}"
)

# Deduplicate exposed ports while preserving order
SEEN_PORTS=""
for p in "${EXPOSE_PORTS[@]}"; do
  if [[ ",${SEEN_PORTS}," != *",${p},"* ]]; then
    CMD+=(--expose-port "${p}")
    SEEN_PORTS="${SEEN_PORTS},${p}"
  fi
done

if [[ "${PROBE_PORT}" != "0" && -n "${PROBE_PORT}" ]]; then
  CMD+=(--probe "${PROBE_PORT}" --probe-path "${PROBE_PATH}")
fi

if [[ "${ALLOW_INTERNET}" -eq 1 ]]; then
  CMD+=(--allow-internet-access)
fi

if [[ "${WITH_CUBE_CA}" -eq 0 ]]; then
  CMD+=(--with-cube-ca=false)
fi

if [[ "${INJECT_ENVD}" -eq 1 ]]; then
  CMD+=(--enable-inject-envd)
fi

if [[ -n "${ALIAS}" ]]; then
  CMD+=(--alias "${ALIAS}")
fi

CMD+=(--json)

echo "Building hotplug-ready template:"
echo "  image:      ${IMAGE}"
echo "  baseline:   ${CPU}m CPU / ${MEMORY} MiB RAM / ${DISK} disk"
echo "  ceilings:   maxCpu=${MAX_CPU}m / maxMemory=${MAX_MEMORY} MiB"
echo "  alias:      ${ALIAS:-<none>}"
echo ""

OUTPUT="$("${CMD[@]}")"
echo "${OUTPUT}"

TEMPLATE_ID="$(printf '%s' "${OUTPUT}" | sed -n 's/.*"template_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
if [[ -n "${TEMPLATE_ID}" ]]; then
  echo ""
  echo "Template READY: ${TEMPLATE_ID}"
  "${CLI_BIN}" tpl info "${TEMPLATE_ID}" --json || true
fi
