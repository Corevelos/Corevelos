---
name: corevelos-runtime
description: Provision and size Corevelos MicroVM sandboxes (`cpu`, `memory`, `rootfsSize`), run foreground commands and stateful code kernels (`run_command`, `run_code`, `corevelos exec`), manage background processes and stdin (`start_command`, `observe_process_output`), and transfer guest files or images (`read_file`, `write_file`, `files upload/download`, `copy_file`, `read_image`). Use for isolated code execution, repo testing, or guest file operations. Do not use for reusable images (`corevelos-templates`), snapshots/volumes (`corevelos-state`), previews/egress (`corevelos-networking`), or 10+ parallel eval fleets (`corevelos-evals-and-sdks`).
license: Apache-2.0
metadata:
  author: corevelos
  version: "1.0.0"
---

# Sandboxes, Execution, Processes & Guest Files

Use `corevelos` for auth checks, response envelopes, idempotency, and cleanup. All guest paths are **absolute Linux paths inside the MicroVM** (e.g., `/workspace/...`, `/home/user/...`). Read [references/cli-and-mcp-runtime.md](references/cli-and-mcp-runtime.md) for exact CLI flags, MCP byte limits, and SDK method equivalents.

## 1. Provision & Size a Sandbox

1. **Discover a base template (optional):** Use `list_templates` / `get_template` (MCP) or `corevelos template list` (CLI) to verify a `READY` template ID or alias and inspect baseline `cpu`/`memory` plus optional `maxCpu`/`maxMemory` hotplug ceilings.
2. **Create with explicit sizing and lifetime:**
   - **MCP (`create_sandbox`):** Optional `template`, `timeoutSeconds` (seconds; `-1` unlimited while funded), `cpu` (whole vCPU millicores `1000..64000`, step `1000`, within `[cpu, maxCpu]`), `memory` (MiB `128..262144`, step `128`, within `[memory, maxMemory]`), `rootfsSize` (writable disk scale-up in `512Mi` Kubernetes quantities like `"4Gi"` or `"20Gi"`), `metadata`, `envs`, `network`, `volumeMounts`, `backend` (`xfs|s3|jfs|cubestor`), `restartPolicy`/`restartBackoff`/`livenessProbe`, `autoPause`, `autoResume`, `idleTimeoutSeconds`, `pausedTtlSeconds`, `exposure` (`"restricted"` default), `projectId`, `idempotencyKey`.
   - **CLI:**
     ```bash
     id=$(corevelos sandbox create --timeout-seconds 600 --auto-pause false --metadata purpose=task)
     ```
     `sandbox create` prints only the bare `sandboxId` on stdout (pass `--verbose` for diagnostics on stderr; `--show-token` only when explicitly needed).
3. **Inspect & reclaim:**
   - Confirm state with `get_sandbox` / `corevelos sandbox get "$id" --json` or `list_sandboxes` / `corevelos sandbox list --json`.
   - Export deliverables first, then terminate with `kill_sandbox` / `corevelos sandbox kill "$id"` (idempotent).
4. **Scale boundary:** For **10+ parallel sandboxes**, eval sweeps, or bulk cleanup, load `corevelos-evals-and-sdks` (`AsyncSandbox` / `Sandbox.bulkKill` / `corevelos sandbox kill --metadata ... --dry-run`) instead of sequential MCP loops.

## 2. Foreground Commands & Stateful Code Kernels

- **Shell commands (`run_command` / `corevelos exec` / `sandbox.commands.run`):**
  - Always pass an explicit `timeoutMs` (milliseconds; default `30000`, max `300000` in MCP), independent of VM `timeoutSeconds`.
  - CLI separates guest arguments with `--` and propagates the guest exit code directly:
    ```bash
    corevelos exec "$id" --cwd /workspace --timeout-ms 120000 -- pytest -q
    ```
  - In MCP, a nonzero `exitCode` arrives inside a successful response (`isError` unset) — always check `exitCode`, `stdout`, `stderr`, and `error`.
  - Use `set -o pipefail` when piping to `tail`/`grep` so failing producers are never masked.
