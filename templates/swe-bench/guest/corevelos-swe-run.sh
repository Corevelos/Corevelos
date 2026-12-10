#!/usr/bin/env bash
# Headless SWE-agent task runner inside a Corevelos MicroVM.
# Works against ANY git repository in /workspace (or the prepared /testbed Django repo).
set -euo pipefail

REPO_URL=""
COMMIT=""
WORKDIR_PATH="/workspace"
TASK=""
TASK_FILE=""
MODEL="${MSWEA_MODEL_NAME:-${MODEL:-}}"
OUTPUT_DIR="/workspace/output"
STEP_LIMIT="50"
COST_LIMIT="3.0"
CONFIG_FILE=""
INSTANCE_ID=""

usage() {
  cat <<'EOF'
Usage: corevelos-swe-run [options]

Runs mini-swe-agent non-interactively (-y --exit-immediately) inside this MicroVM
against any repository in /workspace or the prepared /testbed benchmark, saving
trajectory.json, prediction.patch, and optional predictions.jsonl.

Options:
  --task <prompt>         Task description / issue prompt
  --task-file <path>      Read task prompt from a file
  --dir <path>            Target repository working directory (default: /workspace)
  --repo <git-url>        Optional git repository URL to clone into --dir
  --commit <ref>          Optional git commit/tag/branch to check out after cloning
  --model <litellm-id>    LiteLLM model name (or set MSWEA_MODEL_NAME / MODEL)
  --config <yaml>         Optional mini-swe-agent YAML config
  --output-dir <dir>      Output directory for trajectory.json & prediction.patch (default: /workspace/output)
  --instance-id <id>      Optional SWE-bench instance_id to also emit predictions.jsonl
  --step-limit <n>        Maximum agent steps (default: 50)
  --cost-limit <usd>      Maximum USD spend (default: 3.0)
  -h, --help              Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --task) TASK="$2"; shift 2 ;;
    --task-file) TASK_FILE="$2"; shift 2 ;;
    --dir) WORKDIR_PATH="$2"; shift 2 ;;
    --repo) REPO_URL="$2"; shift 2 ;;
    --commit) COMMIT="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --config) CONFIG_FILE="$2"; shift 2 ;;
    --output-dir) OUTPUT_DIR="$2"; shift 2 ;;
    --instance-id) INSTANCE_ID="$2"; shift 2 ;;
    --step-limit) STEP_LIMIT="$2"; shift 2 ;;
    --cost-limit) COST_LIMIT="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -n "${TASK_FILE}" ]]; then
  TASK="$(cat "${TASK_FILE}")"
fi
if [[ -z "${TASK}" ]]; then
  echo "Error: provide --task or --task-file" >&2
  exit 2
fi
if [[ -z "${MODEL}" ]]; then
  echo "Error: provide --model or set MSWEA_MODEL_NAME / MODEL" >&2
  exit 2
fi

if [[ -n "${REPO_URL}" ]]; then
  if [[ -d "${WORKDIR_PATH}/.git" ]]; then
    echo "Repository already exists at ${WORKDIR_PATH}; skipping clone" >&2
  else
    mkdir -p "$(dirname "${WORKDIR_PATH}")"
    git clone "${REPO_URL}" "${WORKDIR_PATH}"
  fi
fi

if [[ -n "${COMMIT}" ]]; then
  git -C "${WORKDIR_PATH}" checkout "${COMMIT}"
fi

mkdir -p "${OUTPUT_DIR}"
TRAJ_PATH="${OUTPUT_DIR}/trajectory.json"
PATCH_PATH="${OUTPUT_DIR}/prediction.patch"

export MSWEA_CONFIGURED=true

CMD=(
  /usr/local/bin/mini
  --model "${MODEL}"
  --task "${TASK}"
  --yolo
  --exit-immediately
  --cost-limit "${COST_LIMIT}"
  --output "${TRAJ_PATH}"
)
if [[ -n "${CONFIG_FILE}" ]]; then
  CMD+=(--config "${CONFIG_FILE}")
elif [[ -f "${MSWEA_GLOBAL_CONFIG_DIR:-/root/.config/mini-swe-agent}/corevelos-swe.yaml" ]]; then
  CMD+=(--config "${MSWEA_GLOBAL_CONFIG_DIR:-/root/.config/mini-swe-agent}/corevelos-swe.yaml")
fi

(
  cd "${WORKDIR_PATH}"
  "${CMD[@]}"
)

if git -C "${WORKDIR_PATH}" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git -C "${WORKDIR_PATH}" diff > "${PATCH_PATH}"
  if [[ -n "${INSTANCE_ID}" ]]; then
    /opt/swe-agent/venv/bin/python - "${INSTANCE_ID}" "${MODEL}" "${PATCH_PATH}" "${OUTPUT_DIR}/predictions.jsonl" <<'PY'
import json, pathlib, sys
instance_id, model, patch_path, out_path = sys.argv[1:5]
row = {
    "instance_id": instance_id,
    "model_name_or_path": model,
    "model_patch": pathlib.Path(patch_path).read_text(encoding="utf-8"),
}
pathlib.Path(out_path).write_text(json.dumps(row) + "\n", encoding="utf-8")
PY
  fi
fi

echo "Done: trajectory=${TRAJ_PATH} patch=${PATCH_PATH}"
