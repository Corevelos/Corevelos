#!/usr/bin/env bash
# CubeSandbox OCI template verification checklist runner.
# Used by GitHub Actions (.github/workflows/templates.yml) and local developers
# before publishing a template image to GHCR.
#
# Usage: scripts/verify-template-image.sh <slug> <image-ref>
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 <slug> <image-ref>" >&2
  exit 2
fi

SLUG="$1"
IMAGE_REF="$2"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="${ROOT_DIR}/templates/${SLUG}/template.json"

if [[ ! -f "${MANIFEST}" ]]; then
  echo "ERROR: Missing template manifest ${MANIFEST}" >&2
  exit 1
fi

PLATFORM="$(jq -r '.platforms // "linux/amd64"' "${MANIFEST}")"
VERIFY_CMD="$(jq -r '.verifyCmd // ""' "${MANIFEST}")"
AIRGAP_CMD="$(jq -r '.airgapVerifyCmd // ""' "${MANIFEST}")"
EXPECTED_ENVD_REF="$(jq -r '.envdRef // "2026.16"' "${MANIFEST}")"

CID=""
CID_AIR=""
cleanup() {
  if [[ -n "${CID}" ]]; then
    docker rm -f "${CID}" >/dev/null 2>&1 || true
  fi
  if [[ -n "${CID_AIR}" ]]; then
    docker rm -f "${CID_AIR}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# Build -p port mappings for every readyHttpChecks entry (host port = 10000 + container port, or 14983 for 49983)
PORT_ARGS=()
CHECKS_JSON="$(jq -c '.readyHttpChecks // [{"port":49983,"path":"/health","status":204}]' "${MANIFEST}")"
mapfile -t CHECK_ROWS < <(echo "${CHECKS_JSON}" | jq -r '.[] | "\(.port) \(.path) \(.status)"')

host_port_for() {
  local cport="$1"
  if [[ "${cport}" == "49983" ]]; then
    echo "14983"
  elif (( cport < 20000 )); then
    echo "$(( cport + 10000 ))"
  else
    echo "$(( (cport % 10000) + 20000 ))"
  fi
}

declare -A MAPPED_PORTS=()
for row in "${CHECK_ROWS[@]}"; do
  read -r cport _ _ <<< "${row}"
  if [[ -z "${MAPPED_PORTS[${cport}]:-}" ]]; then
    hport="$(host_port_for "${cport}")"
    PORT_ARGS+=(-p "127.0.0.1:${hport}:${cport}")
    MAPPED_PORTS["${cport}"]="${hport}"
  fi
done

echo "=== [1/4] Starting ${SLUG} container (${IMAGE_REF}) ==="
CID="$(docker create --platform "${PLATFORM}" "${PORT_ARGS[@]}" "${IMAGE_REF}")"
docker start "${CID}" >/dev/null

echo "=== [2/4] Waiting for CubeSandbox envd & service readiness checks ==="
ALL_READY=0
for attempt in $(seq 1 45); do
  ALL_READY=1
  for row in "${CHECK_ROWS[@]}"; do
    read -r cport cpath cstatus <<< "${row}"
    hport="${MAPPED_PORTS[${cport}]}"
    got="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${hport}${cpath}" 2>/dev/null || echo 000)"
    if [[ "${got}" != "${cstatus}" ]]; then
      ALL_READY=0
      break
    fi
  done
  if [[ "${ALL_READY}" -eq 1 ]]; then
    break
  fi
  sleep 1
done

if [[ "${ALL_READY}" -ne 1 ]]; then
  echo "FAIL: Readiness checks did not pass for ${SLUG}" >&2
  for row in "${CHECK_ROWS[@]}"; do
    read -r cport cpath cstatus <<< "${row}"
    hport="${MAPPED_PORTS[${cport}]}"
    got="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${hport}${cpath}" 2>/dev/null || echo 000)"
    echo "  check :${cport}${cpath} expected=${cstatus} got=${got}" >&2
  done
  docker logs "${CID}" | tail -n 100 >&2 || true
  exit 1
fi

for row in "${CHECK_ROWS[@]}"; do
  read -r cport cpath cstatus <<< "${row}"
  echo "PASS: :${cport}${cpath} -> HTTP ${cstatus}"
done

sleep 2
RUNNING="$(docker inspect -f '{{.State.Running}}' "${CID}")"
if [[ "${RUNNING}" != "true" ]]; then
  echo "FAIL: Container exited prematurely" >&2
  docker logs "${CID}" | tail -n 100 >&2 || true
  exit 1
fi
echo "PASS: container stays running"

ENVD_VER="$(docker exec "${CID}" /usr/bin/envd -version | tr -d '\r\n')"
ENVD_REF_VAL="$(docker exec "${CID}" printenv ENVD_REF | tr -d '\r\n')"
echo "PASS: envd version=${ENVD_VER}, ENVD_REF=${ENVD_REF_VAL}"
if [[ "${ENVD_REF_VAL}" != "${EXPECTED_ENVD_REF}" ]]; then
  echo "FAIL: Expected ENVD_REF=${EXPECTED_ENVD_REF}, got ${ENVD_REF_VAL}" >&2
  exit 1
fi

echo "=== [3/4] Running template verification suite ==="
docker stats --no-stream --format 'IDLE_STATS_BEFORE: mem={{.MemUsage}} cpu={{.CPUPerc}}' "${CID}"
if [[ -n "${VERIFY_CMD}" ]]; then
  docker exec "${CID}" /bin/bash -c "${VERIFY_CMD}"
fi
docker stats --no-stream --format 'IDLE_STATS_AFTER: mem={{.MemUsage}} cpu={{.CPUPerc}}' "${CID}"

docker rm -f "${CID}" >/dev/null
CID=""

if [[ -n "${AIRGAP_CMD}" ]]; then
  echo "=== [4/4] Running zero-egress / air-gapped verification (--network=none, 1 vCPU / 2 GiB) ==="
  CID_AIR="$(docker create --platform "${PLATFORM}" --network=none --cpus=1 --memory=2g "${IMAGE_REF}")"
  docker start "${CID_AIR}" >/dev/null
  docker exec "${CID_AIR}" /bin/bash -c "${AIRGAP_CMD}"
  docker stats --no-stream --format 'AIRGAP_1VCPU_2G_STATS: mem={{.MemUsage}} cpu={{.CPUPerc}}' "${CID_AIR}"
  docker rm -f "${CID_AIR}" >/dev/null
  CID_AIR=""
else
  echo "=== [4/4] No air-gap verification configured for ${SLUG}; skipping ==="
fi

echo "TEMPLATE_VERIFY_PASS: ${SLUG}"