- **Stateful code kernels (`run_code` / `sandbox.runCode`):**
  - Supports `python`, `javascript`, `typescript`, `r`, `java`, `bash` (max 1,000,000 chars); variables and state persist across calls.
  - Accepted enum values do **not** guarantee a kernel is installed in every template — probe first or fall back to `run_command`.
  - Concurrent calls on the same active kernel return `409`; use separate sandboxes for concurrent execution.
- **Interactive PTY (`corevelos sandbox connect` / `sandbox.pty.connect`):**
  - Requires a real TTY (human terminal) and is intentionally excluded from non-interactive agent pipelines and MCP. Agents must use `run_command`, `start_command`, and `send_process_stdin`.

## 3. Background Processes & Stdin

- **Launch:** `start_command(sandboxId, command, cwd?, envs?, timeoutMs?, stdin?)` returns `pid` immediately, **but still enforces a finite `timeoutMs` (max 300,000 ms)**. Avoid raw shell `&` inside `run_command` (open stdio descriptors can hang foreground transport). For installs exceeding 5 minutes, use `corevelos-templates` (`references/execution.md`).
- **Observe output:**
  - `list_processes(sandboxId)` lists tracked/running processes (may wake auto-resuming VMs).
  - `get_process_output(sandboxId, pid)` returns retained stdout/stderr tail, running/exit status, and dropped-byte counters.
  - `observe_process_output(sandboxId, pid, waitMs?)` *(when registered)* streams bounded SSE output (`waitMs` default `5000`, max `30000`; caps at 100 events or ~180 KB). `complete: false` means keep polling, not failure.
  - For large logs, redirect to a guest file and page via `read_file` instead of relying on retained tails.
- **Stdin & cleanup:** `send_process_stdin(sandboxId, pid, data?, eof?)` requires `stdin: true` at launch (max 64 KiB; include `\n` for line readers; `eof: true` closes stdin). Terminate leftovers with `kill_process(sandboxId, pid)`. After a transport timeout, inspect `list_processes` before launching duplicates.

## 4. Guest Files & Images

- **Host ↔ Guest transfers (CLI / SDK):** Use `corevelos files upload <id> <localFile> <guestPath>` and `corevelos files download <id> <guestPath> <localFile> [--force]` (raw byte-preserving; refuses overwrite without `--force`; mode `0600`). MCP has no host filesystem access.
- **MCP guest file tools:**
  - Text: `read_file` (paged by UTF-16 code units; follow `nextOffset` until `null`; shrink `limit` on `page_budget_exceeded`), `write_file` (replaces UTF-8 file, max 1 MiB).
  - Binary: `read_file_bytes` (paged base64, max 64 KiB/page), `write_file_bytes` (replaces binary file, max 64 KiB decoded — use CLI or guest download for larger binaries).
  - Sandbox-to-sandbox: `copy_file` *(when registered)* copies a regular file (max 1 MiB) directly between authorized sandboxes with SHA-256 verification without echoing base64 through model context.
  - Navigation & mutation: `list_files` (`depth` 1–5, follow `nextOffset`), `file_exists` (clean probe), `get_file_info` (errors when missing), `make_directory`, `move_file` (destination must not exist), `remove_file` (**recursive delete**).
  - Images: `read_image` *(when registered)* reads guest PNG/JPEG up to 256 KiB and 16M pixels (resize in-guest first if larger).

## 5. Verification & Integrity

- Wait for producer commands to finish before reading their outputs; parallelize only independent operations.
- Before assuming missing files are data loss, verify `sandboxId`, absolute guest path, `depth`, and paging cursors.
- Verify real behavior with representative inputs and checksums/exit codes — transport `200` alone does not prove guest success.
