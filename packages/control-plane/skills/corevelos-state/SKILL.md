---
name: corevelos-state
description: Manage Corevelos sandbox lifecycle, pause/resume, idle auto-pause/wake and TTL deadlines (`autoPause`, `autoResume`, `idleTimeoutSeconds`, `pausedTtlSeconds`, `refresh_sandbox`), snapshots and in-place rollback (`full` vs `fs-only`), VM forks, and persistent volumes (`volumeMounts`, hot-attach). Use for checkpoints, branching, or data survival across VM deletion. Do not use for reusable distributable images (`corevelos-templates`) or command/file execution (`corevelos-runtime`).
license: Apache-2.0
metadata:
  author: corevelos
  version: "1.0.0"
---

# Lifecycle, Snapshots, Forks & Persistent Volumes

Use `corevelos` for auth checks, idempotency, and cleanup discipline.

## 1. Choose the Right State Mechanism

| Goal | Mechanism (MCP / CLI / SDK) | What Survives | Billing & Caveats |
| --- | --- | --- | --- |
| Suspend idle VM for later | `pause_sandbox` / `corevelos sandbox pause` / `sandbox.pause()` | Memory, processes, local disk | Snapshot storage remains billable while paused. |
| Checkpoint + in-place rollback | `create_snapshot(mode: "full")` / `corevelos snapshot create --mode full` | Memory + local disk | Carries live credentials/processes; storage billed until deleted. |
| Cold-boot disk checkpoint | `create_snapshot(mode: "fs-only")` / `corevelos snapshot create --mode fs-only` | Local disk only | Faster/smaller, **cannot** `rollback_sandbox` a running VM. |
| Branch a running VM | `fork_sandbox(mode?)` / `corevelos sandbox fork` / `sandbox.fork()` | `full`: RAM + disk; `fs-only`: disk cold boot | Creates a backing snapshot; kill child before deleting snapshot. |
| Data surviving VM deletion | `create_volume` + `volumeMounts` / `corevelos volume create` | Mounted directory across VMs | Boot-mounted or hot-attached (`attach_volume` / `corevelos sandbox attach-volume` / SDK); unattached storage stays billable. |
| Clean reusable base image | `corevelos-templates` | Clean filesystem/template | Never substitute snapshots/forks for clean reusable builds. |

> A VM snapshot does **not** back up an external mounted volume; coordinate consistency with the application.

## 2. Lifecycle, Idle Auto-Pause & Deadlines

- **Check without waking:** `get_sandbox`, `list_sandboxes`, `is_sandbox_running`, and `corevelos sandbox is-running <id>` read control-plane state without waking a paused VM. Guest file/process/command/preview reads can wake an auto-resuming VM — use control-plane reads to confirm a VM stayed paused.
- **Pause & resume:** `pause_sandbox(sandboxId)` / `corevelos sandbox pause <id>` suspends the VM; `resume_sandbox(sandboxId, timeoutSeconds?, autoPause?)` / `corevelos sandbox resume <id>` resumes it. Wait for the transition before running guest commands.
- **Create-time lifecycle policies:**
  - `autoPause: true` pauses on timeout instead of killing; `autoResume: true` requires `autoPause: true` and transparently wakes on authorized SDK/preview requests (auth runs before wake; concurrent wakes coalesce single-flight).
  - `idleTimeoutSeconds`: inactivity auto-pause threshold (reset by exec/code/PTY/file/file-watch/preview activity; passive metadata polls never reset it).
  - `pausedTtlSeconds`: auto-delete TTL after remaining paused (default 7 days `604800`; `0` disables).
  - Workspace tier policies may enforce hard lifetime or idle ceilings regardless of requested values.
- **Adjusting deadlines (units: seconds):**
  - `set_sandbox_timeout(sandboxId, timeoutSeconds)` / `corevelos sandbox timeout <id> <seconds|-1>` replaces remaining lifetime measured from now.
  - `refresh_sandbox(sandboxId, extendBySeconds?)` / `corevelos sandbox refresh <id> [--extend-by-seconds <n>]` resets the last requested lifetime when omitted or extends it; inspect `appliedSeconds`, `clamped`, and updated `endAt`.
  - `timeoutSeconds: -1` (`NEVER_TIMEOUT`, unlimited while funded) is accepted on `create_sandbox` (and SDK `set_timeout(-1)` where allowed); check deployment caps. `endAt` is the requested deadline, not a guarantee that funding outlasts it.

## 3. Snapshots, Rollback & Forks

- **Flush before capture:** Flush databases or app buffers before calling `create_snapshot` or `fork_sandbox`.
- **Create & list:**
  - MCP: `create_snapshot(sandboxId, name?, mode?, backend?, ttlSeconds?)`, `list_snapshots` (follow `nextToken`).
  - CLI: `corevelos snapshot create <id> [--name <name>] [--mode full|fs-only]` (prints bare `snapshotId`), `corevelos snapshot list [sandboxId] --json`.
  - Explicit snapshots survive source VM deletion.
- **In-place rollback (`rollback_sandbox` / `corevelos sandbox rollback <id> <snapshotId>` / `sandbox.rollback`):** Restores a `"full"` snapshot in place, discarding later memory/process/disk changes. Resident credentials and background processes return too — verify state before replaying external side effects.
- **Fork (`fork_sandbox` / `corevelos sandbox fork <id> [--snapshot-mode full|fs-only] [--snapshot-name <name>] [--timeout-seconds <n|-1>] [--idempotency-key <key>]`):** Returns a new child `sandboxId` and `forkedFrom.snapshotId` (refuses VMs with mounted volumes where unsupported). Parent and child diverge independently — track both IDs explicitly.
- **Safe deletion order:** `delete_snapshot(snapshotId)` / `corevelos snapshot delete <snapshotId>` fails while any live forked child references it. Kill disposable children first, then delete their backing snapshots.
- **Post-restore verification:** A `200` response alone does not prove application recovery. Verify data and service behavior before discarding the last known-good snapshot.

## 4. Persistent Volumes

1. Inspect existing storage with `list_volumes` / `get_volume(volumeId)` (MCP) or `corevelos volume list` (CLI). Driver credentials are always withheld.
2. Create storage with `create_volume(name?, driver?, projectId?)` or `corevelos volume create --name <name>` — omit `driver` to use the deployment default.
3. Attach at boot via `volumeMounts: [{ name, path, readOnly? }]` (MCP/SDK) or `--volume <volumeId>:/absolute/path[:ro]` (CLI), or hot-attach to a running VM via `attach_volume(sandboxId, volumeId, path, readOnly?)` (MCP), `corevelos sandbox attach-volume <id> <volumeId> <guestPath> [--read-only]` (CLI), or `sandbox.attachVolume(...)` (SDK/REST).
4. When persistence is part of acceptance, write to the actual mount path, kill the first VM, mount the volume in a fresh VM, and verify readback. Multi-VM shared mounts require application-level concurrency locking.
5. `delete_volume(volumeId)` / `corevelos volume delete <volumeId>` permanently destroys data and fails while mounted — terminate all mounting VMs first.

Maintain a ledger of every created VM, explicit snapshot, fork backing snapshot, and volume ID, and reclaim disposable items when done.
