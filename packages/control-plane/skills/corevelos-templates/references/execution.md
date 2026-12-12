# Running Long Installs Across Tool Deadlines

`run_command` and `start_command` enforce a maximum `300000 ms` (5-minute) execution deadline. For installs exceeding 5 minutes, use the bundled [scripts/run-step.sh](../scripts/run-step.sh) detached runner inside the **build VM**.

## 1. Stage & Launch
1. Verify prerequisites in the build VM: `bash`, GNU `timeout`, `nohup`, and coreutils (`command -v timeout nohup`).
2. Read [scripts/run-step.sh](../scripts/run-step.sh) and stage it into the **build VM** with `write_file` (e.g., `/workspace/run-step.sh`) alongside your pinned install script (e.g., `/workspace/install.sh`). Writing to your local host or agent VM does not stage it in the build VM.
3. Ensure the parent directory of the job directory exists, then launch via a short `run_command`:

```sh
bash /workspace/run-step.sh /workspace/install-job-1 1200 /workspace/install.sh
```

`run-step.sh` creates the job directory atomically (refusing duplicate launches with exit code `3`), detaches with redirected I/O, enforces its own timeout (`1200` seconds here), and atomically writes `exit-code` before setting `phase` to `done`. Run `bash /workspace/run-step.sh --help` for usage and exit codes.

## 2. Poll & Interpret Status
Poll with short `run_command` or `read_file` calls checking `<job>/phase`, `<job>/exit-code`, and `tail -c 6000 <job>/log` (never print secret log lines):

| Observed State | Meaning & Next Action |
| --- | --- |
| `phase: running`, no `exit-code` | Still executing — keep polling within the phase budget; refresh VM lifetime (`refresh_sandbox`) before expiry. |
| `phase: done`, `exit-code: 0` | Process exited `0` — still verify actual installed capability output. |
| `exit-code: 124` | GNU `timeout` expired — inspect log tail, split into smaller steps or adjust budget, and retry in a **new** job directory. |
| `exit-code: 137` | Process killed (SIGKILL / OOM) — inspect memory/disk limits before retrying. |
| `phase: starting`, no live worker | Uncertain launch after transport expiry — inspect `pid`, `phase`, `log`, and `exit-code` before taking action; do not erase and blindly relaunch. |
| Transport / control-plane error | Not necessarily an install failure — check `get_sandbox` state and saved job files first (a paused VM or funding/quota refusal can interrupt a healthy job). |

## 3. Clean Up Before Capture
- Split large installations into multiple bounded job directories (`install-job-1`, `install-job-2`) for cleaner recovery.
- Stop all background workers/descendants, export your recipe and evidence out of the temporary VM, and delete `/workspace/install-job-*` logs and `/workspace/run-step.sh` before calling `create_template_from_sandbox`.
- If verification is interrupted by an external boundary, report the template as **built with acceptance incomplete** (neither verified nor proven broken).
