#!/usr/bin/env bash
# Run INSIDE the dedicated build VM. Log + real exit code survive tool deadlines.
set -u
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
  printf 'usage: bash run-step.sh /absolute/new-job-directory seconds /absolute/install-script\n' >&2
  exit 2
fi
job=$1
seconds=$2
script=$3
[[ -r $script ]] || { printf 'Install script is unreadable\n' >&2; exit 2; }
command -v timeout >/dev/null || { printf 'GNU timeout is required\n' >&2; exit 2; }
# Atomic admission: retrying this launcher cannot install twice into the same job.
mkdir -- "$job" || { printf 'Job already exists; read its phase, pid, log and exit-code instead of relaunching\n' >&2; exit 3; }
printf 'starting\n' > "$job/phase"
nohup bash "${BASH_SOURCE[0]}" --worker "$job" "$seconds" "$script" </dev/null >/dev/null 2>&1 &
printf '%s\n' "$!" > "$job/pid"
printf 'Started job %s (pid %s); poll exit-code and tail log\n' "$job" "$!"
