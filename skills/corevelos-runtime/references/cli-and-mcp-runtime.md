# Runtime CLI, MCP & SDK Quick Reference

## 1. CLI Commands (`corevelos`)

| Action | Exact Invocation | Output Contract |
| --- | --- | --- |
| Workspaces / projects | `corevelos workspace list` · `corevelos workspace projects` | JSON accessible workspaces and project IDs |
| Create VM | `corevelos sandbox create [--template <id>] [--project <id>] [--cpu <millicores>] [--memory <MiB>] [--rootfs-size <size>] [--timeout-seconds <n\|-1>] [--idle-timeout-seconds <n>] [--paused-ttl-seconds <n>] [--auto-pause-memory true] [--exposure public\|restricted] [--auto-pause true\|false] [--auto-resume true\|false] [--idempotency-key <key>] [--metadata K=V]... [--volume id:/path[:ro]]... [--network <json-file>] [--backend xfs\|s3\|jfs\|cubestor] [--restart-policy Never\|OnFailure\|Always] [--restart-backoff <json-file>] [--liveness-probe <json-file>] [--spec <json-file>] [--env K=V]... [--verbose] [--show-token]` | Bare `sandboxId` on stdout; diagnostics/token on stderr |
| List VMs | `corevelos sandbox list [--json \| --format json\|table] [--project <id>] [--limit <1-200>] [--state running\|paused\|pausing\|unknown] [--metadata K=V]... [--next-token <cursor>]` | Table or JSON |
| Quota summary | `corevelos sandbox summary` | JSON active/paused quota summary |
| Group summary | `corevelos sandbox groups [--group-by <key>] [--project <id>] [--state running\|paused\|pausing\|unknown] [--limit <1-200>]` | JSON sandboxes grouped by metadata key |
| Inspect VM | `corevelos sandbox get <id> [--json \| --format json\|table] [--cost]` | Text (includes `vCPUs`, `memory`, `disk`) or JSON (`cost` added when `--cost`) |
| Check running | `corevelos sandbox is-running <id>` | JSON (`{ "running": boolean }`, does not wake paused VM) |
| Pause / resume | `corevelos sandbox pause <id>` · `corevelos sandbox resume <id> [--timeout-seconds <n\|-1>] [--auto-pause true\|false]` | Status line |
| Fork / rollback | `corevelos sandbox fork <id> [--snapshot-mode full\|fs-only] [--snapshot-name <name>] [--timeout-seconds <n\|-1>] [--idempotency-key <key>] [--show-token]` · `corevelos sandbox rollback <id> <snapshotId>` | Bare child `sandboxId` (fork) or JSON (rollback) |
| Set timeout / refresh | `corevelos sandbox timeout <id> <seconds\|-1>` · `corevelos sandbox refresh <id> [--extend-by-seconds <n>]` | JSON updated lifetime / clamp info |
| Hot-attach volume | `corevelos sandbox attach-volume <id> <volumeId> <guestPath> [--read-only]` | JSON `{ "attached": true, ... }` |
| Egress policy | `corevelos sandbox network-get <id>` · `corevelos sandbox network-set <id> --file <json-file>` | JSON normalized egress policy (secrets redacted) |
| Preview URL & TCP | `corevelos preview <id> [port] [--path <p>] [--show-token]` · `corevelos sandbox exposed-port <id> <port>` | Preview URL or JSON TCP endpoint |
| Signed preview / scoped token | `corevelos sandbox preview-token <id> [port] [--ttl-seconds <n>]` · `corevelos sandbox token-create <id> --scope <exec\|pty\|files\|ports>... [--port <n>]... [--ttl-seconds <n>]` | JSON expiring signed URL / `cvs_...` browser token |
| Desktop Auto AI | `corevelos sandbox ai-gateway <id>` · `corevelos sandbox ai-gateway-set <id> --enabled true\|false [--model <id>] [--ttl-seconds <n>] [--open-settings]` | JSON Auto vs BYOK status |
| Metrics / logs | `corevelos sandbox metrics <id> [--source host\|guest-workload\|guest]` · `corevelos sandbox logs <id> [--limit <n>] [--follow]` | JSON metrics or lifecycle log events |
| Effective limits | `corevelos limits` | JSON `EffectiveLimits` (timeouts, payload caps, lifetime policy bounds) |
| Kill one / bulk | `corevelos sandbox kill (<id> \| --metadata K=V... [--project <id>] [--state running\|paused] [--dry-run]) [--json \| --format json\|table]` | Idempotent; use `--dry-run --format json` before bulk kill |
| Run command | `corevelos exec <id> [--timeout-ms <n>] [--cwd <path>] [--env K=V]... -- <cmd> [args...]` | Streams stdout/stderr; propagates guest exit code |
| Upload bytes | `corevelos files upload <id> <localFile> <guestPath>` | Raw binary transfer; byte count on stderr |
| Download bytes | `corevelos files download <id> <guestPath> <localFile> [--force]` | Raw binary (`0600`); refuses overwrite unless `--force` |
| Interactive PTY | `corevelos sandbox connect <id> [--pid <pid>] [--cwd <path>] [--timeout-ms <n>]` | Requires TTY; fails cleanly in non-interactive shells |

