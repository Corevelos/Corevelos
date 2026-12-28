# Corevelos MicroVM Templates

Official open-source OCI definitions for Corevelos MicroVM templates, automatically built, verified against the CubeSandbox runtime checklist, and published to GitHub Container Registry (`ghcr.io/corevelos/templates/<slug>`) by [.github/workflows/templates.yml](../.github/workflows/templates.yml).

## Published Templates

| Slug | GHCR Image | Default Alias | Disk | Exposed Ports |
| --- | --- | --- | --- | --- |
| `base` | `ghcr.io/corevelos/templates/base:v2` | `corevelos-base` | `2G` | `49983, 49999, 8081` |
| `codex-cli` | `ghcr.io/corevelos/templates/codex-cli:v2` | `corevelos-codex-cli` | `4G` | `49983, 8081` |
| `desktop-cua` | `ghcr.io/corevelos/templates/desktop-cua:v2` | `corevelos-desktop-cua` | `10G` | `49983, 5900, 6080, 9222, 8081` |
| `docker` | `ghcr.io/corevelos/templates/docker:v2` | `corevelos-docker` | `6G` | `49983, 8081` |
| `hosted-builder` | `ghcr.io/corevelos/templates/hosted-builder:v2` | `corevelos-hosted-builder` | `10G` | `49983, 8081` |
| `opencode` | `ghcr.io/corevelos/templates/opencode:v2` | `corevelos-opencode` | `4G` | `3000, 4096, 4173, 5000, 5173, 8000, 8080, 8888, 49983, 8081` |
| `postgres-17` | `ghcr.io/corevelos/templates/postgres-17:v2` | `corevelos-postgres-17` | `20G` | `49983, 5432, 6432, 8081` |
| `rlvr-code` | `ghcr.io/corevelos/templates/rlvr-code:v2` | `corevelos-rlvr-code` | `2G` | `49983, 8080, 8081` |
| `swe-bench` | `ghcr.io/corevelos/templates/swe-bench:v2` | `corevelos-swe-bench` | `6G` | `49983, 8081` |
| `t3code` | `ghcr.io/corevelos/templates/t3code:v1` | `corevelos-t3code` | `8G` | `3000, 3773, 4096, 4173, 5000, 5173, 8000, 8080, 8888, 49983, 8081` |

Direct SSH is baked into all first-party repo templates — [`base`](base/) (the default Base runtime, layered over the official Tencent `sandbox-code` code-interpreter image), [`docker`](docker/) (also Hosted Docker Runtime), [`opencode`](opencode/), [`codex-cli`](codex-cli/), [`t3code`](t3code/), [`swe-bench`](swe-bench/), [`rlvr-code`](rlvr-code/), [`desktop-cua`](desktop-cua/), [`postgres-17`](postgres-17/), and [`hosted-builder`](hosted-builder/) — OpenSSH listens on loopback `:22` behind a WebSocket-to-TCP bridge (`websocat`) on `:8081`, using the unchanged envd `:49983` entrypoint. Clients connect through CubeProxy at `wss://8081-<sandboxId>.<domain>`; the control plane provisions customer public keys into `/root/.ssh/authorized_keys`. No public port 22 and no runtime host-port lookup (`CUBE_API_ALLOW_GET_HOST_PORT`) are required. This repository publishes the 10 templates listed above; the hosted Corevelos Cloud catalog also includes additional managed snapshot templates built with the same guest overlay (see the [SSH support matrix](../docs/ssh.md#ssh-support-matrix) and the commit recipe in [SSH Access](../docs/ssh.md)). There is no standalone SSH-only template; other images can add the same guest overlay as described in [SSH Access](../docs/ssh.md) and by copying the `guest/00-corevelos-ssh.conf`, `guest/corevelos-ssh-entrypoint.sh`, and `guest/verify-ssh.sh` files from those templates. The Base image inherits the upstream Tencent image's envd `0.5.11` (`envdRef` in `base/template.json`); the other published templates use the `2026.16` cubesandbox-base build. The verifier compares `ENVD_REF` against the manifest value.

## Registering a Published GHCR Template on CubeSandbox

Published templates expose `envd` on port `49983` (the Base image uses upstream `0.5.11`; the other published templates use `2026.16`) and work cleanly with Corevelos Runtime v0.9.x dynamic CPU/RAM hotplug bounds (`S` 1 vCPU / 2 GiB up to `XXL` 16 vCPU / 32 GiB):

```bash
cubemastercli tpl create-from-image \
  --image ghcr.io/corevelos/templates/rlvr-code:v2 \
  --cpu 1000 --memory 2048 \
  --max-cpu 16000 --max-memory 32768 \
  --writable-layer-size 2G \
  --expose-port 49983 --expose-port 8080 \
  --probe 49983 --probe-path /health
```

## Adding a New Template

1. Create `templates/<slug>/Dockerfile`, `templates/<slug>/template.json`, and any guest helper scripts under `templates/<slug>/guest/`.
2. Ensure `/usr/bin/envd` (`ghcr.io/tencentcloud/cubesandbox-base:2026.16`) listens on port `49983` with `-isnotfc` and returns HTTP `204` on `GET /health`.
3. Push to `main` (or trigger the **Build & Publish Template Images (GHCR)** workflow manually via `workflow_dispatch`). CI auto-discovers `templates/<slug>/template.json`, runs `scripts/verify-template-image.sh` (plus `--network=none` air-gap checks when `airgapVerifyCmd` is set), and publishes to `ghcr.io/corevelos/templates/<slug>` only after verification passes.
