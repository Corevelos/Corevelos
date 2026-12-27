---
name: corevelos-templates
description: Engineer, build, capture (`create_template_from_sandbox`), import (`create_template` / `corevelos template build` OCI), rebuild, verify, make SSH-ready, and alias (`set_template_alias`) reusable Corevelos sandbox templates. Use whenever the user wants a saved, launchable environment — even if they do not say "template". Do not use for running apps in an existing sandbox (`corevelos-runtime`) or taking live session checkpoints/forks (`corevelos-state`).
license: Apache-2.0
metadata:
  author: corevelos
  version: "1.0.0"
---

# Engineering Reusable Sandbox Templates

Load this skill **before** allocating any build VM. Treat every template request as an engineering task derived from the user's workload, never a fixed recipe lookup.

## Load Deep References on Demand (1-Hop)
- **Planning, research, sizing & acceptance contracts:** Read [references/design.md](references/design.md).
- **Native/ABI deps, background daemons, lifecycle & provenance:** Read [references/advanced.md](references/advanced.md).
- **Installs exceeding the 5-minute tool timeout (`300000 ms`):** Read [references/execution.md](references/execution.md) and stage [scripts/run-step.sh](scripts/run-step.sh) inside the build VM.

## SSH-Ready Templates (Direct SSH Overlay)

Direct SSH requires guest OpenSSH on loopback `:22`, a pinned `websocat 1.14.2` WebSocket→TCP bridge on `:8081`, `/etc/ssh/sshd_config.d/00-corevelos-ssh.conf`, the `corevelos-ssh-entrypoint.sh` wrapper as `ENTRYPOINT`, and `/opt/corevelos/ssh/verify.sh`. All first-party repository templates and committed public catalog templates already include this overlay and expose `49983` + `8081` (never `22`).

For custom OCI images, generate the overlay build context with `scripts/ssh-overlay-image.sh --base-image <ref> --out <dir> [--build --tag <repo:tag> [--push]]`, then register the image with the app's ports plus `8081` (self-hosted: `cubemastercli tpl create-from-image ... --expose-port 49983 --expose-port 8081`; managed/OCI import: `corevelos template build` where enabled). For upstream images without a Dockerfile, bake the overlay into a snapshot on the target node and commit with `annotations["com.exposed_ports"]` extended by `:8081`. See repo `docs/ssh.md` and `corevelos-ssh`.

Include `/opt/corevelos/ssh/verify.sh` in acceptance checks. It validates the build-time `PermitRootLogin prohibit-password` state; after the first non-root SSH grant the control plane rewrites that setting to `no` by design, so run it against the untouched image/build before grants and do not treat the post-grant `no` state as a failure.

## End-to-End Build Workflow

