# Native Dependencies, Daemons, Identity & Provenance

Read this only when a template involves native/ABI toolchains, conflicting runtimes, large bundles, background services, or stateful/forked lifecycles. Do not add complexity that the workload does not need.

## 1. Native Dependencies & Large Artifacts
- Verify compatibility across OS, CPU architecture, libc/ABI, shared libraries, and runtime versions against the target guest.
- Isolate conflicting dependency trees (e.g., separate virtualenvs/prefixes) and expose explicit tested entry points. Avoid forcing resolver overrides just to silence conflicts; run ecosystem consistency checks.
- For source-only builds, install the required build toolchain explicitly, verify native loading and first-use execution, and remove unnecessary temporary build caches before capture.
- Verify checksums/digests for large bundles and ensure sufficient scratch disk headroom. Reuse verified artifacts and checkpoints rather than re-downloading; if egress or resource ceilings block a packaging path, find a supported alternative instead of repeating it.

## 2. Background Services & Guest Runtime Contracts
- Verify required kernel features, privileges, devices, and process supervision inside the running MicroVM — container or host Linux assumptions do not all hold inside a MicroVM.
- Keep startup scripts idempotent: validate inputs, create local runtime dirs, launch services detached so they outlive the finite launching command, bound per-attempt readiness checks inside an overall startup deadline, and cap log growth.
- Never trust a stale PID file alone to kill a process — verify process identity before signaling.
- Only include a UI, daemon, or container runtime if the workload requires it. Do not infer permission to publish a catalog, deploy external infrastructure, change billing/quotas, or expose unauthenticated public services from a template request.

## 3. Clean Identity & Lifecycle Behavior
- Never bake provider/registry credentials, session keys, traffic tokens, or per-instance URLs into a template; inject runtime config at `create_sandbox` or command execution time.
- Remember that capture and full fork copy **disk, RAM, live processes, and in-memory state** — start from a clean VM rather than deleting secrets after running them.
- When the user expects pause/resume, restart, or fork/rollback to work, test those transitions explicitly with disposable non-secret state. Distinguish restoring the same logical session from booting an independent instance.
- Never delete a shared backing artifact solely because its original build VM was removed.

## 4. Acceptance & Provenance Record
- Test real entry points with representative workloads, auth behavior, and failure paths. Keep external-provider tests separately authorized and never mock away missing credentials to claim success.
- Record versions/digests, recipe hash, base template ID/revision, phase timings, peak resource usage, and cleanup state in the checkpoint. Reuse an accepted artifact only while all inputs still match; changes to base, assets, or runtime fabric invalidate prior acceptance (verify restore/fork compatibility after fabric upgrades, not just cold boot).
