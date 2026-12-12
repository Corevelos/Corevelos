#!/usr/bin/env bash
# Run INSIDE a dedicated Corevelos build VM so logs and exit codes survive
# 5-minute MCP/API command deadlines.
set -u

usage() {
  cat <<'EOF'
Usage:
  bash run-step.sh <abs-new-job-dir> <timeout-seconds> <abs-install-script>
  bash run-step.sh --help

Runs <abs-install-script> detached under GNU timeout inside a build VM, writing:
  <job>/phase      starting | running | done
  <job>/pid        background worker PID
  <job>/log        combined stdout/stderr log
  <job>/exit-code  integer exit status (written atomically before phase=done)

Arguments:
  <abs-new-job-dir>     Absolute path to a directory that does NOT yet exist.
  <timeout-seconds>     Integer 1..99999 seconds enforced via GNU timeout.
  <abs-install-script>  Absolute path to a readable bash script.

Exit codes:
  0  Worker launched (or --help displayed)
  2  Invalid arguments, unreadable script, or missing GNU timeout
  3  Job directory already exists (inspect existing phase/pid/log/exit-code)
EOF
}

if [[ ${1:-} == --help || ${1:-} == -h ]]; then
  usage
  exit 0
fi

if [[ ${1:-} == --worker ]]; then
  job=$2
  seconds=$3
  script=$4
  printf 'running\n' > "$job/phase"
  timeout --signal=TERM --kill-after=15s "${seconds}s" bash "$script" > "$job/log" 2>&1
  result=$?
  printf '%s\n' "$result" > "$job/exit-code.tmp"
  mv -- "$job/exit-code.tmp" "$job/exit-code"
  printf 'done\n' > "$job/phase"
  exit "$result"
fi

if [[ $# != 3 || $1 != /* || $3 != /* || ! $2 =~ ^[1-9][0-9]{0,4}$ ]]; then
  usage >&2
  exit 2
fi

job=$1
seconds=$2
script=$3
[[ -r $script ]] || { printf 'Install script is unreadable: %s\n' "$script" >&2; exit 2; }
command -v timeout >/dev/null || { printf 'GNU timeout is required\n' >&2; exit 2; }
# Atomic admission: retrying this launcher cannot install twice into the same job.
mkdir -- "$job" || { printf 'Job already exists; read its phase, pid, log and exit-code instead of relaunching\n' >&2; exit 3; }
printf 'starting\n' > "$job/phase"
nohup bash "${BASH_SOURCE[0]}" --worker "$job" "$seconds" "$script" </dev/null >/dev/null 2>&1 &
printf '%s\n' "$!" > "$job/pid"
printf 'Started job %s (pid %s); poll exit-code and tail log\n' "$job" "$!"