1. **Check capabilities first:** Call `get_template_build_guide` (MCP), `corevelos template capabilities` (CLI), or `GET /api/v1/templates/capabilities` (SDK `Templates.buildCapabilities()`) to inspect `capabilities.sandboxCapture`, `capabilities.ociImport`, and `capabilities.ociGuestAgentInjection` before allocating VMs. Never try to work around a disabled build path or ask for host/operator credentials.
2. **Reuse or design:** Check `list_templates` / `get_template` (or `corevelos template list`) first — reuse an existing `READY` template if verified commands prove it already fits. Otherwise, infer a minimal, complete environment (stating material assumptions), research official docs/manifests, and resolve version or compatibility unknowns with small probes.
3. **Maintain a workspace checkpoint:** Store a reproducible install/verify script and non-secret checkpoint (e.g., `/workspace/template-build/<task>/`) recording decisions, versions, source VM ID, template/build IDs, PIDs, phase budgets, results, and cleanup. Save every returned ID immediately after mutation.
4. **Provision a clean dedicated build VM (capture path):**
   - Call `create_sandbox` with `metadata: { "corevelos.templateBuild": "true" }`, `exposure: "restricted"`, `autoPause: false`, no `volumeMounts`, and a finite `timeoutSeconds` (<= `1200` / 20 min).
   - **Important sizing rule:** Snapshot capture preserves the build VM's live CPU & RAM as the captured template's permanent minimum boot floor (subsequent launches can hotplug up, never down). Keep the base template's native `1 vCPU / 2 GiB` size so Free Trial workspaces can launch the captured template and snapshot storage stays minimal, unless you intentionally want a larger minimum floor (up to `2 vCPU / 6 GiB` on Free Trial build tier, or higher on paid plans).
   - **Never capture an active agent VM** — capture preserves both disk and memory, which would leak credentials and conversation history.
   - For Dockerfiles / container archives / public Docker images running inside a Docker VM, boot from `corevelos-docker` with `metadata: { "corevelos.templateBuild": "true" }`, call `prepare_docker_template` + poll `get_docker_template_preparation` (or `corevelos template prepare-docker` + `corevelos template docker-status`) until `ready`, then capture with `create_template_from_sandbox(dockerBuildId=..., prepared=true, idempotencyKey=...)` or `corevelos template capture <sandboxId> --prepared --docker-build-id <uuid>`.
   - Or, when `capabilities.ociImport` is `true` (or `capabilities.ociGuestAgentInjection` is `true` with `injectGuestAgent: true`), call `create_template` (MCP) or `corevelos template build --image <ref> [--backend xfs|jfs|cubestor] [--inject-guest-agent] --cpu <millicores> --memory <MiB> [--wait]` (CLI).
5. **Install, verify in source, and scrub:**
   - Install pinned/locked dependencies once (use [scripts/run-step.sh](scripts/run-step.sh) for steps >5 min; inspect existing jobs after transport timeouts before retrying).
   - Prove the requested capabilities inside the build VM with real inputs/exit codes via commands or APIs (never browser testing).
   - Stop test services and unfinished installers; delete test data, temp job logs, caches, and any auth/tokens; run `sync` so disk and memory are clean.
6. **Capture, rebuild & poll:**
   - Call `create_template_from_sandbox` (MCP) or `corevelos template capture <sandboxId> --prepared [--name <name>] [--wait]` (CLI) with a fresh `idempotencyKey` (one active native capture per workspace; keep source VM alive until build reaches `ready`). For an existing materialized OCI template, `rebuild_template(templateId)` replays only its stored spec (returns `404` if a failed pull left no template).
   - Poll `get_template_build_status(templateId, buildId)` (or `corevelos template status <templateId> <buildId>`) after ~10s, then every 20–30s (`ready` → verify; `failed` → read `get_template_build_logs` / `corevelos template logs`; `unknown` → inspect). Do not resubmit with a new `idempotencyKey` after an ambiguous capture timeout.
7. **Verify immutable artifact, then alias:**
   - Kill the source VM once `ready`, then boot a **fresh restricted VM by immutable `templateId`**. Never install missing tools in the verifier VM — fixing the verifier proves the session, not the template.
   - Re-run positive and relevant negative acceptance checks requiring `exitCode: 0` and expected output (`READY` or `--version` alone is insufficient).
   - Only after immutable checks pass, assign an unused workspace alias with `set_template_alias(templateId, alias)` or `corevelos template alias <templateId> <alias>` (`name` is only a label; preserve existing aliases unless replacement was requested), kill the first verifier, and confirm a second fresh boot through the alias.
8. **Clean up & report:** Kill temporary VMs and remove discarded failed candidates with `delete_template(templateId)` / `corevelos template delete <templateId>` (refused while any sandbox or fork still references it) while keeping the accepted template, alias, and checkpoint evidence. Never commit or push Git changes without explicit authorization. Report immutable `templateId`, alias (if set), installed versions, measured build/boot timings, acceptance results, and any concrete unmet requirement — never substitute a snapshot or claim a partial/running build is complete.