## 2. MCP Tool Bounds & Paging Contracts

| Tool | Key Limits & Paging Behavior |
| --- | --- |
| Envelope cap | 48,000 serialized UTF-8 bytes per tool call (`{ data, truncated }`). When `truncated: true`, `data.partial` is incomplete. |
| `get_sandbox_summary` / `list_sandbox_groups` / `bulk_kill_sandboxes` | Control-plane quota/group views and metadata-filtered cleanup (`dryRun: true` previews matches). |
| `run_command` / `start_command` | `timeoutMs`: default `30000`, max `300000` ms. |
| `run_code` | Max `1,000,000` chars; `language`: `python`, `javascript`, `typescript`, `r`, `java`, `bash`. |
| `observe_process_output` | `waitMs`: default `5000`, max `30000` ms; stops at 100 events or ~180 KB (`complete: false` means keep polling). |
| `send_process_stdin` | Max 64 KiB; requires `stdin: true` at `start_command`. |
| `read_file` | UTF-16 code units; `offset` default `0`, `limit` default `8192`, max `65536`; serialized page fits 12,000-byte budget. Follow `nextOffset` until `null`. On `page_budget_exceeded`, retry same `offset` with smaller `limit`. |
| `write_file` | UTF-8 replace, max 1 MiB; empty string creates/truncates. |
| `read_file_bytes` | Byte `offset`/`limit`; max 8,192–65,536 decoded bytes per page (base64); check `totalBytes` & `nextOffset`. |
| `write_file_bytes` | Canonical base64 replace, max 64 KiB decoded. |
| `copy_file` | Regular file max 1 MiB between authorized sandboxes with SHA-256 readback; destination parent dir must exist. |
| `list_files` | `depth` `1..5`, `limit` default `50`, max `100`; follow `nextOffset`. |
| `read_image` | Guest PNG/JPEG only; max 256 KiB, max 8,192 px per side, max 16M pixels. |

## 3. SDK Equivalents (TypeScript & Python)

- **TypeScript (`@corevelos/sdk`):**
  - `Sandbox.create({ template, cpu, memory, rootfsSize, timeoutSeconds, metadata, envs })`
  - `sandbox.commands.run(cmd, { cwd, envs, timeoutMs })` / `runInBackground(...)` / `streamOutput(pid)` / `sendStdin(pid, data, { eof })` / `kill(pid)`
  - `sandbox.runCode(code, { language, onStdout, onStderr, onResult, onError })` / `sandbox.streamCode(...)`
  - `sandbox.files.read` / `readBytes` / `write` / `writeBytes` / `list` / `getInfo` / `exists` / `makeDir` / `rename` / `remove` / `watch`
- **Python (`corevelos`):**
  - Sync `Sandbox.create(...)` or async `await AsyncSandbox.create(...)`
  - `sandbox.commands.run(cmd, timeout_ms=60_000)` / `run_in_background(...)` / `output(pid)` / `send_stdin(...)` / `kill(pid)`
  - `sandbox.run_code(code, language="python")` / `sandbox.stream_code(...)`
  - `sandbox.files.read` / `read_bytes` / `write` / `write_bytes` / `list` / `get_info` / `exists` / `make_dir` / `rename` / `remove` / `watch`
