---
name: corevelos-state
description: Manage Corevelos sandbox lifecycle, pause/resume, lifetime/TTL deadlines (`autoPause`, `autoResume`, `idleTimeoutSeconds`, `pausedTtlSeconds`, `refresh_sandbox`), snapshots and in-place rollback (`full` vs `fs-only`), VM forks, and persistent volumes (`volumeMounts`). Use for checkpoints, branching, or data survival across VM deletion. Do not use for reusable distributable images (`corevelos-templates`) or command/file execution (`corevelos-runtime`).
---

# Lifecycle, Snapshots, Forks & Persistent Volumes

Use `corevelos` for shared contracts and cleanup. Tool names below carry the `corevelos_` prefix in MCP.

## 1. Choose the Right State Mechanism

| Goal | Mechanism | What Survives | Billing & Caveats |
| --- | --- | --- | --- |
| Suspend idle VM for later | `pause_sandbox` | Memory, processes, local disk | Snapshot storage remains billable while paused. |
| Checkpoint + in-place rollback | `create_snapshot(mode: "full")` | Memory + local disk | Carries live credentials/processes; storage billed until deleted. |
| Cold-boot disk checkpoint | `create_snapshot(mode: "fs-only")` | Local disk only | Faster/smaller, **cannot** `rollback_sandbox` a running VM. |
| Branch a running VM | `fork_sandbox(mode?)` | `full`: RAM + disk; `fs-only`: disk cold boot | Creates a backing snapshot; kill child before deleting snapshot. |
| Data surviving VM deletion | `create_volume` + `volumeMounts` | Mounted directory across VMs | Fixed at `create_sandbox` boot only; unattached storage stays billable. |
| Clean reusable base image | `corevelos-templates` | Clean filesystem/template | Never substitute snapshots/forks for clean reusable builds. |

> A VM snapshot does **not** back up an external mounted volume; coordinate consistency with the application.

## 2. Lifecycle & Deadlines
- **Check without waking:** `get_sandbox`, `list_sandboxes`, and `is_sandbox_running` read control-plane state without waking a paused VM. Guest file/process/command reads can wake an auto-resuming VM, so use control-plane reads to confirm a VM stayed paused.
- **Pause & resume:** `pause_sandbox(sandboxId)` suspends the VM; `resume_sandbox(sandboxId, timeoutSeconds?, autoPause?)` resumes it. Wait for the state transition to complete before running guest work.
- **Create-time policies (`create_sandbox`):**
  - `autoPause` pauses on timeout instead of killing; `autoResume: true` requires `autoPause: true`.
  - `idleTimeoutSeconds`: inactivity auto-pause threshold (reset by exec/PTY/file/preview activity).
  - `pausedTtlSeconds`: auto-delete TTL after remaining paused.
  - Tier policies may enforce hard lifetime or idle-cleanup ceilings regardless of requested values.
- **Adjusting deadlines (units: seconds):**
  - `set_sandbox_timeout(sandboxId, timeoutSeconds)` replaces remaining lifetime measured from now.
  - `refresh_sandbox(sandboxId, extendBySeconds?)` resets the last requested lifetime when `extendBySeconds` is omitted, or extends it; inspect `appliedSeconds`, `clamped`, and updated deadline fields.
  - `timeoutSeconds: -1` (unlimited while funded) is accepted on `create_sandbox` only; `resume_sandbox`, `set_sandbox_timeout`, and `fork_sandbox` require positive integers. `endAt` is the requested deadline, not a guarantee that funding will outlast it.

## 3. Snapshots, Rollback & Forks
- **Flush before capture:** When application data integrity matters, flush/checkpoint the application before calling `create_snapshot` or `fork_sandbox`.
- **`create_snapshot(sandboxId, name?, mode?, backend?)`:** Returns `snapshotId`. Default/explicit `"full"` captures memory + disk (supports `rollback_sandbox`); `"fs-only"` captures disk only (cold-boots new VMs and cannot roll back a running VM). Explicit snapshots survive source VM deletion.
- **`list_snapshots`:** Filter and follow paging cursors until all relevant entries are inspected.
- **`rollback_sandbox(sandboxId, snapshotId)`:** Restores a `"full"` snapshot in place, discarding later memory/process/disk changes. Resident credentials and background processes return too — verify state before replaying external side effects.
- **`fork_sandbox(sandboxId, mode?, timeoutSeconds?, idempotencyKey?)`:** Returns a new child `sandboxId` and `forkedFrom.snapshotId`. Parent and child diverge independently — track both IDs explicitly so mutations hit the right VM.
- **`delete_snapshot(snapshotId)`:** Reclaims storage, but fails while a live forked child still references it. Kill disposable children first, then delete their backing snapshots.
- **Post-restore verification:** A `200` lifecycle response alone does not prove application recovery. Verify data and process behavior before discarding the last known-good snapshot or VM.

## 4. Persistent Volumes
1. Inspect existing storage with `list_volumes` / `get_volume(volumeId)` (driver credentials are withheld).
2. Create storage with `create_volume(name?, driver?, projectId?)` — omit `driver` to use the deployment default instead of guessing installed plugins.
3. In MCP, mount at boot via `create_sandbox(..., volumeMounts: [{ name, path, readOnly? }])` using absolute guest paths (there is no MCP hot-attach tool; hot-attaching to a running VM is REST-API-only via `POST /sandboxes/{id}/volumes`).
4. When persistence is part of acceptance, write to the actual mount path, kill the first VM, mount the volume in a fresh VM, and verify readback. Shared multi-VM mounts require application-level concurrency locking.
5. `delete_volume(volumeId)` permanently destroys data and is refused while mounted — terminate all mounting VMs first.

Maintain a ledger of every VM, explicit snapshot, fork backing snapshot, and volume ID you create. Reclaim disposable items when done; preserve requested checkpoints, durable volumes, and pre-existing user resources.
