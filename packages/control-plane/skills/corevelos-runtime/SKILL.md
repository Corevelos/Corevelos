---
name: corevelos-runtime
description: Run applications or code in Corevelos sandboxes and manage processes, stdin, guest files and images. Use for building/running software, cloning repositories or transferring files; use corevelos-templates when the deliverable is a reusable environment.
---

# Execution and guest files

Use `corevelos` for shared contracts and cleanup. Names below have the `corevelos_` prefix in MCP. All paths are absolute guest paths, never developer-host paths.

## Provision and execute

- `list_templates` / `get_template`: choose an accessible `READY` template by ID/alias; ordinary execution does not require a new template. Creation/build operations belong to `corevelos-templates`.
- `create_sandbox`: optional `template`, `timeoutSeconds` (seconds), string `metadata`/`envs`, `network`, `volumeMounts`, `autoPause`, `autoResume`, `exposure`, `projectId`, `idempotencyKey`. Save `sandboxId`. Deployment defaults/ceilings apply; `get_sandbox` confirms state. `list_sandboxes` supports metadata/state/project filters and `nextToken`.
- `run_command`: `sandboxId`, `command`, optional `cwd`, `envs`, `timeoutMs`. Inspect `exitCode`, `stdout`, `stderr`, `error`; a nonzero exit does not set MCP failure. Command deadlines are milliseconds (default 30,000; tool maximum 300,000), independent of VM lifetime.
- `run_code`: `sandboxId`, `code`, optional `language`, `envs`, `timeoutMs`; returns `results`, `logs`, optional kernel `error`. The enum describes accepted languages, not installed kernels. Use a template with the required runtime or inspect/probe support. Kernels retain state; replay may repeat side effects. Shell execution is available when a kernel is unsuitable.
- `kill_sandbox` reclaims VM and local disk, idempotently. Export deliverables first.

Check required runtimes/utilities in the selected guest before depending on them; image contents vary. Prefer an available platform tool or runtime equivalent to installing packages for simple inspection. Treat a missing utility as a capability gap, not proof that the application or VM failed. Preserve the producing command’s exit status when filtering/formatting output; a successful trailing command can mask failure.

For an unfamiliar application or repository, inspect its manifests, entry points and configuration requirements before choosing commands or installing dependencies. Use its documented interface and a representative input to verify the requested behavior; successful installation or startup alone is insufficient. Keep user data and working outputs while correcting the failed step.

## Background work

`start_command` accepts command options plus `stdin`; returns `pid`. It frees the tool call, but still has a finite execution deadline. Choose a sufficient deadline for the task. `list_processes` distinguishes running/captured processes. `get_process_output` returns retained stdout/stderr, running/exit status and dropped-output counters. `observe_process_output` takes `pid`, `waitMs` (max 30,000) and yields a bounded event window: `complete=false` requires another observation, not an assumption of failure. Repeated tails are not new output.

`send_process_stdin` needs `sandboxId`, `pid`, `data` (include newline for line readers), optional `eof`; it only works when started with `stdin:true`. `kill_process` terminates leftovers. For large output, write a guest file and page it rather than assuming captured tails are complete.

Shell `&` alone does not guarantee the foreground transport closes: descendants can retain its streams. Prefer `start_command` for observable bounded jobs. After a timeout inspect existing processes/output before launching a replacement.

## File contracts

| Tools | Important inputs/results |
| --- | --- |
| `read_file`, `list_files` | `sandboxId`, `path`, optional `offset`/`limit`; follow returned `nextOffset` until null. Text offsets count UTF-16 units; directory offsets count entries. |
| `read_file_bytes` | Same paging fields, byte offsets; decode `base64`, use `totalBytes`. |
| `write_file`, `write_file_bytes` | `path` plus `content` or canonical `base64`; replace the file. Binary write maximum is 64 KiB, not appendable chunk transfer. |
| `copy_file` | `sourceSandboxId`, `sourcePath`, `destinationSandboxId`, `destinationPath`; copies one file up to 1 MiB between authorized VMs, replaces destination content, and returns byte count/SHA-256 after readback. Prefer it for opaque payloads; it does not preserve permissions. |
| `get_file_info`, `file_exists` | `path`; return file metadata or `exists`. |
| `make_directory`, `remove_file` | `path`; mutation confirmation. |
| `move_file` | `sandboxId`, `from`, `to` (absolute paths); returns `moved`. |
| `read_image` | PNG/JPEG native image plus metadata; maximum 256 KiB and 16 million pixels. Resize in the guest first if needed. |

Requested page sizes are ceilings; byte/wire budgets can return fewer items. For larger transfers use a supported guest download/artifact channel; repeated binary writes overwrite earlier chunks. Sequence dependent operations: wait for a producer to finish before reading or executing its output; parallelize only independent work. Before treating missing output as data loss, check resource ID, path, filters, depth and pagination; restored hostnames are not unique VM identities. Verify content/checksums and process exit independently of transport success. Use `corevelos-networking` for HTTP verification and `corevelos-state` for persistence/lifecycle.
