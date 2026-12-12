---
name: corevelos-runtime
description: Provision and size Corevelos sandboxes (`cpu`, `memory`, `rootfsSize`), run shell commands and stateful code kernels (`run_command`, `run_code`), manage background processes and stdin (`start_command`, `observe_process_output`), and transfer guest files or images (`read_file`, `write_file`, `copy_file`, `read_image`). Use for executing software, cloning repos, or guest file work. Do not use for reusable images (`corevelos-templates`), snapshots/volumes (`corevelos-state`), or previews/egress (`corevelos-networking`).
---

# Sandboxes, Execution & Guest Files

Use `corevelos` for shared response contracts, idempotency, and cleanup. Tool names below carry the `corevelos_` prefix in MCP. Every file path is an **absolute guest path** (host files are inaccessible).

## 1. Provision & Size Sandboxes
- **Discover bases:** `list_templates` / `get_template` select an accessible `READY` template by ID or alias. `get_template` exposes baseline `cpu`/`memory` and optional `maxCpu`/`maxMemory` bounds when hotplug sizing is supported. Ordinary execution does not require building a new template.
- **Create:** `create_sandbox` accepts optional `template`, `timeoutSeconds` (seconds; `-1` unlimited while funded), `cpu` (whole vCPU millicores, `1000..64000`, step `1000`, within template `[cpu, maxCpu]`), `memory` (MiB, `128..262144`, step `128`, within template `[memory, maxMemory]`), `rootfsSize` (writable disk scale-up in `512Mi` Kubernetes-quantity multiples such as `"4Gi"` or `"20Gi"`, subject to tier disk caps), string `metadata`/`envs`, `network`, `volumeMounts`, `backend`, `restartPolicy`/`restartBackoff`/`livenessProbe`, `autoPause`, `autoResume`, `idleTimeoutSeconds`, `pausedTtlSeconds`, `exposure` (`"restricted"` default), `projectId`, `idempotencyKey`.
- **Track & reclaim:** Save `sandboxId`. Confirm state with `get_sandbox` or filter with `list_sandboxes` (supports `state`, `projectId`, `metadata`, `nextToken`). `kill_sandbox` idempotently deletes the VM and local disk — export deliverables first.
- **Scale rule:** MCP is for interactive sandbox work. For **10+ parallel sandboxes**, eval sweeps, or bulk cleanup, use the Corevelos Python SDK (`AsyncSandbox`), TypeScript SDK (`Sandbox.bulkKill`), or CLI (`corevelos sandbox kill --metadata ...`) instead of sequential MCP loops.

## 2. Commands & Code Kernels
- **`run_command(sandboxId, command, cwd?, envs?, timeoutMs?)`:** `timeoutMs` is in **milliseconds** (default `30000`, max `300000`), independent of VM `timeoutSeconds`. Always inspect `exitCode`, `stdout`, `stderr`, and `error` — a nonzero exit returns inside a successful MCP response.
- **`run_code(sandboxId, code, language?, envs?, timeoutMs?)`:** Runs in a stateful kernel (`results`, `logs`, optional kernel `error`; max 1,000,000 chars). The accepted `language` enum (`python`, `javascript`, `typescript`, `r`, `java`, `bash`) does **not** guarantee a kernel is installed in every template — probe first or fall back to `run_command`. Variables and side effects persist across calls.
- **Hygiene rules:**
  - Inspect project manifests, entry points, and installed runtimes before running installs or commands.
  - Preserve producer exit codes when filtering output (e.g., `set -o pipefail`); a trailing `tail`/`grep` can mask failure.
  - Treat a missing CLI utility as a capability gap (use an installed runtime or platform tool), not proof the VM failed.
  - Verify real behavior with a representative input; install or startup success alone is insufficient.

## 3. Background Processes & Stdin
- **`start_command(sandboxId, command, cwd?, envs?, timeoutMs?, stdin?)`:** Returns `pid` immediately without blocking the tool call, **but still enforces a finite `timeoutMs` (max 300,000 ms)**. For installs exceeding 5 minutes, use the detached runner in `corevelos-templates` (`references/execution.md`).
- **Avoid raw shell `&` in `run_command`:** Descendants can keep stdout/stderr open and hang the foreground transport. Prefer `start_command` for observable jobs.
- **Observe output:**
  - `list_processes(sandboxId)` lists running and captured processes (may wake auto-resuming VMs).
  - `get_process_output(sandboxId, pid)` returns retained stdout/stderr tail, running/exit status, and dropped-byte counters.
  - `observe_process_output(sandboxId, pid, waitMs?)` (when registered) streams SSE events for a bounded window (`waitMs` default `5000`, max `30000`; stops at 100 events or ~180 KB). `complete: false` means keep polling, not failure. Repeated tails are not new output.
  - For large output, redirect to a guest file and page it with `read_file` rather than relying on retained tails.
- **Interactive input & cleanup:** `send_process_stdin(sandboxId, pid, data?, eof?)` requires `stdin: true` at launch (max 64 KiB; include `\n` for line readers; `eof: true` closes input). Terminate leftovers with `kill_process(sandboxId, pid)`. After a timeout, inspect existing processes before starting a duplicate.

## 4. Guest Files & Images

| Tool | Exact Contract & Limits |
| --- | --- |
| `read_file` | UTF-8 paged by UTF-16 code units (`offset`, `limit` default 8192, max 65536). Follow `nextOffset` until `null`. On `page_budget_exceeded`, retry the same `offset` with a smaller `limit`. |
| `write_file` | Replaces UTF-8 file (max 1 MiB; empty string truncates). |
| `read_file_bytes` | Paged canonical base64 (`offset`/`limit` in bytes, max 64 KiB/page; check `totalBytes`). |
| `write_file_bytes` | Replaces binary file with canonical base64 (**max 64 KiB decoded**; cannot append chunks — use guest download/artifact transfer for larger binaries). |
| `copy_file` | *(When registered)* Copies one regular file (**max 1 MiB**) between authorized sandboxes with SHA-256 readback verification; destination parent must exist; replaces content only (does not preserve permissions/ownership). Prefer over echoing base64 in model text. |
| `list_files` | Directory entries (`depth` 1–5, `offset`, `limit` default 50, max 100). Follow `nextOffset`. |
| `get_file_info` / `file_exists` | `get_file_info` errors on missing paths; use `file_exists` to probe cleanly. |
| `make_directory` / `move_file` / `remove_file` | `make_directory` creates parents; `move_file(from, to)` requires destination not to exist; `remove_file` deletes files and directories **recursively**. |
| `read_image` | *(When registered)* Native PNG/JPEG read (**max 256 KiB**, max 8192×8192 per side, max 16M pixels). Resize inside the guest first if larger. |

## 5. Sequencing & Integrity
- Parallelize only independent reads or commands; wait for producers to finish before reading or executing their outputs.
- Before treating missing files or output as data loss, verify `sandboxId`, absolute path, filters, `depth`, and paging cursors (restored hostnames are not unique VM identities).
- Verify file checksums/contents and process exit codes independently of MCP transport success.
- Use `corevelos-networking` for HTTP/preview checks and `corevelos-state` for persistence or lifecycle management.
