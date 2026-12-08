---
name: corevelos-state
description: Preserve or recover Corevelos sandbox state, manage lifetime and pause/resume, create snapshots/forks, and mount persistent volumes. Use for checkpoints, branching or data survival; reusable distributable environments use corevelos-templates.
---

# State, lifetime and storage

Use `corevelos` for common contracts. Tool names below take the `corevelos_` prefix. Choose the state boundary the user needs:

- Pause preserves the VM, including memory/processes; storage stays billable.
- Snapshots/forks copy memory and local filesystem, including resident credentials and background processes. They are not clean reusable builds; use `corevelos-templates` for that.
- Volumes persist separately across VM deletion. A VM checkpoint is not a backup of an external mounted volume; coordinate data consistency with the application.

## Lifecycle and deadlines

`get_sandbox` / `list_sandboxes` inspect lifecycle state. `pause_sandbox` needs `sandboxId`. `resume_sandbox` accepts optional `timeoutSeconds` and `autoPause`. Wait for the transition before issuing guest work. Guest reads may wake auto-resuming VMs, so use control-plane state reads when checking that a VM remains paused.

`create_sandbox` sets `autoPause`; `autoResume:true` requires `autoPause:true`. Timeout normally kills, or pauses when configured. `set_sandbox_timeout` replaces remaining lifetime from now; `refresh_sandbox` resets the last requested lifetime or extends it with `extendBySeconds`, reporting `appliedSeconds`, `clamped` and available deadline fields. Units are seconds. Use actual MCP schemas: create accepts `-1` for unlimited while funded; resume/set/fork currently accept positive values only. Unlimited requested lifetime does not waive funding or quotas. `endAt` is the customer deadline, not a guarantee that funding will last that long.

## Checkpoints and branching

- `create_snapshot(sandboxId)` returns `snapshotId`. Record provenance and verify application state before relying on it.
- `list_snapshots` accepts filters/paging from its schema; retain the cursor until all relevant entries are inspected.
- `rollback_sandbox(sandboxId, snapshotId)` restores in place and discards later VM changes. Snapshot credentials/processes come back too; don't replay external side effects blindly.
- `fork_sandbox(sandboxId, timeoutSeconds?, idempotencyKey?)` returns a new child `sandboxId` and `forkedFrom.snapshotId` (plus optional snapshot names). Parent remains independent; do not mistake parent/child IDs.
- `delete_snapshot(snapshotId)` reclaims retained storage, but is refused while a live child references it. Kill disposable children before deleting their backing snapshots. Explicit snapshots survive source deletion.

When consistency matters, coordinate writes with the application's checkpoint/flush mechanism before capture. After restore or fork, verify the required data and process behavior before discarding the last known-good copy. A successful lifecycle response alone does not prove application recovery.

## Persistent storage

`list_volumes`, `get_volume(volumeId)` inspect accessible storage; connection credentials are withheld. `create_volume` takes optional `name`, `driver`, `projectId` and returns `volumeId`/`name`; omit driver to use the deployment default rather than guessing installed plugins.

Attach only at `create_sandbox`: `volumeMounts:[{name, path, readOnly?}]`, with absolute guest mount directories. Mounts are fixed at boot; there is no attach-existing-VM tool. Verify reads/writes at the actual mount path and remount in a replacement VM when persistence is part of acceptance. Shared mounts require application-level concurrency controls. `delete_volume(volumeId)` destroys data and is refused while mounted; terminate all consumers first. Unattached storage remains billable.

Maintain a ledger of VM, explicit snapshot, fork backing snapshot and volume IDs. Reclaim only disposable resources you created or the user authorized for deletion; preserve requested recovery points and durable data.
