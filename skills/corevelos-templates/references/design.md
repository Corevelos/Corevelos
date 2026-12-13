# Designing & Verifying a Template

Read this when defining an unfamiliar template's acceptance contract, dependency plan, resource budget, or verification suite.

## 1. Acceptance Contract
- Infer sensible minimal defaults from the requested workload and state material assumptions; ask the user only when missing input changes the architecture and cannot be researched (e.g., private registry coordinates or specialized hardware).
- Define concrete pass/fail checks before installing: inputs, expected outputs, exit codes, and relevant negative checks (invalid input, missing auth, bad state).
- Derive OS/architecture, runtimes, system libraries, startup model, persistence, and ports strictly from those checks. Do not bake in unused daemons, compilers, ports, or package managers.

## 2. Research & Bounded Probes
- Consult official installation docs, release metadata, lockfiles, and source for the **exact** target versions and architecture — a remembered package name or clean solver run is not a compatibility proof.
- Record consequential decisions in the task checkpoint (requirement, source/manifest, observed version/arch, remaining assumptions). If web docs are unavailable, inspect installed metadata or release artifacts directly and state the limitation.
- Resolve each real unknown with the smallest bounded probe and check its actual exit status and output. Never stack alternative installs without diagnosing why the prior one failed.
- Pin/lock resolved versions and digests so later rebuilds reproduce identical inputs.

## 3. Build Path & Separation of Concerns
- Choose by evidence among: (a) reusing a verified `READY` template, (b) customizing a clean build VM + `create_template_from_sandbox` / `corevelos template capture`, (c) building/loading a Docker image inside a `corevelos-docker` build VM via `prepare_docker_template` + `create_template_from_sandbox`, or (d) importing a prepared OCI image via `create_template` / `corevelos template build` (only when `capabilities.ociImport` is `true`, or with `injectGuestAgent: true` when `capabilities.ociGuestAgentInjection` is `true`).
- Separate lifecycle phases cleanly:
  - **Build time (baked):** Reusable runtimes, pinned libraries, static tools, local offline assets.
  - **Startup time:** Fast, deterministic local initialization (never hide installs or large downloads in readiness probes).
  - **Runtime (injected per VM):** Customer credentials, tenant identity, per-instance config, and task data.
- Stage small scripts via `write_file`; use `corevelos files upload` or verified archives for large bundles (never invent host-file transfer paths in MCP).

## 4. Sizing, Disk & Phase Budgets
- Inspect base template `cpu`, `memory`, and optional `maxCpu`/`maxMemory` via `get_template`:
  - When hotplug sizing is supported, `create_sandbox` accepts `cpu` (whole vCPU millicores in `[cpu, maxCpu]`), `memory` (128 MiB steps in `[memory, maxMemory]`), and `rootfsSize` (writable disk scale-up in `512Mi` Kubernetes-quantity multiples such as `"10Gi"`, subject to tier disk caps).
  - Otherwise, compute sizing is inherited from the base template.
- Check guest `df -h`, memory, and architecture before heavy installs; budget for **peak** download + archive extraction + compilation + cache headroom, not just final installed size.
- Set explicit phase deadlines and an overall time/resource plan before expensive installs. Keep a finite VM lifetime, refresh deliberately within budget, and resume matching checkpoints rather than redoing completed steps.

## 5. Proving the Saved Artifact
- Run acceptance checks in the build VM first, then rerun the exact same checks in a **fresh VM booted by immutable `templateId`**. Never install missing dependencies in the verifier VM.
- Exercise the public entry point end-to-end with fixtures that genuinely traverse every claimed stage — `--version` or a generic `/health` 200 proves only those narrow facts.
- Verify standard command and file APIs alongside the workload itself, plus one repeat call and one failure path when contracts depend on them.
- When a check fails, diagnose the cause, repair the source recipe, rebuild a new revision, and rerun — never weaken an assertion to force a pass.
- For aliases, verify a second fresh boot by alias after immutable verification passes, then export the recipe, versions, and bounded test evidence before cleanup.
